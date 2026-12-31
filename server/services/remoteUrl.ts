import { Readable } from 'node:stream';
import type { Request, Response } from 'express';
import type { MediaEntry, SubtitleTrackInfo } from '../../src/types.ts';
import {
  convertToWebVtt,
  decodeHtmlEntities,
  getBaseName,
  getExtension,
  getMimeType,
  isSubtitleFile,
  isVideoFile,
} from '../utils/media.ts';

function isDirectStreamUrl(urlStr: string): boolean {
  const ext = getExtension(urlStr);
  return isVideoFile(urlStr) || ext === '.m3u8';
}

export async function listRemoteUrlDirectory(
  sourceId: string,
  targetUrl: string,
): Promise<{ entries: MediaEntry[]; subtitles: SubtitleTrackInfo[]; isDirectVideo?: boolean }> {
  const parsed = new URL(targetUrl);

  if (isDirectStreamUrl(parsed.pathname)) {
    const filename = decodeURIComponent(parsed.pathname.split('/').pop() || 'Remote Video.mp4');
    return {
      isDirectVideo: true,
      subtitles: [],
      entries: [
        {
          id: `url:${targetUrl}`,
          sourceId,
          sourceKind: 'url',
          name: filename,
          kind: 'video',
          path: targetUrl,
          parentPath: targetUrl,
          extension: getExtension(filename),
          mimeType: getMimeType(filename, 'video/mp4'),
          streamUrl: targetUrl.endsWith('.m3u8')
            ? targetUrl
            : `/api/url/stream?url=${encodeURIComponent(targetUrl)}`,
        },
      ],
    };
  }

  const resp = await fetch(targetUrl, {
    headers: { 'User-Agent': 'MarvelsPlayer/1.0' },
  });
  if (!resp.ok) {
    throw new Error(`Could not load URL (HTTP ${resp.status})`);
  }

  const ct = resp.headers.get('content-type') || '';
  if (ct.startsWith('video/') || ct.includes('mpegurl')) {
    const filename = decodeURIComponent(parsed.pathname.split('/').pop() || 'Remote Stream.mp4');
    return {
      isDirectVideo: true,
      subtitles: [],
      entries: [
        {
          id: `url:${targetUrl}`,
          sourceId,
          sourceKind: 'url',
          name: filename,
          kind: 'video',
          path: targetUrl,
          parentPath: targetUrl,
          extension: getExtension(filename) || '.mp4',
          mimeType: ct,
          streamUrl: `/api/url/stream?url=${encodeURIComponent(targetUrl)}`,
        },
      ],
    };
  }

  const html = await resp.text();
  const linkRegex = /<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const folders: MediaEntry[] = [];
  const videos: MediaEntry[] = [];
  const subtitleEntries: MediaEntry[] = [];
  const seen = new Set<string>();

  let m: RegExpExecArray | null;
  while ((m = linkRegex.exec(html)) !== null) {
    const rawHref = decodeHtmlEntities(m[1]).trim();
    if (!rawHref || rawHref.startsWith('?') || rawHref.startsWith('#') || rawHref === '../' || rawHref === '/') {
      continue;
    }

    let resolved: URL;
    try {
      resolved = new URL(rawHref, targetUrl);
    } catch {
      continue;
    }

    if (resolved.href === targetUrl || resolved.href === targetUrl + '/') continue;
    // Ignore parent directory links that go above current path
    if (resolved.pathname.length < parsed.pathname.length && targetUrl.startsWith(resolved.href)) {
      continue;
    }
    if (seen.has(resolved.href)) continue;
    seen.add(resolved.href);

    const labelText = decodeHtmlEntities(m[2].replace(/<[^>]+>/g, '').trim());
    const pathnameName = decodeURIComponent(
      resolved.pathname.replace(/\/$/, '').split('/').pop() || resolved.href,
    );
    const name = labelText && labelText !== '..' && !labelText.startsWith('Parent') ? labelText.replace(/\/$/, '') : pathnameName;

    if (rawHref.endsWith('/')) {
      folders.push({
        id: `url:${resolved.href}`,
        sourceId,
        sourceKind: 'url',
        name,
        kind: 'folder',
        path: resolved.href,
        parentPath: targetUrl,
      });
    } else if (isVideoFile(pathnameName) || isVideoFile(name)) {
      const ext = getExtension(pathnameName) || getExtension(name);
      videos.push({
        id: `url:${resolved.href}`,
        sourceId,
        sourceKind: 'url',
        name: pathnameName || name,
        kind: 'video',
        path: resolved.href,
        parentPath: targetUrl,
        extension: ext,
        mimeType: getMimeType(pathnameName, 'video/mp4'),
        streamUrl:
          ext === '.m3u8'
            ? resolved.href
            : `/api/url/stream?url=${encodeURIComponent(resolved.href)}`,
      });
    } else if (isSubtitleFile(pathnameName)) {
      const ext = getExtension(pathnameName);
      subtitleEntries.push({
        id: `url:${resolved.href}`,
        sourceId,
        sourceKind: 'url',
        name: pathnameName,
        kind: 'subtitle',
        path: resolved.href,
        parentPath: targetUrl,
        extension: ext,
        mimeType: 'text/vtt',
        streamUrl: `/api/url/subtitle?url=${encodeURIComponent(resolved.href)}`,
      });
    } else if (pathnameName) {
      const ext = getExtension(pathnameName);
      videos.push({
        id: `url:${resolved.href}`,
        sourceId,
        sourceKind: 'url',
        name: pathnameName || name,
        kind: 'other',
        path: resolved.href,
        parentPath: targetUrl,
        extension: ext,
        mimeType: getMimeType(pathnameName),
        streamUrl: `/api/url/stream?url=${encodeURIComponent(resolved.href)}`,
      });
    }
  }

  const folderSubtitles: SubtitleTrackInfo[] = subtitleEntries.map((sub) => {
    const ext = (sub.extension ?? '.srt').replace('.', '') as 'vtt' | 'srt' | 'ass';
    return {
      id: sub.id,
      label: sub.name,
      language: 'en',
      url: sub.streamUrl!,
      format: ext === 'vtt' || ext === 'ass' ? ext : 'srt',
    };
  });

  for (const v of videos) {
    if (v.kind !== 'video') continue;
    const base = getBaseName(v.name).toLowerCase();
    const matched = folderSubtitles.filter((s) =>
      getBaseName(s.label).toLowerCase().startsWith(base),
    );
    v.subtitles = matched.length > 0 ? matched : folderSubtitles;
  }

  videos.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'video' ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  });

  return {
    entries: [...folders, ...videos],
    subtitles: folderSubtitles,
  };
}

