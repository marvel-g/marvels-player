import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Request, Response } from 'express';
import type { MediaEntry, SubtitleTrackInfo } from '../../src/types.ts';
import {
  convertToWebVtt,
  getBaseName,
  getExtension,
  getMimeType,
  isSubtitleFile,
  isVideoFile,
} from '../utils/media.ts';
import { isLocalPathAllowed } from './sourcesStore.ts';

export interface SystemRootInfo {
  name: string;
  path: string;
  kind: 'drive' | 'user-dir';
}

export async function listSystemRoots(): Promise<SystemRootInfo[]> {
  const roots: SystemRootInfo[] = [];

  if (process.platform === 'win32') {
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
    await Promise.all(
      letters.map(async (letter) => {
        const drivePath = `${letter}:\\`;
        try {
          await fs.access(drivePath);
          roots.push({ name: `Local Drive (${letter}:)`, path: drivePath, kind: 'drive' });
        } catch {
          // Drive not present
        }
      }),
    );
    roots.sort((a, b) => a.path.localeCompare(b.path));
  } else {
    roots.push({ name: 'Root (/)', path: '/', kind: 'drive' });
  }

  const home = os.homedir();
  for (const sub of ['Videos', 'Downloads', 'Movies', 'Desktop', 'Documents']) {
    const full = path.join(home, sub);
    try {
      const st = await fs.stat(full);
      if (st.isDirectory()) {
        roots.push({ name: sub, path: full, kind: 'user-dir' });
      }
    } catch {
      // ignore missing
    }
  }

  return roots;
}

/**
 * Used only inside the "Pick Folder" modal on the local machine so users can browse to a directory to grant access.
 */
export async function browseFoldersForPicker(dirPath: string): Promise<{
  currentPath: string;
  parentPath: string | null;
  folders: Array<{ name: string; path: string }>;
}> {
  const resolved = path.resolve(dirPath);
  const entries = await fs.readdir(resolved, { withFileTypes: true });
  const folders: Array<{ name: string; path: string }> = [];

  for (const dirent of entries) {
    if (!dirent.isDirectory()) continue;
    if (dirent.name.startsWith('$') || dirent.name === 'System Volume Information') continue;
    folders.push({
      name: dirent.name,
      path: path.join(resolved, dirent.name),
    });
  }

  folders.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
  const parent = path.dirname(resolved);

  return {
    currentPath: resolved,
    parentPath: parent !== resolved ? parent : null,
    folders,
  };
}

export async function listLocalDirectory(
  sourceId: string,
  dirPath: string,
): Promise<{
  currentPath: string;
  entries: MediaEntry[];
  subtitles: SubtitleTrackInfo[];
}> {
  const resolved = path.resolve(dirPath);
  if (!(await isLocalPathAllowed(resolved))) {
    throw new Error('Access denied: this directory is outside granted folders.');
  }

  const dirents = await fs.readdir(resolved, { withFileTypes: true });
  const folders: MediaEntry[] = [];
  const videos: MediaEntry[] = [];
  const subtitleEntries: MediaEntry[] = [];

  await Promise.all(
    dirents.map(async (dirent) => {
      if (dirent.name.startsWith('$') || dirent.name === 'System Volume Information') return;
      const fullPath = path.join(resolved, dirent.name);
      let stat: fsSync.Stats | null = null;
      try {
        stat = await fs.stat(fullPath);
      } catch {
        return;
      }

      if (dirent.isDirectory() || stat.isDirectory()) {
        folders.push({
          id: `local:${fullPath}`,
          sourceId,
          sourceKind: 'local-path',
          name: dirent.name,
          kind: 'folder',
          path: fullPath,
          parentPath: resolved,
          modifiedAt: stat.mtimeMs,
        });
      } else if (isVideoFile(dirent.name)) {
        const ext = getExtension(dirent.name);
        videos.push({
          id: `local:${fullPath}`,
          sourceId,
          sourceKind: 'local-path',
          name: dirent.name,
          kind: 'video',
          path: fullPath,
          parentPath: resolved,
          size: stat.size,
          modifiedAt: stat.mtimeMs,
          extension: ext,
          mimeType: getMimeType(dirent.name, 'video/mp4'),
          streamUrl: `/api/local/stream?path=${encodeURIComponent(fullPath)}`,
        });
      } else if (isSubtitleFile(dirent.name)) {
        const ext = getExtension(dirent.name);
        subtitleEntries.push({
          id: `local:${fullPath}`,
          sourceId,
          sourceKind: 'local-path',
          name: dirent.name,
          kind: 'subtitle',
          path: fullPath,
          parentPath: resolved,
          size: stat.size,
          modifiedAt: stat.mtimeMs,
          extension: ext,
          mimeType: 'text/vtt',
          streamUrl: `/api/local/subtitle?path=${encodeURIComponent(fullPath)}`,
        });
      } else {
        const ext = getExtension(dirent.name);
        videos.push({
          id: `local:${fullPath}`,
          sourceId,
          sourceKind: 'local-path',
          name: dirent.name,
          kind: 'other',
          path: fullPath,
          parentPath: resolved,
          size: stat.size,
          modifiedAt: stat.mtimeMs,
          extension: ext,
          mimeType: getMimeType(dirent.name),
          streamUrl: `/api/local/stream?path=${encodeURIComponent(fullPath)}`,
        });
      }
    }),
  );

  const folderSubtitles: SubtitleTrackInfo[] = subtitleEntries.map((sub) => {
    const ext = (sub.extension ?? '.srt').replace('.', '') as 'vtt' | 'srt' | 'ass';
    return {
      id: sub.id,
      label: sub.name,
      language: extractSubLanguage(sub.name),
      url: sub.streamUrl!,
      format: ext === 'vtt' || ext === 'ass' ? ext : 'srt',
    };
  });

  // Match subtitles to each video (exact base name or prefix match first, then remaining folder subs)
  for (const video of videos) {
    if (video.kind !== 'video') continue;
    const videoBase = getBaseName(video.name).toLowerCase();
    const matched = folderSubtitles.filter((s) =>
      getBaseName(s.label).toLowerCase().startsWith(videoBase),
    );
    video.subtitles = matched.length > 0 ? matched : folderSubtitles;
  }

  const naturalSort = (a: MediaEntry, b: MediaEntry) =>
    a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });

  folders.sort(naturalSort);
  videos.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'video' ? -1 : 1;
    return naturalSort(a, b);
  });
  subtitleEntries.sort(naturalSort);

  return {
    currentPath: resolved,
    entries: [...folders, ...videos],
    subtitles: folderSubtitles,
  };
}

