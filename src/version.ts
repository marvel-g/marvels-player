/// <reference types="vite/client" />

export const GITHUB_REPO = 'marvel-g/marvels-player';
export const APP_VERSION = import.meta.env.VITE_APP_VERSION || '1.0.1';
export const OTA_BUILD = Number(import.meta.env.VITE_OTA_BUILD || '1');
export const NATIVE_VERSION = 10;
export const OTA_MANIFEST_URL = `https://github.com/${GITHUB_REPO}/releases/latest/download/ota-manifest.json`;

export interface OtaManifest {
  version: string;
  buildNumber: number;
  minNativeVersion?: number;
  notes?: string;
  publishedAt?: string;
  bundleUrl?: string;
  apkUrl?: string;
}
