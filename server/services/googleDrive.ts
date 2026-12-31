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

export interface DriveAuthOptions {
  apiKey?: string;
  oauthToken?: string;
}

interface DriveApiFile {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  modifiedTime?: string;
  thumbnailLink?: string;
}

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

interface ResolvedDownloadTarget {
  url: string;
  cookieHeader?: string;
  expiresAt: number;
}

const downloadUrlCache = new Map<string, ResolvedDownloadTarget>();

function buildAuthHeaders(auth: DriveAuthOptions): Record<string, string> {
  const headers: Record<string, string> = {};
  if (auth.oauthToken) {
    headers.Authorization = `Bearer ${auth.oauthToken}`;
  }
  return headers;
}

export async function getDriveFolderMeta(
  folderId: string,
  auth: DriveAuthOptions,
): Promise<{ id: string; name: string; isFolder: boolean }> {
  if (auth.oauthToken || auth.apiKey) {
    const url = new URL(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(folderId)}`);
    url.searchParams.set('fields', 'id,name,mimeType');
    url.searchParams.set('supportsAllDrives', 'true');
    if (auth.apiKey && !auth.oauthToken) url.searchParams.set('key', auth.apiKey);

    const resp = await fetch(url, { headers: buildAuthHeaders(auth) });
    if (resp.ok) {
      const data = (await resp.json()) as DriveApiFile;
      return {
        id: data.id,
        name: data.name,
        isFolder: data.mimeType === 'application/vnd.google-apps.folder',
      };
    }
    if (resp.status !== 401 && resp.status !== 403) {
      const errText = await resp.text().catch(() => '');
      throw new Error(`Google Drive API error (${resp.status}): ${errText || resp.statusText}`);
    }
  }

  // Public fallback: fetch folder page title
  try {
    const resp = await fetch(`https://drive.google.com/drive/folders/${encodeURIComponent(folderId)}`, {
      headers: { 'User-Agent': BROWSER_UA, 'Accept-Language': 'en-US,en;q=0.9' },
    });
    if (resp.ok) {
      const html = await resp.text();
      const titleMatch = html.match(/<title>([^<]+)<\/title>/i);
      if (titleMatch) {
        const cleanTitle = decodeHtmlEntities(titleMatch[1])
          .replace(/\s*-\s*Google Drive\s*$/i, '')
          .trim();
        if (cleanTitle && cleanTitle !== 'Google Drive') {
          return { id: folderId, name: cleanTitle, isFolder: true };
        }
      }
    }
  } catch {
    // ignore and use fallback title
  }

  return { id: folderId, name: `Google Drive (${folderId.slice(0, 8)}...)`, isFolder: true };
}

export async function getDriveSingleFileEntry(
  sourceId: string,
  fileId: string,
  auth: DriveAuthOptions,
): Promise<MediaEntry> {
  if (auth.oauthToken || auth.apiKey) {
    const url = new URL(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`);
    url.searchParams.set('fields', 'id,name,mimeType,size,modifiedTime,thumbnailLink');
    url.searchParams.set('supportsAllDrives', 'true');
    if (auth.apiKey && !auth.oauthToken) url.searchParams.set('key', auth.apiKey);

    const resp = await fetch(url, { headers: buildAuthHeaders(auth) });
    if (resp.ok) {
      const f = (await resp.json()) as DriveApiFile;
      return mapDriveApiFileToEntry(sourceId, fileId, f);
    }
    if (resp.status !== 401 && resp.status !== 403) {
      throw new Error(`Could not load Drive file (${resp.status}). Check link permissions or API credentials.`);
    }
  }

  // Public file metadata fallback
  let name = `Drive Video (${fileId.slice(0, 8)}).mp4`;
  try {
    const resp = await fetch(`https://drive.google.com/file/d/${encodeURIComponent(fileId)}/view`, {
      headers: { 'User-Agent': BROWSER_UA, 'Accept-Language': 'en-US,en;q=0.9' },
    });
    if (resp.ok) {
      const html = await resp.text();
      const ogTitle =
        html.match(/<meta\s+property="og:title"\s+content="([^"]+)"/i) ||
        html.match(/<title>([^<]+)<\/title>/i);
      if (ogTitle?.[1]) {
        const parsed = decodeHtmlEntities(ogTitle[1])
          .replace(/\s*-\s*Google Drive\s*$/i, '')
          .trim();
        if (parsed && parsed !== 'Google Drive') name = parsed;
      }
    }
  } catch {
    // fallback name
  }

  return {
    id: `gdrive:${fileId}`,
    sourceId,
    sourceKind: 'gdrive',
    name,
    kind: 'video',
    path: fileId,
    parentPath: fileId,
    extension: getExtension(name) || '.mp4',
    mimeType: getMimeType(name, 'video/mp4'),
    streamUrl: `/api/gdrive/stream/${encodeURIComponent(fileId)}?name=${encodeURIComponent(name)}`,
  };
}

