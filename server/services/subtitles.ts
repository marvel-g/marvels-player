import type { Response } from 'express';
import type { SubtitleTrackInfo } from '../../src/types.ts';
import { convertToWebVtt } from '../utils/media.ts';

const LANG_NAMES: Record<string, string> = {
  eng: 'English',
  en: 'English',
  spa: 'Spanish',
  es: 'Spanish',
  fre: 'French',
  fra: 'French',
  fr: 'French',
  ger: 'German',
  deu: 'German',
  de: 'German',
  ita: 'Italian',
  it: 'Italian',
  por: 'Portuguese',
  pob: 'Portuguese (BR)',
  pt: 'Portuguese',
  hin: 'Hindi',
  hi: 'Hindi',
  tam: 'Tamil',
  ta: 'Tamil',
  tel: 'Telugu',
  te: 'Telugu',
  mal: 'Malayalam',
  ml: 'Malayalam',
  ben: 'Bengali',
  bn: 'Bengali',
  ara: 'Arabic',
  ar: 'Arabic',
  rus: 'Russian',
  ru: 'Russian',
  jpn: 'Japanese',
  ja: 'Japanese',
  kor: 'Korean',
  ko: 'Korean',
  chi: 'Chinese',
  zho: 'Chinese',
  zh: 'Chinese',
  tur: 'Turkish',
  tr: 'Turkish',
  dut: 'Dutch',
  nld: 'Dutch',
  ind: 'Indonesian',
  id: 'Indonesian',
  vie: 'Vietnamese',
  tha: 'Thai',
  pol: 'Polish',
  swe: 'Swedish',
  nor: 'Norwegian',
  dan: 'Danish',
  fin: 'Finnish',
  ell: 'Greek',
  gre: 'Greek',
  heb: 'Hebrew',
  ukr: 'Ukrainian',
  rum: 'Romanian',
  ron: 'Romanian',
  cze: 'Czech',
  ces: 'Czech',
  hun: 'Hungarian',
};

const NOISE_TOKENS = new Set([
  '1080p', '720p', '480p', '360p', '2160p', '4k', '8k', 'uhd', 'hd', 'sd',
  'bluray', 'blu-ray', 'bdrip', 'brrip', 'webrip', 'web-dl', 'webdl', 'web',
  'hdrip', 'dvdrip', 'hdtv', 'cam', 'ts', 'tc', 'remux', 'proper', 'repack',
  'extended', 'unrated', 'directors', 'cut', 'theatrical', 'imax', 'nf', 'amzn',
  'x264', 'x265', 'h264', 'h265', 'hevc', 'avc', 'xvid', 'divx', '10bit', '8bit',
  'hdr', 'hdr10', 'dv', 'dolby', 'atmos', 'aac', 'ac3', 'eac3', 'dts', 'ddp5',
  'truehd', 'flac', 'mp3', '5.1', '7.1', '2.0', 'yts', 'yify', 'rarbg', 'sparks',
  'evo', 'fgt', 'psa', 'etrg', 'ganool', 'shaanig', 'mkv', 'mp4', 'avi', 'mov',
  'dual', 'audio', 'hindi', 'english', 'eng', 'esub', 'esubs', 'hc', 'sub', 'subs',
]);

export interface ParsedMediaName {
  title: string;
  year?: number;
  season?: number;
  episode?: number;
  tokens: string[];
}

export function parseMediaFilename(rawName: string): ParsedMediaName {
  // Strip file extension
  const noExt = rawName.replace(/\.[a-z0-9]{2,5}$/i, '');
  // Replace separators with spaces
  let cleaned = noExt
    .replace(/[\[\(][^\]\)]*[\]\)]/g, ' ')
    .replace(/[._+]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  let season: number | undefined;
  let episode: number | undefined;

  const seMatch = cleaned.match(/\bS(\d{1,2})\s*E(\d{1,2})\b/i) || cleaned.match(/\b(\d{1,2})x(\d{1,2})\b/i);
  if (seMatch && seMatch.index !== undefined) {
    season = Number(seMatch[1]);
    episode = Number(seMatch[2]);
    // Keep only title before SxxExx when available
    const before = cleaned.slice(0, seMatch.index).trim();
    if (before.length >= 2) cleaned = before;
  }

  let year: number | undefined;
  const yearMatch = cleaned.match(/\b(19\d{2}|20\d{2})\b/);
  if (yearMatch && yearMatch.index !== undefined) {
    year = Number(yearMatch[1]);
    const beforeYear = cleaned.slice(0, yearMatch.index).trim();
    if (beforeYear.length >= 2) cleaned = beforeYear;
  }

  // Drop trailing noise tokens
  const words = cleaned.split(/\s+/).filter(Boolean);
  const titleWords: string[] = [];
  for (const w of words) {
    const low = w.toLowerCase().replace(/[^a-z0-9-]/g, '');
    if (NOISE_TOKENS.has(low)) {
      if (titleWords.length >= 1) break;
      continue;
    }
    titleWords.push(w);
  }

  const title = (titleWords.join(' ') || noExt).replace(/[-–—:\s]+$/, '').trim();
  const tokens = noExt
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2);

  return { title, year, season, episode, tokens };
}

interface ImdbSuggestionItem {
  id?: string;
  l?: string;
  y?: number;
  qid?: string;
  s?: string;
}

