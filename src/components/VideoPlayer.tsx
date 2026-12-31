import React from 'react';
import Hls from 'hls.js';
import {
  ArrowLeft,
  Camera,
  ChevronLeft,
  ChevronRight,
  Clock,
  Eye,
  Gauge,
  HelpCircle,
  ListMusic,
  Maximize,
  Minimize,
  Minimize2,
  Maximize2,
  Pause,
  PictureInPicture2,
  Play,
  RectangleHorizontal,
  RotateCcw,
  RotateCw,
  SkipBack,
  SkipForward,
  Sliders,
  Smartphone,
  Star,
  Subtitles,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import type {
  AudioSettings,
  BookmarkItem,
  MediaEntry,
  PlayerConfig,
  SubtitleStyle,
  SubtitleTrackInfo,
  VideoAdjustments,
  WatchProgress,
} from '../types';
import { decorateStreamUrl, searchWebSubtitles } from '../utils/api';
import { applyAppOrientation, applyNativeFullscreen, isAndroidNative } from '../utils/nativeAndroid';
import {
  loadAudioSettings,
  loadBookmarksMap,
  loadSubStyle,
  saveAudioSettings,
  saveBookmarksForEntry,
  saveSubStyle,
} from '../utils/browserStorage';
import { formatTime, getFileExt, parseSubtitleToCues, type ParsedCue } from '../utils/format';
import { PlayerDrawers, type ActiveDrawer } from './PlayerDrawers';

export type PlayerViewMode = 'stage' | 'theater' | 'mini';

interface VideoPlayerProps {
  entry: MediaEntry;
  queue: MediaEntry[];
  config: PlayerConfig;
  viewMode: PlayerViewMode;
  onChangeViewMode: (mode: PlayerViewMode) => void;
  onClosePlayer: () => void;
  onSelectEntry: (entry: MediaEntry) => void;
  onRemoveFromQueue: (id: string) => void;
  onSaveProgress: (p: WatchProgress) => void;
  savedProgress?: WatchProgress;
  isFavorite: boolean;
  onToggleFavorite: (entryId: string) => void;
  repeatMode: 'off' | 'one' | 'all';
  onCycleRepeat: () => void;
  shuffle: boolean;
  onToggleShuffle: () => void;
  onRefreshOAuth?: (staleToken?: string) => Promise<string | null>;
}

const DEFAULT_ADJUSTMENTS: VideoAdjustments = {
  brightness: 100,
  contrast: 100,
  saturate: 100,
  hue: 0,
  sepia: 0,
  nightLight: false,
  fitMode: 'contain',
  zoom: 1,
  panX: 0,
  panY: 0,
  rotate: 0,
  flipH: false,
  flipV: false,
};

const EQ_FREQS = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];