export async function listDriveFolder(
  sourceId: string,
  folderId: string,
  auth: DriveAuthOptions,
): Promise<{
  entries: MediaEntry[];
  subtitles: SubtitleTrackInfo[];
  folderName?: string;
}> {
  if (auth.oauthToken || auth.apiKey) {
    try {
      return await listDriveFolderViaApi(sourceId, folderId, auth);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (/Google Drive API error \((401|403)\)/.test(msg)) {
        return listDriveFolderPublic(sourceId, folderId);
      }
      throw err;
    }
  }
  return listDriveFolderPublic(sourceId, folderId);
}

async function listDriveFolderViaApi(
  sourceId: string,
  folderId: string,
  auth: DriveAuthOptions,
): Promise<{ entries: MediaEntry[]; subtitles: SubtitleTrackInfo[]; folderName?: string }> {
  const allFiles: DriveApiFile[] = [];
  let pageToken: string | undefined;

  do {
    const url = new URL('https://www.googleapis.com/drive/v3/files');
    url.searchParams.set('q', `'${folderId}' in parents and trashed = false`);
    url.searchParams.set('pageSize', '1000');
    url.searchParams.set(
      'fields',
      'nextPageToken,files(id,name,mimeType,size,modifiedTime,thumbnailLink)',
    );
    url.searchParams.set('orderBy', 'folder,name_natural');
    url.searchParams.set('supportsAllDrives', 'true');
    url.searchParams.set('includeItemsFromAllDrives', 'true');
    if (pageToken) url.searchParams.set('pageToken', pageToken);
    if (auth.apiKey && !auth.oauthToken) url.searchParams.set('key', auth.apiKey);

    const resp = await fetch(url, { headers: buildAuthHeaders(auth) });
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      throw new Error(`Google Drive API error (${resp.status}): ${errText || resp.statusText}`);
    }
    const data = (await resp.json()) as { nextPageToken?: string; files?: DriveApiFile[] };
    if (data.files) allFiles.push(...data.files);
    pageToken = data.nextPageToken;
  } while (pageToken);

  return organizeDriveEntries(
    sourceId,
    folderId,
    allFiles.map((f) => mapDriveApiFileToEntry(sourceId, folderId, f)),
  );
}

function mapDriveApiFileToEntry(sourceId: string, parentId: string, f: DriveApiFile): MediaEntry {
  const isFolder = f.mimeType === 'application/vnd.google-apps.folder';
  const ext = getExtension(f.name);
  const isVid = !isFolder && isVideoFile(f.name, f.mimeType);
  const isSub = !isFolder && isSubtitleFile(f.name, f.mimeType);

  return {
    id: `gdrive:${f.id}`,
    sourceId,
    sourceKind: 'gdrive',
    name: f.name,
    kind: isFolder ? 'folder' : isVid ? 'video' : isSub ? 'subtitle' : 'other',
    path: f.id,
    parentPath: parentId,
    size: f.size ? Number(f.size) : undefined,
    modifiedAt: f.modifiedTime ? Date.parse(f.modifiedTime) : undefined,
    mimeType: f.mimeType,
    extension: ext,
    thumbnailUrl: f.thumbnailLink,
    streamUrl: isFolder
      ? undefined
      : isSub
        ? `/api/gdrive/subtitle/${encodeURIComponent(f.id)}?name=${encodeURIComponent(f.name)}`
        : `/api/gdrive/stream/${encodeURIComponent(f.id)}?name=${encodeURIComponent(f.name)}`,
  };
}