export async function proxyRemoteStream(req: Request, res: Response, targetUrl: string): Promise<void> {
  const headers: Record<string, string> = { 'User-Agent': 'MarvelsPlayer/1.0' };
  if (req.headers.range) headers.Range = req.headers.range;

  const upstream = await fetch(targetUrl, { headers, redirect: 'follow' });
  if (!upstream.ok && upstream.status !== 206) {
    res.status(upstream.status).json({ error: `Remote stream failed (${upstream.status})` });
    return;
  }

  const outHeaders: Record<string, string> = {
    'Content-Type': upstream.headers.get('content-type') || getMimeType(targetUrl, 'video/mp4'),
    'Accept-Ranges': upstream.headers.get('accept-ranges') || 'bytes',
  };
  const cl = upstream.headers.get('content-length');
  if (cl) outHeaders['Content-Length'] = cl;
  const cr = upstream.headers.get('content-range');
  if (cr) outHeaders['Content-Range'] = cr;

  res.writeHead(upstream.status, outHeaders);
  if (!upstream.body) {
    res.end();
    return;
  }
  const nodeStream = Readable.fromWeb(upstream.body as unknown as import('node:stream/web').ReadableStream);
  req.on('close', () => nodeStream.destroy());
  nodeStream.pipe(res);
}

export async function proxyRemoteSubtitle(res: Response, targetUrl: string): Promise<void> {
  const upstream = await fetch(targetUrl);
  if (!upstream.ok) {
    res.status(upstream.status).send('Subtitle fetch failed');
    return;
  }
  const raw = await upstream.text();
  const ext = getExtension(targetUrl) || '.srt';
  res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
  res.send(convertToWebVtt(raw, ext));
}
