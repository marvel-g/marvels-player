export function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function formatBytes(bytes?: number): string {
  if (bytes == null || !Number.isFinite(bytes)) return '—';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let idx = -1;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val.toFixed(val >= 100 ? 0 : val >= 10 ? 1 : 2)} ${units[idx]}`;
}

export function formatDate(ms?: number): string {
  if (!ms) return '—';
  return new Date(ms).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

export const VIDEO_EXTS = new Set([
  '.mp4',
  '.mkv',
  '.webm',
  '.mov',
  '.avi',
  '.m4v',
  '.flv',
  '.wmv',
  '.ts',
  '.mts',
  '.m2ts',
  '.m3u8',
  '.mpd',
  '.ogv',
  '.ogm',
  '.3gp',
  '.3g2',
  '.mpg',
  '.mpeg',
  '.vob',
  '.divx',
  '.xvid',
  '.rmvb',
  '.rm',
  '.asf',
  '.f4v',
  '.mp3',
  '.m4a',
  '.aac',
  '.flac',
  '.wav',
  '.ogg',
  '.opus',
  '.wma',
]);

export const SUBTITLE_EXTS = new Set(['.vtt', '.srt', '.ass', '.ssa']);

export function getFileExt(name: string): string {
  const idx = name.lastIndexOf('.');
  return idx >= 0 ? name.slice(idx).toLowerCase() : '';
}

export function getFileBase(name: string): string {
  const idx = name.lastIndexOf('.');
  return idx > 0 ? name.slice(0, idx) : name;
}

export function isVideoFilename(name: string): boolean {
  return VIDEO_EXTS.has(getFileExt(name));
}

export function isSubtitleFilename(name: string): boolean {
  return SUBTITLE_EXTS.has(getFileExt(name));
}

export interface ParsedCue {
  start: number;
  end: number;
  text: string;
}

export function parseSubtitleToCues(rawContent: string, extOrFormat: string): ParsedCue[] {
  const normalized = rawContent.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const fmt = extOrFormat.toLowerCase().replace('.', '');

  if (fmt === 'ass' || fmt === 'ssa') {
    const cues: ParsedCue[] = [];
    let formatOrder: string[] = [];
    for (const line of normalized.split('\n')) {
      const t = line.trim();
      if (t.startsWith('Format:')) {
        formatOrder = t
          .slice(7)
          .split(',')
          .map((s) => s.trim().toLowerCase());
      } else if (t.startsWith('Dialogue:')) {
        const payload = t.slice(9).trimStart();
        const cols = formatOrder.length > 0 ? formatOrder.length : 10;
        const parts: string[] = [];
        let rest = payload;
        for (let c = 0; c < cols - 1; c++) {
          const commaIdx = rest.indexOf(',');
          if (commaIdx === -1) break;
          parts.push(rest.slice(0, commaIdx).trim());
          rest = rest.slice(commaIdx + 1);
        }
        parts.push(rest);
        const startIdx = formatOrder.indexOf('start') !== -1 ? formatOrder.indexOf('start') : 1;
        const endIdx = formatOrder.indexOf('end') !== -1 ? formatOrder.indexOf('end') : 2;
        const textIdx = formatOrder.indexOf('text') !== -1 ? formatOrder.indexOf('text') : parts.length - 1;
        const start = parseTimestamp(parts[startIdx] || '');
        const end = parseTimestamp(parts[endIdx] || '');
        const text = (parts[textIdx] || '')
          .replace(/\{[^}]*\}/g, '')
          .replace(/\\N/g, '\n')
          .replace(/\\n/g, '\n')
          .replace(/\\h/g, ' ')
          .trim();
        if (start >= 0 && end > start && text) cues.push({ start, end, text });
      }
    }
    return cues;
  }

  // SRT or VTT parser
  const blocks = normalized.split(/\n{2,}/);
  const cues: ParsedCue[] = [];
  for (const block of blocks) {
    const lines = block
      .split('\n')
      .map((l) => l.trimEnd())
      .filter((l) => l.length > 0);
    if (lines.length === 0) continue;
    if (lines[0].startsWith('WEBVTT') || lines[0].startsWith('NOTE')) continue;

    let timeLineIdx = lines.findIndex((l) => l.includes('-->'));
    if (timeLineIdx === -1) continue;

    const timeLine = lines[timeLineIdx];
    const [rawStart, rawEndPart] = timeLine.split('-->').map((s) => s.trim());
    const rawEnd = (rawEndPart || '').split(/\s+/)[0];
    const start = parseTimestamp(rawStart);
    const end = parseTimestamp(rawEnd);
    const text = lines
      .slice(timeLineIdx + 1)
      .join('\n')
      .replace(/<[^>]+>/g, '')
      .trim();

    if (start >= 0 && end > start && text) {
      cues.push({ start, end, text });
    }
  }
  return cues;
}

function parseTimestamp(ts: string): number {
  const clean = ts.trim().replace(',', '.');
  const parts = clean.split(':');
  if (parts.length === 3) {
    const h = Number(parts[0]);
    const m = Number(parts[1]);
    const s = Number(parts[2]);
    if (Number.isFinite(h) && Number.isFinite(m) && Number.isFinite(s)) {
      return h * 3600 + m * 60 + s;
    }
  } else if (parts.length === 2) {
    const m = Number(parts[0]);
    const s = Number(parts[1]);
    if (Number.isFinite(m) && Number.isFinite(s)) {
      return m * 60 + s;
    }
  }
  return -1;
}
