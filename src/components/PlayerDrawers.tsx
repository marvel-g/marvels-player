import React from 'react';
import {
  Bookmark,
  Clock,
  Eye,
  FlipHorizontal2,
  FlipVertical2,
  Globe,
  ListMusic,
  Loader2,
  Moon,
  Plus,
  Repeat,
  RotateCw,
  RotateCcw,
  Search,
  Sliders,
  Subtitles,
  Trash2,
  Upload,
  Volume2,
  X,
} from 'lucide-react';
import type {
  AudioSettings,
  BookmarkItem,
  MediaEntry,
  SubtitleStyle,
  SubtitleTrackInfo,
  VideoAdjustments,
} from '../types';
import { EQ_BANDS, EQ_PRESETS } from '../utils/browserStorage';
import { formatBytes, formatTime } from '../utils/format';

export type ActiveDrawer =
  | null
  | 'speed'
  | 'subtitles'
  | 'audio'
  | 'picture'
  | 'tools'
  | 'queue'
  | 'stats'
  | 'shortcuts';

interface PlayerDrawersProps {
  drawer: ActiveDrawer;
  onClose: () => void;
  // Speed
  playbackRate: number;
  onChangeRate: (rate: number) => void;
  // Subtitles
  subtitles: SubtitleTrackInfo[];
  webSubtitles: SubtitleTrackInfo[];
  webSubLoading: boolean;
  webSubMeta: { parsedTitle?: string; matchedTitle?: string; matchedYear?: number } | null;
  webSubError: string | null;
  onSearchWebSubtitles: (query: string) => void;
  activeSubtitleId: string | null;
  onSelectSubtitle: (id: string | null) => void;
  onUploadSubtitle: (file: File) => void;
  subStyle: SubtitleStyle;
  onChangeSubStyle: (next: SubtitleStyle) => void;
  // Audio
  audio: AudioSettings;
  onChangeAudio: (next: AudioSettings) => void;
  audioTracks: Array<{ id: number; label: string; enabled: boolean }>;
  onSelectAudioTrack: (id: number) => void;
  // Picture
  adjustments: VideoAdjustments;
  onChangeAdjustments: (next: VideoAdjustments) => void;
  onResetAdjustments: () => void;
  screenOrientation: 'auto' | 'portrait' | 'landscape';
  onSetScreenOrientation: (mode: 'auto' | 'portrait' | 'landscape') => void;
  // Tools (A-B, Bookmarks, Sleep)
  currentTime: number;
  duration: number;
  loopA: number | null;
  loopB: number | null;
  onSetLoopA: (t: number | null) => void;
  onSetLoopB: (t: number | null) => void;
  bookmarks: BookmarkItem[];
  onAddBookmark: (label: string) => void;
  onJumpTo: (t: number) => void;
  onDeleteBookmark: (id: string) => void;
  sleepTimerMinutes: number | null;
  sleepRemainingSec: number | null;
  sleepEndOfVideo: boolean;
  onSetSleepTimer: (minutes: number | null, endOfVideo?: boolean) => void;
  // Queue
  queue: MediaEntry[];
  currentEntry: MediaEntry;
  onPlayQueueItem: (entry: MediaEntry) => void;
  onRemoveQueueItem: (id: string) => void;
  repeatMode: 'off' | 'one' | 'all';
  onCycleRepeat: () => void;
  shuffle: boolean;
  onToggleShuffle: () => void;
  // Stats
  stats: {
    resolution: string;
    bufferedSec: number;
    droppedFrames: number;
    totalFrames: number;
    hlsLevel: string;
    webAudioActive: boolean;
  };
}

const SPEED_PRESETS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4];

