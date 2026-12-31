import type { GoogleAuthUser, PlayerConfig } from '../types';
import { getApiBaseUrl, isAndroidNative, MarvelMedia } from './nativeAndroid';

const DRIVE_SCOPES =
  'https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile';

const DEFAULT_WEB_CLIENT_ID = import.meta.env.VITE_GOOGLE_WEB_CLIENT_ID || '';

interface GisTokenResponse {
  access_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

interface GisTokenClient {
  requestAccessToken: (opts?: { prompt?: string; hint?: string }) => void;
}

declare global {
  interface Window {
    google?: {
      accounts?: {
        oauth2?: {
          initTokenClient: (config: {
            client_id: string;
            scope: string;
            callback: (resp: GisTokenResponse) => void;
            error_callback?: (err: { type?: string; message?: string }) => void;
          }) => GisTokenClient;
          revoke?: (token: string, done?: () => void) => void;
        };
      };
    };
  }
}

let gisLoadPromise: Promise<void> | null = null;

function ensureGisScriptLoaded(): Promise<void> {
  if (typeof window === 'undefined') {
    return Promise.reject(new Error('Google Sign-In requires a browser environment.'));
  }
  if (window.google?.accounts?.oauth2) {
    return Promise.resolve();
  }
  if (!gisLoadPromise) {
    gisLoadPromise = new Promise<void>((resolve, reject) => {
      const existing = document.querySelector<HTMLScriptElement>('script[src="https://accounts.google.com/gsi/client"]');
      if (existing) {
        existing.addEventListener('load', () => resolve(), { once: true });
        existing.addEventListener('error', () => reject(new Error('Failed to load Google Sign-In script.')), { once: true });
        return;
      }
      const script = document.createElement('script');
      script.src = 'https://accounts.google.com/gsi/client';
      script.async = true;
      script.defer = true;
      script.onload = () => resolve();
      script.onerror = () => {
        gisLoadPromise = null;
        reject(new Error('Failed to load Google Identity Services (check internet connection).'));
      };
      document.head.appendChild(script);
    });
  }
  return gisLoadPromise;
}

async function fetchGoogleUserInfo(accessToken: string): Promise<GoogleAuthUser | null> {
  try {
    const resp = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!resp.ok) return null;
    const data = (await resp.json()) as { email?: string; name?: string; picture?: string };
    if (!data.email) return null;
    return {
      email: data.email,
      name: data.name,
      picture: data.picture,
    };
  } catch {
    return null;
  }
}

export async function syncOAuthSessionToServer(oauthToken: string, expiresAt = 0): Promise<void> {
  const base = getApiBaseUrl();
  const endpoint = base ? `${base}/api/oauth/session` : '/api/oauth/session';
  try {
    if (!oauthToken) {
      await fetch(endpoint, { method: 'DELETE' });
    } else {
      await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ oauthToken, expiresAt }),
      });
    }
  } catch {
    // Server may still be starting up during cold launch
  }
}

async function requestWebGisToken(
  clientId: string,
  silent: boolean,
  hintEmail?: string,
): Promise<{ accessToken: string; expiresAt: number }> {
  await ensureGisScriptLoaded();
  const oauth2 = window.google?.accounts?.oauth2;
  if (!oauth2) {
    throw new Error('Google Identity Services failed to initialize.');
  }

  return new Promise<{ accessToken: string; expiresAt: number }>((resolve, reject) => {
    let settled = false;
    const client = oauth2.initTokenClient({
      client_id: clientId,
      scope: DRIVE_SCOPES,
      callback: (resp) => {
        if (settled) return;
        settled = true;
        if (resp.error || !resp.access_token) {
          reject(new Error(resp.error_description || resp.error || 'Google sign-in returned no token.'));
          return;
        }
        const ttlSec = typeof resp.expires_in === 'number' && resp.expires_in > 0 ? resp.expires_in : 3600;
        resolve({
          accessToken: resp.access_token,
          expiresAt: Date.now() + ttlSec * 1000,
        });
      },
      error_callback: (err) => {
        if (settled) return;
        settled = true;
        reject(new Error(err?.message || err?.type || 'Google sign-in popup closed or blocked.'));
      },
    });

    client.requestAccessToken({
      prompt: silent ? '' : 'consent select_account',
      ...(hintEmail ? { hint: hintEmail } : {}),
    });
  });
}

