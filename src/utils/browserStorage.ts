import type {
  AudioSettings,
  BookmarkItem,
  EqPreset,
  MediaEntry,
  MediaSource,
  PlayerConfig,
  SubtitleStyle,
  SubtitleTrackInfo,
  WatchProgress,
} from '../types';
import { getFileBase, getFileExt, isSubtitleFilename, isVideoFilename } from './format';

const DB_NAME = 'prismdrive-handles';
const STORE_NAME = 'dir-handles';

function openHandleDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export interface StoredBrowserFolder {
  id: string;
  name: string;
  addedAt: number;
  handle: FileSystemDirectoryHandle;
}

export async function saveBrowserDirHandle(
  id: string,
  name: string,
  handle: FileSystemDirectoryHandle,
): Promise<void> {
  const db = await openHandleDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put({ id, name, addedAt: Date.now(), handle });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function loadBrowserDirHandles(): Promise<StoredBrowserFolder[]> {
  try {
    const db = await openHandleDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => resolve((req.result as StoredBrowserFolder[]) || []);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return [];
  }
}

export async function deleteBrowserDirHandle(id: string): Promise<void> {
  const db = await openHandleDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function verifyDirPermission(
  handle: FileSystemDirectoryHandle,
  requestIfNeeded = false,
): Promise<boolean> {
  const h = handle as FileSystemDirectoryHandle & {
    queryPermission?: (opts: { mode: 'read' }) => Promise<PermissionState>;
    requestPermission?: (opts: { mode: 'read' }) => Promise<PermissionState>;
  };
  if (!h.queryPermission) return true;
  const current = await h.queryPermission({ mode: 'read' });
  if (current === 'granted') return true;
  if (requestIfNeeded && h.requestPermission) {
    const requested = await h.requestPermission({ mode: 'read' });
    return requested === 'granted';
  }
  return false;
}

export async function listBrowserDirectory(
  sourceId: string,
  dirHandle: FileSystemDirectoryHandle,
  currentPath: string,
): Promise<{ entries: MediaEntry[]; subtitles: SubtitleTrackInfo[] }> {
  const ok = await verifyDirPermission(dirHandle, false);
  if (!ok) {
    throw new Error('PERMISSION_REQUIRED');
  }

  const folders: MediaEntry[] = [];
  const videos: MediaEntry[] = [];
  const subs: Array<{ name: string; fileHandle: FileSystemFileHandle; ext: string }> = [];

  const iterable = dirHandle as unknown as {
    entries: () => AsyncIterable<[string, FileSystemHandle]>;
  };

  for await (const [name, handle] of iterable.entries()) {
    const entryPath = currentPath ? `${currentPath}/${name}` : name;
    if (handle.kind === 'directory') {
      folders.push({
        id: `bdir:${sourceId}:${entryPath}`,
        sourceId,
        sourceKind: 'browser-dir',
        name,
        kind: 'folder',
        path: entryPath,
        parentPath: currentPath,
        browserHandle: handle,
      });
    } else if (handle.kind === 'file') {
      const fh = handle as FileSystemFileHandle;
      if (isVideoFilename(name)) {
        const file = await fh.getFile();
        videos.push({
          id: `bdir:${sourceId}:${entryPath}`,
          sourceId,
          sourceKind: 'browser-dir',
          name,
          kind: 'video',
          path: entryPath,
          parentPath: currentPath,
          size: file.size,
          modifiedAt: file.lastModified,
          extension: getFileExt(name),
          mimeType: file.type || 'video/mp4',
          browserHandle: fh,
        });
      } else if (isSubtitleFilename(name)) {
        subs.push({ name, fileHandle: fh, ext: getFileExt(name) });
      } else {
        const file = await fh.getFile();
        videos.push({
          id: `bdir:${sourceId}:${entryPath}`,
          sourceId,
          sourceKind: 'browser-dir',
          name,
          kind: 'other',
          path: entryPath,
          parentPath: currentPath,
          size: file.size,
          modifiedAt: file.lastModified,
          extension: getFileExt(name),
          mimeType: file.type || 'application/octet-stream',
          browserHandle: fh,
        });
      }
    }
  }

  const folderSubtitles: SubtitleTrackInfo[] = await Promise.all(
    subs.map(async (s) => {
      const file = await s.fileHandle.getFile();
      const url = URL.createObjectURL(file);
      const fmt = s.ext.replace('.', '');
      return {
        id: `bsub:${sourceId}:${currentPath}/${s.name}`,
        label: s.name,
        language: 'en',
        url,
        format: fmt === 'vtt' || fmt === 'ass' ? fmt : 'srt',
      };
    }),
  );

  for (const v of videos) {
    if (v.kind !== 'video') continue;
    const base = getFileBase(v.name).toLowerCase();
    const matched = folderSubtitles.filter((s) => getFileBase(s.label).toLowerCase().startsWith(base));
    v.subtitles = matched.length > 0 ? matched : folderSubtitles;
  }

  const naturalSort = (a: MediaEntry, b: MediaEntry) =>
    a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  folders.sort(naturalSort);
  videos.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'video' ? -1 : 1;
    return naturalSort(a, b);
  });

  return { entries: [...folders, ...videos], subtitles: folderSubtitles };
}

