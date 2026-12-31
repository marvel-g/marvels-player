import fs from 'node:fs/promises';
import path from 'node:path';
import type { MediaSource } from '../../src/types.ts';

const DATA_DIR = path.resolve(process.cwd(), 'server', 'data');
const SOURCES_FILE = path.join(DATA_DIR, 'sources.json');

let cachedSources: MediaSource[] | null = null;

async function ensureDataDir(): Promise<void> {
  await fs.mkdir(DATA_DIR, { recursive: true });
}

export async function getStoredSources(): Promise<MediaSource[]> {
  if (cachedSources) return cachedSources;
  try {
    const raw = await fs.readFile(SOURCES_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    cachedSources = Array.isArray(parsed) ? parsed : [];
  } catch {
    cachedSources = [];
  }
  return cachedSources;
}

export async function saveStoredSources(sources: MediaSource[]): Promise<void> {
  cachedSources = sources;
  await ensureDataDir();
  await fs.writeFile(SOURCES_FILE, JSON.stringify(sources, null, 2), 'utf8');
}

export async function addOrUpdateSource(source: MediaSource): Promise<MediaSource[]> {
  const list = await getStoredSources();
  const idx = list.findIndex(
    (s) => s.id === source.id || (s.kind === source.kind && s.target.toLowerCase() === source.target.toLowerCase()),
  );
  if (idx >= 0) {
    list[idx] = { ...list[idx], ...source };
  } else {
    list.unshift(source);
  }
  await saveStoredSources(list);
  return list;
}

export async function removeStoredSource(id: string): Promise<MediaSource[]> {
  const list = await getStoredSources();
  const next = list.filter((s) => s.id !== id);
  await saveStoredSources(next);
  return next;
}

export async function isLocalPathAllowed(targetPath: string): Promise<boolean> {
  const resolved = path.resolve(targetPath);
  const sources = await getStoredSources();
  return sources.some((s) => {
    if (s.kind !== 'local-path') return false;
    const root = path.resolve(s.target);
    const normResolved = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    const normRoot = process.platform === 'win32' ? root.toLowerCase() : root;
    return (
      normResolved === normRoot ||
      normResolved.startsWith(normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep)
    );
  });
}
