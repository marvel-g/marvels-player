import React from 'react';
import {
  ArrowLeft,
  ChevronRight,
  Clock,
  Cloud,
  File as FileIcon,
  FileVideo,
  Folder,
  FolderPlus,
  Globe,
  Grid,
  HardDrive,
  History,
  Home,
  Laptop,
  List,
  ListPlus,
  Loader2,
  Menu,
  Play,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Star,
  Subtitles,
  Trash2,
  Upload,
} from 'lucide-react';
import { AddSourceModal } from './components/AddSourceModal';
import { SettingsModal } from './components/SettingsModal';
import { UpdateBanner } from './components/UpdateBanner';
import { VideoPlayer, type PlayerViewMode } from './components/VideoPlayer';
import type {
  MediaEntry,
  MediaSource,
  PlayerConfig,
  SubtitleTrackInfo,
  WatchProgress,
} from './types';
import {
  checkForOtaUpdate,
  fetchServerSources,
  listSourceDirectory,
  removeServerSource,
  searchLocalSource,
} from './utils/api';
import { isAndroidNative, MarvelMedia } from './utils/nativeAndroid';
import {
  refreshGoogleTokenSilently,
  signInWithGoogle,
  signOutGoogle,
  syncOAuthSessionToServer,
} from './utils/googleAuth';
import { NATIVE_VERSION, type OtaManifest } from './version';
import {
  browserFolderToSource,
  deleteBrowserDirHandle,
  listBrowserDirectory,
  loadBrowserDirHandles,
  loadConfig,
  loadFavorites,
  loadProgressMap,
  saveConfig,
  saveFavorites,
  saveWatchProgress,
  verifyDirPermission,
  type StoredBrowserFolder,
} from './utils/browserStorage';
import { formatBytes, formatDate, formatTime, getFileBase, getFileExt, isSubtitleFilename, isVideoFilename } from './utils/format';

type NavView = 'home' | 'source' | 'continue' | 'favorites';

interface Crumb {
  label: string;
  path: string;
  browserHandle?: FileSystemDirectoryHandle;
}