export async function searchLocalDirectory(
  sourceId: string,
  rootPath: string,
  query: string,
  maxResults = 150,
): Promise<MediaEntry[]> {
  const resolved = path.resolve(rootPath);
  if (!(await isLocalPathAllowed(resolved))) {
    throw new Error('Access denied: this directory is outside granted folders.');
  }

  const q = query.trim().toLowerCase();
  if (!q) return [];

  const results: MediaEntry[] = [];
  const queue: string[] = [resolved];
  let visitedDirs = 0;

  while (queue.length > 0 && results.length < maxResults && visitedDirs < 600) {
    const current = queue.shift()!;
    visitedDirs++;
    let dirents: fsSync.Dirent[];
    try {
      dirents = await fs.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const dirent of dirents) {
      if (results.length >= maxResults) break;
      if (dirent.name.startsWith('$') || dirent.name === 'node_modules') continue;
      const fullPath = path.join(current, dirent.name);
      const matches = dirent.name.toLowerCase().includes(q);

      if (dirent.isDirectory()) {
        queue.push(fullPath);
        if (matches) {
          results.push({
            id: `local:${fullPath}`,
            sourceId,
            sourceKind: 'local-path',
            name: dirent.name,
            kind: 'folder',
            path: fullPath,
            parentPath: current,
          });
        }
      } else if (matches && isVideoFile(dirent.name)) {
        try {
          const stat = await fs.stat(fullPath);
          results.push({
            id: `local:${fullPath}`,
            sourceId,
            sourceKind: 'local-path',
            name: dirent.name,
            kind: 'video',
            path: fullPath,
            parentPath: current,
            size: stat.size,
            modifiedAt: stat.mtimeMs,
            extension: getExtension(dirent.name),
            mimeType: getMimeType(dirent.name, 'video/mp4'),
            streamUrl: `/api/local/stream?path=${encodeURIComponent(fullPath)}`,
          });
        } catch {
          // ignore unreadable file
        }
      }
    }
  }

  return results;
}

export async function streamLocalVideo(req: Request, res: Response, filePath: string): Promise<void> {
  const resolved = path.resolve(filePath);
  if (!(await isLocalPathAllowed(resolved))) {
    res.status(403).json({ error: 'Access denied: file is outside granted folders.' });
    return;
  }

  let stat: fsSync.Stats;
  try {
    stat = await fs.stat(resolved);
    if (!stat.isFile()) {
      res.status(404).json({ error: 'Not a file' });
      return;
    }
  } catch {
    res.status(404).json({ error: 'File not found' });
    return;
  }

  const fileSize = stat.size;
  const contentType = getMimeType(resolved, 'video/mp4');
  const range = req.headers.range;

  if (range) {
    const match = range.match(/bytes=(\d*)-(\d*)/);
    if (!match) {
      res.status(416).set('Content-Range', `bytes */${fileSize}`).end();
      return;
    }
    const start = match[1] ? parseInt(match[1], 10) : 0;
    const end = match[2] ? Math.min(parseInt(match[2], 10), fileSize - 1) : fileSize - 1;

    if (start >= fileSize || start > end) {
      res.status(416).set('Content-Range', `bytes */${fileSize}`).end();
      return;
    }

    const chunkSize = end - start + 1;
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': chunkSize,
      'Content-Type': contentType,
      'Cache-Control': 'no-cache',
    });

    const stream = fsSync.createReadStream(resolved, { start, end });
    stream.on('error', () => {
      if (!res.headersSent) res.status(500).end();
      else res.end();
    });
    req.on('close', () => stream.destroy());
    stream.pipe(res);
  } else {
    res.writeHead(200, {
      'Content-Length': fileSize,
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
    });
    const stream = fsSync.createReadStream(resolved);
    stream.on('error', () => {
      if (!res.headersSent) res.status(500).end();
      else res.end();
    });
    req.on('close', () => stream.destroy());
    stream.pipe(res);
  }
}

export async function serveLocalSubtitle(res: Response, filePath: string): Promise<void> {
  const resolved = path.resolve(filePath);
  if (!(await isLocalPathAllowed(resolved))) {
    res.status(403).json({ error: 'Access denied' });
    return;
  }

  try {
    const raw = await fs.readFile(resolved, 'utf8');
    const ext = getExtension(resolved);
    const vtt = convertToWebVtt(raw, ext);
    res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
    res.send(vtt);
  } catch {
    res.status(404).send('Subtitle not found');
  }
}

function extractSubLanguage(filename: string): string {
  const parts = filename.split('.');
  if (parts.length >= 3) {
    const candidate = parts[parts.length - 2].toLowerCase();
    if (candidate.length >= 2 && candidate.length <= 5) {
      return candidate;
    }
  }
  return 'en';
}
