export type SourceKind = 'gdrive' | 'local-path' | 'browser-dir' | 'url';

export interface MediaSource {
  id: string;
  name: string;
  kind: SourceKind;
  /** For gdrive: folder or file ID; for local-path: absolute directory path; for url: base/stream URL */
  target: string;
  /** Original link/path provided by the user */
  rawInput: string;
  /** Whether the gdrive target is a single file instead of a folder */
  isSingleFile?: boolean;
  addedAt: number;
  /** Optional metadata like file count or drive letter */
  subtitle?: string;
  /** For browser-dir sources: true if permission needs re-granting */
  needsPermission?: boolean;
}

export type EntryKind = 'folder' | 'video' | 'subtitle' | 'other';

export interface MediaEntry {
  id: string;
  sourceId: string;
  sourceKind: SourceKind;
  name: string;
  kind: EntryKind;
  /** Full path or folder/file identifier */
  path: string;
  parentPath: string;
  size?: number;
  modifiedAt?: number;
  mimeType?: string;
  extension?: string;
  /** Streamable URL (already proxied or object URL) */
  streamUrl?: string;
  thumbnailUrl?: string;
  /** Associated subtitle files in the same folder */
  subtitles?: SubtitleTrackInfo[];
  /** Browser FileSystemHandle when using File System Access API */
  browserHandle?: FileSystemHandle;
}

export interface SubtitleTrackInfo {
  id: string;
  label: string;
  language: string;
  languageName?: string;
  url: string;
  format: 'vtt' | 'srt' | 'ass';
  source?: 'folder' | 'uploaded' | 'web';
}

export interface BookmarkItem {
  id: string;
  time: number;
  label: string;
  createdAt: number;
}

export interface WatchProgress {
  entryId: string;
  name: string;
  sourceId: string;
  sourceKind: SourceKind;
  path: string;
  streamUrl?: string;
  currentTime: number;
  duration: number;
  updatedAt: number;
  completed?: boolean;
}

export interface VideoAdjustments {
  brightness: number; // 100 default (50-200)
  contrast: number;   // 100 default (50-200)
  saturate: number;   // 100 default (0-200)
  hue: number;        // 0 default (-180 to 180)
  sepia: number;      // 0 default (0-100)
  nightLight: boolean;
  fitMode: 'contain' | 'cover' | 'fill' | '16:9' | '4:3' | '21:9' | '1:1';
  zoom: number;       // 1 default (1 to 3)
  panX: number;       // px
  panY: number;       // px
  rotate: 0 | 90 | 180 | 270;
  flipH: boolean;
  flipV: boolean;
}

export interface SubtitleStyle {
  fontSize: number;     // px (16 - 44)
  color: string;
  bgOpacity: number;    // 0 - 1
  bottomOffset: number; // px (24 - 180)
  syncOffset: number;   // seconds (-10 to +10)
}

export interface EqPreset {
  id: string;
  label: string;
  gains: number[]; // 10 bands: 32, 64, 125, 250, 500, 1k, 2k, 4k, 8k, 16k
}

export interface AudioSettings {
  volume: number;       // 0..1
  muted: boolean;
  gain: number;         // 1..3 (100%..300% boost)
  mono: boolean;
  eqPreset: string;
  eqGains: number[];    // dB (-12..+12)
}

export interface GoogleAuthUser {
  email: string;
  name?: string;
  picture?: string;
}

export interface PlayerConfig {
  gdriveApiKey: string;
  gdriveOAuthToken: string;
  gdriveOAuthExpiresAt?: number;
  gdriveWebClientId?: string;
  gdriveAuthUser?: GoogleAuthUser | null;
  skipSeconds: number;
  autoPlayNext: boolean;
  autoResume: boolean;
  ambientMode: boolean;
  holdSpaceFor2x: boolean;
  playerOrientation: 'auto' | 'landscape' | 'portrait';
}