export const App: React.FC = () => {
  const [config, setConfig] = React.useState<PlayerConfig>(loadConfig);
  const [sidebarOpen, setSidebarOpen] = React.useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth > 900 : true,
  );
  const [serverSources, setServerSources] = React.useState<MediaSource[]>([]);
  const [browserFolders, setBrowserFolders] = React.useState<
    Array<{ folder: StoredBrowserFolder; granted: boolean }>
  >([]);

  const [navView, setNavView] = React.useState<NavView>('home');
  const [activeSource, setActiveSource] = React.useState<MediaSource | null>(null);
  const [breadcrumbs, setBreadcrumbs] = React.useState<Crumb[]>([]);
  const [entries, setEntries] = React.useState<MediaEntry[]>([]);
  const [folderSubtitles, setFolderSubtitles] = React.useState<SubtitleTrackInfo[]>([]);
  const [loadingDir, setLoadingDir] = React.useState(false);
  const [dirError, setDirError] = React.useState<string | null>(null);

  // Filters & view controls
  const [viewLayout, setViewLayout] = React.useState<'grid' | 'list'>('grid');
  const [searchQuery, setSearchQuery] = React.useState('');
  const [deepSearchResults, setDeepSearchResults] = React.useState<MediaEntry[] | null>(null);
  const [filterKind, setFilterKind] = React.useState<'all' | 'folder' | 'video' | 'unwatched'>('all');
  const [sortBy, setSortBy] = React.useState<'name' | 'size' | 'date'>('name');

  // Player state
  const [playingEntry, setPlayingEntry] = React.useState<MediaEntry | null>(null);
  const [playerViewMode, setPlayerViewMode] = React.useState<PlayerViewMode>('stage');
  const [queue, setQueue] = React.useState<MediaEntry[]>([]);
  const [repeatMode, setRepeatMode] = React.useState<'off' | 'one' | 'all'>('off');
  const [shuffle, setShuffle] = React.useState(false);

  // Persisted user data
  const [progressMap, setProgressMap] = React.useState<Record<string, WatchProgress>>(loadProgressMap);
  const [favorites, setFavorites] = React.useState<string[]>(loadFavorites);

  // Modals & drag state
  const [addModalOpen, setAddModalOpen] = React.useState(false);
  const [settingsOpen, setSettingsOpen] = React.useState(false);
  const [isDraggingFiles, setIsDraggingFiles] = React.useState(false);
  const fileInputRef = React.useRef<HTMLInputElement>(null);

  // OTA Update state
  const [availableUpdate, setAvailableUpdate] = React.useState<OtaManifest | null>(null);
  const [updatingApp, setUpdatingApp] = React.useState(false);
  const [updateError, setUpdateError] = React.useState<string | null>(null);

  const configRef = React.useRef(config);
  configRef.current = config;

  const updateConfig = React.useCallback((updater: (prev: PlayerConfig) => PlayerConfig) => {
    setConfig((prev) => {
      const next = updater(prev);
      saveConfig(next);
      return next;
    });
  }, []);

  const handleRefreshOAuth = React.useCallback(
    async (staleToken?: string): Promise<string | null> => {
      const res = await refreshGoogleTokenSilently(configRef.current, staleToken);
      if (!res) return null;
      updateConfig((prev) => ({
        ...prev,
        gdriveOAuthToken: res.accessToken,
        gdriveOAuthExpiresAt: res.expiresAt,
        gdriveAuthUser: res.user ?? prev.gdriveAuthUser,
      }));
      return res.accessToken;
    },
    [updateConfig],
  );

  const handleGoogleSignIn = React.useCallback(
    async (webClientIdOverride?: string) => {
      const cfg = webClientIdOverride !== undefined
        ? { ...configRef.current, gdriveWebClientId: webClientIdOverride }
        : configRef.current;
      const res = await signInWithGoogle(cfg);
      updateConfig((prev) => ({
        ...prev,
        ...(webClientIdOverride !== undefined ? { gdriveWebClientId: webClientIdOverride } : {}),
        gdriveOAuthToken: res.accessToken,
        gdriveOAuthExpiresAt: res.expiresAt,
        gdriveAuthUser: res.user,
      }));
      return res;
    },
    [updateConfig],
  );

  const handleGoogleSignOut = React.useCallback(async () => {
    await signOutGoogle(configRef.current);
    updateConfig((prev) => ({
      ...prev,
      gdriveOAuthToken: '',
      gdriveOAuthExpiresAt: 0,
      gdriveAuthUser: null,
    }));
  }, [updateConfig]);

  // Proactive silent Google OAuth token refresh (~8 min before 1h expiry + wake from background)
  React.useEffect(() => {
    if (config.gdriveOAuthToken) {
      syncOAuthSessionToServer(config.gdriveOAuthToken, config.gdriveOAuthExpiresAt || 0);
    }
    if (!config.gdriveAuthUser) return;

    const msLeft = (config.gdriveOAuthExpiresAt || 0) - Date.now();
    const refreshIn = msLeft <= 8 * 60 * 1000 ? 1000 : Math.max(30_000, msLeft - 8 * 60 * 1000);
    const timer = window.setTimeout(() => {
      handleRefreshOAuth();
    }, refreshIn);

    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        const remaining = (configRef.current.gdriveOAuthExpiresAt || 0) - Date.now();
        if (remaining <= 10 * 60 * 1000) {
          handleRefreshOAuth();
        }
      }
    };
    document.addEventListener('visibilitychange', onVisible);

    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [config.gdriveAuthUser, config.gdriveOAuthExpiresAt, config.gdriveOAuthToken, handleRefreshOAuth]);

  const runUpdateCheck = React.useCallback(async (showUpToDateMsg = false): Promise<string> => {
    try {
      const res = await checkForOtaUpdate();
      if (res.updateAvailable && res.manifest) {
        setAvailableUpdate(res.manifest);
        return `Update v${res.manifest.version} (#${res.manifest.buildNumber}) is available!`;
      }
      return showUpToDateMsg ? 'You are already on the latest version.' : '';
    } catch {
      return showUpToDateMsg ? 'Could not reach GitHub Releases right now.' : '';
    }
  }, []);

  const handleUpdateNow = React.useCallback(async () => {
    if (!availableUpdate) return;
    setUpdatingApp(true);
    setUpdateError(null);
    try {
      if (isAndroidNative()) {
        const forceApk =
          (availableUpdate.minNativeVersion ?? 1) > NATIVE_VERSION ||
          !availableUpdate.bundleUrl;
        const result = await MarvelMedia.installOtaUpdate({
          bundleUrl: availableUpdate.bundleUrl,
          apkUrl: availableUpdate.apkUrl,
          version: availableUpdate.version,
          buildNumber: availableUpdate.buildNumber,
          forceApk,
        });
        if (result.mode === 'bundle' && result.applied) {
          setAvailableUpdate(null);
        }
      } else {
        const url =
          availableUpdate.apkUrl ||
          'https://github.com/marvel-g/marvels-player/releases/latest';
        window.open(url, '_blank', 'noopener,noreferrer');
      }
    } catch (err) {
      setUpdateError(err instanceof Error ? err.message : 'Update installation failed');
    } finally {
      setUpdatingApp(false);
    }
  }, [availableUpdate]);

  const refreshBrowserFolders = React.useCallback(async () => {
    const folders = await loadBrowserDirHandles();
    const withStatus = await Promise.all(
      folders.map(async (f) => ({
        folder: f,
        granted: await verifyDirPermission(f.handle, false),
      })),
    );
    setBrowserFolders(withStatus);
  }, []);

  const refreshAllSources = React.useCallback(async () => {
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const list = await fetchServerSources();
        setServerSources(list);
        break;
      } catch {
        if (attempt < 3) {
          await new Promise((r) => setTimeout(r, 250));
        }
      }
    }
    await refreshBrowserFolders();
  }, [refreshBrowserFolders]);

  React.useEffect(() => {
    refreshAllSources();
    let cancelled = false;
    const timers: number[] = [];

    const checkWithRetries = async (attempt: number) => {
      if (cancelled) return;
      try {
        const res = await checkForOtaUpdate();
        if (cancelled) return;
        if (res.updateAvailable && res.manifest) {
          setAvailableUpdate(res.manifest);
          return;
        }
        if (res.manifest) return;
      } catch {
        // Retry if local server or network wasn't ready on cold launch
      }
      if (attempt < 3) {
        const delay = attempt === 0 ? 1800 : 4000;
        timers.push(window.setTimeout(() => checkWithRetries(attempt + 1), delay));
      }
    };

    timers.push(window.setTimeout(() => checkWithRetries(0), 500));

    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        runUpdateCheck(false);
      }
    };
    document.addEventListener('visibilitychange', onVisible);

    return () => {
      cancelled = true;
      timers.forEach((id) => window.clearTimeout(id));
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [refreshAllSources, runUpdateCheck]);

  const allSources = React.useMemo<MediaSource[]>(() => {
    const bSources = browserFolders.map((bf) => browserFolderToSource(bf.folder, bf.granted));
    return [...serverSources, ...bSources].sort((a, b) => b.addedAt - a.addedAt);
  }, [serverSources, browserFolders]);

  const loadDirectory = React.useCallback(
    async (source: MediaSource, targetPath: string, handle?: FileSystemDirectoryHandle) => {
      setLoadingDir(true);
      setDirError(null);
      setDeepSearchResults(null);

      try {
        if (source.kind === 'browser-dir') {
          let dirHandle = handle;
          if (!dirHandle) {
            const match = browserFolders.find((b) => b.folder.id === source.id);
            if (!match) throw new Error('Browser folder handle no longer exists.');
            const ok = await verifyDirPermission(match.folder.handle, true);
            if (!ok) throw new Error('Permission to read this folder was declined.');
            dirHandle = match.folder.handle;
            await refreshBrowserFolders();
          }
          const data = await listBrowserDirectory(source.id, dirHandle, targetPath);
          setEntries(data.entries);
          setFolderSubtitles(data.subtitles);
        } else {
          const data = await listSourceDirectory(source, targetPath, config);
          setEntries(data.entries);
          setFolderSubtitles(data.subtitles);
        }
      } catch (err) {
        setEntries([]);
        setFolderSubtitles([]);
        setDirError(err instanceof Error ? err.message : 'Failed to load folder contents');
      } finally {
        setLoadingDir(false);
      }
    },
    [browserFolders, config, refreshBrowserFolders],
  );

  const openSourceRoot = React.useCallback(
    async (source: MediaSource) => {
      setNavView('source');
      setActiveSource(source);
      setSearchQuery('');
      setFilterKind('all');

      if (source.kind === 'browser-dir') {
        const match = browserFolders.find((b) => b.folder.id === source.id);
        setBreadcrumbs([{ label: source.name, path: '', browserHandle: match?.folder.handle }]);
        await loadDirectory(source, '', match?.folder.handle);
      } else {
        setBreadcrumbs([{ label: source.name, path: source.target }]);
        await loadDirectory(source, source.target);
      }
    },
    [browserFolders, loadDirectory],
  );

  const openSubfolder = React.useCallback(
    async (folderEntry: MediaEntry) => {
      if (!activeSource) return;
      const handle =
        folderEntry.sourceKind === 'browser-dir'
          ? (folderEntry.browserHandle as FileSystemDirectoryHandle)
          : undefined;
      setBreadcrumbs((prev) => [
        ...prev,
        { label: folderEntry.name, path: folderEntry.path, browserHandle: handle },
      ]);
      setSearchQuery('');
      await loadDirectory(activeSource, folderEntry.path, handle);
    },
    [activeSource, loadDirectory],
  );

  const navigateBreadcrumb = React.useCallback(
    async (index: number) => {
      if (!activeSource) return;
      const target = breadcrumbs[index];
      if (!target) return;
      setBreadcrumbs((prev) => prev.slice(0, index + 1));
      setSearchQuery('');
      await loadDirectory(activeSource, target.path, target.browserHandle);
    },
    [activeSource, breadcrumbs, loadDirectory],
  );

  const handleRemoveSource = async (source: MediaSource, e: React.MouseEvent) => {
    e.stopPropagation();
    if (source.kind === 'browser-dir') {
      await deleteBrowserDirHandle(source.id);
      await refreshBrowserFolders();
    } else {
      const next = await removeServerSource(source.id);
      setServerSources(next);
    }
    if (activeSource?.id === source.id) {
      setActiveSource(null);
      setNavView('home');
      setEntries([]);
    }
  };

  // Play video & populate queue with sibling videos in folder
  const playVideoEntry = React.useCallback(
    (entry: MediaEntry, customQueue?: MediaEntry[]) => {
      setPlayingEntry(entry);
      setPlayerViewMode('stage');
      if (customQueue && customQueue.length > 0) {
        setQueue(customQueue);
      } else {
        const currentVideos = entries.filter((e) => e.kind === 'video');
        if (currentVideos.some((v) => v.id === entry.id)) {
          setQueue(currentVideos);
        } else {
          setQueue((prev) => (prev.some((p) => p.id === entry.id) ? prev : [...prev, entry]));
        }
      }
    },
    [entries],
  );

  const handleLocalFilesOpened = (files: FileList | File[]) => {
    const arr = Array.from(files);
    const videos = arr.filter((f) => isVideoFilename(f.name) || f.type.startsWith('video/'));
    const subs = arr.filter((f) => isSubtitleFilename(f.name));

    const subTracks: SubtitleTrackInfo[] = subs.map((s) => {
      const ext = getFileExt(s.name).replace('.', '');
      return {
        id: `drop-sub:${s.name}:${Date.now()}`,
        label: s.name,
        language: 'en',
        url: URL.createObjectURL(s),
        format: ext === 'vtt' || ext === 'ass' ? ext : 'srt',
      };
    });

    const videoEntries: MediaEntry[] = videos.map((v) => {
      const base = getFileBase(v.name).toLowerCase();
      const matchedSubs = subTracks.filter((s) => getFileBase(s.label).toLowerCase().startsWith(base));
      return {
        id: `drop:${v.name}:${v.size}:${v.lastModified}`,
        sourceId: 'local-drop',
        sourceKind: 'local-path',
        name: v.name,
        kind: 'video',
        path: v.name,
        parentPath: 'Dropped Files',
        size: v.size,
        modifiedAt: v.lastModified,
        extension: getFileExt(v.name),
        mimeType: v.type || 'video/mp4',
        streamUrl: URL.createObjectURL(v),
        subtitles: matchedSubs.length > 0 ? matchedSubs : subTracks,
      };
    });

    if (videoEntries.length > 0) {
      playVideoEntry(videoEntries[0], videoEntries);
    }
  };

  const handleDeepLocalSearch = async () => {
    if (!activeSource || activeSource.kind !== 'local-path' || !searchQuery.trim()) return;
    setLoadingDir(true);
    try {
      const found = await searchLocalSource(activeSource, searchQuery);
      setDeepSearchResults(found);
    } catch (err) {
      setDirError(err instanceof Error ? err.message : 'Search failed');
    } finally {
      setLoadingDir(false);
    }
  };

  const displayedEntries = React.useMemo(() => {
    const baseList = deepSearchResults ?? entries;
    const q = searchQuery.trim().toLowerCase();

    const filtered = baseList.filter((item) => {
      if (q && !deepSearchResults && !item.name.toLowerCase().includes(q)) return false;
      if (filterKind === 'folder') return item.kind === 'folder';
      if (filterKind === 'video') return item.kind === 'video';
      if (filterKind === 'unwatched') {
        if (item.kind !== 'video') return false;
        return !progressMap[item.id]?.completed;
      }
      return true;
    });

    return [...filtered].sort((a, b) => {
      if (a.kind !== b.kind) {
        if (a.kind === 'folder') return -1;
        if (b.kind === 'folder') return 1;
        if (a.kind === 'video') return -1;
        if (b.kind === 'video') return 1;
      }
      if (sortBy === 'size') return (b.size || 0) - (a.size || 0);
      if (sortBy === 'date') return (b.modifiedAt || 0) - (a.modifiedAt || 0);
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
    });
  }, [deepSearchResults, entries, searchQuery, filterKind, sortBy, progressMap]);

  const continueWatchingList = React.useMemo(() => {
    return Object.values(progressMap)
      .filter((p) => !p.completed && p.currentTime > 5 && p.streamUrl)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }, [progressMap]);

  const toggleFavorite = (entryId: string) => {
    setFavorites((prev) => {
      const next = prev.includes(entryId) ? prev.filter((id) => id !== entryId) : [entryId, ...prev];
      saveFavorites(next);
      return next;
    });
  };

  const sourceIcon = (kind: MediaSource['kind']) => {
    if (kind === 'gdrive') return <Cloud size={15} color="#fda4af" />;
    if (kind === 'local-path') return <HardDrive size={15} color="#f87171" />;
    if (kind === 'browser-dir') return <Laptop size={15} color="#fb7185" />;
    return <Globe size={15} color="#fbbf24" />;
  };

  const showFullStagePlayer = Boolean(playingEntry && playerViewMode !== 'mini');

  const closeMobileSidebar = React.useCallback(() => {
    if (typeof window !== 'undefined' && window.innerWidth <= 900) {
      setSidebarOpen(false);
    }
  }, []);

  const goHome = React.useCallback(() => {
    setNavView('home');
    setActiveSource(null);
    setBreadcrumbs([]);
    setDirError(null);
    if (playingEntry && playerViewMode !== 'mini') {
      setPlayerViewMode('mini');
    }
    closeMobileSidebar();
  }, [playingEntry, playerViewMode, closeMobileSidebar]);

  React.useEffect(() => {
    const handler = (): boolean => {
      if (addModalOpen) {
        setAddModalOpen(false);
        return true;
      }
      if (settingsOpen) {
        setSettingsOpen(false);
        return true;
      }
      if (typeof window !== 'undefined' && window.innerWidth <= 900 && sidebarOpen) {
        setSidebarOpen(false);
        return true;
      }
      if ((window as unknown as { __marvelExitFullscreen?: () => boolean }).__marvelExitFullscreen?.()) {
        return true;
      }
      if (showFullStagePlayer) {
        setPlayerViewMode('mini');
        return true;
      }
      if (navView === 'source' && breadcrumbs.length > 1) {
        navigateBreadcrumb(breadcrumbs.length - 2);
        return true;
      }
      if (navView !== 'home') {
        goHome();
        return true;
      }
      return false;
    };
    (window as unknown as { __marvelHandleBack?: () => boolean }).__marvelHandleBack = handler;
    return () => {
      delete (window as unknown as { __marvelHandleBack?: () => boolean }).__marvelHandleBack;
    };
  }, [addModalOpen, settingsOpen, sidebarOpen, showFullStagePlayer, navView, breadcrumbs, navigateBreadcrumb, goHome]);

  return (
    <div
      className={`app-shell ${!sidebarOpen ? 'sidebar-collapsed' : ''} ${sidebarOpen ? 'mobile-sidebar-open' : ''}`}
      onDragOver={(e) => {
        e.preventDefault();
        setIsDraggingFiles(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setIsDraggingFiles(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setIsDraggingFiles(false);
        if (e.dataTransfer.files?.length > 0) {
          handleLocalFilesOpened(e.dataTransfer.files);
        }
      }}
    >
      {/* Hidden input for quick local file opening */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept="video/*,.mkv,.avi,.mov,.flv,.wmv,.m3u8,.srt,.vtt,.ass"
        style={{ display: 'none' }}
        onChange={(e) => {
          if (e.target.files?.length) handleLocalFilesOpened(e.target.files);
          e.target.value = '';
        }}
      />

      {/* Mobile Sidebar Backdrop */}
      {!(showFullStagePlayer && playerViewMode === 'theater') && (
        <div className="mobile-sidebar-backdrop" onClick={() => setSidebarOpen(false)} />
      )}

      {/* Sidebar: Granted Drives & Folders */}
      {!(showFullStagePlayer && playerViewMode === 'theater') && (
        <aside className="sidebar">
          <div style={{ padding: '16px 16px 12px', borderBottom: '1px solid var(--border)' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
                <div
                  style={{
                    width: 36,
                    height: 36,
                    borderRadius: 10,
                    background: 'rgba(255, 255, 255, 0.05)',
                    border: '1px solid rgba(248, 113, 113, 0.3)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    padding: 4,
                    boxShadow: '0 4px 14px rgba(239, 68, 68, 0.25)',
                  }}
                >
                  <img
                    src="/logo.png"
                    alt="Marvel's Player logo"
                    style={{ width: '100%', height: '100%', objectFit: 'contain' }}
                  />
                </div>
                <div>
                  <div style={{ fontWeight: 700, fontSize: 15, letterSpacing: '-0.02em' }}>Marvel&apos;s Player</div>
                  <div style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>Pro Media &amp; Drive Player</div>
                </div>
              </div>
            </div>

            <button
              className="btn btn-primary"
              style={{ width: '100%', padding: '9px 12px' }}
              onClick={() => {
                closeMobileSidebar();
                setAddModalOpen(true);
              }}
            >
              <FolderPlus size={15} /> Grant Drive / Folder
            </button>
          </div>

          <div style={{ flex: 1, overflowY: 'auto', padding: '12px 10px', display: 'flex', flexDirection: 'column', gap: 16 }}>
            {/* Library Views */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
              <div style={{ fontSize: 10.5, fontWeight: 700, color: 'var(--text-muted)', padding: '0 8px 4px', textTransform: 'uppercase' }}>
                Library
              </div>
              <button
                className={`btn btn-ghost ${navView === 'home' ? 'btn-primary' : ''}`}
                style={{ justifyContent: 'flex-start', padding: '8px 10px' }}
                onClick={goHome}
              >
                <Home size={15} /> All Granted Folders ({allSources.length})
              </button>
              <button
                className={`btn btn-ghost ${navView === 'continue' ? 'btn-primary' : ''}`}
                style={{ justifyContent: 'flex-start', padding: '8px 10px' }}
                onClick={() => {
                  setNavView('continue');
                  setActiveSource(null);
                  if (playingEntry && playerViewMode !== 'mini') setPlayerViewMode('mini');
                  closeMobileSidebar();
                }}
              >
                <History size={15} /> Continue Watching ({continueWatchingList.length})
              </button>
              <button
                className={`btn btn-ghost ${navView === 'favorites' ? 'btn-primary' : ''}`}
                style={{ justifyContent: 'flex-start', padding: '8px 10px' }}
                onClick={() => {
                  setNavView('favorites');
                  setActiveSource(null);
                  if (playingEntry && playerViewMode !== 'mini') setPlayerViewMode('mini');
                  closeMobileSidebar();
                }}
              >
                <Star size={15} /> Favorites ({favorites.length})
              </button>
            </div>

            {/* Granted Drives & Folders List */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  padding: '0 8px 4px',
                }}
              >
                <span style={{ fontSize: 10.5, fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase' }}>
                  Granted Drives &amp; Folders
                </span>
                <button
                  className="btn btn-ghost btn-icon"
                  style={{ padding: 3 }}
                  onClick={() => setAddModalOpen(true)}
                  title="Add Drive / Folder"
                >
                  <Plus size={13} />
                </button>
              </div>

              {allSources.length === 0 ? (
                <div
                  style={{
                    margin: '4px 6px',
                    padding: 12,
                    borderRadius: 12,
                    border: '1px dashed var(--border-strong)',
                    fontSize: 12,
                    color: 'var(--text-muted)',
                    lineHeight: 1.45,
                  }}
                >
                  No folders granted yet. Click <strong>Grant Drive / Folder</strong> above to connect a Google Drive
                  link or local folder.
                </div>
              ) : (
                allSources.map((src) => {
                  const isActive = navView === 'source' && activeSource?.id === src.id;
                  return (
                    <div
                      key={src.id}
                      onClick={() => {
                        if (playingEntry && playerViewMode !== 'mini') setPlayerViewMode('mini');
                        closeMobileSidebar();
                        openSourceRoot(src);
                      }}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        padding: '8px 10px',
                        borderRadius: 10,
                        cursor: 'pointer',
                        background: isActive ? 'rgba(239, 68, 68, 0.2)' : 'transparent',
                        border: isActive ? '1px solid rgba(248, 113, 113, 0.48)' : '1px solid transparent',
                        transition: 'background 0.14s ease',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 9, minWidth: 0, flex: 1 }}>
                        {sourceIcon(src.kind)}
                        <div style={{ minWidth: 0 }}>
                          <div
                            style={{
                              fontSize: 13,
                              fontWeight: 500,
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {src.name}
                          </div>
                          <div
                            style={{
                              fontSize: 10.5,
                              color: src.needsPermission ? '#fbbf24' : 'var(--text-muted)',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {src.subtitle}
                          </div>
                        </div>
                      </div>
                      <button
                        className="btn btn-ghost btn-icon"
                        style={{ padding: 4, opacity: 0.65 }}
                        onClick={(e) => handleRemoveSource(src, e)}
                        title="Revoke / Remove from Browser"
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          <div style={{ padding: 12, borderTop: '1px solid var(--border)', display: 'flex', gap: 8 }}>
            <button className="btn" style={{ flex: 1, fontSize: 12 }} onClick={() => fileInputRef.current?.click()}>
              <Upload size={14} /> Open File
            </button>
            <button className="btn btn-icon" onClick={() => setSettingsOpen(true)} title="Settings">
              <Settings size={16} />
            </button>
          </div>
        </aside>
      )}

      {/* Main Content Area */}
      <main className="main-pane">
        {/* Browser View (remains mounted; hidden when player is in full stage/theater) */}
        <div
          style={{
            display: showFullStagePlayer ? 'none' : 'flex',
            flexDirection: 'column',
            flex: 1,
            minHeight: 0,
          }}
        >
            {/* Top Bar */}
            <header className="topbar">
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0, flex: 1 }}>
                <button
                  className="btn btn-ghost btn-icon"
                  onClick={() => setSidebarOpen((o) => !o)}
                  title="Toggle Sidebar"
                >
                  <Menu size={18} />
                </button>

                {navView !== 'home' && (
                  <button
                    className="btn btn-ghost btn-icon"
                    onClick={goHome}
                    title="Back to Home"
                  >
                    <Home size={17} />
                  </button>
                )}

                {navView === 'source' && activeSource ? (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, overflowX: 'auto' }}>
                    <button
                      className="btn btn-ghost btn-icon"
                      onClick={() =>
                        breadcrumbs.length > 1
                          ? navigateBreadcrumb(breadcrumbs.length - 2)
                          : goHome()
                      }
                      title={breadcrumbs.length > 1 ? 'Parent Folder' : 'Back to Home'}
                    >
                      <ArrowLeft size={16} />
                    </button>
                    {breadcrumbs.map((c, idx) => (
                      <React.Fragment key={`${c.path}-${idx}`}>
                        {idx > 0 && <ChevronRight size={14} color="var(--text-muted)" />}
                        <button
                          className="btn btn-ghost"
                          style={{
                            padding: '4px 8px',
                            fontSize: 13,
                            fontWeight: idx === breadcrumbs.length - 1 ? 600 : 400,
                            color: idx === breadcrumbs.length - 1 ? 'var(--text-primary)' : 'var(--text-secondary)',
                          }}
                          onClick={() => navigateBreadcrumb(idx)}
                        >
                          {c.label}
                        </button>
                      </React.Fragment>
                    ))}
                  </div>
                ) : (
                  <div style={{ fontSize: 15, fontWeight: 600 }}>
                    {navView === 'home' && 'Granted Drives & Folders'}
                    {navView === 'continue' && 'Continue Watching'}
                    {navView === 'favorites' && 'Favorite Videos'}
                  </div>
                )}
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                {navView === 'source' && (
                  <>
                    <div style={{ position: 'relative', flex: '1 1 150px', minWidth: 130, maxWidth: 230 }}>
                      <Search
                        size={14}
                        style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)' }}
                      />
                      <input
                        className="input-field"
                        style={{ paddingLeft: 30, paddingRight: 10, height: 34 }}
                        placeholder={activeSource?.kind === 'local-path' ? 'Filter or Enter deep search...' : 'Filter folder...'}
                        value={searchQuery}
                        onChange={(e) => {
                          setSearchQuery(e.target.value);
                          if (!e.target.value) setDeepSearchResults(null);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && activeSource?.kind === 'local-path') {
                            handleDeepLocalSearch();
                          }
                        }}
                      />
                    </div>

                    <button
                      className="btn btn-ghost btn-icon"
                      onClick={() => {
                        const curr = breadcrumbs[breadcrumbs.length - 1];
                        if (activeSource && curr) loadDirectory(activeSource, curr.path, curr.browserHandle);
                      }}
                      title="Refresh Folder"
                    >
                      <RefreshCw size={15} />
                    </button>

                    <button
                      className="btn btn-ghost btn-icon"
                      onClick={() => setViewLayout((v) => (v === 'grid' ? 'list' : 'grid'))}
                      title="Switch Grid / List View"
                    >
                      {viewLayout === 'grid' ? <List size={16} /> : <Grid size={16} />}
                    </button>
                  </>
                )}

                {playingEntry && (
                  <button
                    className="btn btn-primary"
                    style={{ padding: '6px 12px' }}
                    onClick={() => setPlayerViewMode('stage')}
                  >
                    <Play size={14} /> Return to Player
                  </button>
                )}
              </div>
            </header>

            {/* Browser Scrollable Body */}
            <div className="content-scroll" style={{ padding: 22 }}>
              {/* HOME VIEW: Shows all folders & drives we gave access to */}
              {navView === 'home' && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 28, maxWidth: 1320, margin: '0 auto' }}>
                  {/* Hero banner if empty or quick actions */}
                  <div
                    style={{
                      background: 'linear-gradient(135deg, rgba(239, 68, 68, 0.2), rgba(153, 27, 27, 0.14))',
                      border: '1px solid rgba(248, 113, 113, 0.3)',
                      borderRadius: 18,
                      padding: '22px 24px',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 18,
                      flexWrap: 'wrap',
                    }}
                  >
                    <div>
                      <h1 style={{ margin: 0, fontSize: 21, fontWeight: 700, letterSpacing: '-0.02em' }}>
                        Your Drives, Folders &amp; Cloud Links — Ready to Play
                      </h1>
                      <p style={{ margin: '6px 0 0', fontSize: 13.5, color: 'var(--text-secondary)', maxWidth: 660 }}>
                        Give access to any Google Drive folder/file link, local drive folder, or web directory. Browse
                        subfolders right inside the player and stream with 10-band EQ, 300% boost, custom subtitles, A-B
                        looping, and frame-accurate controls.
                      </p>
                    </div>
                    <div style={{ display: 'flex', gap: 10 }}>
                      <button className="btn btn-primary" onClick={() => setAddModalOpen(true)}>
                        <FolderPlus size={16} /> Grant Drive / Folder Link
                      </button>
                      <button className="btn" onClick={() => fileInputRef.current?.click()}>
                        <Upload size={15} /> Open Local Video
                      </button>
                    </div>
                  </div>

                  {/* Granted Folders & Drives Grid */}
                  <section>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14 }}>
                      <h2 style={{ margin: 0, fontSize: 15, fontWeight: 600 }}>
                        Granted Drives &amp; Folders ({allSources.length})
                      </h2>
                      <button className="btn" style={{ fontSize: 12 }} onClick={() => setAddModalOpen(true)}>
                        <Plus size={14} /> Add Another
                      </button>
                    </div>

                    {allSources.length === 0 ? (
                      <div
                        style={{
                          padding: 40,
                          borderRadius: 16,
                          border: '1px dashed var(--border-strong)',
                          textAlign: 'center',
                          color: 'var(--text-secondary)',
                        }}
                      >
                        <Folder size={36} color="var(--accent-bright)" style={{ marginBottom: 10 }} />
                        <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--text-primary)', marginBottom: 6 }}>
                          No Drives or Folders Granted Yet
                        </div>
                        <div style={{ fontSize: 13, marginBottom: 16 }}>
                          Paste a Google Drive link or pick a local folder to browse and play videos. You can also drag
                          &amp; drop video files anywhere on this window.
                        </div>
                        <button className="btn btn-primary" onClick={() => setAddModalOpen(true)}>
                          <FolderPlus size={15} /> Grant Access Now
                        </button>
                      </div>
                    ) : (
                      <div className="card-grid">
                        {allSources.map((src) => (
                          <div
                            key={src.id}
                            className="media-card"
                            style={{ padding: 16, gap: 10 }}
                            onClick={() => openSourceRoot(src)}
                          >
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                              <div
                                style={{
                                  width: 40,
                                  height: 40,
                                  borderRadius: 11,
                                  background: 'rgba(255,255,255,0.06)',
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                }}
                              >
                                {sourceIcon(src.kind)}
                              </div>
                              <span className="badge badge-accent">
                                {src.kind === 'gdrive'
                                  ? src.isSingleFile
                                    ? 'DRIVE VIDEO'
                                    : 'GOOGLE DRIVE'
                                  : src.kind === 'local-path'
                                    ? 'LOCAL DRIVE'
                                    : src.kind === 'browser-dir'
                                      ? 'BROWSER DIR'
                                      : 'URL SOURCE'}
                              </span>
                            </div>
                            <div>
                              <div style={{ fontWeight: 600, fontSize: 14, marginBottom: 3, wordBreak: 'break-word' }}>
                                {src.name}
                              </div>
                              <div
                                className="mono"
                                style={{
                                  fontSize: 11,
                                  color: src.needsPermission ? '#fbbf24' : 'var(--text-muted)',
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                  whiteSpace: 'nowrap',
                                }}
                              >
                                {src.target}
                              </div>
                            </div>
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 'auto', paddingTop: 6 }}>
                              <span style={{ fontSize: 11.5, color: 'var(--accent-bright)' }}>Open Folder →</span>
                              <button
                                className="btn btn-ghost btn-icon"
                                style={{ padding: 4 }}
                                onClick={(e) => handleRemoveSource(src, e)}
                                title="Remove"
                              >
                                <Trash2 size={13} />
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </section>

                  {/* Continue Watching */}
                  {continueWatchingList.length > 0 && (
                    <section>
                      <h2 style={{ margin: '0 0 14px', fontSize: 15, fontWeight: 600 }}>Continue Watching</h2>
                      <div className="card-grid">
                        {continueWatchingList.slice(0, 8).map((item) => {
                          const pct = item.duration > 0 ? Math.min(100, (item.currentTime / item.duration) * 100) : 0;
                          return (
                            <div
                              key={item.entryId}
                              className="media-card"
                              style={{ padding: 14, gap: 10 }}
                              onClick={() =>
                                playVideoEntry({
                                  id: item.entryId,
                                  sourceId: item.sourceId,
                                  sourceKind: item.sourceKind,
                                  name: item.name,
                                  kind: 'video',
                                  path: item.path,
                                  parentPath: '',
                                  streamUrl: item.streamUrl,
                                })
                              }
                            >
                              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                                <div
                                  style={{
                                    width: 38,
                                    height: 38,
                                    borderRadius: 10,
                                    background: 'rgba(239, 68, 68, 0.2)',
                                    display: 'flex',
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                    flexShrink: 0,
                                  }}
                                >
                                  <Play size={16} color="var(--accent-bright)" />
                                </div>
                                <div style={{ minWidth: 0 }}>
                                  <div
                                    style={{
                                      fontSize: 13,
                                      fontWeight: 600,
                                      overflow: 'hidden',
                                      textOverflow: 'ellipsis',
                                      whiteSpace: 'nowrap',
                                    }}
                                  >
                                    {item.name}
                                  </div>
                                  <div className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                                    {formatTime(item.currentTime)} / {formatTime(item.duration)}
                                  </div>
                                </div>
                              </div>
                              <div style={{ height: 4, borderRadius: 99, background: 'rgba(255,255,255,0.1)', overflow: 'hidden' }}>
                                <div style={{ width: `${pct}%`, height: '100%', background: 'var(--accent-bright)' }} />
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </section>
                  )}
                </div>
              )}

              {/* CONTINUE WATCHING VIEW */}
              {navView === 'continue' && (
                <div style={{ maxWidth: 1320, margin: '0 auto' }}>
                  {continueWatchingList.length === 0 ? (
                    <div style={{ textAlign: 'center', padding: 50, color: 'var(--text-muted)' }}>
                      No partially watched videos yet.
                    </div>
                  ) : (
                    <div className="card-grid">
                      {continueWatchingList.map((item) => {
                        const pct = item.duration > 0 ? (item.currentTime / item.duration) * 100 : 0;
                        return (
                          <div
                            key={item.entryId}
                            className="media-card"
                            style={{ padding: 15, gap: 10 }}
                            onClick={() =>
                              playVideoEntry({
                                id: item.entryId,
                                sourceId: item.sourceId,
                                sourceKind: item.sourceKind,
                                name: item.name,
                                kind: 'video',
                                path: item.path,
                                parentPath: '',
                                streamUrl: item.streamUrl,
                              })
                            }
                          >
                            <div style={{ fontWeight: 600, fontSize: 13.5, wordBreak: 'break-word' }}>{item.name}</div>
                            <div className="mono" style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                              Resume at {formatTime(item.currentTime)} / {formatTime(item.duration)}
                            </div>
                            <div style={{ height: 4, borderRadius: 99, background: 'rgba(255,255,255,0.1)', overflow: 'hidden' }}>
                              <div style={{ width: `${pct}%`, height: '100%', background: 'var(--accent-bright)' }} />
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* FAVORITES VIEW */}
              {navView === 'favorites' && (
                <div style={{ maxWidth: 1320, margin: '0 auto' }}>
                  {favorites.length === 0 ? (
                    <div style={{ textAlign: 'center', padding: 50, color: 'var(--text-muted)' }}>
                      Star any video while browsing or watching to save it here.
                    </div>
                  ) : (
                    <div className="card-grid">
                      {favorites.map((favId) => {
                        const prog = progressMap[favId];
                        return (
                          <div
                            key={favId}
                            className="media-card"
                            style={{ padding: 15, gap: 8 }}
                            onClick={() => {
                              if (prog?.streamUrl) {
                                playVideoEntry({
                                  id: prog.entryId,
                                  sourceId: prog.sourceId,
                                  sourceKind: prog.sourceKind,
                                  name: prog.name,
                                  kind: 'video',
                                  path: prog.path,
                                  parentPath: '',
                                  streamUrl: prog.streamUrl,
                                });
                              }
                            }}
                          >
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                              <Star size={16} fill="#facc15" color="#facc15" />
                              <button
                                className="btn btn-ghost btn-icon"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  toggleFavorite(favId);
                                }}
                              >
                                <Trash2 size={13} />
                              </button>
                            </div>
                            <div style={{ fontWeight: 600, fontSize: 13.5, wordBreak: 'break-word' }}>
                              {prog?.name || favId}
                            </div>
                            {!prog?.streamUrl && (
                              <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                                Open its source folder to stream
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* SOURCE FOLDER & FILE BROWSER */}
              {navView === 'source' && activeSource && (
                <div style={{ maxWidth: 1360, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: 16 }}>
                  {/* Toolbar */}
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      {(['all', 'folder', 'video', 'unwatched'] as const).map((f) => (
                        <button
                          key={f}
                          className={`btn ${filterKind === f ? 'btn-primary' : ''}`}
                          style={{ padding: '5px 11px', fontSize: 12, textTransform: 'capitalize' }}
                          onClick={() => setFilterKind(f)}
                        >
                          {f === 'all' ? `All Files (${entries.length})` : f === 'folder' ? 'Folders' : f === 'video' ? 'Videos' : 'Unwatched'}
                        </button>
                      ))}
                      {displayedEntries.length !== entries.length && (
                        <span className="badge" style={{ marginLeft: 4 }}>
                          Showing {displayedEntries.length}
                        </span>
                      )}
                      {folderSubtitles.length > 0 && (
                        <span className="badge badge-cyan" style={{ marginLeft: 4 }}>
                          <Subtitles size={12} /> {folderSubtitles.length} Subtitles in folder
                        </span>
                      )}
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <select
                        className="input-field"
                        style={{ width: 135, padding: '6px 10px', fontSize: 12 }}
                        value={sortBy}
                        onChange={(e) => setSortBy(e.target.value as 'name' | 'size' | 'date')}
                      >
                        <option value="name">Sort: Name</option>
                        <option value="size">Sort: Size</option>
                        <option value="date">Sort: Modified</option>
                      </select>

                      {displayedEntries.some((e) => e.kind === 'video') && (
                        <button
                          className="btn btn-primary"
                          style={{ padding: '6px 12px', fontSize: 12.5 }}
                          onClick={() => {
                            const vids = displayedEntries.filter((e) => e.kind === 'video');
                            if (vids.length > 0) playVideoEntry(vids[0], vids);
                          }}
                        >
                          <Play size={14} /> Play All ({displayedEntries.filter((e) => e.kind === 'video').length})
                        </button>
                      )}
                    </div>
                  </div>

                  {loadingDir && (
                    <div style={{ padding: 48, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 10, color: 'var(--text-secondary)' }}>
                      <Loader2 size={20} /> Loading folder contents...
                    </div>
                  )}

                  {dirError && !loadingDir && (
                    <div
                      style={{
                        padding: 20,
                        borderRadius: 14,
                        background: 'rgba(244, 63, 94, 0.1)',
                        border: '1px solid rgba(244, 63, 94, 0.3)',
                        color: '#fecdd3',
                        fontSize: 13,
                      }}
                    >
                      <div style={{ fontWeight: 600, marginBottom: 4 }}>Could not access folder</div>
                      <div>{dirError}</div>
                    </div>
                  )}

                  {!loadingDir && !dirError && displayedEntries.length === 0 && (
                    <div style={{ padding: 48, textAlign: 'center', color: 'var(--text-muted)', fontSize: 13.5 }}>
                      No folders or playable video files found here.
                    </div>
                  )}

                  {/* GRID VIEW */}
                  {!loadingDir && !dirError && displayedEntries.length > 0 && viewLayout === 'grid' && (
                    <div className="card-grid">
                      {displayedEntries.map((item) => {
                        const prog = progressMap[item.id];
                        const pct = prog && prog.duration > 0 ? Math.min(100, (prog.currentTime / prog.duration) * 100) : 0;
                        const isFav = favorites.includes(item.id);
                        const isPlayingNow = playingEntry?.id === item.id;

                        if (item.kind === 'folder') {
                          return (
                            <div
                              key={item.id}
                              className="media-card"
                              style={{ padding: 14, gap: 10 }}
                              onClick={() => openSubfolder(item)}
                            >
                              <div style={{ display: 'flex', alignItems: 'center', gap: 11 }}>
                                <div
                                  style={{
                                    width: 42,
                                    height: 42,
                                    borderRadius: 11,
                                    background: 'rgba(239, 68, 68, 0.16)',
                                    display: 'flex',
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                    flexShrink: 0,
                                  }}
                                >
                                  <Folder size={20} color="#f87171" />
                                </div>
                                <div style={{ minWidth: 0 }}>
                                  <div
                                    style={{
                                      fontWeight: 600,
                                      fontSize: 13.5,
                                      overflow: 'hidden',
                                      textOverflow: 'ellipsis',
                                      whiteSpace: 'nowrap',
                                    }}
                                    title={item.name}
                                  >
                                    {item.name}
                                  </div>
                                  <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>Folder</div>
                                </div>
                              </div>
                            </div>
                          );
                        }

                        return (
                          <div
                            key={item.id}
                            className={`media-card ${isPlayingNow ? 'active' : ''}`}
                            onClick={() => playVideoEntry(item)}
                          >
                            {/* Video Thumbnail / Artwork Banner */}
                            <div
                              style={{
                                height: 116,
                                background:
                                  'radial-gradient(circle at 30% 30%, rgba(239, 68, 68, 0.28), rgba(14, 8, 10, 0.96))',
                                position: 'relative',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                overflow: 'hidden',
                              }}
                            >
                              {item.thumbnailUrl ? (
                                <img
                                  src={item.thumbnailUrl}
                                  alt={item.name}
                                  style={{ width: '100%', height: '100%', objectFit: 'cover', opacity: 0.78 }}
                                />
                              ) : item.kind === 'other' ? (
                                <FileIcon size={30} color="rgba(203, 213, 225, 0.72)" />
                              ) : (
                                <FileVideo size={32} color="rgba(252, 165, 165, 0.72)" />
                              )}

                              <div
                                style={{
                                  position: 'absolute',
                                  top: 8,
                                  left: 8,
                                  display: 'flex',
                                  gap: 5,
                                }}
                              >
                                <span className="badge" style={{ background: 'rgba(0,0,0,0.68)', color: '#fff' }}>
                                  {(item.extension || (item.kind === 'other' ? 'FILE' : '.mp4')).replace('.', '').toUpperCase()}
                                </span>
                                {item.subtitles && item.subtitles.length > 0 && (
                                  <span className="badge badge-cyan" style={{ background: 'rgba(0,0,0,0.68)' }}>
                                    CC
                                  </span>
                                )}
                              </div>

                              <button
                                className="btn btn-ghost btn-icon"
                                style={{ position: 'absolute', top: 6, right: 6, background: 'rgba(0,0,0,0.45)' }}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  toggleFavorite(item.id);
                                }}
                                title="Favorite"
                              >
                                <Star size={14} fill={isFav ? '#facc15' : 'none'} color={isFav ? '#facc15' : '#fff'} />
                              </button>

                              {pct > 0 && (
                                <div
                                  style={{
                                    position: 'absolute',
                                    left: 0,
                                    right: 0,
                                    bottom: 0,
                                    height: 4,
                                    background: 'rgba(255,255,255,0.2)',
                                  }}
                                >
                                  <div style={{ width: `${pct}%`, height: '100%', background: 'var(--accent-bright)' }} />
                                </div>
                              )}
                            </div>

                            <div style={{ padding: '11px 13px', display: 'flex', flexDirection: 'column', gap: 6, flex: 1 }}>
                              <div
                                style={{
                                  fontSize: 13,
                                  fontWeight: 600,
                                  lineHeight: 1.35,
                                  display: '-webkit-box',
                                  WebkitLineClamp: 2,
                                  WebkitBoxOrient: 'vertical',
                                  overflow: 'hidden',
                                }}
                                title={item.name}
                              >
                                {item.name}
                              </div>
                              <div
                                style={{
                                  marginTop: 'auto',
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'space-between',
                                  fontSize: 11,
                                  color: 'var(--text-muted)',
                                }}
                              >
                                <span>{formatBytes(item.size)}</span>
                                <button
                                  className="btn btn-ghost btn-icon"
                                  style={{ padding: 4 }}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setQueue((q) => (q.some((x) => x.id === item.id) ? q : [...q, item]));
                                  }}
                                  title="Add to Queue"
                                >
                                  <ListPlus size={14} />
                                </button>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {/* LIST VIEW */}
                  {!loadingDir && !dirError && displayedEntries.length > 0 && viewLayout === 'list' && (
                    <div
                      style={{
                        border: '1px solid var(--border)',
                        borderRadius: 14,
                        overflow: 'hidden',
                        background: 'var(--bg-elevated)',
                      }}
                    >
                      {displayedEntries.map((item) => {
                        const isFav = favorites.includes(item.id);
                        return (
                          <div
                            key={item.id}
                            onClick={() =>
                              item.kind === 'folder' ? openSubfolder(item) : playVideoEntry(item)
                            }
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: 12,
                              padding: '10px 14px',
                              borderBottom: '1px solid var(--border)',
                              cursor: 'pointer',
                              background: playingEntry?.id === item.id ? 'rgba(239, 68, 68, 0.18)' : 'transparent',
                            }}
                          >
                            <div style={{ display: 'flex', alignItems: 'center', gap: 11, minWidth: 0, flex: 1 }}>
                              {item.kind === 'folder' ? (
                                <Folder size={18} color="#f87171" />
                              ) : item.kind === 'other' ? (
                                <FileIcon size={18} color="#cbd5e1" />
                              ) : (
                                <FileVideo size={18} color="#fb7185" />
                              )}
                              <span
                                style={{
                                  fontSize: 13.5,
                                  fontWeight: 500,
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                  whiteSpace: 'nowrap',
                                }}
                              >
                                {item.name}
                              </span>
                            </div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 16, fontSize: 12, color: 'var(--text-muted)' }}>
                              <span className="mono">{formatBytes(item.size)}</span>
                              <span style={{ width: 96, textAlign: 'right' }}>{formatDate(item.modifiedAt)}</span>
                              {item.kind === 'video' && (
                                <div style={{ display: 'flex', gap: 4 }}>
                                  <button
                                    className="btn btn-ghost btn-icon"
                                    style={{ padding: 5 }}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      toggleFavorite(item.id);
                                    }}
                                  >
                                    <Star size={14} fill={isFav ? '#facc15' : 'none'} color={isFav ? '#facc15' : 'currentColor'} />
                                  </button>
                                  <button
                                    className="btn btn-ghost btn-icon"
                                    style={{ padding: 5 }}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setQueue((q) => (q.some((x) => x.id === item.id) ? q : [...q, item]));
                                    }}
                                    title="Add to Queue"
                                  >
                                    <ListPlus size={14} />
                                  </button>
                                </div>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
        </div>

        {/* Single Persistent VideoPlayer instance across Stage / Theater / Mini modes */}
        {playingEntry && (
          <div
            style={
              playerViewMode === 'mini'
                ? { width: 0, height: 0, overflow: 'visible' }
                : { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }
            }
          >
            <VideoPlayer
              entry={playingEntry}
              queue={queue}
              config={config}
              viewMode={playerViewMode}
              onChangeViewMode={setPlayerViewMode}
              onClosePlayer={() => {
                setPlayingEntry(null);
                setPlayerViewMode('stage');
              }}
              onSelectEntry={(next) => setPlayingEntry(next)}
              onRemoveFromQueue={(id) => setQueue((q) => q.filter((x) => x.id !== id))}
              onSaveProgress={(p) => setProgressMap(saveWatchProgress(p))}
              savedProgress={progressMap[playingEntry.id]}
              isFavorite={favorites.includes(playingEntry.id)}
              onToggleFavorite={toggleFavorite}
              repeatMode={repeatMode}
              onCycleRepeat={() =>
                setRepeatMode((m) => (m === 'off' ? 'all' : m === 'all' ? 'one' : 'off'))
              }
              shuffle={shuffle}
              onToggleShuffle={() => setShuffle((s) => !s)}
              onRefreshOAuth={handleRefreshOAuth}
            />
          </div>
        )}
      </main>

      {/* Drag & Drop Overlay */}
      {isDraggingFiles && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(9, 11, 18, 0.85)',
            border: '3px dashed var(--accent-bright)',
            zIndex: 200,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 10,
            pointerEvents: 'none',
          }}
        >
          <Upload size={44} color="var(--accent-bright)" />
          <div style={{ fontSize: 18, fontWeight: 700 }}>Drop Videos or Subtitles to Play</div>
          <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
            Supports MP4, WebM, MKV, MOV, M3U8, SRT, VTT, ASS
          </div>
        </div>
      )}

      {/* Grant Drive / Folder Modal */}
      <AddSourceModal
        open={addModalOpen}
        config={config}
        onClose={() => setAddModalOpen(false)}
        onAddedServerSource={(src, sources, singleEntry) => {
          setServerSources(sources);
          if (singleEntry) {
            playVideoEntry(singleEntry, [singleEntry]);
          } else {
            openSourceRoot(src);
          }
        }}
        onAddedBrowserFolder={async () => {
          await refreshBrowserFolders();
          setNavView('home');
        }}
      />

      {/* Settings Modal */}
      <SettingsModal
        open={settingsOpen}
        config={config}
        onClose={() => setSettingsOpen(false)}
        onSave={(next) => {
          setConfig(next);
          saveConfig(next);
          syncOAuthSessionToServer(next.gdriveOAuthToken, next.gdriveOAuthExpiresAt || 0);
        }}
        onCheckUpdates={() => runUpdateCheck(true)}
        availableUpdate={availableUpdate}
        updatingApp={updatingApp}
        updateError={updateError}
        onUpdateNow={handleUpdateNow}
        onGoogleSignIn={handleGoogleSignIn}
        onGoogleSignOut={handleGoogleSignOut}
      />

      {/* OTA Update Prompt */}
      <UpdateBanner
        manifest={availableUpdate}
        updating={updatingApp}
        error={updateError}
        onUpdateNow={handleUpdateNow}
        onDismiss={() => setAvailableUpdate(null)}
      />
    </div>
  );
};