export const VideoPlayer: React.FC<VideoPlayerProps> = ({
  entry,
  queue,
  config,
  viewMode,
  onChangeViewMode,
  onClosePlayer,
  onSelectEntry,
  onRemoveFromQueue,
  onSaveProgress,
  savedProgress,
  isFavorite,
  onToggleFavorite,
  repeatMode,
  onCycleRepeat,
  shuffle,
  onToggleShuffle,
  onRefreshOAuth,
}) => {
  const containerRef = React.useRef<HTMLDivElement>(null);
  const videoRef = React.useRef<HTMLVideoElement>(null);
  const ambientCanvasRef = React.useRef<HTMLCanvasElement | null>(null);
  const hideTimerRef = React.useRef<number | null>(null);
  const spaceHoldTimerRef = React.useRef<number | null>(null);
  const spaceHeldActiveRef = React.useRef(false);
  const prevRateBeforeHoldRef = React.useRef(1);

  // Web Audio nodes
  const audioCtxRef = React.useRef<AudioContext | null>(null);
  const sourceNodeRef = React.useRef<MediaElementAudioSourceNode | null>(null);
  const filtersRef = React.useRef<BiquadFilterNode[]>([]);
  const gainNodeRef = React.useRef<GainNode | null>(null);
  const [webAudioActive, setWebAudioActive] = React.useState(false);

  const [resolvedUrl, setResolvedUrl] = React.useState('');
  const [drivePreviewUrl, setDrivePreviewUrl] = React.useState<string | null>(null);
  const [videoError, setVideoError] = React.useState<string | null>(null);
  const entryIdRef = React.useRef(entry.id);
  entryIdRef.current = entry.id;
  const configRef = React.useRef(config);
  configRef.current = config;
  const [failedAtTime, setFailedAtTime] = React.useState(0);
  const [reconnectingAttempt, setReconnectingAttempt] = React.useState<number | null>(null);
  const [retryNonce, setRetryNonce] = React.useState(0);
  const lastValidTimeRef = React.useRef(0);
  const hasLoadedMetadataRef = React.useRef(false);
  const retryCountRef = React.useRef(0);
  const retryTimerRef = React.useRef<number | null>(null);
  const pendingSeekTimeRef = React.useRef<number | null>(null);
  const [isPlaying, setIsPlaying] = React.useState(false);
  const [isBuffering, setIsBuffering] = React.useState(true);
  const [currentTime, setCurrentTime] = React.useState(0);
  const [duration, setDuration] = React.useState(0);
  const [bufferedEnd, setBufferedEnd] = React.useState(0);
  const [playbackRate, setPlaybackRate] = React.useState(1);
  const [isFullscreen, setIsFullscreen] = React.useState(false);
  const isFullscreenRef = React.useRef(false);
  isFullscreenRef.current = isFullscreen;
  const [controlsVisible, setControlsVisible] = React.useState(true);
  const [activeDrawer, setActiveDrawer] = React.useState<ActiveDrawer>(null);

  // Seekbar hover preview
  const [hoverRatio, setHoverRatio] = React.useState<number | null>(null);
  const [hoverTime, setHoverTime] = React.useState(0);

  // OSD toast feedback
  const [osdToast, setOsdToast] = React.useState<string | null>(null);
  const osdTimerRef = React.useRef<number | null>(null);

  // Audio & Subs & Visual adjustments
  const [audio, setAudio] = React.useState<AudioSettings>(loadAudioSettings);
  const [audioTracks, setAudioTracks] = React.useState<Array<{ id: number; label: string; enabled: boolean }>>([]);
  const [subStyle, setSubStyle] = React.useState<SubtitleStyle>(loadSubStyle);
  const [customSubtitles, setCustomSubtitles] = React.useState<SubtitleTrackInfo[]>([]);
  const [webSubtitles, setWebSubtitles] = React.useState<SubtitleTrackInfo[]>([]);
  const [webSubLoading, setWebSubLoading] = React.useState(false);
  const [webSubMeta, setWebSubMeta] = React.useState<{
    parsedTitle?: string;
    matchedTitle?: string;
    matchedYear?: number;
  } | null>(null);
  const [webSubError, setWebSubError] = React.useState<string | null>(null);
  const [activeSubtitleId, setActiveSubtitleId] = React.useState<string | null>(null);
  const [parsedCues, setParsedCues] = React.useState<ParsedCue[]>([]);
  const [adjustments, setAdjustments] = React.useState<VideoAdjustments>(DEFAULT_ADJUSTMENTS);

  // A-B Loop, Bookmarks, Sleep Timer, Up Next
  const [loopA, setLoopA] = React.useState<number | null>(null);
  const [loopB, setLoopB] = React.useState<number | null>(null);
  const [bookmarksMap, setBookmarksMap] = React.useState<Record<string, BookmarkItem[]>>(loadBookmarksMap);
  const [sleepTimerMinutes, setSleepTimerMinutes] = React.useState<number | null>(null);
  const [sleepRemainingSec, setSleepRemainingSec] = React.useState<number | null>(null);
  const [sleepEndOfVideo, setSleepEndOfVideo] = React.useState(false);
  const [upNextCountdown, setUpNextCountdown] = React.useState<number | null>(null);
  const [resumeBanner, setResumeBanner] = React.useState<number | null>(null);
  const [ambientColor, setAmbientColor] = React.useState('rgba(239, 68, 68, 0.26)');
  const [hlsLevelLabel, setHlsLevelLabel] = React.useState('');
  const [screenOrientation, setScreenOrientation] = React.useState<'auto' | 'portrait' | 'landscape'>(
    config.playerOrientation || 'auto',
  );
  const [isLandscapeViewport, setIsLandscapeViewport] = React.useState(
    () => typeof window !== 'undefined' && window.innerWidth > window.innerHeight,
  );
  const [doubleTapSeekFeedback, setDoubleTapSeekFeedback] = React.useState<{
    side: 'left' | 'right';
    seconds: number;
  } | null>(null);
  const lastTapRef = React.useRef<{ time: number; side: 'left' | 'center' | 'right' } | null>(null);
  const singleTapTimerRef = React.useRef<number | null>(null);
  const seekBurstTimerRef = React.useRef<number | null>(null);
  const seekBurstRef = React.useRef<{ side: 'left' | 'right'; total: number }>({ side: 'right', total: 0 });

  // Panning state when zoomed
  const dragPanRef = React.useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);

  const showOsd = React.useCallback((text: string) => {
    setOsdToast(text);
    if (osdTimerRef.current) window.clearTimeout(osdTimerRef.current);
    osdTimerRef.current = window.setTimeout(() => setOsdToast(null), 1350);
  }, []);

  const allSubtitles = React.useMemo(
    () => [...(entry.subtitles || []), ...customSubtitles, ...webSubtitles],
    [entry.subtitles, customSubtitles, webSubtitles],
  );

  const runWebSubtitleSearch = React.useCallback(async (query: string) => {
    const trimmed = query.trim();
    if (!trimmed) {
      setWebSubtitles([]);
      setWebSubMeta(null);
      setWebSubError(null);
      return;
    }
    setWebSubLoading(true);
    setWebSubError(null);
    try {
      const res = await searchWebSubtitles(trimmed);
      setWebSubtitles(res.subtitles || []);
      setWebSubMeta({
        parsedTitle: res.parsedTitle,
        matchedTitle: res.matchedTitle,
        matchedYear: res.matchedYear,
      });
    } catch (err) {
      setWebSubtitles([]);
      setWebSubError(err instanceof Error ? err.message : 'Could not search web subtitles');
    } finally {
      setWebSubLoading(false);
    }
  }, []);

  React.useEffect(() => {
    let cancelled = false;
    setWebSubtitles([]);
    setWebSubMeta(null);
    setWebSubError(null);

    (async () => {
      setWebSubLoading(true);
      try {
        const res = await searchWebSubtitles(entry.name);
        if (cancelled) return;
        setWebSubtitles(res.subtitles || []);
        setWebSubMeta({
          parsedTitle: res.parsedTitle,
          matchedTitle: res.matchedTitle,
          matchedYear: res.matchedYear,
        });
      } catch (err) {
        if (!cancelled) {
          setWebSubError(err instanceof Error ? err.message : 'Web subtitle lookup failed');
        }
      } finally {
        if (!cancelled) setWebSubLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [entry.id, entry.name]);

  // Resolve stream URL (including Browser FileSystemFileHandle)
  React.useEffect(() => {
    let objectUrlToRevoke: string | null = null;
    let cancelled = false;
    if (retryTimerRef.current) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    setVideoError(null);
    setDrivePreviewUrl(null);
    setFailedAtTime(0);
    setReconnectingAttempt(null);
    setRetryNonce(0);
    lastValidTimeRef.current = 0;
    hasLoadedMetadataRef.current = false;
    retryCountRef.current = 0;
    pendingSeekTimeRef.current = null;
    setIsBuffering(true);
    setCurrentTime(0);
    setDuration(0);
    setLoopA(null);
    setLoopB(null);
    setUpNextCountdown(null);
    setCustomSubtitles([]);
    setHlsLevelLabel('');

    const defaultSub = entry.subtitles?.[0]?.id ?? null;
    setActiveSubtitleId(defaultSub);

    (async () => {
      if (entry.sourceKind === 'browser-dir' && entry.browserHandle) {
        const fh = entry.browserHandle as FileSystemFileHandle;
        const file = await fh.getFile();
        if (cancelled) return;
        const objUrl = URL.createObjectURL(file);
        objectUrlToRevoke = objUrl;
        setResolvedUrl(objUrl);
      } else {
        setResolvedUrl(decorateStreamUrl(entry.streamUrl, configRef.current));
      }
    })().catch((err) => {
      if (!cancelled) {
        setVideoError(err instanceof Error ? err.message : 'Unable to load video file.');
        setIsBuffering(false);
      }
    });

    return () => {
      cancelled = true;
      if (objectUrlToRevoke) URL.revokeObjectURL(objectUrlToRevoke);
      if (retryTimerRef.current) {
        window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
    };
  }, [entry.id, entry.streamUrl]);

  const triggerReconnect = React.useCallback((seekTo: number, attemptNum?: number) => {
    pendingSeekTimeRef.current = seekTo > 0.5 ? seekTo : null;
    setDrivePreviewUrl(null);
    setVideoError(null);
    setIsBuffering(true);
    setReconnectingAttempt(attemptNum ?? null);
    setRetryNonce((n) => n + 1);
  }, []);

  // Load media into <video> (with Hls.js when .m3u8)
  React.useEffect(() => {
    const video = videoRef.current;
    if (!video || !resolvedUrl) return;

    const effectiveUrl =
      retryNonce > 0 && !resolvedUrl.startsWith('blob:')
        ? `${resolvedUrl}${resolvedUrl.includes('?') ? '&' : '?'}retry=${retryNonce}`
        : resolvedUrl;

    let hls: Hls | null = null;
    const isHls = resolvedUrl.toLowerCase().includes('.m3u8') || entry.extension === '.m3u8';

    if (isHls && Hls.isSupported() && !video.canPlayType('application/vnd.apple.mpegurl')) {
      hls = new Hls({ enableWorker: true });
      hls.loadSource(effectiveUrl);
      hls.attachMedia(video);
      hls.on(Hls.Events.MANIFEST_PARSED, (_evt, data) => {
        setHlsLevelLabel(`${data.levels.length} quality levels`);
      });
      hls.on(Hls.Events.LEVEL_SWITCHED, (_evt, data) => {
        const lvl = hls?.levels[data.level];
        if (lvl) setHlsLevelLabel(`${lvl.height}p (${Math.round((lvl.bitrate || 0) / 1000)} kbps)`);
      });
      hls.on(Hls.Events.ERROR, (_evt, data) => {
        if (data.fatal) {
          setVideoError(`HLS stream error: ${data.details}`);
        }
      });
    } else {
      video.src = effectiveUrl;
      if (retryNonce > 0) video.load();
    }

    video.playbackRate = playbackRate;
    video.play().catch(() => {
      // Autoplay may wait for user gesture
    });

    return () => {
      if (hls) hls.destroy();
    };
  }, [resolvedUrl, retryNonce]);

  // Initialize / sync Web Audio API (10-band EQ + 300% gain + Mono)
  const ensureWebAudio = React.useCallback(() => {
    const video = videoRef.current;
    if (!video || audioCtxRef.current) return;

    try {
      const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new Ctx();
      const source = ctx.createMediaElementSource(video);

      const filters = EQ_FREQS.map((freq, idx) => {
        const f = ctx.createBiquadFilter();
        f.type = idx === 0 ? 'lowshelf' : idx === EQ_FREQS.length - 1 ? 'highshelf' : 'peaking';
        f.frequency.value = freq;
        f.Q.value = 1.4;
        f.gain.value = audio.eqGains[idx] ?? 0;
        return f;
      });

      const gainNode = ctx.createGain();
      gainNode.gain.value = audio.gain;

      let prev: AudioNode = source;
      for (const f of filters) {
        prev.connect(f);
        prev = f;
      }
      prev.connect(gainNode);
      gainNode.connect(ctx.destination);

      audioCtxRef.current = ctx;
      sourceNodeRef.current = source;
      filtersRef.current = filters;
      gainNodeRef.current = gainNode;
      setWebAudioActive(true);
    } catch {
      // Fallback safely to native HTML5 audio if Web Audio cannot attach
      setWebAudioActive(false);
    }
  }, []);

  React.useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    video.volume = Math.max(0, Math.min(1, audio.volume));
    video.muted = audio.muted;

    if (gainNodeRef.current) {
      gainNodeRef.current.gain.value = audio.muted ? 0 : audio.gain;
      gainNodeRef.current.channelCount = audio.mono ? 1 : 2;
      gainNodeRef.current.channelCountMode = audio.mono ? 'explicit' : 'max';
    }
    filtersRef.current.forEach((f, idx) => {
      f.gain.value = audio.eqGains[idx] ?? 0;
    });
    saveAudioSettings(audio);
  }, [audio]);

  // Load & parse active subtitle cues
  React.useEffect(() => {
    if (!activeSubtitleId) {
      setParsedCues([]);
      return;
    }
    const track = allSubtitles.find((s) => s.id === activeSubtitleId);
    if (!track) {
      setParsedCues([]);
      return;
    }

    let cancelled = false;
    (async () => {
      const url = decorateStreamUrl(track.url, config);
      const resp = await fetch(url);
      if (!resp.ok) throw new Error('Failed to load subtitle');
      const text = await resp.text();
      if (!cancelled) {
        setParsedCues(parseSubtitleToCues(text, track.format));
      }
    })().catch(() => {
      if (!cancelled) setParsedCues([]);
    });

    return () => {
      cancelled = true;
    };
  }, [activeSubtitleId, allSubtitles, config]);

  React.useEffect(() => {
    saveSubStyle(subStyle);
  }, [subStyle]);

  // Save watch progress periodically
  React.useEffect(() => {
    if (!duration || duration < 5) return;
    const timer = window.setInterval(() => {
      const v = videoRef.current;
      if (!v || v.paused) return;
      onSaveProgress({
        entryId: entry.id,
        name: entry.name,
        sourceId: entry.sourceId,
        sourceKind: entry.sourceKind,
        path: entry.path,
        streamUrl: entry.streamUrl,
        currentTime: v.currentTime,
        duration: v.duration,
        updatedAt: Date.now(),
        completed: v.currentTime / v.duration > 0.94,
      });
    }, 3000);
    return () => window.clearInterval(timer);
  }, [entry.id, duration]);

  // Sleep timer countdown & stall recovery watchdog (auto-recovers silently hung sockets)
  React.useEffect(() => {
    if (!isPlaying || !isBuffering || videoError || drivePreviewUrl || viewMode === 'mini') return;
    if (!resolvedUrl || resolvedUrl.startsWith('blob:')) return;
    const snapTime = lastValidTimeRef.current;
    const stallTimer = window.setTimeout(() => {
      const v = videoRef.current;
      if (!v || v.paused || videoError || drivePreviewUrl) return;
      if (Math.abs(v.currentTime - snapTime) < 0.2 && retryCountRef.current < 5) {
        retryCountRef.current += 1;
        triggerReconnect(Math.max(lastValidTimeRef.current, v.currentTime), retryCountRef.current);
      }
    }, 15000);
    return () => window.clearTimeout(stallTimer);
  }, [isPlaying, isBuffering, currentTime, videoError, drivePreviewUrl, viewMode, resolvedUrl, triggerReconnect]);

  // Sleep timer countdown
  React.useEffect(() => {
    if (sleepRemainingSec === null) return;
    if (sleepRemainingSec <= 0) {
      videoRef.current?.pause();
      setSleepTimerMinutes(null);
      setSleepRemainingSec(null);
      showOsd('Sleep Timer: Paused');
      return;
    }
    const t = window.setTimeout(() => setSleepRemainingSec((s) => (s !== null ? s - 1 : null)), 1000);
    return () => window.clearTimeout(t);
  }, [sleepRemainingSec, showOsd]);

  // Ambient glow color sampler
  React.useEffect(() => {
    if (!config.ambientMode || viewMode === 'mini') return;
    const timer = window.setInterval(() => {
      const v = videoRef.current;
      if (!v || v.paused || v.videoWidth === 0) return;
      try {
        if (!ambientCanvasRef.current) {
          ambientCanvasRef.current = document.createElement('canvas');
          ambientCanvasRef.current.width = 12;
          ambientCanvasRef.current.height = 8;
        }
        const ctx = ambientCanvasRef.current.getContext('2d');
        if (!ctx) return;
        ctx.drawImage(v, 0, 0, 12, 8);
        const data = ctx.getImageData(0, 0, 12, 8).data;
        let r = 0;
        let g = 0;
        let b = 0;
        const count = data.length / 4;
        for (let i = 0; i < data.length; i += 4) {
          r += data[i];
          g += data[i + 1];
          b += data[i + 2];
        }
        r = Math.round(r / count);
        g = Math.round(g / count);
        b = Math.round(b / count);
        setAmbientColor(`rgba(${r}, ${g}, ${b}, 0.34)`);
      } catch {
        // Ignore CORS-tainted canvas
      }
    }, 450);
    return () => window.clearInterval(timer);
  }, [config.ambientMode, viewMode]);

  // Auto-hide controls on inactivity
  const bumpControls = React.useCallback(() => {
    setControlsVisible(true);
    if (hideTimerRef.current) window.clearTimeout(hideTimerRef.current);
    if (isPlaying && !activeDrawer) {
      hideTimerRef.current = window.setTimeout(() => {
        setControlsVisible(false);
      }, 2600);
    }
  }, [isPlaying, activeDrawer]);

  React.useEffect(() => {
    bumpControls();
  }, [isPlaying, activeDrawer, bumpControls]);

  // Fullscreen listener & native Android immersive bar management
  React.useEffect(() => {
    const onFsChange = () => {
      const domFs = Boolean(document.fullscreenElement);
      setIsFullscreen(domFs);
      if (!domFs && isAndroidNative()) {
        applyNativeFullscreen(false);
      }
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  React.useEffect(() => {
    if (viewMode === 'mini' && isFullscreen) {
      setIsFullscreen(false);
      if (isAndroidNative()) {
        applyNativeFullscreen(false);
      }
      if (document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
      }
    }
  }, [viewMode, isFullscreen]);

  React.useEffect(() => {
    if (!isFullscreen) return;
    const exitHandler = (): boolean => {
      setIsFullscreen(false);
      if (isAndroidNative()) {
        applyNativeFullscreen(false);
      }
      if (document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
      }
      return true;
    };
    (window as unknown as { __marvelExitFullscreen?: () => boolean }).__marvelExitFullscreen = exitHandler;
    return () => {
      delete (window as unknown as { __marvelExitFullscreen?: () => boolean }).__marvelExitFullscreen;
    };
  }, [isFullscreen]);

  React.useEffect(() => {
    return () => {
      if (isAndroidNative()) {
        applyNativeFullscreen(false);
      }
    };
  }, []);

  // Track viewport orientation & apply preferred screen orientation in Stage/Theater mode
  React.useEffect(() => {
    const syncViewport = () => {
      setIsLandscapeViewport(window.innerWidth > window.innerHeight);
    };
    window.addEventListener('resize', syncViewport);
    window.addEventListener('orientationchange', syncViewport);
    return () => {
      window.removeEventListener('resize', syncViewport);
      window.removeEventListener('orientationchange', syncViewport);
    };
  }, []);

  React.useEffect(() => {
    if (viewMode === 'mini') {
      applyAppOrientation('auto');
      return;
    }
    const mode = screenOrientation;
    applyAppOrientation(mode);
    return () => {
      applyAppOrientation('auto');
    };
  }, [viewMode, screenOrientation]);

  React.useEffect(() => {
    setScreenOrientation(config.playerOrientation || 'auto');
  }, [config.playerOrientation]);

  const setPlayerOrientation = React.useCallback(
    (mode: 'auto' | 'portrait' | 'landscape') => {
      setScreenOrientation(mode);
      applyAppOrientation(mode);
      showOsd(
        mode === 'landscape'
          ? 'Landscape Orientation'
          : mode === 'portrait'
            ? 'Portrait Orientation'
            : 'Auto Orientation',
      );
    },
    [showOsd],
  );

  const toggleLandscapePortrait = React.useCallback(() => {
    const currentlyLandscape =
      screenOrientation === 'landscape' || (screenOrientation === 'auto' && isLandscapeViewport);
    setPlayerOrientation(currentlyLandscape ? 'portrait' : 'landscape');
  }, [screenOrientation, isLandscapeViewport, setPlayerOrientation]);

  const toggleControlsOverlay = React.useCallback(() => {
    if (viewMode === 'mini') return;
    if (activeDrawer) {
      setActiveDrawer(null);
      return;
    }
    if (controlsVisible && isPlaying) {
      if (hideTimerRef.current) window.clearTimeout(hideTimerRef.current);
      setControlsVisible(false);
    } else {
      bumpControls();
    }
  }, [viewMode, activeDrawer, controlsVisible, isPlaying, bumpControls]);

  const togglePlay = React.useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    ensureWebAudio();
    if (audioCtxRef.current?.state === 'suspended') {
      audioCtxRef.current.resume().catch(() => {});
    }
    if (v.paused) {
      v.play().catch(() => {});
    } else {
      v.pause();
    }
  }, [ensureWebAudio]);

  const seekBy = React.useCallback(
    (delta: number) => {
      const v = videoRef.current;
      if (!v) return;
      const next = Math.max(0, Math.min(v.duration || 0, v.currentTime + delta));
      v.currentTime = next;
      showOsd(`${delta >= 0 ? '+' : ''}${delta}s (${formatTime(next)})`);
    },
    [showOsd],
  );

  React.useEffect(() => {
    return () => {
      if (singleTapTimerRef.current) window.clearTimeout(singleTapTimerRef.current);
      if (seekBurstTimerRef.current) window.clearTimeout(seekBurstTimerRef.current);
    };
  }, []);

  const handleSurfaceTap = React.useCallback(
    (clientX: number) => {
      if (viewMode === 'mini') return;
      if (activeDrawer) {
        setActiveDrawer(null);
        return;
      }
      const el = containerRef.current;
      const rect = el?.getBoundingClientRect();
      const relX = rect && rect.width > 0 ? (clientX - rect.left) / rect.width : 0.5;
      const side: 'left' | 'center' | 'right' =
        relX < 0.42 ? 'left' : relX > 0.58 ? 'right' : 'center';

      const now = Date.now();
      const prev = lastTapRef.current;

      if (prev && now - prev.time <= 300 && side !== 'center' && prev.side === side) {
        if (singleTapTimerRef.current) {
          window.clearTimeout(singleTapTimerRef.current);
          singleTapTimerRef.current = null;
        }
        lastTapRef.current = { time: now, side };

        const step = config.skipSeconds || 10;
        const delta = side === 'right' ? step : -step;
        const v = videoRef.current;
        if (v) {
          v.currentTime = Math.max(0, Math.min(v.duration || 0, v.currentTime + delta));
        }

        const nextTotal =
          seekBurstRef.current.side === side && seekBurstTimerRef.current !== null
            ? seekBurstRef.current.total + step
            : step;
        seekBurstRef.current = { side, total: nextTotal };
        setDoubleTapSeekFeedback({ side, seconds: nextTotal });

        if (seekBurstTimerRef.current) window.clearTimeout(seekBurstTimerRef.current);
        seekBurstTimerRef.current = window.setTimeout(() => {
          seekBurstTimerRef.current = null;
          seekBurstRef.current = { side, total: 0 };
          setDoubleTapSeekFeedback(null);
        }, 700);
        return;
      }

      lastTapRef.current = { time: now, side };
      if (singleTapTimerRef.current) window.clearTimeout(singleTapTimerRef.current);
      singleTapTimerRef.current = window.setTimeout(() => {
        singleTapTimerRef.current = null;
        toggleControlsOverlay();
      }, 230);
    },
    [viewMode, activeDrawer, config.skipSeconds, toggleControlsOverlay],
  );

  const changeRate = React.useCallback(
    (rate: number) => {
      const clamped = Math.max(0.25, Math.min(4, Number(rate.toFixed(2))));
      setPlaybackRate(clamped);
      if (videoRef.current) videoRef.current.playbackRate = clamped;
      showOsd(`Speed ${clamped}×`);
    },
    [showOsd],
  );

  const toggleFullscreen = React.useCallback(async () => {
    const el = containerRef.current;
    if (!el) return;
    const next = !isFullscreenRef.current;
    setIsFullscreen(next);
    if (isAndroidNative()) {
      await applyNativeFullscreen(next);
      if (!next && document.fullscreenElement) {
        await document.exitFullscreen().catch(() => {});
      }
      return;
    }
    if (next) {
      if (!document.fullscreenElement) {
        await el.requestFullscreen().catch(() => {});
      }
    } else if (document.fullscreenElement) {
      await document.exitFullscreen().catch(() => {});
    }
  }, []);

  const togglePiP = React.useCallback(async () => {
    const v = videoRef.current;
    if (!v) return;
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
      } else {
        await v.requestPictureInPicture();
      }
    } catch {
      showOsd('PiP not supported on this stream');
    }
  }, [showOsd]);

  const captureScreenshot = React.useCallback(() => {
    const v = videoRef.current;
    if (!v || v.videoWidth === 0) return;
    try {
      const canvas = document.createElement('canvas');
      canvas.width = v.videoWidth;
      canvas.height = v.videoHeight;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
      const dataUrl = canvas.toDataURL('image/png');
      const a = document.createElement('a');
      a.href = dataUrl;
      a.download = `${entry.name.replace(/\.[^.]+$/, '')}-${Math.floor(v.currentTime)}s.png`;
      a.click();
      showOsd('Screenshot saved');
    } catch {
      showOsd('Screenshot blocked by stream CORS');
    }
  }, [entry.name, showOsd]);

  const currentIdx = queue.findIndex((q) => q.id === entry.id);
  const getNextEntry = React.useCallback((): MediaEntry | null => {
    if (queue.length === 0) return null;
    if (shuffle && queue.length > 1) {
      const others = queue.filter((q) => q.id !== entry.id);
      return others[Math.floor(Math.random() * others.length)] ?? null;
    }
    if (currentIdx >= 0 && currentIdx + 1 < queue.length) {
      return queue[currentIdx + 1];
    }
    if (repeatMode === 'all') {
      return queue[0];
    }
    return null;
  }, [queue, currentIdx, entry.id, shuffle, repeatMode]);

  const getPrevEntry = React.useCallback((): MediaEntry | null => {
    if (queue.length === 0) return null;
    if (currentIdx > 0) return queue[currentIdx - 1];
    if (repeatMode === 'all') return queue[queue.length - 1];
    return null;
  }, [queue, currentIdx, repeatMode]);

  // Up Next countdown ticker
  React.useEffect(() => {
    if (upNextCountdown === null) return;
    if (upNextCountdown <= 0) {
      const nxt = getNextEntry();
      setUpNextCountdown(null);
      if (nxt) onSelectEntry(nxt);
      return;
    }
    const t = window.setTimeout(() => setUpNextCountdown((c) => (c !== null ? c - 1 : null)), 1000);
    return () => window.clearTimeout(t);
  }, [upNextCountdown, getNextEntry, onSelectEntry]);

  // Global keyboard shortcuts while player is in stage/theater
  React.useEffect(() => {
    if (viewMode === 'mini') return;

    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) {
        return;
      }

      const key = e.key;
      const lower = key.toLowerCase();

      if (key === ' ' && config.holdSpaceFor2x && !e.repeat) {
        e.preventDefault();
        spaceHeldActiveRef.current = false;
        spaceHoldTimerRef.current = window.setTimeout(() => {
          spaceHeldActiveRef.current = true;
          prevRateBeforeHoldRef.current = playbackRate;
          if (videoRef.current) {
            videoRef.current.playbackRate = 2;
            setPlaybackRate(2);
            showOsd('2× Speed (Hold)');
          }
        }, 280);
        return;
      }

      if (lower === 'k' || (key === ' ' && !config.holdSpaceFor2x)) {
        e.preventDefault();
        togglePlay();
      } else if (lower === 'f') {
        e.preventDefault();
        toggleFullscreen();
      } else if (lower === 't') {
        e.preventDefault();
        onChangeViewMode(viewMode === 'theater' ? 'stage' : 'theater');
      } else if (lower === 'p') {
        e.preventDefault();
        togglePiP();
      } else if (lower === 'm') {
        e.preventDefault();
        setAudio((a) => {
          const next = { ...a, muted: !a.muted };
          showOsd(next.muted ? 'Muted' : 'Unmuted');
          return next;
        });
      } else if (lower === 'j' || key === 'ArrowLeft') {
        e.preventDefault();
        seekBy(e.shiftKey ? -5 : -config.skipSeconds);
      } else if (lower === 'l' || key === 'ArrowRight') {
        e.preventDefault();
        seekBy(e.shiftKey ? 5 : config.skipSeconds);
      } else if (key === 'ArrowUp') {
        e.preventDefault();
        setAudio((a) => {
          const nextVol = Math.min(1, Number((a.volume + 0.1).toFixed(2)));
          const nextGain = a.volume >= 1 ? Math.min(3, Number((a.gain + 0.15).toFixed(2))) : a.gain;
          showOsd(`Volume ${Math.round(nextVol * nextGain * 100)}%`);
          return { ...a, muted: false, volume: nextVol, gain: nextGain };
        });
      } else if (key === 'ArrowDown') {
        e.preventDefault();
        setAudio((a) => {
          if (a.gain > 1) {
            const nextGain = Math.max(1, Number((a.gain - 0.15).toFixed(2)));
            showOsd(`Volume ${Math.round(a.volume * nextGain * 100)}%`);
            return { ...a, gain: nextGain };
          }
          const nextVol = Math.max(0, Number((a.volume - 0.1).toFixed(2)));
          showOsd(`Volume ${Math.round(nextVol * 100)}%`);
          return { ...a, volume: nextVol };
        });
      } else if (key === ',' || key === '.') {
        const v = videoRef.current;
        if (v && v.paused) {
          e.preventDefault();
          const step = key === '.' ? 1 / 30 : -1 / 30;
          v.currentTime = Math.max(0, Math.min(v.duration || 0, v.currentTime + step));
          showOsd(key === '.' ? 'Frame +1' : 'Frame -1');
        }
      } else if (key === '[' || key === '<') {
        e.preventDefault();
        changeRate(playbackRate - 0.25);
      } else if (key === ']' || key === '>') {
        e.preventDefault();
        changeRate(playbackRate + 0.25);
      } else if (lower === 'c') {
        e.preventDefault();
        if (activeSubtitleId) {
          setActiveSubtitleId(null);
          showOsd('Subtitles Off');
        } else if (allSubtitles.length > 0) {
          setActiveSubtitleId(allSubtitles[0].id);
          showOsd(`Subtitles: ${allSubtitles[0].label}`);
        } else {
          setActiveDrawer('subtitles');
        }
      } else if (lower === 's') {
        e.preventDefault();
        captureScreenshot();
      } else if (lower === 'a') {
        e.preventDefault();
        const t = videoRef.current?.currentTime ?? 0;
        setLoopA(t);
        showOsd(`Loop A set (${formatTime(t)})`);
      } else if (lower === 'b') {
        e.preventDefault();
        const t = videoRef.current?.currentTime ?? 0;
        setLoopB(t);
        showOsd(`Loop B set (${formatTime(t)})`);
      } else if (lower === 'r') {
        setLoopA(null);
        setLoopB(null);
        showOsd('A-B Loop cleared');
      } else if (lower === 'i') {
        e.preventDefault();
        setActiveDrawer((d) => (d === 'stats' ? null : 'stats'));
      } else if (key === '?') {
        e.preventDefault();
        setActiveDrawer((d) => (d === 'shortcuts' ? null : 'shortcuts'));
      } else if (/^[0-9]$/.test(key) && duration > 0 && videoRef.current) {
        e.preventDefault();
        const pct = Number(key) * 0.1;
        videoRef.current.currentTime = duration * pct;
        showOsd(`Jump ${Number(key) * 10}%`);
      } else if (key === 'Escape') {
        setActiveDrawer(null);
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === ' ' && config.holdSpaceFor2x) {
        if (spaceHoldTimerRef.current) {
          window.clearTimeout(spaceHoldTimerRef.current);
          spaceHoldTimerRef.current = null;
        }
        if (spaceHeldActiveRef.current) {
          spaceHeldActiveRef.current = false;
          const restore = prevRateBeforeHoldRef.current;
          if (videoRef.current) videoRef.current.playbackRate = restore;
          setPlaybackRate(restore);
          showOsd(`Speed ${restore}×`);
        } else {
          togglePlay();
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [
    viewMode,
    config,
    playbackRate,
    duration,
    activeSubtitleId,
    allSubtitles,
    togglePlay,
    toggleFullscreen,
    togglePiP,
    seekBy,
    changeRate,
    captureScreenshot,
    onChangeViewMode,
    showOsd,
  ]);

  const activeCues = React.useMemo(() => {
    if (!activeSubtitleId || parsedCues.length === 0) return [];
    const t = currentTime - subStyle.syncOffset;
    return parsedCues.filter((c) => t >= c.start && t <= c.end);
  }, [activeSubtitleId, parsedCues, currentTime, subStyle.syncOffset]);

  const videoFilterCss = React.useMemo(() => {
    const parts = [
      `brightness(${adjustments.brightness}%)`,
      `contrast(${adjustments.contrast}%)`,
      `saturate(${adjustments.saturate}%)`,
      `hue-rotate(${adjustments.hue}deg)`,
    ];
    if (adjustments.sepia > 0) parts.push(`sepia(${adjustments.sepia}%)`);
    if (adjustments.nightLight) parts.push('sepia(28%) saturate(110%) brightness(95%)');
    return parts.join(' ');
  }, [adjustments]);

  const videoTransformCss = React.useMemo(() => {
    const sx = adjustments.flipH ? -adjustments.zoom : adjustments.zoom;
    const sy = adjustments.flipV ? -adjustments.zoom : adjustments.zoom;
    return `translate(${adjustments.panX}px, ${adjustments.panY}px) rotate(${adjustments.rotate}deg) scale(${sx}, ${sy})`;
  }, [adjustments]);

  const aspectBoxStyle = React.useMemo((): React.CSSProperties => {
    if (adjustments.fitMode === '16:9') return { aspectRatio: '16 / 9', maxHeight: '100%', maxWidth: '100%', objectFit: 'fill' };
    if (adjustments.fitMode === '4:3') return { aspectRatio: '4 / 3', maxHeight: '100%', maxWidth: '100%', objectFit: 'fill' };
    if (adjustments.fitMode === '21:9') return { aspectRatio: '21 / 9', maxHeight: '100%', maxWidth: '100%', objectFit: 'fill' };
    if (adjustments.fitMode === '1:1') return { aspectRatio: '1 / 1', maxHeight: '100%', maxWidth: '100%', objectFit: 'cover' };
    return {
      width: '100%',
      height: '100%',
      objectFit: adjustments.fitMode,
    };
  }, [adjustments.fitMode]);

  const entryBookmarks = bookmarksMap[entry.id] || [];

  const handleUploadSubtitle = async (file: File) => {
    const text = await file.text();
    const ext = getFileExt(file.name).replace('.', '') as 'vtt' | 'srt' | 'ass';
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    const id = `custom-sub:${Date.now()}:${file.name}`;
    const track: SubtitleTrackInfo = {
      id,
      label: file.name,
      language: 'custom',
      url,
      format: ext === 'vtt' || ext === 'ass' ? ext : 'srt',
    };
    setCustomSubtitles((prev) => [...prev, track]);
    setActiveSubtitleId(id);
    showOsd(`Loaded ${file.name}`);
  };

  const getPlaybackQualityStats = () => {
    const v = videoRef.current;
    if (!v) {
      return { resolution: '', bufferedSec: 0, droppedFrames: 0, totalFrames: 0, hlsLevel: hlsLevelLabel, webAudioActive };
    }
    const q = v.getVideoPlaybackQuality?.();
    return {
      resolution: v.videoWidth ? `${v.videoWidth} × ${v.videoHeight}` : '',
      bufferedSec: Math.max(0, bufferedEnd - v.currentTime),
      droppedFrames: q?.droppedVideoFrames ?? 0,
      totalFrames: q?.totalVideoFrames ?? 0,
      hlsLevel: hlsLevelLabel,
      webAudioActive,
    };
  };

  const progressPct = duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 0;
  const bufferedPct = duration > 0 ? Math.min(100, (bufferedEnd / duration) * 100) : 0;

  const isMini = viewMode === 'mini';
  const nextEntry = getNextEntry();
  const prevEntry = getPrevEntry();

  return (
    <div
      ref={containerRef}
      onPointerMove={(e) => {
        if (e.pointerType === 'mouse') bumpControls();
      }}
      onMouseLeave={() => {
        if (isPlaying && !activeDrawer) setControlsVisible(false);
      }}
      onClick={(e) => {
        if (!isMini) handleSurfaceTap(e.clientX);
      }}
      style={
        isMini
          ? {
              position: 'fixed',
              right: 20,
              bottom: 20,
              width: 376,
              height: 212,
              borderRadius: 16,
              overflow: 'hidden',
              background: '#000',
              border: '1px solid var(--border-strong)',
              boxShadow: '0 24px 60px rgba(0, 0, 0, 0.8)',
              zIndex: 90,
            }
          : isFullscreen
            ? {
                position: 'fixed',
                inset: 0,
                width: '100vw',
                height: '100vh',
                background: '#000',
                overflow: 'hidden',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                userSelect: 'none',
                touchAction: 'manipulation',
                zIndex: 150,
              }
            : {
                position: 'relative',
                width: '100%',
                height: viewMode === 'theater' ? '100%' : '100%',
                background: '#050609',
                overflow: 'hidden',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                userSelect: 'none',
                touchAction: 'manipulation',
              }
      }
    >
      {/* Ambient Cinema Glow */}
      {config.ambientMode && !isMini && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            background: `radial-gradient(circle at 50% 50%, ${ambientColor}, transparent 75%)`,
            filter: 'blur(60px)',
            pointerEvents: 'none',
            transition: 'background 0.6s ease',
          }}
        />
      )}

      {/* Video Surface */}
      <video
        ref={videoRef}
        playsInline
        crossOrigin={entry.streamUrl?.startsWith('/api/') || entry.sourceKind === 'browser-dir' ? 'anonymous' : undefined}
        style={{
          ...aspectBoxStyle,
          filter: videoFilterCss,
          transform: videoTransformCss,
          cursor: adjustments.zoom > 1 ? 'grab' : controlsVisible ? 'default' : 'none',
          transition: dragPanRef.current ? 'none' : 'transform 0.12s ease',
        }}
        onClick={(e) => {
          e.stopPropagation();
          if (!isMini) handleSurfaceTap(e.clientX);
        }}
        onMouseDown={(e) => {
          if (adjustments.zoom <= 1) return;
          dragPanRef.current = {
            startX: e.clientX,
            startY: e.clientY,
            origX: adjustments.panX,
            origY: adjustments.panY,
          };
        }}
        onMouseMove={(e) => {
          if (!dragPanRef.current) return;
          const dx = e.clientX - dragPanRef.current.startX;
          const dy = e.clientY - dragPanRef.current.startY;
          setAdjustments((a) => ({
            ...a,
            panX: dragPanRef.current!.origX + dx,
            panY: dragPanRef.current!.origY + dy,
          }));
        }}
        onMouseUp={() => {
          dragPanRef.current = null;
        }}
        onLoadStart={() => setIsBuffering(true)}
        onWaiting={() => setIsBuffering(true)}
        onCanPlay={() => setIsBuffering(false)}
        onPlaying={() => {
          setIsPlaying(true);
          setIsBuffering(false);
          setReconnectingAttempt(null);
          retryCountRef.current = 0;
        }}
        onPause={() => setIsPlaying(false)}
        onLoadedMetadata={(e) => {
          const v = e.currentTarget;
          hasLoadedMetadataRef.current = true;
          setDuration(v.duration || 0);
          setIsBuffering(false);
          setReconnectingAttempt(null);

          // Check embedded audio tracks
          const tracksObj = (v as unknown as {
            audioTracks?: { length: number; [idx: number]: { id: string; label: string; language: string; enabled: boolean } };
          }).audioTracks;
          if (tracksObj && tracksObj.length > 0) {
            const list: Array<{ id: number; label: string; enabled: boolean }> = [];
            for (let i = 0; i < tracksObj.length; i++) {
              const t = tracksObj[i];
              list.push({
                id: i,
                label: t.label || t.language || `Audio Track ${i + 1}`,
                enabled: t.enabled,
              });
            }
            setAudioTracks(list);
          } else {
            setAudioTracks([]);
          }

          // Restore interrupted timestamp on reconnect, or resume from saved progress
          const reconnectTarget = pendingSeekTimeRef.current;
          pendingSeekTimeRef.current = null;
          if (reconnectTarget !== null && reconnectTarget > 0.5 && (!v.duration || reconnectTarget < v.duration - 1)) {
            v.currentTime = reconnectTarget;
            lastValidTimeRef.current = reconnectTarget;
            showOsd(`Reconnected at ${formatTime(reconnectTarget)}`);
          } else if (
            config.autoResume &&
            savedProgress &&
            !savedProgress.completed &&
            savedProgress.currentTime > 12 &&
            v.duration > 30 &&
            savedProgress.currentTime < v.duration - 15
          ) {
            v.currentTime = savedProgress.currentTime;
            lastValidTimeRef.current = savedProgress.currentTime;
            setResumeBanner(savedProgress.currentTime);
            window.setTimeout(() => setResumeBanner(null), 6000);
          }
        }}
        onTimeUpdate={(e) => {
          const v = e.currentTarget;
          const t = v.currentTime;
          setCurrentTime(t);
          if (Number.isFinite(t) && (t > 0.1 || !hasLoadedMetadataRef.current)) {
            lastValidTimeRef.current = t;
          }
          if (v.buffered.length > 0) {
            setBufferedEnd(v.buffered.end(v.buffered.length - 1));
          }
          // Enforce A-B loop
          if (loopA !== null && loopB !== null && loopB > loopA && t >= loopB) {
            v.currentTime = loopA;
          }
        }}
        onEnded={() => {
          setIsPlaying(false);
          onSaveProgress({
            entryId: entry.id,
            name: entry.name,
            sourceId: entry.sourceId,
            sourceKind: entry.sourceKind,
            path: entry.path,
            streamUrl: entry.streamUrl,
            currentTime: duration,
            duration,
            updatedAt: Date.now(),
            completed: true,
          });

          if (sleepEndOfVideo) {
            setSleepEndOfVideo(false);
            showOsd('Sleep Timer: Video Ended');
            return;
          }
          if (repeatMode === 'one' && videoRef.current) {
            videoRef.current.currentTime = 0;
            videoRef.current.play().catch(() => {});
            return;
          }
          if (config.autoPlayNext && nextEntry) {
            setUpNextCountdown(5);
          }
        }}
        onError={async (e) => {
          const currentEntryId = entry.id;
          const mediaErr = e.currentTarget.error;
          const errCode = mediaErr?.code;
          const resumeAt = Math.max(lastValidTimeRef.current, currentTime);

          // Probe HTTP stream error body to detect Google Drive quota lock or exact upstream error
          let serverErrorMsg: string | null = null;
          let probeStatus = 0;
          if (resolvedUrl && !resolvedUrl.startsWith('blob:') && !resolvedUrl.toLowerCase().includes('.m3u8')) {
            try {
              const probe = await fetch(resolvedUrl, { headers: { Range: 'bytes=0-1' } });
              probeStatus = probe.status;
              if (!probe.ok && probe.status !== 206) {
                const payload = (await probe.json().catch(() => null)) as {
                  error?: string;
                  code?: string;
                  previewUrl?: string;
                } | null;
                if (entryIdRef.current !== currentEntryId) return;
                if (payload?.error) serverErrorMsg = payload.error;
                const isQuota =
                  probe.status === 429 ||
                  payload?.code === 'GDRIVE_QUOTA_EXCEEDED' ||
                  Boolean(payload?.error && /can't view or download|too many users|quota/i.test(payload.error));
                if (isQuota && entry.sourceKind === 'gdrive') {
                  const fileId = entry.path || entry.id.replace(/^gdrive:/, '');
                  const fallbackUrl =
                    payload?.previewUrl ||
                    `https://drive.google.com/file/d/${encodeURIComponent(fileId)}/preview`;
                  setReconnectingAttempt(null);
                  setIsBuffering(false);
                  setVideoError(null);
                  setDrivePreviewUrl(fallbackUrl);
                  return;
                }
              } else {
                await probe.body?.cancel().catch(() => {});
              }
            } catch {
              // Network probe error; fall through to standard reconnect logic
            }
          }

          if (entryIdRef.current !== currentEntryId) return;

          // If signed-in OAuth token returned 401, attempt silent refresh and resume cleanly
          if (probeStatus === 401 && onRefreshOAuth && configRef.current.gdriveAuthUser && retryCountRef.current < 2) {
            retryCountRef.current += 1;
            const freshToken = await onRefreshOAuth(configRef.current.gdriveOAuthToken);
            if (entryIdRef.current !== currentEntryId) return;
            if (freshToken) {
              setResolvedUrl(
                decorateStreamUrl(entry.streamUrl, { ...configRef.current, gdriveOAuthToken: freshToken }),
              );
              triggerReconnect(resumeAt, retryCountRef.current);
              return;
            }
          }

          // Do not auto-retry hard client/permission errors (400-404) or files whose bytes streamed 200/206 but codec is unsupported
          const hardClientError = probeStatus >= 400 && probeStatus < 500;
          const codecUnsupported = !hasLoadedMetadataRef.current && (probeStatus === 200 || probeStatus === 206) && errCode === 4;

          // Auto-reconnect transient mid-stream drops or network errors up to 5 times (~15s backoff window)
          if (
            !hardClientError &&
            !codecUnsupported &&
            (hasLoadedMetadataRef.current || errCode === 2 || errCode === 4) &&
            retryCountRef.current < 5 &&
            resolvedUrl &&
            !resolvedUrl.startsWith('blob:')
          ) {
            retryCountRef.current += 1;
            const attempt = retryCountRef.current;
            const delays = [800, 1500, 2500, 4000, 6000];
            const waitMs = delays[attempt - 1] ?? 4000;
            setReconnectingAttempt(attempt);
            setIsBuffering(true);
            if (retryTimerRef.current) window.clearTimeout(retryTimerRef.current);
            retryTimerRef.current = window.setTimeout(() => {
              triggerReconnect(resumeAt, attempt);
            }, waitMs);
            return;
          }

          setReconnectingAttempt(null);
          setIsBuffering(false);
          setFailedAtTime(resumeAt);

          if (serverErrorMsg) {
            setVideoError(serverErrorMsg);
          } else if (errCode === 2) {
            setVideoError(
              'Network connection or Google Drive stream was interrupted. Tap Retry to resume from your last position.',
            );
          } else if (errCode === 3) {
            setVideoError(
              'Video decoding failed mid-stream due to a corrupted chunk or codec glitch. Tap Retry to reload from the last position.',
            );
          } else if (errCode === 4) {
            setVideoError(
              'Could not play this video format or stream in the browser. For MKV/AVI with non-browser codecs (AC3/DTS/HEVC), try Edge/Chrome, Download / Open Raw, or remux to MP4.',
            );
          } else {
            setVideoError(
              mediaErr?.message
                ? `Stream error (${mediaErr.message}). Tap Retry to reconnect.`
                : 'Playback stream encountered an error. Tap Retry to reconnect.',
            );
          }
        }}
      />

      {/* Google Drive Cloud Player Fallback (when direct download quota is exceeded) */}
      {drivePreviewUrl && !isMini && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            background: '#050609',
            zIndex: 26,
            display: 'flex',
            flexDirection: 'column',
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <iframe
            src={drivePreviewUrl}
            title={entry.name}
            allow="autoplay; fullscreen; encrypted-media"
            allowFullScreen
            style={{ width: '100%', height: '100%', border: 0, flex: 1 }}
          />
          <div
            className="glass-panel"
            style={{
              position: 'absolute',
              top: 64,
              left: '50%',
              transform: 'translateX(-50%)',
              padding: '5px 12px',
              borderRadius: 999,
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              fontSize: 11.5,
              zIndex: 35,
              maxWidth: 'calc(100vw - 24px)',
            }}
          >
            <span style={{ color: 'var(--text-secondary)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              Drive Cloud Player (direct download quota limit hit)
            </span>
            <button
              type="button"
              className="btn"
              style={{ padding: '4px 9px', fontSize: 11 }}
              onClick={() => {
                retryCountRef.current = 0;
                triggerReconnect(0);
              }}
            >
              Retry Direct
            </button>
          </div>
        </div>
      )}

      {/* Reconnecting Toast */}
      {reconnectingAttempt !== null && !videoError && !isMini && (
        <div
          className="glass-panel"
          style={{
            position: 'absolute',
            top: 70,
            left: '50%',
            transform: 'translateX(-50%)',
            padding: '7px 16px',
            borderRadius: 999,
            fontSize: 13,
            fontWeight: 600,
            color: '#fda4af',
            pointerEvents: 'none',
            zIndex: 52,
          }}
        >
          Reconnecting stream ({reconnectingAttempt}/5)…
        </div>
      )}

      {/* Subtitle Overlay */}
      {!isMini && activeCues.length > 0 && (
        <div
          style={{
            position: 'absolute',
            left: '6%',
            right: '6%',
            bottom: controlsVisible ? subStyle.bottomOffset + 22 : subStyle.bottomOffset,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: 4,
            pointerEvents: 'none',
            transition: 'bottom 0.2s ease',
            zIndex: 25,
          }}
        >
          {activeCues.map((cue, idx) => (
            <div
              key={idx}
              style={{
                background: `rgba(8, 9, 14, ${subStyle.bgOpacity})`,
                color: subStyle.color,
                fontSize: subStyle.fontSize,
                lineHeight: 1.38,
                padding: '4px 12px',
                borderRadius: 8,
                textAlign: 'center',
                whiteSpace: 'pre-line',
                textShadow: '0 2px 6px rgba(0,0,0,0.9)',
                maxWidth: '880px',
              }}
            >
              {cue.text}
            </div>
          ))}
        </div>
      )}

      {/* Buffering Spinner */}
      {isBuffering && !videoError && !drivePreviewUrl && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            pointerEvents: 'none',
            zIndex: 20,
          }}
        >
          <div
            style={{
              width: 44,
              height: 44,
              borderRadius: '50%',
              border: '3px solid rgba(255,255,255,0.18)',
              borderTopColor: 'var(--accent-bright)',
              animation: 'spin 0.8s linear infinite',
            }}
          />
          <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
        </div>
      )}

      {/* OSD Feedback Pill */}
      {osdToast && !isMini && (
        <div
          className="glass-panel"
          style={{
            position: 'absolute',
            top: 70,
            left: '50%',
            transform: 'translateX(-50%)',
            padding: '7px 16px',
            borderRadius: 999,
            fontSize: 13,
            fontWeight: 600,
            pointerEvents: 'none',
            zIndex: 50,
          }}
        >
          {osdToast}
        </div>
      )}

      {/* Resume Notification */}
      {resumeBanner !== null && !isMini && (
        <div
          className="glass-panel"
          style={{
            position: 'absolute',
            bottom: 92,
            left: 20,
            padding: '8px 12px',
            borderRadius: 12,
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            fontSize: 12.5,
            zIndex: 35,
          }}
        >
          <span>Resumed from {formatTime(resumeBanner)}</span>
          <button
            className="btn"
            style={{ padding: '4px 9px', fontSize: 11.5 }}
            onClick={() => {
              if (videoRef.current) videoRef.current.currentTime = 0;
              setResumeBanner(null);
            }}
          >
            Start Over
          </button>
        </div>
      )}

      {/* Error State */}
      {videoError && (
        <div
          className="glass-panel"
          style={{
            position: 'absolute',
            inset: 'auto 20px',
            maxWidth: 520,
            margin: 'auto',
            padding: 20,
            borderRadius: 16,
            zIndex: 45,
            textAlign: 'center',
          }}
        >
          <div style={{ fontWeight: 600, marginBottom: 8, color: '#fda4af' }}>Playback Issue</div>
          <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginBottom: 14 }}>{videoError}</div>
          <div style={{ display: 'flex', justifyContent: 'center', flexWrap: 'wrap', gap: 10 }}>
            <button
              className="btn btn-primary"
              onClick={() => {
                retryCountRef.current = 0;
                triggerReconnect(failedAtTime);
              }}
            >
              {failedAtTime > 1 ? `Retry from ${formatTime(failedAtTime)}` : 'Retry Stream'}
            </button>
            {resolvedUrl && (
              <a className="btn" href={resolvedUrl} download={entry.name} target="_blank" rel="noreferrer">
                Download / Open Raw
              </a>
            )}
            <button className="btn" onClick={onClosePlayer}>
              Back to Browser
            </button>
          </div>
        </div>
      )}

      {/* Up Next Overlay */}
      {upNextCountdown !== null && nextEntry && !isMini && (
        <div
          className="glass-panel"
          style={{
            position: 'absolute',
            right: 24,
            bottom: 96,
            width: 310,
            padding: 15,
            borderRadius: 16,
            zIndex: 45,
          }}
        >
          <div style={{ fontSize: 11.5, color: 'var(--accent-bright)', fontWeight: 700, marginBottom: 4 }}>
            UP NEXT IN {upNextCountdown}s
          </div>
          <div style={{ fontSize: 13.5, fontWeight: 600, marginBottom: 12, wordBreak: 'break-word' }}>
            {nextEntry.name}
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              className="btn btn-primary"
              style={{ flex: 1 }}
              onClick={() => {
                setUpNextCountdown(null);
                onSelectEntry(nextEntry);
              }}
            >
              Play Now
            </button>
            <button className="btn" onClick={() => setUpNextCountdown(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* Mini Player Controls Overlay */}
      {isMini && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            background: 'linear-gradient(180deg, rgba(0,0,0,0.68) 0%, transparent 40%, rgba(0,0,0,0.82) 100%)',
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'space-between',
            padding: 10,
            opacity: controlsVisible ? 1 : 0,
            transition: 'opacity 0.2s ease',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
            <span
              style={{
                fontSize: 12,
                fontWeight: 600,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {entry.name}
            </span>
            <div style={{ display: 'flex', gap: 4 }}>
              <button
                className="btn btn-ghost btn-icon"
                style={{ padding: 5 }}
                onClick={() => onChangeViewMode('stage')}
                title="Expand Player"
              >
                <Maximize2 size={14} />
              </button>
              <button className="btn btn-ghost btn-icon" style={{ padding: 5 }} onClick={onClosePlayer} title="Close">
                <X size={14} />
              </button>
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 10 }}>
            <button
              className="btn btn-ghost btn-icon"
              disabled={!prevEntry}
              onClick={() => prevEntry && onSelectEntry(prevEntry)}
            >
              <SkipBack size={16} />
            </button>
            <button
              className="btn btn-primary btn-icon"
              style={{ width: 38, height: 38, borderRadius: '50%' }}
              onClick={togglePlay}
            >
              {isPlaying ? <Pause size={17} /> : <Play size={17} />}
            </button>
            <button
              className="btn btn-ghost btn-icon"
              disabled={!nextEntry}
              onClick={() => nextEntry && onSelectEntry(nextEntry)}
            >
              <SkipForward size={16} />
            </button>
          </div>

          <div style={{ height: 3, background: 'rgba(255,255,255,0.2)', borderRadius: 99, overflow: 'hidden' }}>
            <div style={{ width: `${progressPct}%`, height: '100%', background: 'var(--accent-bright)' }} />
          </div>
        </div>
      )}

      {/* Full Stage / Theater Controls */}
      {!isMini && (
        <>
          {/* Double-Tap Left / Right Seek Ripple Indicator */}
          {doubleTapSeekFeedback && (
            <div
              style={{
                position: 'absolute',
                top: '50%',
                left: doubleTapSeekFeedback.side === 'left' ? '18%' : undefined,
                right: doubleTapSeekFeedback.side === 'right' ? '18%' : undefined,
                transform: 'translateY(-50%)',
                padding: '12px 18px',
                borderRadius: 999,
                background: 'rgba(10, 12, 18, 0.78)',
                border: '1px solid rgba(248, 113, 113, 0.45)',
                color: '#fff',
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                fontSize: 15,
                fontWeight: 700,
                pointerEvents: 'none',
                zIndex: 32,
                boxShadow: '0 10px 28px rgba(0,0,0,0.65)',
              }}
            >
              {doubleTapSeekFeedback.side === 'left' ? (
                <>
                  <RotateCcw size={18} />
                  <span>-{doubleTapSeekFeedback.seconds}s</span>
                </>
              ) : (
                <>
                  <span>+{doubleTapSeekFeedback.seconds}s</span>
                  <RotateCw size={18} />
                </>
              )}
            </div>
          )}

          {/* Center Rewind / Play-Pause / Forward Quick Overlay when controls are visible */}
          {(controlsVisible || !isPlaying) && !isBuffering && !videoError && !activeDrawer && !drivePreviewUrl && (
            <div
              style={{
                position: 'absolute',
                left: '50%',
                top: '50%',
                transform: 'translate(-50%, -50%)',
                display: 'flex',
                alignItems: 'center',
                gap: 24,
                pointerEvents: 'none',
                zIndex: 28,
              }}
            >
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  seekBy(-config.skipSeconds);
                  bumpControls();
                }}
                aria-label={`Rewind ${config.skipSeconds} seconds`}
                style={{
                  width: 52,
                  height: 52,
                  borderRadius: '50%',
                  border: '1px solid rgba(255,255,255,0.24)',
                  background: 'rgba(10, 12, 18, 0.7)',
                  backdropFilter: 'blur(8px)',
                  color: '#fff',
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  justifyContent: 'center',
                  cursor: 'pointer',
                  pointerEvents: 'auto',
                  boxShadow: '0 8px 24px rgba(0, 0, 0, 0.55)',
                }}
              >
                <RotateCcw size={18} />
                <span className="mono" style={{ fontSize: 10, fontWeight: 700, lineHeight: 1.1 }}>
                  -{config.skipSeconds}s
                </span>
              </button>

              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  togglePlay();
                  bumpControls();
                }}
                aria-label={isPlaying ? 'Pause Video' : 'Play Video'}
                style={{
                  width: 66,
                  height: 66,
                  borderRadius: '50%',
                  border: '1px solid rgba(255,255,255,0.28)',
                  background: 'rgba(10, 12, 18, 0.72)',
                  backdropFilter: 'blur(8px)',
                  color: '#fff',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  cursor: 'pointer',
                  pointerEvents: 'auto',
                  boxShadow: '0 10px 30px rgba(0, 0, 0, 0.6)',
                }}
              >
                {isPlaying ? <Pause size={28} /> : <Play size={28} style={{ marginLeft: 3 }} />}
              </button>

              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  seekBy(config.skipSeconds);
                  bumpControls();
                }}
                aria-label={`Forward ${config.skipSeconds} seconds`}
                style={{
                  width: 52,
                  height: 52,
                  borderRadius: '50%',
                  border: '1px solid rgba(255,255,255,0.24)',
                  background: 'rgba(10, 12, 18, 0.7)',
                  backdropFilter: 'blur(8px)',
                  color: '#fff',
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  justifyContent: 'center',
                  cursor: 'pointer',
                  pointerEvents: 'auto',
                  boxShadow: '0 8px 24px rgba(0, 0, 0, 0.55)',
                }}
              >
                <RotateCw size={18} />
                <span className="mono" style={{ fontSize: 10, fontWeight: 700, lineHeight: 1.1 }}>
                  +{config.skipSeconds}s
                </span>
              </button>
            </div>
          )}

          {/* Top Gradient Bar */}
          <div
            style={{
              position: 'absolute',
              top: 0,
              left: 0,
              right: 0,
              padding: isFullscreen
                ? 'max(14px, var(--safe-area-inset-top, env(safe-area-inset-top, 0px))) max(18px, var(--safe-area-inset-right, env(safe-area-inset-right, 0px))) 28px max(18px, var(--safe-area-inset-left, env(safe-area-inset-left, 0px)))'
                : '14px 18px 28px',
              background: 'linear-gradient(180deg, rgba(6,7,11,0.88) 0%, transparent 100%)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              opacity: controlsVisible || !isPlaying ? 1 : 0,
              pointerEvents: controlsVisible || !isPlaying ? 'auto' : 'none',
              transition: 'opacity 0.22s ease',
              zIndex: 30,
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
              <button
                className="btn"
                style={{ padding: '6px 10px' }}
                onClick={() => onChangeViewMode('mini')}
                title="Minimize to Mini-Player & Browse Folders"
              >
                <ArrowLeft size={15} /> Browse Files
              </button>
              <div style={{ minWidth: 0 }}>
                <div
                  style={{
                    fontSize: 14,
                    fontWeight: 600,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {entry.name}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, color: 'var(--text-secondary)' }}>
                  <span className="badge badge-accent">{entry.sourceKind.toUpperCase()}</span>
                  {loopA !== null && loopB !== null && <span className="badge badge-cyan">A-B Loop</span>}
                  {sleepRemainingSec !== null && (
                    <span className="badge badge-cyan mono">Sleep {formatTime(sleepRemainingSec)}</span>
                  )}
                </div>
              </div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <button
                className="btn btn-ghost btn-icon"
                onClick={() => onToggleFavorite(entry.id)}
                title="Favorite Video"
              >
                <Star size={16} fill={isFavorite ? '#facc15' : 'none'} color={isFavorite ? '#facc15' : 'currentColor'} />
              </button>
              <button
                className={`btn btn-ghost btn-icon ${activeDrawer === 'queue' ? 'btn-primary' : ''}`}
                onClick={() => setActiveDrawer((d) => (d === 'queue' ? null : 'queue'))}
                title="Queue / Playlist"
              >
                <ListMusic size={16} />
              </button>
              <button className="btn btn-ghost btn-icon" onClick={captureScreenshot} title="Screenshot PNG (S)">
                <Camera size={16} />
              </button>
              <button
                className={`btn btn-ghost btn-icon ${activeDrawer === 'stats' ? 'btn-primary' : ''}`}
                onClick={() => setActiveDrawer((d) => (d === 'stats' ? null : 'stats'))}
                title="Stats for Nerds (I)"
              >
                <Eye size={16} />
              </button>
              <button
                className={`btn btn-ghost btn-icon ${activeDrawer === 'shortcuts' ? 'btn-primary' : ''}`}
                onClick={() => setActiveDrawer((d) => (d === 'shortcuts' ? null : 'shortcuts'))}
                title="Keyboard Shortcuts (?)"
              >
                <HelpCircle size={16} />
              </button>
              <button
                className="btn btn-ghost btn-icon"
                onClick={onClosePlayer}
                title="Close Video Player"
              >
                <X size={16} />
              </button>
            </div>
          </div>

          {/* Drawers */}
          <PlayerDrawers
            drawer={activeDrawer}
            onClose={() => setActiveDrawer(null)}
            playbackRate={playbackRate}
            onChangeRate={changeRate}
            subtitles={[...(entry.subtitles || []), ...customSubtitles]}
            webSubtitles={webSubtitles}
            webSubLoading={webSubLoading}
            webSubMeta={webSubMeta}
            webSubError={webSubError}
            onSearchWebSubtitles={runWebSubtitleSearch}
            activeSubtitleId={activeSubtitleId}
            onSelectSubtitle={setActiveSubtitleId}
            onUploadSubtitle={handleUploadSubtitle}
            subStyle={subStyle}
            onChangeSubStyle={setSubStyle}
            audio={audio}
            onChangeAudio={setAudio}
            audioTracks={audioTracks}
            onSelectAudioTrack={(id) => {
              const v = videoRef.current as (HTMLVideoElement & { audioTracks?: Array<{ enabled: boolean }> }) | null;
              if (!v?.audioTracks) return;
              for (let i = 0; i < v.audioTracks.length; i++) {
                v.audioTracks[i].enabled = i === id;
              }
              setAudioTracks((prev) => prev.map((t) => ({ ...t, enabled: t.id === id })));
            }}
            adjustments={adjustments}
            onChangeAdjustments={setAdjustments}
            onResetAdjustments={() => setAdjustments(DEFAULT_ADJUSTMENTS)}
            screenOrientation={screenOrientation}
            onSetScreenOrientation={setPlayerOrientation}
            currentTime={currentTime}
            duration={duration}
            loopA={loopA}
            loopB={loopB}
            onSetLoopA={setLoopA}
            onSetLoopB={setLoopB}
            bookmarks={entryBookmarks}
            onAddBookmark={(label) => {
              const nextItem: BookmarkItem = {
                id: `bm:${Date.now()}`,
                time: currentTime,
                label,
                createdAt: Date.now(),
              };
              const list = [...entryBookmarks, nextItem].sort((a, b) => a.time - b.time);
              setBookmarksMap(saveBookmarksForEntry(entry.id, list));
              showOsd(`Bookmark added (${formatTime(currentTime)})`);
            }}
            onJumpTo={(t) => {
              if (videoRef.current) videoRef.current.currentTime = t;
            }}
            onDeleteBookmark={(id) => {
              const list = entryBookmarks.filter((b) => b.id !== id);
              setBookmarksMap(saveBookmarksForEntry(entry.id, list));
            }}
            sleepTimerMinutes={sleepTimerMinutes}
            sleepRemainingSec={sleepRemainingSec}
            sleepEndOfVideo={sleepEndOfVideo}
            onSetSleepTimer={(mins, eov) => {
              setSleepEndOfVideo(Boolean(eov));
              setSleepTimerMinutes(mins);
              setSleepRemainingSec(mins ? mins * 60 : null);
              showOsd(eov ? 'Sleep after video' : mins ? `Sleep in ${mins}m` : 'Sleep timer off');
            }}
            queue={queue}
            currentEntry={entry}
            onPlayQueueItem={onSelectEntry}
            onRemoveQueueItem={onRemoveFromQueue}
            repeatMode={repeatMode}
            onCycleRepeat={onCycleRepeat}
            shuffle={shuffle}
            onToggleShuffle={onToggleShuffle}
            stats={getPlaybackQualityStats()}
          />

          {/* Bottom Gradient Control Bar */}
          {!drivePreviewUrl && (
          <div
            style={{
              position: 'absolute',
              bottom: 0,
              left: 0,
              right: 0,
              padding: isFullscreen
                ? '32px max(18px, var(--safe-area-inset-right, env(safe-area-inset-right, 0px))) max(14px, var(--safe-area-inset-bottom, env(safe-area-inset-bottom, 0px))) max(18px, var(--safe-area-inset-left, env(safe-area-inset-left, 0px)))'
                : '32px 18px 14px',
              background: 'linear-gradient(0deg, rgba(6,7,11,0.94) 0%, rgba(6,7,11,0.58) 65%, transparent 100%)',
              opacity: controlsVisible || !isPlaying || activeDrawer ? 1 : 0,
              pointerEvents: controlsVisible || !isPlaying || activeDrawer ? 'auto' : 'none',
              transition: 'opacity 0.22s ease',
              zIndex: 30,
            }}
            onClick={(e) => e.stopPropagation()}
          >
            {/* Interactive Timeline Seekbar */}
            <div
              style={{
                position: 'relative',
                height: 22,
                display: 'flex',
                alignItems: 'center',
                cursor: 'pointer',
                marginBottom: 6,
              }}
              onMouseMove={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
                setHoverRatio(ratio);
                setHoverTime(ratio * duration);
              }}
              onMouseLeave={() => setHoverRatio(null)}
              onClick={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
                if (videoRef.current && duration > 0) {
                  videoRef.current.currentTime = ratio * duration;
                }
              }}
            >
              {/* Hover timestamp bubble */}
              {hoverRatio !== null && duration > 0 && (
                <div
                  className="mono"
                  style={{
                    position: 'absolute',
                    left: `${hoverRatio * 100}%`,
                    bottom: 24,
                    transform: 'translateX(-50%)',
                    background: 'rgba(12, 14, 22, 0.96)',
                    border: '1px solid var(--border-strong)',
                    padding: '3px 8px',
                    borderRadius: 6,
                    fontSize: 11,
                    pointerEvents: 'none',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {formatTime(hoverTime)}
                </div>
              )}

              {/* Track */}
              <div
                style={{
                  position: 'relative',
                  width: '100%',
                  height: hoverRatio !== null ? 7 : 5,
                  borderRadius: 999,
                  background: 'rgba(255, 255, 255, 0.18)',
                  transition: 'height 0.12s ease',
                  overflow: 'hidden',
                }}
              >
                {/* Buffered */}
                <div
                  style={{
                    position: 'absolute',
                    inset: 0,
                    width: `${bufferedPct}%`,
                    background: 'rgba(255, 255, 255, 0.25)',
                  }}
                />
                {/* A-B Loop Highlight */}
                {loopA !== null && loopB !== null && duration > 0 && loopB > loopA && (
                  <div
                    style={{
                      position: 'absolute',
                      top: 0,
                      bottom: 0,
                      left: `${(loopA / duration) * 100}%`,
                      width: `${((loopB - loopA) / duration) * 100}%`,
                      background: 'rgba(251, 113, 133, 0.5)',
                    }}
                  />
                )}
                {/* Played */}
                <div
                  style={{
                    position: 'absolute',
                    inset: 0,
                    width: `${progressPct}%`,
                    background: 'linear-gradient(90deg, #dc2626, #fb7185)',
                  }}
                />
              </div>

              {/* Bookmark Markers */}
              {duration > 0 &&
                entryBookmarks.map((bm) => (
                  <div
                    key={bm.id}
                    title={`${bm.label} (${formatTime(bm.time)})`}
                    style={{
                      position: 'absolute',
                      left: `${(bm.time / duration) * 100}%`,
                      width: 6,
                      height: 10,
                      borderRadius: 2,
                      background: '#facc15',
                      transform: 'translateX(-50%)',
                      pointerEvents: 'none',
                    }}
                  />
                ))}

              {/* Scrubber thumb */}
              <div
                style={{
                  position: 'absolute',
                  left: `${progressPct}%`,
                  width: 14,
                  height: 14,
                  borderRadius: '50%',
                  background: '#fff',
                  border: '2px solid var(--accent-bright)',
                  transform: 'translateX(-50%)',
                  boxShadow: '0 0 10px rgba(239, 68, 68, 0.85)',
                  pointerEvents: 'none',
                }}
              />
            </div>

            {/* Bottom Buttons Row */}
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                <button
                  className="btn btn-ghost btn-icon"
                  disabled={!prevEntry}
                  onClick={() => prevEntry && onSelectEntry(prevEntry)}
                  title="Previous Video"
                >
                  <SkipBack size={17} />
                </button>
                <button
                  className="btn btn-ghost btn-icon"
                  onClick={() => seekBy(-config.skipSeconds)}
                  title={`Rewind ${config.skipSeconds}s (J)`}
                >
                  <RotateCcw size={17} />
                </button>
                <button
                  className="btn btn-primary btn-icon"
                  style={{ width: 38, height: 38, borderRadius: '50%' }}
                  onClick={togglePlay}
                  title="Play / Pause (Space)"
                >
                  {isPlaying ? <Pause size={18} /> : <Play size={18} />}
                </button>
                <button
                  className="btn btn-ghost btn-icon"
                  onClick={() => seekBy(config.skipSeconds)}
                  title={`Forward ${config.skipSeconds}s (L)`}
                >
                  <RotateCw size={17} />
                </button>
                <button
                  className="btn btn-ghost btn-icon"
                  disabled={!nextEntry}
                  onClick={() => nextEntry && onSelectEntry(nextEntry)}
                  title="Next Video"
                >
                  <SkipForward size={17} />
                </button>

                {videoRef.current?.paused && (
                  <>
                    <button
                      className="btn btn-ghost btn-icon"
                      onClick={() => {
                        if (videoRef.current) videoRef.current.currentTime = Math.max(0, videoRef.current.currentTime - 1 / 30);
                      }}
                      title="Previous Frame (,)"
                    >
                      <ChevronLeft size={15} />
                    </button>
                    <button
                      className="btn btn-ghost btn-icon"
                      onClick={() => {
                        if (videoRef.current) videoRef.current.currentTime += 1 / 30;
                      }}
                      title="Next Frame (.)"
                    >
                      <ChevronRight size={15} />
                    </button>
                  </>
                )}

                {/* Volume Cluster */}
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginLeft: 4 }}>
                  <button
                    className="btn btn-ghost btn-icon"
                    onClick={() => setAudio((a) => ({ ...a, muted: !a.muted }))}
                    title="Mute (M)"
                  >
                    {audio.muted || audio.volume === 0 ? <VolumeX size={17} /> : <Volume2 size={17} />}
                  </button>
                  <input
                    type="range"
                    className="pro-slider"
                    style={{ width: 78 }}
                    min={0}
                    max={1}
                    step={0.02}
                    value={audio.muted ? 0 : audio.volume}
                    onChange={(e) => setAudio((a) => ({ ...a, muted: false, volume: Number(e.target.value) }))}
                  />
                  {audio.gain > 1 && (
                    <span className="badge badge-cyan mono" style={{ fontSize: 10 }}>
                      {Math.round(audio.gain * 100)}%
                    </span>
                  )}
                </div>

                {/* Timestamp */}
                <div className="mono" style={{ fontSize: 12.5, color: 'var(--text-secondary)', marginLeft: 8 }}>
                  <span style={{ color: 'var(--text-primary)' }}>{formatTime(currentTime)}</span> / {formatTime(duration)}
                </div>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                <button
                  className={`btn btn-ghost ${activeDrawer === 'speed' ? 'btn-primary' : ''}`}
                  style={{ padding: '6px 9px', fontSize: 12 }}
                  onClick={() => setActiveDrawer((d) => (d === 'speed' ? null : 'speed'))}
                  title="Playback Speed"
                >
                  <Gauge size={15} />
                  <span className="mono">{playbackRate}×</span>
                </button>

                <button
                  className={`btn btn-ghost btn-icon ${activeSubtitleId || activeDrawer === 'subtitles' ? 'btn-primary' : ''}`}
                  onClick={() => setActiveDrawer((d) => (d === 'subtitles' ? null : 'subtitles'))}
                  title="Subtitles & Sync (C)"
                >
                  <Subtitles size={16} />
                </button>

                <button
                  className={`btn btn-ghost btn-icon ${activeDrawer === 'audio' ? 'btn-primary' : ''}`}
                  onClick={() => setActiveDrawer((d) => (d === 'audio' ? null : 'audio'))}
                  title="Audio Boost & Equalizer"
                >
                  <Volume2 size={16} />
                </button>

                <button
                  className={`btn btn-ghost btn-icon ${activeDrawer === 'picture' ? 'btn-primary' : ''}`}
                  onClick={() => setActiveDrawer((d) => (d === 'picture' ? null : 'picture'))}
                  title="Picture, Aspect, Zoom & Rotate"
                >
                  <Sliders size={16} />
                </button>

                <button
                  className={`btn btn-ghost btn-icon ${activeDrawer === 'tools' || (loopA !== null && loopB !== null) ? 'btn-primary' : ''}`}
                  onClick={() => setActiveDrawer((d) => (d === 'tools' ? null : 'tools'))}
                  title="A-B Loop, Bookmarks & Sleep Timer"
                >
                  <Clock size={16} />
                </button>

                <button
                  type="button"
                  className={`btn btn-ghost ${screenOrientation !== 'auto' ? 'btn-primary' : ''}`}
                  style={{ padding: '6px 9px', fontSize: 11.5 }}
                  onClick={toggleLandscapePortrait}
                  title="Switch Screen Orientation (Portrait / Landscape)"
                >
                  <Smartphone
                    size={15}
                    style={{
                      transform:
                        screenOrientation === 'landscape' || (screenOrientation === 'auto' && isLandscapeViewport)
                          ? 'rotate(90deg)'
                          : 'none',
                      transition: 'transform 0.18s ease',
                    }}
                  />
                  <span>
                    {screenOrientation === 'landscape' || (screenOrientation === 'auto' && isLandscapeViewport)
                      ? 'Portrait'
                      : 'Landscape'}
                  </span>
                </button>

                <button
                  className="btn btn-ghost btn-icon desktop-only"
                  onClick={() => onChangeViewMode('mini')}
                  title="Mini-Player (keep playing while browsing)"
                >
                  <Minimize2 size={16} />
                </button>

                <button
                  className={`btn btn-ghost btn-icon desktop-only ${viewMode === 'theater' ? 'btn-primary' : ''}`}
                  onClick={() => onChangeViewMode(viewMode === 'theater' ? 'stage' : 'theater')}
                  title="Theater Mode (T)"
                >
                  <RectangleHorizontal size={16} />
                </button>

                <button className="btn btn-ghost btn-icon" onClick={togglePiP} title="Picture-in-Picture (P)">
                  <PictureInPicture2 size={16} />
                </button>

                <button className="btn btn-ghost btn-icon" onClick={toggleFullscreen} title="Fullscreen (F)">
                  {isFullscreen ? <Minimize size={16} /> : <Maximize size={16} />}
                </button>
              </div>
            </div>
          </div>
          )}
        </>
      )}
    </div>
  );
};
