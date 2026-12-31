import cors from 'cors';
import express from 'express';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { MediaSource } from '../src/types.ts';
import {
  getDriveFolderMeta,
  getDriveSingleFileEntry,
  listDriveFolder,
  serveDriveSubtitle,
  streamDriveVideo,
  type DriveAuthOptions,
} from './services/googleDrive.ts';
import {
  browseFoldersForPicker,
  listLocalDirectory,
  listSystemRoots,
  searchLocalDirectory,
  serveLocalSubtitle,
  streamLocalVideo,
} from './services/localFiles.ts';
import {
  listRemoteUrlDirectory,
  proxyRemoteStream,
  proxyRemoteSubtitle,
} from './services/remoteUrl.ts';
import { proxyWebSubtitle, searchWebSubtitles } from './services/subtitles.ts';
import {
  addOrUpdateSource,
  getStoredSources,
  removeStoredSource,
} from './services/sourcesStore.ts';
import { parseGoogleDriveInput } from './utils/media.ts';

const app = express();
const PORT = Number(process.env.PORT || 4173);

app.use(cors());
app.use(express.json());

let activeOAuthToken = '';
let activeOAuthExpiresAt = 0;

function extractDriveAuth(req: express.Request): DriveAuthOptions {
  const apiKey =
    (req.header('x-gdrive-api-key') || (typeof req.query.apiKey === 'string' ? req.query.apiKey : '') || '').trim() ||
    undefined;
  const reqToken = (
    req.header('x-gdrive-oauth-token') ||
    (typeof req.query.oauthToken === 'string' ? req.query.oauthToken : '') ||
    ''
  ).trim();
  const hasFreshSession =
    Boolean(activeOAuthToken) &&
    (activeOAuthExpiresAt === 0 || activeOAuthExpiresAt > Date.now() + 30_000);
  const oauthToken = (hasFreshSession ? activeOAuthToken : reqToken || activeOAuthToken).trim() || undefined;
  return { apiKey, oauthToken };
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, timestamp: Date.now() });
});

app.get('/api/oauth/session', (_req, res) => {
  res.json({ signedIn: Boolean(activeOAuthToken), expiresAt: activeOAuthExpiresAt });
});

app.post('/api/oauth/session', (req, res) => {
  const { oauthToken, expiresAt } = req.body as { oauthToken?: string; expiresAt?: number };
  activeOAuthToken = typeof oauthToken === 'string' ? oauthToken.trim() : '';
  activeOAuthExpiresAt = typeof expiresAt === 'number' ? expiresAt : Date.now() + 55 * 60 * 1000;
  res.json({ signedIn: Boolean(activeOAuthToken), expiresAt: activeOAuthExpiresAt });
});

app.delete('/api/oauth/session', (_req, res) => {
  activeOAuthToken = '';
  activeOAuthExpiresAt = 0;
  res.json({ signedIn: false, expiresAt: 0 });
});

// --- Sources management ---

app.get('/api/sources', async (_req, res) => {
  const sources = await getStoredSources();
  res.json({ sources });
});

