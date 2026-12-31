import { Capacitor, registerPlugin } from '@capacitor/core';
import type { MediaSource } from '../types';

export interface MarvelMediaPluginInterface {
  pickFolder(options?: { name?: string }): Promise<{ source: MediaSource; sources: MediaSource[] }>;
  requestStoragePermission(): Promise<{ granted: boolean; requested?: boolean }>;
  setOrientation(options: { orientation: 'auto' | 'landscape' | 'portrait' }): Promise<{
    applied: boolean;
    orientation?: string;
  }>;
  setFullscreen(options: { enabled: boolean }): Promise<{
    applied: boolean;
    enabled: boolean;
  }>;
  authorizeGoogleDrive(options?: { silent?: boolean; staleToken?: string }): Promise<{
    accessToken: string;
    expiresAt: number;
  }>;
  signOutGoogleDrive(options?: { token?: string }): Promise<{ signedOut: boolean }>;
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

export async function applyAppOrientation(orientation: 'auto' | 'landscape' | 'portrait'): Promise<void> {
  if (isAndroidNative()) {
    try {
      await MarvelMedia.setOrientation({ orientation });
      return;
    } catch {
      // Fallback to web ScreenOrientation API below
    }
  }
  try {
    const scr = window.screen as Screen & {
      orientation?: { lock?: (mode: string) => Promise<void>; unlock?: () => void };
    };
    if (!scr?.orientation) return;
    if (orientation === 'auto') {
      scr.orientation.unlock?.();
    } else if (scr.orientation.lock) {
      await scr.orientation.lock(orientation === 'landscape' ? 'landscape' : 'portrait');
    }
  } catch {
    // Web browsers outside fullscreen ignore screen.orientation.lock
  }
}

export async function applyNativeFullscreen(enabled: boolean): Promise<boolean> {
  if (!isAndroidNative()) return false;
  try {
    const res = await MarvelMedia.setFullscreen({ enabled });
    return Boolean(res?.applied);
  } catch {
    return false;
  }
}
