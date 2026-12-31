import path from 'node:path';

export const VIDEO_EXTENSIONS = new Set([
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

export const SUBTITLE_EXTENSIONS = new Set(['.vtt', '.srt', '.ass', '.ssa']);

export const MIME_MAP: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.mov': 'video/quicktime',
  '.avi': 'video/x-msvideo',
  '.flv': 'video/x-flv',
  '.wmv': 'video/x-ms-wmv',
  '.ts': 'video/mp2t',
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.ogv': 'video/ogg',
  '.3gp': 'video/3gpp',
  '.mpg': 'video/mpeg',
  '.mpeg': 'video/mpeg',
  '.vtt': 'text/vtt',
  '.srt': 'application/x-subrip',
  '.ass': 'text/plain',
  '.ssa': 'text/plain',
};

export function getExtension(filename: string): string {
  const clean = filename.split('?')[0].split('#')[0];
  return path.extname(clean).toLowerCase();
}

export function isVideoFile(filename: string, mimeType?: string): boolean {
  if (mimeType && (mimeType.startsWith('video/') || mimeType.startsWith('audio/'))) return true;
  if (mimeType === 'application/vnd.apple.mpegurl' || mimeType === 'application/x-mpegurl') return true;
  return VIDEO_EXTENSIONS.has(getExtension(filename));
}

export function isSubtitleFile(filename: string, mimeType?: string): boolean {
  if (mimeType === 'text/vtt' || mimeType === 'application/x-subrip') return true;
  return SUBTITLE_EXTENSIONS.has(getExtension(filename));
}

export function getMimeType(filename: string, fallback = 'application/octet-stream'): string {
  const ext = getExtension(filename);
  return MIME_MAP[ext] ?? fallback;
}

export function getBaseName(filename: string): string {
  const ext = getExtension(filename);
  return ext ? filename.slice(0, -ext.length) : filename;
}

/**
 * Converts SRT or ASS/SSA subtitle text into WebVTT format for HTML5 <track>.
 */
export function convertToWebVtt(rawContent: string, extOrFormat: string): string {
  const normalized = rawContent.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const fmt = extOrFormat.toLowerCase().replace('.', '');

  if (fmt === 'vtt' || normalized.trimStart().startsWith('WEBVTT')) {
    return normalized.trimStart().startsWith('WEBVTT')
      ? normalized
      : `WEBVTT\n\n${normalized}`;
  }

  if (fmt === 'srt') {
    const lines = normalized.split('\n');
    const out: string[] = ['WEBVTT', ''];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      // Convert 00:01:23,456 --> 00:01:25,789 to 00:01:23.456 --> 00:01:25.789
      if (/^\d{1,2}:\d{2}:\d{2},\d{3}\s+-->\s+\d{1,2}:\d{2}:\d{2},\d{3}/.test(line)) {
        out.push(line.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2'));
      } else if (/^\d+$/.test(line.trim()) && i + 1 < lines.length && lines[i + 1].includes('-->')) {
        // Skip numeric cue index
        continue;
      } else {
        out.push(line);
      }
    }
    return out.join('\n');
  }

  if (fmt === 'ass' || fmt === 'ssa') {
    const out: string[] = ['WEBVTT', ''];
    const lines = normalized.split('\n');
    let formatOrder: string[] = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith('Format:')) {
        formatOrder = trimmed
          .slice(7)
          .split(',')
          .map((s) => s.trim().toLowerCase());
      } else if (trimmed.startsWith('Dialogue:')) {
        const payload = trimmed.slice(9).trimStart();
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

        const start = assTimeToVtt(parts[startIdx] ?? '');
        const end = assTimeToVtt(parts[endIdx] ?? '');
        const text = (parts[textIdx] ?? '')
          .replace(/\{[^}]*\}/g, '') // strip ASS override tags
          .replace(/\\N/g, '\n')
          .replace(/\\n/g, '\n')
          .replace(/\\h/g, ' ')
          .trim();

        if (start && end && text) {
          out.push(`${start} --> ${end}`);
          out.push(text);
          out.push('');
        }
      }
    }
    return out.join('\n');
  }

  return `WEBVTT\n\n${normalized}`;
}

function assTimeToVtt(t: string): string {
  // H:MM:SS.cc -> HH:MM:SS.cc0
  const m = t.match(/^(\d+):(\d{2}):(\d{2})\.(\d{2})$/);
  if (!m) return '';
  const hh = m[1].padStart(2, '0');
  const mm = m[2];
  const ss = m[3];
  const ms = `${m[4]}0`;
  return `${hh}:${mm}:${ss}.${ms}`;
}

export interface ParsedDriveTarget {
  id: string;
  kind: 'folder' | 'file';
}

export function parseGoogleDriveInput(input: string): ParsedDriveTarget | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  // Folder URL patterns:
  // https://drive.google.com/drive/folders/1AbCdEf...
  // https://drive.google.com/drive/u/0/folders/1AbCdEf...
  // https://drive.google.com/folderview?id=1AbCdEf...
  const folderMatch =
    trimmed.match(/drive\.google\.com\/(?:drive\/(?:u\/\d+\/|mobile\/)?folders|folderview\?id=)([a-zA-Z0-9_-]{10,})/) ||
    trimmed.match(/\/folders\/([a-zA-Z0-9_-]{10,})/);
  if (folderMatch) {
    return { id: folderMatch[1], kind: 'folder' };
  }

  // File URL patterns:
  // https://drive.google.com/file/d/1AbCdEf.../view
  // https://drive.google.com/open?id=1AbCdEf...
  // https://drive.google.com/uc?id=1AbCdEf...
  const fileMatch =
    trimmed.match(/\/file\/d\/([a-zA-Z0-9_-]{10,})/) ||
    trimmed.match(/[?&]id=([a-zA-Z0-9_-]{10,})/);
  if (fileMatch) {
    // Check if URL explicitly says folderview
    if (trimmed.includes('folderview') || trimmed.includes('/folders/')) {
      return { id: fileMatch[1], kind: 'folder' };
    }
    return { id: fileMatch[1], kind: 'file' };
  }

  // Raw Drive ID
  if (/^[a-zA-Z0-9_-]{15,64}$/.test(trimmed)) {
    return { id: trimmed, kind: 'folder' };
  }

  return null;
}

export function decodeHtmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&#(\d+);/g, (_, num) => String.fromCharCode(Number(num)));
}