app.post('/api/sources', async (req, res) => {
  try {
    const { input, name: customName, kindHint } = req.body as {
      input?: string;
      name?: string;
      kindHint?: 'gdrive' | 'local-path' | 'url';
    };

    const raw = (input || '').trim();
    if (!raw) {
      res.status(400).json({ error: 'Please provide a folder path, Google Drive link, or stream URL.' });
      return;
    }

    const auth = extractDriveAuth(req);
    const looksLikeDrive =
      kindHint === 'gdrive' ||
      raw.includes('drive.google.com') ||
      raw.includes('docs.google.com') ||
      (/^[a-zA-Z0-9_-]{20,64}$/.test(raw) && !raw.includes('/') && !raw.includes('\\'));

    if (looksLikeDrive) {
      const parsed = parseGoogleDriveInput(raw);
      if (!parsed) {
        res.status(400).json({
          error: 'Could not recognize a Google Drive folder or file ID in that link.',
        });
        return;
      }

      if (parsed.kind === 'folder') {
        const meta = await getDriveFolderMeta(parsed.id, auth);
        // Verify we can actually read it (gives crisp error if private)
        await listDriveFolder(`gdrive:${parsed.id}`, parsed.id, auth);
        const source: MediaSource = {
          id: `gdrive:${parsed.id}`,
          name: customName?.trim() || meta.name,
          kind: 'gdrive',
          target: parsed.id,
          rawInput: raw,
          isSingleFile: false,
          addedAt: Date.now(),
          subtitle: 'Google Drive Folder',
        };
        const sources = await addOrUpdateSource(source);
        res.json({ source, sources });
        return;
      } else {
        const single = await getDriveSingleFileEntry(`gdrive-file:${parsed.id}`, parsed.id, auth);
        const source: MediaSource = {
          id: `gdrive-file:${parsed.id}`,
          name: customName?.trim() || single.name,
          kind: 'gdrive',
          target: parsed.id,
          rawInput: raw,
          isSingleFile: true,
          addedAt: Date.now(),
          subtitle: 'Google Drive Video',
        };
        const sources = await addOrUpdateSource(source);
        res.json({ source, sources, singleEntry: single });
        return;
      }
    }

    // HTTP/HTTPS URL (direct stream or web index folder)
    if (/^https?:\/\//i.test(raw) || kindHint === 'url') {
      const parsedUrl = new URL(raw);
      const fallbackName =
        decodeURIComponent(parsedUrl.pathname.replace(/\/$/, '').split('/').pop() || '') ||
        parsedUrl.hostname;

      const source: MediaSource = {
        id: `url:${raw}`,
        name: customName?.trim() || fallbackName,
        kind: 'url',
        target: raw,
        rawInput: raw,
        addedAt: Date.now(),
        subtitle: parsedUrl.hostname,
      };
      const sources = await addOrUpdateSource(source);
      res.json({ source, sources });
      return;
    }

    // Local filesystem folder / drive path
    const cleanedPath = raw.replace(/^["']|["']$/g, '');
    const resolved = path.resolve(cleanedPath);
    const stat = await fs.stat(resolved).catch(() => null);
    if (!stat || !stat.isDirectory()) {
      res.status(400).json({
        error: `Local folder not found or is not a directory: ${resolved}`,
      });
      return;
    }

    const baseName = path.basename(resolved) || resolved;
    const source: MediaSource = {
      id: `local:${resolved}`,
      name: customName?.trim() || baseName,
      kind: 'local-path',
      target: resolved,
      rawInput: raw,
      addedAt: Date.now(),
      subtitle: resolved,
    };
    const sources = await addOrUpdateSource(source);
    res.json({ source, sources });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to add source' });
  }
});

app.delete('/api/sources/:id', async (req, res) => {
  const sources = await removeStoredSource(req.params.id);
  res.json({ sources });
});

// --- Local folder picker & browsing ---

app.get('/api/local/roots', async (_req, res) => {
  const roots = await listSystemRoots();
  res.json({ roots });
});

app.get('/api/local/pick-browse', async (req, res) => {
  try {
    const dirPath = typeof req.query.path === 'string' ? req.query.path : '';
    if (!dirPath) {
      res.status(400).json({ error: 'Missing path parameter' });
      return;
    }
    const result = await browseFoldersForPicker(dirPath);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Cannot read folder' });
  }
});

app.get('/api/local/list', async (req, res) => {
  try {
    const sourceId = typeof req.query.sourceId === 'string' ? req.query.sourceId : '';
    const dirPath = typeof req.query.path === 'string' ? req.query.path : '';
    if (!dirPath) {
      res.status(400).json({ error: 'Missing path' });
      return;
    }
    const data = await listLocalDirectory(sourceId, dirPath);
    res.json(data);
  } catch (err) {
    res.status(403).json({ error: err instanceof Error ? err.message : 'Failed to list directory' });
  }
});

app.get('/api/local/search', async (req, res) => {
  try {
    const sourceId = typeof req.query.sourceId === 'string' ? req.query.sourceId : '';
    const rootPath = typeof req.query.path === 'string' ? req.query.path : '';
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    const entries = await searchLocalDirectory(sourceId, rootPath, q);
    res.json({ entries });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Search failed' });
  }
});

app.get('/api/local/stream', async (req, res) => {
  const filePath = typeof req.query.path === 'string' ? req.query.path : '';
  if (!filePath) {
    res.status(400).json({ error: 'Missing path' });
    return;
  }
  await streamLocalVideo(req, res, filePath);
});

app.get('/api/local/subtitle', async (req, res) => {
  const filePath = typeof req.query.path === 'string' ? req.query.path : '';
  if (!filePath) {
    res.status(400).send('Missing path');
    return;
  }
  await serveLocalSubtitle(res, filePath);
});

// --- Google Drive browsing & streaming ---

app.get('/api/gdrive/list', async (req, res) => {
  try {
    const sourceId = typeof req.query.sourceId === 'string' ? req.query.sourceId : '';
    const folderId = typeof req.query.folderId === 'string' ? req.query.folderId : '';
    const isSingle = req.query.single === 'true';
    if (!folderId) {
      res.status(400).json({ error: 'Missing folderId' });
      return;
    }
    const auth = extractDriveAuth(req);

    if (isSingle) {
      const entry = await getDriveSingleFileEntry(sourceId, folderId, auth);
      res.json({ entries: [entry], subtitles: [] });
      return;
    }

    const result = await listDriveFolder(sourceId, folderId, auth);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Drive listing failed' });
  }
});

app.get('/api/gdrive/stream/:fileId', async (req, res) => {
  try {
    const fileId = req.params.fileId;
    const name = typeof req.query.name === 'string' ? req.query.name : 'video.mp4';
    const auth = extractDriveAuth(req);
    await streamDriveVideo(req, res, fileId, name, auth);
  } catch (err) {
    if (!res.headersSent) {
      const e = err as Error & { statusCode?: number; code?: string; previewUrl?: string };
      const status = typeof e?.statusCode === 'number' ? e.statusCode : 500;
      res.status(status).json({
        error: e instanceof Error ? e.message : 'Drive stream error',
        ...(e?.code ? { code: e.code } : {}),
        ...(e?.previewUrl ? { previewUrl: e.previewUrl } : {}),
      });
    }
  }
});

app.get('/api/gdrive/subtitle/:fileId', async (req, res) => {
  try {
    const fileId = req.params.fileId;
    const name = typeof req.query.name === 'string' ? req.query.name : 'subtitle.srt';
    const auth = extractDriveAuth(req);
    await serveDriveSubtitle(res, fileId, name, auth);
  } catch (err) {
    if (!res.headersSent) {
      res.status(500).send(err instanceof Error ? err.message : 'Drive subtitle error');
    }
  }
});

// --- Remote URL / Web Index browsing & streaming ---

app.get('/api/url/list', async (req, res) => {
  try {
    const sourceId = typeof req.query.sourceId === 'string' ? req.query.sourceId : '';
    const targetUrl = typeof req.query.url === 'string' ? req.query.url : '';
    if (!targetUrl) {
      res.status(400).json({ error: 'Missing url' });
      return;
    }
    const data = await listRemoteUrlDirectory(sourceId, targetUrl);
    res.json(data);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'URL listing failed' });
  }
});