interface StremioSubItem {
  id?: string;
  url?: string;
  lang?: string;
  subtitleFileName?: string;
  movieReleaseName?: string;
  releaseName?: string;
}

export async function searchWebSubtitles(rawQuery: string): Promise<{
  parsedTitle: string;
  matchedTitle?: string;
  matchedYear?: number;
  imdbId?: string;
  subtitles: SubtitleTrackInfo[];
}> {
  const parsed = parseMediaFilename(rawQuery);
  const queryTitle = parsed.title.trim();
  if (!queryTitle) {
    return { parsedTitle: '', subtitles: [] };
  }

  // 1. Lookup IMDb ID via public IMDb autocomplete endpoint
  const suggestUrl = `https://v3.sg.media-imdb.com/suggestion/x/${encodeURIComponent(
    queryTitle.toLowerCase(),
  )}.json`;

  const imdbResp = await fetch(suggestUrl, {
    headers: { 'User-Agent': 'MarvelsPlayer/1.0' },
  });
  if (!imdbResp.ok) {
    throw new Error(`Subtitle title lookup failed (${imdbResp.status})`);
  }

  const imdbJson = (await imdbResp.json()) as { d?: ImdbSuggestionItem[] };
  const candidates = (imdbJson.d || []).filter((item) => item.id && item.id.startsWith('tt'));
  if (candidates.length === 0) {
    return { parsedTitle: queryTitle, subtitles: [] };
  }

  const isSeriesQuery = parsed.season !== undefined && parsed.episode !== undefined;
  let best = candidates[0];
  let bestScore = -1;

  for (const c of candidates) {
    let score = 0;
    const isTv = c.qid === 'tvSeries' || c.qid === 'tvMiniSeries';
    if (isSeriesQuery && isTv) score += 10;
    if (!isSeriesQuery && !isTv) score += 4;
    if (parsed.year && c.y === parsed.year) score += 8;
    if (c.l && c.l.toLowerCase() === queryTitle.toLowerCase()) score += 6;
    if (score > bestScore) {
      bestScore = score;
      best = c;
    }
  }

  const imdbId = best.id!;
  const isTvMatch = isSeriesQuery || best.qid === 'tvSeries' || best.qid === 'tvMiniSeries';
  const stremioPath =
    isTvMatch && parsed.season !== undefined && parsed.episode !== undefined
      ? `series/${imdbId}:${parsed.season}:${parsed.episode}.json`
      : `movie/${imdbId}.json`;

  const subResp = await fetch(`https://opensubtitles-v3.strem.io/subtitles/${stremioPath}`, {
    headers: { 'User-Agent': 'MarvelsPlayer/1.0' },
  });
  if (!subResp.ok) {
    return {
      parsedTitle: queryTitle,
      matchedTitle: best.l,
      matchedYear: best.y,
      imdbId,
      subtitles: [],
    };
  }

  const subJson = (await subResp.json()) as { subtitles?: StremioSubItem[] };
  const rawSubs = subJson.subtitles || [];

  const fileTokenSet = new Set(parsed.tokens);

  const scored = rawSubs
    .filter((s) => s.url && (s.lang || s.subtitleFileName))
    .map((s, idx) => {
      const langCode = (s.lang || 'eng').toLowerCase();
      const langName = LANG_NAMES[langCode] || langCode.toUpperCase();
      const labelBase = s.subtitleFileName || s.movieReleaseName || s.releaseName || `${best.l || queryTitle}.${langCode}.srt`;
      const relLower = `${s.subtitleFileName || ''} ${s.movieReleaseName || ''}`.toLowerCase();
      const relTokens = relLower.split(/[^a-z0-9]+/).filter((t) => t.length >= 2);
      let matchScore = langCode === 'eng' || langCode === 'en' ? 10 : 0;
      for (const t of relTokens) {
        if (fileTokenSet.has(t)) matchScore += 3;
      }
      return {
        score: matchScore,
        idx,
        track: {
          id: `websub:${s.id || idx}:${langCode}`,
          label: labelBase,
          language: langCode,
          languageName: langName,
          url: `/api/subtitles/fetch?url=${encodeURIComponent(s.url!)}`,
          format: 'srt' as const,
          source: 'web' as const,
        },
      };
    });

  scored.sort((a, b) => b.score - a.score || a.idx - b.idx);

  // Deduplicate by normalized label + lang, cap at 40 suggestions
  const seen = new Set<string>();
  const finalSubs: SubtitleTrackInfo[] = [];
  for (const item of scored) {
    const key = `${item.track.language}:${item.track.label.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    finalSubs.push(item.track);
    if (finalSubs.length >= 40) break;
  }

  return {
    parsedTitle: queryTitle,
    matchedTitle: best.l,
    matchedYear: best.y,
    imdbId,
    subtitles: finalSubs,
  };
}

export async function proxyWebSubtitle(res: Response, targetUrl: string): Promise<void> {
  const upstream = await fetch(targetUrl, {
    headers: { 'User-Agent': 'MarvelsPlayer/1.0' },
  });
  if (!upstream.ok) {
    res.status(upstream.status).send('Could not download subtitle');
    return;
  }
  const raw = await upstream.text();
  const vtt = convertToWebVtt(raw, '.srt');
  res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
  res.send(vtt);
}
