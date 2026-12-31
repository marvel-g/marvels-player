import { Capacitor, registerPlugin } from '@capacitor/core';
import type { MediaSource } from '../types';

export interface MarvelMediaPluginInterface {
  pickFolder(options?: { name?: string }): Promise<{ source: MediaSource; sources: MediaSource[] }>;
  requestStoragePermission(): Promise<{ granted: boolean; requested?: boolean }>;
  installOtaUpdate(options: {
    bundleUrl?: string;
    apkUrl?: string;
    version: string;
    buildNumber: number;
    forceApk?: boolean;
  }): Promise<{ applied: boolean; mode: 'bundle' | 'apk' }>;
}

export const MarvelMedia = registerPlugin<MarvelMediaPluginInterface>('MarvelMedia');

export function isAndroidNative(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
}

export function getApiBaseUrl(): string {
  return isAndroidNative() ? 'http://127.0.0.1:4173' : '';
}