app.get('/api/url/stream', async (req, res) => {
  try {
    const targetUrl = typeof req.query.url === 'string' ? req.query.url : '';
    if (!targetUrl) {
      res.status(400).json({ error: 'Missing url' });
      return;
    }
    await proxyRemoteStream(req, res, targetUrl);
  } catch (err) {
    if (!res.headersSent) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Stream proxy failed' });
    }
  }
});

app.get('/api/url/subtitle', async (req, res) => {
  try {
    const targetUrl = typeof req.query.url === 'string' ? req.query.url : '';
    if (!targetUrl) {
      res.status(400).send('Missing url');
      return;
    }
    await proxyRemoteSubtitle(res, targetUrl);
  } catch (err) {
    if (!res.headersSent) {
      res.status(500).send('Subtitle proxy failed');
    }
  }
});

// --- Web Subtitle Search & Fetch ---

app.get('/api/subtitles/search', async (req, res) => {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q : typeof req.query.name === 'string' ? req.query.name : '';
    if (!q.trim()) {
      res.json({ parsedTitle: '', subtitles: [] });
      return;
    }
    const result = await searchWebSubtitles(q);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Subtitle search failed', subtitles: [] });
  }
});

app.get('/api/subtitles/fetch', async (req, res) => {
  try {
    const targetUrl = typeof req.query.url === 'string' ? req.query.url : '';
    if (!targetUrl) {
      res.status(400).send('Missing url');
      return;
    }
    await proxyWebSubtitle(res, targetUrl);
  } catch {
    if (!res.headersSent) {
      res.status(500).send('Subtitle download failed');
    }
  }
});