export interface GoogleAuthResult {
  accessToken: string;
  expiresAt: number;
  user: GoogleAuthUser | null;
}

async function verifyDriveScope(accessToken: string): Promise<void> {
  try {
    const resp = await fetch('https://www.googleapis.com/drive/v3/about?fields=user', {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (resp.status === 403 || resp.status === 401) {
      const txt = await resp.text().catch(() => '');
      if (resp.status === 403 && /ACCESS_TOKEN_SCOPE_INSUFFICIENT|insufficientPermissions|insufficient authentication scopes/i.test(txt)) {
        throw new Error(
          'Google Drive access permission was not granted. Please tap Sign in with Google again and check "See and download all your Google Drive files".',
        );
      }
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('Google Drive access permission')) {
      throw err;
    }
  }
}

export async function signInWithGoogle(cfg: PlayerConfig): Promise<GoogleAuthResult> {
  let accessToken = '';
  let expiresAt = 0;

  if (isAndroidNative()) {
    const res = await MarvelMedia.authorizeGoogleDrive({ silent: false });
    accessToken = res.accessToken;
    expiresAt = res.expiresAt || Date.now() + 55 * 60 * 1000;
  } else {
    const webClientId = (cfg.gdriveWebClientId || DEFAULT_WEB_CLIENT_ID).trim();
    if (!webClientId) {
      throw new Error(
        'Enter your Google OAuth Web Client ID below (see Cloud Setup) to sign in on localhost/web.',
      );
    }
    const res = await requestWebGisToken(webClientId, false, cfg.gdriveAuthUser?.email);
    accessToken = res.accessToken;
    expiresAt = res.expiresAt;
  }

  try {
    await verifyDriveScope(accessToken);
  } catch (err) {
    await syncOAuthSessionToServer('', 0);
    if (isAndroidNative()) {
      await MarvelMedia.signOutGoogleDrive({ token: accessToken }).catch(() => {});
    }
    throw err;
  }

  const user = (await fetchGoogleUserInfo(accessToken)) ?? cfg.gdriveAuthUser ?? null;
  await syncOAuthSessionToServer(accessToken, expiresAt);
  return { accessToken, expiresAt, user };
}

export async function refreshGoogleTokenSilently(
  cfg: PlayerConfig,
  staleToken?: string,
): Promise<GoogleAuthResult | null> {
  if (!cfg.gdriveAuthUser && !staleToken) return null;

  try {
    let accessToken = '';
    let expiresAt = 0;

    if (isAndroidNative()) {
      const res = await MarvelMedia.authorizeGoogleDrive({
        silent: true,
        ...(staleToken ? { staleToken } : {}),
      });
      accessToken = res.accessToken;
      expiresAt = res.expiresAt || Date.now() + 55 * 60 * 1000;
    } else {
      const webClientId = (cfg.gdriveWebClientId || DEFAULT_WEB_CLIENT_ID).trim();
      if (!webClientId) return null;
      const res = await requestWebGisToken(webClientId, true, cfg.gdriveAuthUser?.email);
      accessToken = res.accessToken;
      expiresAt = res.expiresAt;
    }

    if (!accessToken) return null;
    const user = cfg.gdriveAuthUser ?? (await fetchGoogleUserInfo(accessToken));
    await syncOAuthSessionToServer(accessToken, expiresAt);
    return { accessToken, expiresAt, user };
  } catch {
    return null;
  }
}

export async function signOutGoogle(cfg: PlayerConfig): Promise<void> {
  const token = cfg.gdriveOAuthToken;
  try {
    if (isAndroidNative()) {
      await MarvelMedia.signOutGoogleDrive({ token });
    } else if (token && window.google?.accounts?.oauth2?.revoke) {
      await new Promise<void>((resolve) => {
        window.google!.accounts!.oauth2!.revoke!(token, () => resolve());
      });
    }
  } catch {
    // Ignore revoke failure and still clear local session
  }
  await syncOAuthSessionToServer('', 0);
}