export function browserFolderToSource(folder: StoredBrowserFolder, granted: boolean): MediaSource {
  return {
    id: folder.id,
    name: folder.name,
    kind: 'browser-dir',
    target: folder.name,
    rawInput: folder.name,
    addedAt: folder.addedAt,
    subtitle: granted ? 'Browser Folder Access' : 'Click to Re-authorize Folder',
    needsPermission: !granted,
  };
}

// --- LocalStorage Preferences ---

const KEYS = {
  config: 'prismdrive.config.v1',
  progress: 'prismdrive.progress.v1',
  favorites: 'prismdrive.favorites.v1',
  bookmarks: 'prismdrive.bookmarks.v1',
  subStyle: 'prismdrive.substyle.v1',
  audio: 'prismdrive.audio.v1',
};

export const DEFAULT_CONFIG: PlayerConfig = {
  gdriveApiKey: '',
  gdriveOAuthToken: '',
  gdriveOAuthExpiresAt: 0,
  gdriveWebClientId: '',
  gdriveAuthUser: null,
  skipSeconds: 10,
  autoPlayNext: true,
  autoResume: true,
  ambientMode: true,
  holdSpaceFor2x: true,
  playerOrientation: 'auto',
};

export const DEFAULT_SUB_STYLE: SubtitleStyle = {
  fontSize: 22,
  color: '#ffffff',
  bgOpacity: 0.72,
  bottomOffset: 68,
  syncOffset: 0,
};

export const EQ_BANDS = ['32', '64', '125', '250', '500', '1k', '2k', '4k', '8k', '16k'];

export const EQ_PRESETS: EqPreset[] = [
  { id: 'flat', label: 'Flat', gains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { id: 'cinema', label: 'Cinema', gains: [4, 3, 2, 0, -1, 0, 2, 3, 4, 3] },
  { id: 'voice', label: 'Voice Clarity', gains: [-3, -2, 0, 2, 4, 5, 4, 2, 0, -1] },
  { id: 'bass', label: 'Bass Boost', gains: [7, 6, 4, 2, 0, 0, 0, 1, 2, 2] },
  { id: 'night', label: 'Night Mode', gains: [-4, -3, -1, 2, 3, 4, 3, 1, -2, -4] },
];

export const DEFAULT_AUDIO: AudioSettings = {
  volume: 1,
  muted: false,
  gain: 1,
  mono: false,
  eqPreset: 'flat',
  eqGains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
};

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return { ...fallback, ...JSON.parse(raw) };
  } catch {
    return fallback;
  }
}

export function loadConfig(): PlayerConfig {
  return readJson(KEYS.config, DEFAULT_CONFIG);
}

export function saveConfig(cfg: PlayerConfig): void {
  localStorage.setItem(KEYS.config, JSON.stringify(cfg));
}

export function loadProgressMap(): Record<string, WatchProgress> {
  try {
    const raw = localStorage.getItem(KEYS.progress);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

export function saveWatchProgress(item: WatchProgress): Record<string, WatchProgress> {
  const map = loadProgressMap();
  map[item.entryId] = item;
  // Keep latest 200 items
  const entries = Object.values(map)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 200);
  const next: Record<string, WatchProgress> = {};
  for (const e of entries) next[e.entryId] = e;
  localStorage.setItem(KEYS.progress, JSON.stringify(next));
  return next;
}

export function loadFavorites(): string[] {
  try {
    const raw = localStorage.getItem(KEYS.favorites);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

export function saveFavorites(ids: string[]): void {
  localStorage.setItem(KEYS.favorites, JSON.stringify(ids));
}

export function loadBookmarksMap(): Record<string, BookmarkItem[]> {
  try {
    const raw = localStorage.getItem(KEYS.bookmarks);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

export function saveBookmarksForEntry(
  entryId: string,
  items: BookmarkItem[],
): Record<string, BookmarkItem[]> {
  const map = loadBookmarksMap();
  map[entryId] = items;
  localStorage.setItem(KEYS.bookmarks, JSON.stringify(map));
  return map;
}

export function loadSubStyle(): SubtitleStyle {
  return readJson(KEYS.subStyle, DEFAULT_SUB_STYLE);
}

export function saveSubStyle(style: SubtitleStyle): void {
  localStorage.setItem(KEYS.subStyle, JSON.stringify(style));
}

export function loadAudioSettings(): AudioSettings {
  return readJson(KEYS.audio, DEFAULT_AUDIO);
}

export function saveAudioSettings(audio: AudioSettings): void {
  localStorage.setItem(KEYS.audio, JSON.stringify(audio));
}