// --- GitHub OTA Update Check ---

app.get('/api/ota/check', async (_req, res) => {
  const repo = 'marvel-g/marvels-player';
  try {
    const directUrl = `https://github.com/${repo}/releases/latest/download/ota-manifest.json?t=${Date.now()}`;
    const resp = await fetch(directUrl, {
      headers: { 'User-Agent': 'MarvelsPlayer/1.0' },
      redirect: 'follow',
    });
    if (resp.ok) {
      const manifest = await resp.json();
      res.json({ manifest });
      return;
    }

    // Fallback to GitHub Releases API
    const apiResp = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: {
        'User-Agent': 'MarvelsPlayer/1.0',
        Accept: 'application/vnd.github+json',
      },
    });
    if (!apiResp.ok) {
      res.json({ manifest: null });
      return;
    }
    const rel = (await apiResp.json()) as {
      tag_name?: string;
      name?: string;
      body?: string;
      published_at?: string;
      assets?: Array<{ name?: string; browser_download_url?: string }>;
    };
    const manifestAsset = rel.assets?.find((a) => a.name === 'ota-manifest.json');
    if (manifestAsset?.browser_download_url) {
      const mResp = await fetch(manifestAsset.browser_download_url, {
        headers: { 'User-Agent': 'MarvelsPlayer/1.0' },
      });
      if (mResp.ok) {
        res.json({ manifest: await mResp.json() });
        return;
      }
    }
    const bundleAsset = rel.assets?.find((a) => a.name === 'ota-bundle.zip');
    const apkAsset = rel.assets?.find((a) => a.name?.endsWith('.apk'));
    const verStr = (rel.tag_name || '1.0.0').replace(/^v/i, '');
    const nums = verStr.match(/\d+/g);
    const buildNum = nums ? Number(nums[nums.length - 1]) : 1;
    res.json({
      manifest: {
        version: verStr,
        buildNumber: buildNum,
        minNativeVersion: 1,
        notes: rel.body || rel.name || '',
        publishedAt: rel.published_at,
        bundleUrl: bundleAsset?.browser_download_url,
        apkUrl: apkAsset?.browser_download_url,
      },
    });
  } catch {
    res.json({ manifest: null });
  }
});

// Serve built production frontend when dist/ exists
const DIST_DIR = path.resolve(process.cwd(), 'dist');
app.use(express.static(DIST_DIR));
app.use(async (req, res, next) => {
  if (req.path.startsWith('/api/')) return next();
  try {
    await fs.access(path.join(DIST_DIR, 'index.html'));
    res.sendFile(path.join(DIST_DIR, 'index.html'));
  } catch {
    res.status(200).send(
      "Marvel's Player API server running. Run \"npm run build\" for production UI or open Vite dev server at http://localhost:5173.",
    );
  }
});

app.listen(PORT, () => {
  console.log(`Marvel's Player server listening on http://localhost:${PORT}`);
});