async function listDriveFolderPublic(
  sourceId: string,
  rawFolderTarget: string,
): Promise<{ entries: MediaEntry[]; subtitles: SubtitleTrackInfo[]; folderName?: string }> {
  const [folderId, resourceKey = ''] = rawFolderTarget.split('|');
  const parsedEntries: MediaEntry[] = [];
  const seenIds = new Set<string>();

  // Strategy 1: Parse drive.google.com/drive/folders/<ID> (_DRIVE_ivd JSON has exact mimeType + sizes)
  try {
    const folderUrl = `https://drive.google.com/drive/folders/${encodeURIComponent(folderId)}${
      resourceKey ? `?resourcekey=${encodeURIComponent(resourceKey)}` : ''
    }`;
    const fResp = await fetch(folderUrl, {
      headers: {
        'User-Agent': BROWSER_UA,
        'Accept-Language': 'en-US,en;q=0.9',
      },
    });
    if (fResp.ok && !fResp.url.includes('accounts.google.com')) {
      const fHtml = await fResp.text();
      const hasData = fHtml.includes('_DRIVE_ivd') || fHtml.includes('flip-entry');
      if (
        hasData ||
        (!fHtml.includes('You need access') &&
          !fHtml.includes('Request access') &&
          !fHtml.includes('Sign in - Google Accounts'))
      ) {
        const ivdMatch = fHtml.match(/window\['_DRIVE_ivd'\]\s*=\s*'([\s\S]*?)';/);
        if (ivdMatch?.[1]) {
          const decoded = unescapeJsSingleQuoted(ivdMatch[1]);
          const json = JSON.parse(decoded) as unknown[];
          const items = Array.isArray(json?.[0]) ? (json[0] as unknown[][]) : [];
          for (const item of items) {
            if (!Array.isArray(item) || item.length < 4) continue;
            const itemId = typeof item[0] === 'string' ? item[0] : '';
            const name = typeof item[2] === 'string' ? item[2] : '';
            const mimeType = typeof item[3] === 'string' ? item[3] : '';
            const rawSize = item[13];
            const sizeNum = typeof rawSize === 'number' ? rawSize : typeof rawSize === 'string' && /^\d+$/.test(rawSize) ? Number(rawSize) : undefined;
            if (!itemId || !name || itemId === folderId || seenIds.has(itemId)) continue;
            seenIds.add(itemId);
            const isFolder = mimeType === 'application/vnd.google-apps.folder';
            const isVid = !isFolder && isVideoFile(name, mimeType);
            const isSub = !isFolder && isSubtitleFile(name, mimeType);
            parsedEntries.push({
              id: `gdrive:${itemId}`,
              sourceId,
              sourceKind: 'gdrive',
              name,
              kind: isFolder ? 'folder' : isVid ? 'video' : isSub ? 'subtitle' : 'other',
              path: itemId,
              parentPath: folderId,
              size: sizeNum,
              extension: getExtension(name),
              mimeType: mimeType || (isFolder ? 'application/vnd.google-apps.folder' : getMimeType(name)),
              streamUrl: isFolder
                ? undefined
                : isSub
                  ? `/api/gdrive/subtitle/${encodeURIComponent(itemId)}?name=${encodeURIComponent(name)}`
                  : `/api/gdrive/stream/${encodeURIComponent(itemId)}?name=${encodeURIComponent(name)}`,
            });
          }
        }
      }
    }
  } catch {
    // Fall through to embeddedfolderview
  }

  // Strategy 2: Parse embeddedfolderview (loads ALL items, bypassing Drive's 50-item _DRIVE_ivd SSR cap)
  if (parsedEntries.length === 0 || seenIds.size >= 40) {
    const embeddedUrl = `https://drive.google.com/embeddedfolderview?id=${encodeURIComponent(folderId)}${
      resourceKey ? `&resourcekey=${encodeURIComponent(resourceKey)}` : ''
    }#list`;
    const resp = await fetch(embeddedUrl, {
      headers: {
        'User-Agent': BROWSER_UA,
        'Accept-Language': 'en-US,en;q=0.9',
      },
    });

    if (!resp.ok) {
      if (parsedEntries.length > 0) {
        return organizeDriveEntries(sourceId, folderId, parsedEntries);
      }
      if (resp.status === 401 || resp.status === 403 || resp.status === 404) {
        throw new Error(
          `Cannot access Google Drive folder (${resp.status}). Make sure the link is shared as "Anyone with the link", or add a Google Drive API Key / OAuth token in Settings.`,
        );
      }
      throw new Error(`Failed to fetch Google Drive folder (HTTP ${resp.status}).`);
    }

    const html = await resp.text();
    const hasData = html.includes('flip-entry') || html.includes('_DRIVE_ivd');
    if (
      !hasData &&
      parsedEntries.length === 0 &&
      (html.includes('accounts.google.com/ServiceLogin') ||
        html.includes('You need access') ||
        html.includes('Request access'))
    ) {
      throw new Error(
        'This Google Drive folder is private ("You need access"). Set sharing to "Anyone with the link" or configure Google Drive API credentials in Settings.',
      );
    }

    const entryMarker = /id=["']entry-([a-zA-Z0-9_-]{10,})["']/gi;
    const markers: Array<{ id: string; start: number }> = [];
    let mm: RegExpExecArray | null;
    while ((mm = entryMarker.exec(html)) !== null) {
      markers.push({ id: mm[1], start: mm.index });
    }

    for (let i = 0; i < markers.length; i++) {
      const { id: itemId, start } = markers[i];
      if (seenIds.has(itemId)) continue;
      const end = i + 1 < markers.length ? markers[i + 1].start : html.length;
      const block = html.slice(start, Math.min(end, start + 4000));

      const titleMatch = block.match(/flip-entry-title["'][^>]*>([\s\S]*?)<\/div>/i);
      const name = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, '').trim()) : itemId;
      const hrefMatch = block.match(/<a[^>]*href=["']([^"']+)["']/i);
      const href = hrefMatch ? hrefMatch[1] : '';
      const iconMimeMatch = block.match(/drive-thirdparty\.googleusercontent\.com\/\d+\/type\/([^"'\s>]+)/i);
      const iconMime = iconMimeMatch ? decodeHtmlEntities(iconMimeMatch[1]) : '';
      const thumbMatch = block.match(/flip-entry-thumb["'][^>]*>[\s\S]*?<img[^>]*src=["']([^"']+)["']/i);
      const thumb = thumbMatch ? decodeHtmlEntities(thumbMatch[1]) : '';

      const isFolder =
        href.includes('/folders/') ||
        href.includes('folderview') ||
        block.includes('icon_folder') ||
        block.includes('folder_shared') ||
        block.includes('aria-label="Folder"');
      const isVideoHint =
        !isFolder &&
        (iconMime.startsWith('video/') ||
          block.includes('alt="Video"') ||
          block.includes('icon_10_video') ||
          block.includes('icon_11_video') ||
          block.includes('video_x16'));

      const isVid = !isFolder && (isVideoFile(name, iconMime) || isVideoHint);
      const isSub = !isFolder && isSubtitleFile(name);
      seenIds.add(itemId);

      parsedEntries.push({
        id: `gdrive:${itemId}`,
        sourceId,
        sourceKind: 'gdrive',
        name,
        kind: isFolder ? 'folder' : isVid ? 'video' : isSub ? 'subtitle' : 'other',
        path: itemId,
        parentPath: folderId,
        extension: getExtension(name),
        mimeType: isFolder
          ? 'application/vnd.google-apps.folder'
          : iconMime || getMimeType(name, isVideoHint ? 'video/mp4' : 'application/octet-stream'),
        thumbnailUrl: thumb || undefined,
        streamUrl: isFolder
          ? undefined
          : isSub
            ? `/api/gdrive/subtitle/${encodeURIComponent(itemId)}?name=${encodeURIComponent(name)}`
            : `/api/gdrive/stream/${encodeURIComponent(itemId)}?name=${encodeURIComponent(name)}`,
      });
    }

    // Fallback link parser if Google changed embeddedfolderview markup
    if (parsedEntries.length === 0) {
      const linkRegex = /<a[^>]*href=["']((?:https?:\/\/drive\.google\.com)?\/(?:drive\/(?:u\/\d+\/)?folders\/|file\/d\/|open\?id=)([a-zA-Z0-9_-]{10,})[^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi;
      let match: RegExpExecArray | null;
      while ((match = linkRegex.exec(html)) !== null) {
        const href = match[1];
        const itemId = match[2];
        if (itemId === folderId || seenIds.has(itemId)) continue;
        seenIds.add(itemId);
        const rawText = decodeHtmlEntities(match[3].replace(/<[^>]+>/g, '').trim());
        const name = rawText || itemId;
        const isFolder = href.includes('/folders/') || href.includes('folderview');
        const isVid = !isFolder && isVideoFile(name);
        const isSub = !isFolder && isSubtitleFile(name);

        parsedEntries.push({
          id: `gdrive:${itemId}`,
          sourceId,
          sourceKind: 'gdrive',
          name,
          kind: isFolder ? 'folder' : isVid ? 'video' : isSub ? 'subtitle' : 'other',
          path: itemId,
          parentPath: folderId,
          extension: getExtension(name),
          mimeType: isFolder ? 'application/vnd.google-apps.folder' : getMimeType(name),
          streamUrl: isFolder
            ? undefined
            : isSub
              ? `/api/gdrive/subtitle/${encodeURIComponent(itemId)}?name=${encodeURIComponent(name)}`
              : `/api/gdrive/stream/${encodeURIComponent(itemId)}?name=${encodeURIComponent(name)}`,
        });
      }
    }
  }

  return organizeDriveEntries(sourceId, folderId, parsedEntries);
}

function unescapeJsSingleQuoted(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '\\' && i + 1 < raw.length) {
      const nxt = raw[i + 1];
      if (nxt === 'x' && i + 3 < raw.length) {
        const hex = raw.slice(i + 2, i + 4);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16));
          i += 3;
          continue;
        }
      } else if (nxt === "'") {
        out += "'";
        i++;
        continue;
      } else if (nxt === '\\') {
        out += '\\\\';
        i++;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function organizeDriveEntries(
  _sourceId: string,
  _folderId: string,
  rawEntries: MediaEntry[],
): { entries: MediaEntry[]; subtitles: SubtitleTrackInfo[] } {
  const folders = rawEntries.filter((e) => e.kind === 'folder');
  const videos = rawEntries.filter((e) => e.kind === 'video');
  const others = rawEntries.filter((e) => e.kind === 'other');
  const subtitleEntries = rawEntries.filter((e) => e.kind === 'subtitle');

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

  for (const video of videos) {
    const base = getBaseName(video.name).toLowerCase();
    const matched = folderSubtitles.filter((s) =>
      getBaseName(s.label).toLowerCase().startsWith(base),
    );
    video.subtitles = matched.length > 0 ? matched : folderSubtitles;
  }

  const naturalSort = (a: MediaEntry, b: MediaEntry) =>
    a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  folders.sort(naturalSort);
  videos.sort(naturalSort);
  others.sort(naturalSort);

  return {
    entries: [...folders, ...videos, ...others],
    subtitles: folderSubtitles,
  };
}

const DOWNLOAD_CACHE_TTL_MS = 25 * 60 * 1000;

class DriveQuotaError extends Error {
  readonly statusCode = 429;
  readonly code = 'GDRIVE_QUOTA_EXCEEDED';
  readonly previewUrl: string;

  constructor(message: string, fileId: string) {
    super(message);
    this.name = 'DriveQuotaError';
    this.previewUrl = `https://drive.google.com/file/d/${encodeURIComponent(fileId)}/preview`;
  }
}

function normalizeDriveRange(rangeHeader?: string): string | undefined {
  return rangeHeader || undefined;
}

async function fetchFollowRedirectsWithCookies(
  urlStr: string,
  baseHeaders: Record<string, string>,
  initialCookies?: string,
): Promise<{ response: globalThis.Response; cookieHeader: string; finalUrl: string }> {
  const initialHost = new URL(urlStr).host;
  const jar = new Map<string, string>();
  if (initialCookies) {
    for (const part of initialCookies.split(';')) {
      const idx = part.indexOf('=');
      if (idx > 0) jar.set(part.slice(0, idx).trim(), part.slice(idx + 1).trim());
    }
  }

  let current = urlStr;
  for (let hop = 0; hop < 8; hop++) {
    const parsed = new URL(current);
    const headers: Record<string, string> = { ...baseHeaders };
    if (parsed.host.toLowerCase() !== initialHost.toLowerCase()) {
      delete headers.Authorization;
    }
    if (jar.size > 0) {
      headers.Cookie = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    }

    const resp = await fetch(current, { headers, redirect: 'manual' });
    for (const sc of resp.headers.getSetCookie?.() ?? []) {
      const kv = sc.split(';')[0] ?? '';
      const eq = kv.indexOf('=');
      if (eq > 0) jar.set(kv.slice(0, eq).trim(), kv.slice(eq + 1).trim());
    }

    if (resp.status === 301 || resp.status === 302 || resp.status === 303 || resp.status === 307 || resp.status === 308) {
      const loc = resp.headers.get('location');
      await resp.body?.cancel().catch(() => {});
      if (!loc) {
        return {
          response: resp,
          cookieHeader: [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; '),
          finalUrl: current,
        };
      }
      current = new URL(loc, parsed).toString();
      continue;
    }

    return {
      response: resp,
      cookieHeader: [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; '),
      finalUrl: current,
    };
  }

  const finalHeaders: Record<string, string> = { ...baseHeaders };
  if (jar.size > 0) {
    finalHeaders.Cookie = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }
  const resp = await fetch(current, { headers: finalHeaders, redirect: 'follow' });
  return {
    response: resp,
    cookieHeader: [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; '),
    finalUrl: resp.url || current,
  };
}

async function resolvePublicDownloadRequest(
  fileId: string,
  rangeHeader?: string,
): Promise<globalThis.Response> {
  const cached = downloadUrlCache.get(fileId);
  if (cached && cached.expiresAt > Date.now()) {
    const headers: Record<string, string> = { 'User-Agent': BROWSER_UA };
    if (rangeHeader) headers.Range = rangeHeader;
    const { response } = await fetchFollowRedirectsWithCookies(cached.url, headers, cached.cookieHeader);
    const ct = response.headers.get('content-type') || '';
    if (response.ok && !ct.toLowerCase().includes('text/html')) {
      return response;
    }
    await response.body?.cancel().catch(() => {});
    downloadUrlCache.delete(fileId);
  }

  const initialUrl = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(
    fileId,
  )}&export=download&confirm=t`;
  const reqHeaders: Record<string, string> = { 'User-Agent': BROWSER_UA };
  if (rangeHeader) reqHeaders.Range = rangeHeader;

  const first = await fetchFollowRedirectsWithCookies(initialUrl, reqHeaders);
  const firstResp = first.response;
  const firstCt = firstResp.headers.get('content-type') || '';

  if (!firstCt.toLowerCase().includes('text/html')) {
    if (firstResp.ok) {
      downloadUrlCache.set(fileId, {
        url: first.finalUrl || initialUrl,
        cookieHeader: first.cookieHeader || undefined,
        expiresAt: Date.now() + DOWNLOAD_CACHE_TTL_MS,
      });
    }
    return firstResp;
  }

  // Parse Google Drive large-file virus-scan confirmation form
  const html = await firstResp.text();
  const cookieHeader = first.cookieHeader;

  const formActionMatch = html.match(/<form[^>]*id="download-form"[^>]*action="([^"]+)"/i) ||
    html.match(/<form[^>]*action="([^"]*download[^"]*)"/i);

  if (formActionMatch) {
    const actionUrl = new URL(decodeHtmlEntities(formActionMatch[1]), 'https://drive.usercontent.google.com');
    const inputRegex = /<input[^>]*type="hidden"[^>]*name="([^"]+)"[^>]*value="([^"]*)"/gi;
    let inp: RegExpExecArray | null;
    while ((inp = inputRegex.exec(html)) !== null) {
      actionUrl.searchParams.set(inp[1], decodeHtmlEntities(inp[2]));
    }
    if (!actionUrl.searchParams.has('confirm')) {
      actionUrl.searchParams.set('confirm', 't');
    }

    const confirmedHeaders: Record<string, string> = { 'User-Agent': BROWSER_UA };
    if (rangeHeader) confirmedHeaders.Range = rangeHeader;

    downloadUrlCache.set(fileId, {
      url: actionUrl.toString(),
      cookieHeader: cookieHeader || undefined,
      expiresAt: Date.now() + DOWNLOAD_CACHE_TTL_MS,
    });

    const { response } = await fetchFollowRedirectsWithCookies(actionUrl.toString(), confirmedHeaders, cookieHeader);
    return response;
  }

  // Try legacy confirm link fallback
  const confirmTokenMatch = html.match(/confirm=([0-9A-Za-z_-]+)/);
  if (confirmTokenMatch) {
    const fallbackUrl = `https://drive.google.com/uc?export=download&confirm=${confirmTokenMatch[1]}&id=${encodeURIComponent(
      fileId,
    )}`;
    const confirmedHeaders: Record<string, string> = { 'User-Agent': BROWSER_UA };
    if (rangeHeader) confirmedHeaders.Range = rangeHeader;
    const { response } = await fetchFollowRedirectsWithCookies(fallbackUrl, confirmedHeaders, cookieHeader);
    return response;
  }

  const captionMatch = html.match(/<p[^>]*class="uc-error-caption"[^>]*>([\s\S]*?)<\/p>/i);
  if (captionMatch) {
    const caption = decodeHtmlEntities(captionMatch[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
    if (/can't view or download|too many users|quota/i.test(caption)) {
      throw new DriveQuotaError(`Google Drive error: ${caption}`, fileId);
    }
    throw new Error(`Google Drive error: ${caption}`);
  }

  const plainText = decodeHtmlEntities(html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' '));
  if (/too many users have viewed or downloaded|download quota exceeded|can't view or download this file/i.test(plainText)) {
    throw new DriveQuotaError('Google Drive temporary download quota exceeded for this file.', fileId);
  }

  throw new Error(
    'Google Drive returned an HTML page instead of video bytes. Ensure the file is shared publicly or provide a Drive API Key / OAuth token in Settings.',
  );
}

export async function streamDriveVideo(
  req: Request,
  res: Response,
  fileId: string,
  filenameHint: string,
  auth: DriveAuthOptions,
): Promise<void> {
  const rangeHeader = normalizeDriveRange(req.headers.range);
  let upstream: globalThis.Response | null = null;
  let lastErr: unknown = null;

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      if (auth.oauthToken || auth.apiKey) {
        const url = new URL(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`);
        url.searchParams.set('alt', 'media');
        url.searchParams.set('supportsAllDrives', 'true');
        if (auth.apiKey && !auth.oauthToken) url.searchParams.set('key', auth.apiKey);

        const headers = buildAuthHeaders(auth);
        if (rangeHeader) headers.Range = rangeHeader;
        upstream = (await fetchFollowRedirectsWithCookies(url.toString(), headers)).response;
        if (upstream.status === 401 || upstream.status === 403) {
          await upstream.body?.cancel().catch(() => {});
          upstream = await resolvePublicDownloadRequest(fileId, rangeHeader);
        }
      } else {
        upstream = await resolvePublicDownloadRequest(fileId, rangeHeader);
      }

      const ct = upstream.headers.get('content-type') || '';
      const badHtml = ct.toLowerCase().includes('text/html') && upstream.status < 400;
      if ((upstream.status === 401 || upstream.status === 403 || upstream.status >= 500 || badHtml) && attempt === 0) {
        await upstream.body?.cancel().catch(() => {});
        downloadUrlCache.delete(fileId);
        await new Promise((r) => setTimeout(r, 250));
        continue;
      }
      break;
    } catch (err) {
      if (err instanceof DriveQuotaError) {
        throw err;
      }
      lastErr = err;
      downloadUrlCache.delete(fileId);
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 250));
        continue;
      }
      throw err;
    }
  }

  if (!upstream) {
    throw lastErr instanceof Error ? lastErr : new Error('Drive upstream unavailable');
  }

  if (!upstream.ok && upstream.status !== 206) {
    const msg = await upstream.text().catch(() => upstream.statusText);
    res.status(upstream.status).json({ error: `Drive stream failed (${upstream.status}): ${msg.slice(0, 200)}` });
    return;
  }

  const upstreamCt = upstream.headers.get('content-type') || '';
  const contentType =
    !upstreamCt || upstreamCt === 'application/octet-stream' || upstreamCt === 'binary/octet-stream'
      ? getMimeType(filenameHint, 'video/mp4')
      : upstreamCt;

  const outHeaders: Record<string, string> = {
    'Content-Type': contentType,
    'Accept-Ranges': upstream.headers.get('accept-ranges') || 'bytes',
    'Cache-Control': 'no-cache',
  };

  const contentLength = upstream.headers.get('content-length');
  if (contentLength) outHeaders['Content-Length'] = contentLength;
  const contentRange = upstream.headers.get('content-range');
  if (contentRange) outHeaders['Content-Range'] = contentRange;

  res.writeHead(upstream.status, outHeaders);

  if (!upstream.body) {
    res.end();
    return;
  }

  const nodeStream = Readable.fromWeb(upstream.body as unknown as import('node:stream/web').ReadableStream);
  req.on('close', () => nodeStream.destroy());
  nodeStream.on('error', () => {
    if (!res.headersSent) res.status(500).end();
    else res.end();
  });
  nodeStream.pipe(res);
}

export async function serveDriveSubtitle(
  res: Response,
  fileId: string,
  filenameHint: string,
  auth: DriveAuthOptions,
): Promise<void> {
  let upstream: globalThis.Response;

  if (auth.oauthToken || auth.apiKey) {
    const url = new URL(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`);
    url.searchParams.set('alt', 'media');
    url.searchParams.set('supportsAllDrives', 'true');
    if (auth.apiKey && !auth.oauthToken) url.searchParams.set('key', auth.apiKey);
    upstream = await fetch(url, { headers: buildAuthHeaders(auth) });
    if (upstream.status === 401 || upstream.status === 403) {
      await upstream.body?.cancel().catch(() => {});
      upstream = await resolvePublicDownloadRequest(fileId);
    }
  } else {
    upstream = await resolvePublicDownloadRequest(fileId);
  }

  if (!upstream.ok) {
    res.status(upstream.status).send('Could not fetch subtitle from Google Drive');
    return;
  }

  const raw = await upstream.text();
  const ext = getExtension(filenameHint) || '.srt';
  const vtt = convertToWebVtt(raw, ext);
  res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
  res.send(vtt);
}
