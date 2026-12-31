import type { MediaEntry, MediaSource, PlayerConfig, SubtitleTrackInfo } from '../types';
import { OTA_BUILD, type OtaManifest } from '../version';
import { getApiBaseUrl } from './nativeAndroid';

function apiUrl(pathAndQuery: string): string {
  const base = getApiBaseUrl();
  return base ? `${base}${pathAndQuery}` : pathAndQuery;
}

function driveHeaders(cfg?: PlayerConfig): Record<string, string> {
  const h: Record<string, string> = {};
  if (cfg?.gdriveApiKey) h['x-gdrive-api-key'] = cfg.gdriveApiKey;
  if (cfg?.gdriveOAuthToken) h['x-gdrive-oauth-token'] = cfg.gdriveOAuthToken;
  return h;
}

export function decorateStreamUrl(url: string | undefined, cfg: PlayerConfig): string {
  if (!url) return '';
  const base = getApiBaseUrl();
  if (!url.startsWith('/api/')) {
    return url;
  }
  if (!url.startsWith('/api/gdrive/')) {
    return base ? `${base}${url}` : url;
  }
  const origin = base || window.location.origin;
  const u = new URL(url, origin);
  if (cfg.gdriveApiKey) u.searchParams.set('apiKey', cfg.gdriveApiKey);
  if (cfg.gdriveOAuthToken) u.searchParams.set('oauthToken', cfg.gdriveOAuthToken);
  return base ? u.toString() : u.pathname + u.search;
}

export async function fetchServerSources(): Promise<MediaSource[]> {
  const resp = await fetch(apiUrl('/api/sources'));
  if (!resp.ok) throw new Error('Failed to load sources');
  const data = (await resp.json()) as { sources: MediaSource[] };
  return data.sources;
}

export async function addServerSource(
  input: string,
  name: string | undefined,
  kindHint: 'gdrive' | 'local-path' | 'url' | undefined,
  cfg: PlayerConfig,
): Promise<{ source: MediaSource; sources: MediaSource[]; singleEntry?: MediaEntry }> {
  const resp = await fetch(apiUrl('/api/sources'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...driveHeaders(cfg),
    },
    body: JSON.stringify({ input, name, kindHint }),
  });
  const data = await resp.json();
  if (!resp.ok) throw new Error(data.error || 'Could not add source');
  return data;
}

export async function removeServerSource(id: string): Promise<MediaSource[]> {
  const resp = await fetch(apiUrl(`/api/sources/${encodeURIComponent(id)}`), { method: 'DELETE' });
  const data = await resp.json();
  return data.sources || [];
}

export async function fetchSystemRoots(): Promise<
  Array<{ name: string; path: string; kind: 'drive' | 'user-dir' }>
> {
  const resp = await fetch(apiUrl('/api/local/roots'));
  const data = await resp.json();
  return data.roots || [];
}

export async function pickBrowseLocal(dirPath: string): Promise<{
  currentPath: string;
  parentPath: string | null;
  folders: Array<{ name: string; path: string }>;
}> {
  const resp = await fetch(apiUrl(`/api/local/pick-browse?path=${encodeURIComponent(dirPath)}`));
  const data = await resp.json();
  if (!resp.ok) throw new Error(data.error || 'Cannot open folder');
  return data;
}

export async function listSourceDirectory(
  source: MediaSource,
  dirPath: string,
  cfg: PlayerConfig,
): Promise<{ entries: MediaEntry[]; subtitles: SubtitleTrackInfo[] }> {
  if (source.kind === 'local-path') {
    const resp = await fetch(
      apiUrl(`/api/local/list?sourceId=${encodeURIComponent(source.id)}&path=${encodeURIComponent(dirPath)}`),
    );
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error || 'Failed to read local directory');
    return data;
  }

  if (source.kind === 'gdrive') {
    const resp = await fetch(
      apiUrl(
        `/api/gdrive/list?sourceId=${encodeURIComponent(source.id)}&folderId=${encodeURIComponent(
          dirPath,
        )}&single=${source.isSingleFile ? 'true' : 'false'}`,
      ),
      { headers: driveHeaders(cfg) },
    );
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error || 'Failed to list Google Drive folder');
    return data;
  }

  if (source.kind === 'url') {
    const resp = await fetch(
      apiUrl(`/api/url/list?sourceId=${encodeURIComponent(source.id)}&url=${encodeURIComponent(dirPath)}`),
    );
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error || 'Failed to read remote directory');
    return data;
  }

  throw new Error('Unsupported source type for server listing');
}

export async function searchLocalSource(
  source: MediaSource,
  query: string,
): Promise<MediaEntry[]> {
  const resp = await fetch(
    apiUrl(
      `/api/local/search?sourceId=${encodeURIComponent(source.id)}&path=${encodeURIComponent(
        source.target,
      )}&q=${encodeURIComponent(query)}`,
    ),
  );
  const data = await resp.json();
  if (!resp.ok) throw new Error(data.error || 'Search failed');
  return data.entries || [];
}

export interface WebSubtitleSearchResponse {
  parsedTitle: string;
  matchedTitle?: string;
  matchedYear?: number;
  imdbId?: string;
  subtitles: SubtitleTrackInfo[];
}

export async function searchWebSubtitles(query: string): Promise<WebSubtitleSearchResponse> {
  const resp = await fetch(apiUrl(`/api/subtitles/search?q=${encodeURIComponent(query)}`));
  const data = await resp.json();
  if (!resp.ok) throw new Error(data.error || 'Subtitle search failed');
  return data;
}

export async function checkForOtaUpdate(): Promise<{
  updateAvailable: boolean;
  manifest: OtaManifest | null;
}> {
  const resp = await fetch(apiUrl('/api/ota/check'), { cache: 'no-store' });
  if (!resp.ok) return { updateAvailable: false, manifest: null };
  const data = (await resp.json()) as { manifest?: OtaManifest | null };
  const m = data.manifest ?? null;
  if (!m || typeof m.buildNumber !== 'number') {
    return { updateAvailable: false, manifest: null };
  }
  return {
    updateAvailable: m.buildNumber > OTA_BUILD,
    manifest: m,
  };
}