export const PlayerDrawers: React.FC<PlayerDrawersProps> = (props) => {
  const { drawer, onClose } = props;
  const [bookmarkNote, setBookmarkNote] = React.useState('');
  const [subSearchInput, setSubSearchInput] = React.useState('');
  const [subLangFilter, setSubLangFilter] = React.useState('all');
  const subInputRef = React.useRef<HTMLInputElement>(null);

  React.useEffect(() => {
    setSubSearchInput(props.webSubMeta?.parsedTitle || props.currentEntry.name);
  }, [props.currentEntry.id, props.webSubMeta?.parsedTitle]);

  const availableWebLangs = React.useMemo(() => {
    const map = new Map<string, string>();
    for (const s of props.webSubtitles) {
      const code = s.language || 'eng';
      if (!map.has(code)) map.set(code, s.languageName || code.toUpperCase());
    }
    return Array.from(map.entries());
  }, [props.webSubtitles]);

  const filteredWebSubtitles = React.useMemo(() => {
    if (subLangFilter === 'all') return props.webSubtitles;
    return props.webSubtitles.filter((s) => s.language === subLangFilter);
  }, [props.webSubtitles, subLangFilter]);

  if (!drawer) return null;

  if (drawer === 'shortcuts') {
    const groups = [
      {
        title: 'Playback & Seeking',
        items: [
          ['Space / K', 'Play / Pause (hold Space for 2×)'],
          ['J / ←', 'Rewind (configurable skip)'],
          ['L / →', 'Forward (configurable skip)'],
          ['Shift + ← / →', 'Fine seek ±5 seconds'],
          [', / .', 'Step backward / forward 1 frame (paused)'],
          ['0 – 9', 'Jump to 0% – 90% of video'],
          ['[ / ]', 'Decrease / Increase speed'],
        ],
      },
      {
        title: 'Audio, Visuals & Tools',
        items: [
          ['↑ / ↓', 'Volume ±10% (up to 300% boost)'],
          ['M', 'Mute / Unmute'],
          ['C', 'Toggle Subtitles'],
          ['F', 'Toggle Fullscreen'],
          ['T', 'Toggle Theater Mode'],
          ['P', 'Picture-in-Picture'],
          ['S', 'Take PNG Screenshot'],
          ['A / B', 'Set A-B Loop point A / B (R to clear)'],
          ['I', 'Stats for Nerds'],
          ['?', 'Show / Hide Shortcuts'],
        ],
      },
    ];

    return (
      <div
        className="glass-panel"
        style={{
          position: 'absolute',
          inset: '56px auto auto 50%',
          transform: 'translateX(-50%)',
          width: 'min(680px, 92%)',
          maxHeight: 'calc(100% - 120px)',
          overflowY: 'auto',
          borderRadius: 16,
          padding: 20,
          zIndex: 40,
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 }}>
          <strong style={{ fontSize: 15 }}>Keyboard Shortcuts</strong>
          <button className="btn btn-ghost btn-icon" onClick={onClose}>
            <X size={16} />
          </button>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 18 }}>
          {groups.map((g) => (
            <div key={g.title}>
              <div style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase', color: 'var(--accent-bright)', marginBottom: 8 }}>
                {g.title}
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {g.items.map(([k, desc]) => (
                  <div key={k} style={{ display: 'flex', justifyContent: 'space-between', gap: 12, fontSize: 12.5 }}>
                    <span style={{ color: 'var(--text-secondary)' }}>{desc}</span>
                    <kbd
                      className="mono"
                      style={{
                        background: 'rgba(255,255,255,0.09)',
                        border: '1px solid rgba(255,255,255,0.16)',
                        padding: '2px 7px',
                        borderRadius: 6,
                        fontSize: 11,
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {k}
                    </kbd>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (drawer === 'stats') {
    const rows = [
      ['Title', props.currentEntry.name],
      ['Source', `${props.currentEntry.sourceKind.toUpperCase()} (${props.currentEntry.path})`],
      ['Resolution', props.stats.resolution || 'Detecting...'],
      ['MIME / Ext', `${props.currentEntry.mimeType || 'auto'} (${props.currentEntry.extension || '—'})`],
      ['File Size', formatBytes(props.currentEntry.size)],
      ['Buffer Ahead', `${props.stats.bufferedSec.toFixed(1)} s`],
      ['Frames', `${props.stats.droppedFrames} dropped / ${props.stats.totalFrames} total`],
      ['Speed / Boost', `${props.playbackRate.toFixed(2)}× / ${Math.round(props.audio.gain * 100)}%`],
      ['Audio Pipeline', props.stats.webAudioActive ? 'Web Audio 10-Band EQ + Gain Active' : 'Direct HTML5 Audio'],
      ['HLS Stream', props.stats.hlsLevel || 'Native / Direct'],
    ];

    return (
      <div
        className="glass-panel"
        style={{
          position: 'absolute',
          top: 62,
          left: 16,
          width: 'min(400px, 90%)',
          borderRadius: 14,
          padding: 14,
          zIndex: 40,
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
          <strong style={{ fontSize: 13, display: 'flex', alignItems: 'center', gap: 6 }}>
            <Eye size={14} /> Stats for Nerds
          </strong>
          <button className="btn btn-ghost btn-icon" onClick={onClose}>
            <X size={14} />
          </button>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 11.5 }}>
          {rows.map(([label, value]) => (
            <div key={label} style={{ display: 'flex', justifyContent: 'space-between', gap: 10 }}>
              <span style={{ color: 'var(--text-muted)', flexShrink: 0 }}>{label}</span>
              <span className="mono" style={{ color: 'var(--text-primary)', textAlign: 'right', wordBreak: 'break-all' }}>
                {value}
              </span>
            </div>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div
      className="glass-panel"
      style={{
        position: 'absolute',
        right: 16,
        bottom: 84,
        width: drawer === 'audio' ? 'min(420px, 92%)' : 'min(360px, 92%)',
        maxHeight: 'calc(100% - 140px)',
        overflowY: 'auto',
        borderRadius: 16,
        padding: 16,
        zIndex: 40,
      }}
      onClick={(e) => e.stopPropagation()}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 }}>
        <strong style={{ fontSize: 13.5, display: 'flex', alignItems: 'center', gap: 7 }}>
          {drawer === 'speed' && 'Playback Speed'}
          {drawer === 'subtitles' && (
            <>
              <Subtitles size={15} /> Subtitles &amp; Sync
            </>
          )}
          {drawer === 'audio' && (
            <>
              <Volume2 size={15} /> Audio Boost &amp; Equalizer
            </>
          )}
          {drawer === 'picture' && (
            <>
              <Sliders size={15} /> Picture, Zoom &amp; Aspect
            </>
          )}
          {drawer === 'tools' && (
            <>
              <Clock size={15} /> A-B Loop, Bookmarks &amp; Sleep
            </>
          )}
          {drawer === 'queue' && (
            <>
              <ListMusic size={15} /> Up Next Queue ({props.queue.length})
            </>
          )}
        </strong>
        <button className="btn btn-ghost btn-icon" onClick={onClose}>
          <X size={15} />
        </button>
      </div>

      {drawer === 'speed' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12.5 }}>
            <span style={{ color: 'var(--text-secondary)' }}>Custom Rate</span>
            <span className="mono" style={{ color: 'var(--accent-bright)', fontWeight: 600 }}>
              {props.playbackRate.toFixed(2)}×
            </span>
          </div>
          <input
            type="range"
            className="pro-slider"
            min={0.25}
            max={4}
            step={0.05}
            value={props.playbackRate}
            onChange={(e) => props.onChangeRate(Number(e.target.value))}
          />
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 6 }}>
            {SPEED_PRESETS.map((r) => (
              <button
                key={r}
                className={`btn ${Math.abs(props.playbackRate - r) < 0.01 ? 'btn-primary' : ''}`}
                style={{ padding: '6px 4px', fontSize: 12 }}
                onClick={() => props.onChangeRate(r)}
              >
                {r}×
              </button>
            ))}
          </div>
        </div>
      )}

      {drawer === 'subtitles' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
            <button
              className={`btn ${props.activeSubtitleId === null ? 'btn-primary' : ''}`}
              style={{ justifyContent: 'flex-start' }}
              onClick={() => props.onSelectSubtitle(null)}
            >
              Off (No Subtitles)
            </button>
            {props.subtitles.map((s) => (
              <button
                key={s.id}
                className={`btn ${props.activeSubtitleId === s.id ? 'btn-primary' : ''}`}
                style={{ justifyContent: 'space-between', fontSize: 12.5 }}
                onClick={() => props.onSelectSubtitle(s.id)}
              >
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{s.label}</span>
                <span className="badge">{s.format.toUpperCase()}</span>
              </button>
            ))}
          </div>

          <input
            ref={subInputRef}
            type="file"
            accept=".srt,.vtt,.ass,.ssa"
            style={{ display: 'none' }}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) props.onUploadSubtitle(f);
              e.target.value = '';
            }}
          />
          <button className="btn" onClick={() => subInputRef.current?.click()}>
            <Upload size={14} /> Load Local .SRT / .VTT / .ASS File
          </button>

          {/* Auto-suggested Web Subtitles */}
          <div style={{ borderTop: '1px solid var(--border)', paddingTop: 10, display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
              <span style={{ fontSize: 12, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 6 }}>
                <Globe size={13} color="var(--accent-bright)" /> Suggested Web Subtitles
              </span>
              {props.webSubLoading ? (
                <span className="badge" style={{ gap: 4 }}>
                  <Loader2 size={11} /> Searching...
                </span>
              ) : props.webSubMeta?.matchedTitle ? (
                <span className="badge badge-accent" style={{ maxWidth: 165, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {props.webSubMeta.matchedTitle}
                  {props.webSubMeta.matchedYear ? ` (${props.webSubMeta.matchedYear})` : ''}
                </span>
              ) : null}
            </div>

            <div style={{ display: 'flex', gap: 5 }}>
              <input
                className="input-field"
                style={{ padding: '6px 9px', fontSize: 12 }}
                placeholder="Search movie / episode..."
                value={subSearchInput}
                onChange={(e) => setSubSearchInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    setSubLangFilter('all');
                    props.onSearchWebSubtitles(subSearchInput);
                  }
                }}
              />
              <button
                className="btn btn-primary"
                style={{ padding: '6px 10px' }}
                onClick={() => {
                  setSubLangFilter('all');
                  props.onSearchWebSubtitles(subSearchInput);
                }}
                title="Search Web Subtitles"
              >
                <Search size={13} />
              </button>
            </div>

            {availableWebLangs.length > 1 && (
              <select
                className="input-field"
                style={{ padding: '6px 9px', fontSize: 12 }}
                value={subLangFilter}
                onChange={(e) => setSubLangFilter(e.target.value)}
              >
                <option value="all">All Languages ({props.webSubtitles.length})</option>
                {availableWebLangs.map(([code, name]) => (
                  <option key={code} value={code}>
                    {name}
                  </option>
                ))}
              </select>
            )}

            {props.webSubError && (
              <div style={{ fontSize: 11.5, color: '#fda4af' }}>{props.webSubError}</div>
            )}

            {!props.webSubLoading && !props.webSubError && filteredWebSubtitles.length === 0 && (
              <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                No matching web subtitles found automatically. Try editing the title above and searching again.
              </div>
            )}

            {filteredWebSubtitles.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 5, maxHeight: 165, overflowY: 'auto' }}>
                {filteredWebSubtitles.map((s) => (
                  <button
                    key={s.id}
                    className={`btn ${props.activeSubtitleId === s.id ? 'btn-primary' : ''}`}
                    style={{ justifyContent: 'space-between', fontSize: 12, padding: '6px 9px', gap: 8 }}
                    onClick={() => props.onSelectSubtitle(s.id)}
                  >
                    <span
                      style={{
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        textAlign: 'left',
                      }}
                      title={s.label}
                    >
                      {s.label}
                    </span>
                    <span className="badge badge-cyan" style={{ flexShrink: 0 }}>
                      {s.languageName || s.language.toUpperCase()}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>

          <div style={{ borderTop: '1px solid var(--border)', paddingTop: 10, display: 'flex', flexDirection: 'column', gap: 9 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
              <span style={{ color: 'var(--text-secondary)' }}>Timing Sync Offset</span>
              <span className="mono">
                {props.subStyle.syncOffset > 0 ? `+${props.subStyle.syncOffset.toFixed(1)}s` : `${props.subStyle.syncOffset.toFixed(1)}s`}
              </span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <button
                className="btn"
                style={{ padding: '4px 8px', fontSize: 11 }}
                onClick={() =>
                  props.onChangeSubStyle({
                    ...props.subStyle,
                    syncOffset: Number((props.subStyle.syncOffset - 0.5).toFixed(1)),
                  })
                }
              >
                -0.5s
              </button>
              <input
                type="range"
                className="pro-slider"
                style={{ flex: 1 }}
                min={-10}
                max={10}
                step={0.1}
                value={props.subStyle.syncOffset}
                onChange={(e) =>
                  props.onChangeSubStyle({ ...props.subStyle, syncOffset: Number(e.target.value) })
                }
              />
              <button
                className="btn"
                style={{ padding: '4px 8px', fontSize: 11 }}
                onClick={() =>
                  props.onChangeSubStyle({
                    ...props.subStyle,
                    syncOffset: Number((props.subStyle.syncOffset + 0.5).toFixed(1)),
                  })
                }
              >
                +0.5s
              </button>
            </div>

            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
              <span style={{ color: 'var(--text-secondary)' }}>Font Size</span>
              <span className="mono">{props.subStyle.fontSize}px</span>
            </div>
            <input
              type="range"
              className="pro-slider"
              min={14}
              max={42}
              value={props.subStyle.fontSize}
              onChange={(e) =>
                props.onChangeSubStyle({ ...props.subStyle, fontSize: Number(e.target.value) })
              }
            />

            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
              <span style={{ color: 'var(--text-secondary)' }}>Background Opacity</span>
              <span className="mono">{Math.round(props.subStyle.bgOpacity * 100)}%</span>
            </div>
            <input
              type="range"
              className="pro-slider"
              min={0}
              max={1}
              step={0.05}
              value={props.subStyle.bgOpacity}
              onChange={(e) =>
                props.onChangeSubStyle({ ...props.subStyle, bgOpacity: Number(e.target.value) })
              }
            />

            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
              <span style={{ color: 'var(--text-secondary)' }}>Vertical Position</span>
              <span className="mono">{props.subStyle.bottomOffset}px</span>
            </div>
            <input
              type="range"
              className="pro-slider"
              min={24}
              max={180}
              value={props.subStyle.bottomOffset}
              onChange={(e) =>
                props.onChangeSubStyle({ ...props.subStyle, bottomOffset: Number(e.target.value) })
              }
            />

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 12 }}>
              <span style={{ color: 'var(--text-secondary)' }}>Text Color</span>
              <div style={{ display: 'flex', gap: 6 }}>
                {['#ffffff', '#fde047', '#67e8f9', '#86efac'].map((c) => (
                  <button
                    key={c}
                    onClick={() => props.onChangeSubStyle({ ...props.subStyle, color: c })}
                    style={{
                      width: 22,
                      height: 22,
                      borderRadius: 99,
                      background: c,
                      border: props.subStyle.color === c ? '2px solid var(--accent-bright)' : '1px solid rgba(255,255,255,0.3)',
                      cursor: 'pointer',
                    }}
                  />
                ))}
              </div>
            </div>
          </div>
        </div>
      )}

      {drawer === 'audio' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 13 }}>
          <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 6 }}>
              <span style={{ color: 'var(--text-secondary)' }}>Pre-Amp / Volume Boost</span>
              <span className="mono" style={{ color: props.audio.gain > 1 ? 'var(--warning)' : 'var(--accent-bright)' }}>
                {Math.round(props.audio.gain * 100)}%
              </span>
            </div>
            <input
              type="range"
              className="pro-slider"
              style={{ width: '100%' }}
              min={0.5}
              max={3}
              step={0.05}
              value={props.audio.gain}
              onChange={(e) => props.onChangeAudio({ ...props.audio, gain: Number(e.target.value) })}
            />
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>Downmix Stereo to Mono</span>
            <button
              className={`btn ${props.audio.mono ? 'btn-primary' : ''}`}
              style={{ padding: '5px 10px', fontSize: 12 }}
              onClick={() => props.onChangeAudio({ ...props.audio, mono: !props.audio.mono })}
            >
              {props.audio.mono ? 'Mono On' : 'Stereo'}
            </button>
          </div>

          {props.audioTracks.length > 1 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>Embedded Audio Track</span>
              {props.audioTracks.map((t) => (
                <button
                  key={t.id}
                  className={`btn ${t.enabled ? 'btn-primary' : ''}`}
                  style={{ justifyContent: 'flex-start', fontSize: 12 }}
                  onClick={() => props.onSelectAudioTrack(t.id)}
                >
                  {t.label}
                </button>
              ))}
            </div>
          )}

          <div style={{ borderTop: '1px solid var(--border)', paddingTop: 10 }}>
            <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 7 }}>10-Band Equalizer</div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5, marginBottom: 12 }}>
              {EQ_PRESETS.map((p) => (
                <button
                  key={p.id}
                  className={`btn ${props.audio.eqPreset === p.id ? 'btn-primary' : ''}`}
                  style={{ padding: '4px 9px', fontSize: 11.5 }}
                  onClick={() =>
                    props.onChangeAudio({
                      ...props.audio,
                      eqPreset: p.id,
                      eqGains: [...p.gains],
                    })
                  }
                >
                  {p.label}
                </button>
              ))}
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(10, 1fr)', gap: 4, alignItems: 'center' }}>
              {EQ_BANDS.map((band, idx) => (
                <div key={band} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4 }}>
                  <span className="mono" style={{ fontSize: 9.5, color: 'var(--text-muted)' }}>
                    {props.audio.eqGains[idx] > 0 ? `+${props.audio.eqGains[idx]}` : props.audio.eqGains[idx]}
                  </span>
                  <input
                    type="range"
                    min={-12}
                    max={12}
                    step={1}
                    value={props.audio.eqGains[idx]}
                    onChange={(e) => {
                      const next = [...props.audio.eqGains];
                      next[idx] = Number(e.target.value);
                      props.onChangeAudio({ ...props.audio, eqPreset: 'custom', eqGains: next });
                    }}
                    style={{
                      writingMode: 'vertical-lr',
                      direction: 'rtl',
                      height: 82,
                      width: 18,
                      cursor: 'pointer',
                    }}
                  />
                  <span className="mono" style={{ fontSize: 9.5, color: 'var(--text-secondary)' }}>
                    {band}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {drawer === 'picture' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 11 }}>
          <div>
            <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 6 }}>Screen Orientation</div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 6 }}>
              {(['auto', 'portrait', 'landscape'] as const).map((mode) => (
                <button
                  key={mode}
                  className={`btn ${props.screenOrientation === mode ? 'btn-primary' : ''}`}
                  style={{ padding: '6px 6px', fontSize: 11.5, textTransform: 'capitalize' }}
                  onClick={() => props.onSetScreenOrientation(mode)}
                >
                  {mode}
                </button>
              ))}
            </div>
          </div>

          <div>
            <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 6 }}>Aspect / Fit Mode</div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 5 }}>
              {(['contain', 'cover', 'fill', '16:9', '4:3', '21:9', '1:1'] as const).map((m) => (
                <button
                  key={m}
                  className={`btn ${props.adjustments.fitMode === m ? 'btn-primary' : ''}`}
                  style={{ padding: '5px 4px', fontSize: 11.5, textTransform: 'uppercase' }}
                  onClick={() => props.onChangeAdjustments({ ...props.adjustments, fitMode: m })}
                >
                  {m}
                </button>
              ))}
            </div>
          </div>

          <div style={{ display: 'flex', gap: 6 }}>
            <button
              className="btn"
              style={{ flex: 1, fontSize: 12 }}
              onClick={() =>
                props.onChangeAdjustments({
                  ...props.adjustments,
                  rotate: ((props.adjustments.rotate + 90) % 360) as 0 | 90 | 180 | 270,
                })
              }
            >
              <RotateCw size={14} /> Rotate ({props.adjustments.rotate}°)
            </button>
            <button
              className={`btn ${props.adjustments.flipH ? 'btn-primary' : ''}`}
              onClick={() => props.onChangeAdjustments({ ...props.adjustments, flipH: !props.adjustments.flipH })}
              title="Flip Horizontal"
            >
              <FlipHorizontal2 size={14} />
            </button>
            <button
              className={`btn ${props.adjustments.flipV ? 'btn-primary' : ''}`}
              onClick={() => props.onChangeAdjustments({ ...props.adjustments, flipV: !props.adjustments.flipV })}
              title="Flip Vertical"
            >
              <FlipVertical2 size={14} />
            </button>
            <button
              className={`btn ${props.adjustments.nightLight ? 'btn-primary' : ''}`}
              onClick={() =>
                props.onChangeAdjustments({ ...props.adjustments, nightLight: !props.adjustments.nightLight })
              }
              title="Warm Night Light"
            >
              <Moon size={14} />
            </button>
          </div>

          {[
            ['Zoom', 'zoom', 1, 3, 0.05, (v: number) => `${Math.round(v * 100)}%`],
            ['Brightness', 'brightness', 50, 200, 2, (v: number) => `${v}%`],
            ['Contrast', 'contrast', 50, 200, 2, (v: number) => `${v}%`],
            ['Saturation', 'saturate', 0, 200, 2, (v: number) => `${v}%`],
            ['Hue Rotate', 'hue', -180, 180, 5, (v: number) => `${v}°`],
            ['Sepia', 'sepia', 0, 100, 2, (v: number) => `${v}%`],
          ].map(([label, key, min, max, step, fmt]) => {
            const k = key as keyof VideoAdjustments;
            const val = props.adjustments[k] as number;
            const formatter = fmt as (v: number) => string;
            return (
              <div key={String(key)}>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11.5, marginBottom: 3 }}>
                  <span style={{ color: 'var(--text-secondary)' }}>{String(label)}</span>
                  <span className="mono">{formatter(val)}</span>
                </div>
                <input
                  type="range"
                  className="pro-slider"
                  style={{ width: '100%' }}
                  min={Number(min)}
                  max={Number(max)}
                  step={Number(step)}
                  value={val}
                  onChange={(e) => {
                    const num = Number(e.target.value);
                    props.onChangeAdjustments({
                      ...props.adjustments,
                      [k]: num,
                      ...(k === 'zoom' && num === 1 ? { panX: 0, panY: 0 } : {}),
                    });
                  }}
                />
              </div>
            );
          })}

          <button className="btn" onClick={props.onResetAdjustments}>
            <RotateCcw size={14} /> Reset Picture &amp; Geometry
          </button>
        </div>
      )}

      {drawer === 'tools' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div style={{ background: 'rgba(255,255,255,0.04)', padding: 11, borderRadius: 12 }}>
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 8, display: 'flex', justifyContent: 'space-between' }}>
              <span>A-B Scene Loop</span>
              {props.loopA !== null && props.loopB !== null && (
                <span className="badge badge-cyan">Active</span>
              )}
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                className={`btn ${props.loopA !== null ? 'btn-primary' : ''}`}
                style={{ flex: 1, fontSize: 12 }}
                onClick={() => props.onSetLoopA(props.currentTime)}
              >
                Set A {props.loopA !== null ? `(${formatTime(props.loopA)})` : ''}
              </button>
              <button
                className={`btn ${props.loopB !== null ? 'btn-primary' : ''}`}
                style={{ flex: 1, fontSize: 12 }}
                onClick={() => props.onSetLoopB(props.currentTime)}
              >
                Set B {props.loopB !== null ? `(${formatTime(props.loopB)})` : ''}
              </button>
              <button
                className="btn"
                style={{ fontSize: 12 }}
                onClick={() => {
                  props.onSetLoopA(null);
                  props.onSetLoopB(null);
                }}
              >
                Clear
              </button>
            </div>
          </div>

          <div style={{ background: 'rgba(255,255,255,0.04)', padding: 11, borderRadius: 12 }}>
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 8, display: 'flex', alignItems: 'center', gap: 6 }}>
              <Bookmark size={13} /> Timestamp Bookmarks
            </div>
            <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
              <input
                className="input-field"
                placeholder={`Bookmark at ${formatTime(props.currentTime)}...`}
                value={bookmarkNote}
                onChange={(e) => setBookmarkNote(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    props.onAddBookmark(bookmarkNote.trim() || `Moment @ ${formatTime(props.currentTime)}`);
                    setBookmarkNote('');
                  }
                }}
              />
              <button
                className="btn btn-primary"
                onClick={() => {
                  props.onAddBookmark(bookmarkNote.trim() || `Moment @ ${formatTime(props.currentTime)}`);
                  setBookmarkNote('');
                }}
              >
                <Plus size={14} />
              </button>
            </div>
            {props.bookmarks.length === 0 ? (
              <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>No bookmarks on this video yet.</div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 5, maxHeight: 140, overflowY: 'auto' }}>
                {props.bookmarks.map((bm) => (
                  <div
                    key={bm.id}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                      padding: '5px 8px',
                      borderRadius: 8,
                      background: 'rgba(255,255,255,0.05)',
                    }}
                  >
                    <button
                      className="btn-ghost"
                      style={{
                        border: 'none',
                        color: 'var(--text-primary)',
                        cursor: 'pointer',
                        display: 'flex',
                        alignItems: 'center',
                        gap: 8,
                        fontSize: 12,
                        padding: 0,
                        textAlign: 'left',
                        flex: 1,
                      }}
                      onClick={() => props.onJumpTo(bm.time)}
                    >
                      <span className="badge badge-accent mono">{formatTime(bm.time)}</span>
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {bm.label}
                      </span>
                    </button>
                    <button
                      className="btn btn-ghost btn-icon"
                      style={{ padding: 4 }}
                      onClick={() => props.onDeleteBookmark(bm.id)}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div style={{ background: 'rgba(255,255,255,0.04)', padding: 11, borderRadius: 12 }}>
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 8, display: 'flex', justifyContent: 'space-between' }}>
              <span>Sleep Timer</span>
              {props.sleepRemainingSec !== null && (
                <span className="badge badge-cyan mono">{formatTime(props.sleepRemainingSec)}</span>
              )}
              {props.sleepEndOfVideo && <span className="badge badge-cyan">After Video</span>}
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 6 }}>
              {[
                ['Off', null, false],
                ['15m', 15, false],
                ['30m', 30, false],
                ['45m', 45, false],
                ['60m', 60, false],
                ['End of Video', null, true],
              ].map(([lbl, mins, eov]) => {
                const active =
                  (eov && props.sleepEndOfVideo) ||
                  (!eov && mins === null && props.sleepTimerMinutes === null && !props.sleepEndOfVideo) ||
                  (!eov && mins !== null && props.sleepTimerMinutes === mins);
                return (
                  <button
                    key={String(lbl)}
                    className={`btn ${active ? 'btn-primary' : ''}`}
                    style={{ padding: '6px 4px', fontSize: 11.5 }}
                    onClick={() => props.onSetSleepTimer(mins as number | null, Boolean(eov))}
                  >
                    {String(lbl)}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {drawer === 'queue' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ display: 'flex', gap: 6 }}>
            <button
              className={`btn ${props.repeatMode !== 'off' ? 'btn-primary' : ''}`}
              style={{ flex: 1, fontSize: 12 }}
              onClick={props.onCycleRepeat}
            >
              <Repeat size={13} />{' '}
              {props.repeatMode === 'off' ? 'Repeat Off' : props.repeatMode === 'one' ? 'Repeat One' : 'Repeat All'}
            </button>
            <button
              className={`btn ${props.shuffle ? 'btn-primary' : ''}`}
              style={{ flex: 1, fontSize: 12 }}
              onClick={props.onToggleShuffle}
            >
              Shuffle {props.shuffle ? 'On' : 'Off'}
            </button>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 5, maxHeight: 280, overflowY: 'auto' }}>
            {props.queue.map((item, idx) => {
              const active = item.id === props.currentEntry.id;
              return (
                <div
                  key={item.id}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    padding: '7px 9px',
                    borderRadius: 9,
                    background: active ? 'rgba(239, 68, 68, 0.22)' : 'rgba(255,255,255,0.04)',
                    border: active ? '1px solid rgba(248, 113, 113, 0.5)' : '1px solid transparent',
                  }}
                >
                  <button
                    style={{
                      flex: 1,
                      background: 'transparent',
                      border: 'none',
                      color: 'var(--text-primary)',
                      textAlign: 'left',
                      cursor: 'pointer',
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      minWidth: 0,
                      padding: 0,
                    }}
                    onClick={() => props.onPlayQueueItem(item)}
                  >
                    <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)', width: 18 }}>
                      {idx + 1}.
                    </span>
                    <span
                      style={{
                        fontSize: 12.5,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {item.name}
                    </span>
                  </button>
                  <button
                    className="btn btn-ghost btn-icon"
                    style={{ padding: 4 }}
                    onClick={() => props.onRemoveQueueItem(item.id)}
                    title="Remove from Queue"
                  >
                    <X size={12} />
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};
