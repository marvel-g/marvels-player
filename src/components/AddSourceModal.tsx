import React from 'react';
import {
  Check,
  ChevronRight,
  Cloud,
  Folder,
  FolderOpen,
  Globe,
  HardDrive,
  Laptop,
  Loader2,
  X,
} from 'lucide-react';
import type { MediaEntry, MediaSource, PlayerConfig } from '../types';
import { addServerSource, fetchSystemRoots, pickBrowseLocal } from '../utils/api';
import { saveBrowserDirHandle } from '../utils/browserStorage';
import { isAndroidNative, MarvelMedia } from '../utils/nativeAndroid';

interface AddSourceModalProps {
  open: boolean;
  config: PlayerConfig;
  onClose: () => void;
  onAddedServerSource: (source: MediaSource, sources: MediaSource[], singleEntry?: MediaEntry) => void;
  onAddedBrowserFolder: () => void;
}

type TabKind = 'gdrive' | 'local' | 'url';

export const AddSourceModal: React.FC<AddSourceModalProps> = ({
  open,
  config,
  onClose,
  onAddedServerSource,
  onAddedBrowserFolder,
}) => {
  const [tab, setTab] = React.useState<TabKind>('gdrive');
  const [inputValue, setInputValue] = React.useState('');
  const [customName, setCustomName] = React.useState('');
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  // Local folder picker state
  const [roots, setRoots] = React.useState<Array<{ name: string; path: string; kind: 'drive' | 'user-dir' }>>([]);
  const [browsePath, setBrowsePath] = React.useState<string | null>(null);
  const [parentPath, setParentPath] = React.useState<string | null>(null);
  const [subfolders, setSubfolders] = React.useState<Array<{ name: string; path: string }>>([]);

  React.useEffect(() => {
    if (!open) return;
    setError(null);
    if (tab === 'local' && roots.length === 0) {
      fetchSystemRoots()
        .then(setRoots)
        .catch(() => {});
    }
  }, [open, tab]);

  if (!open) return null;

  const openLocalPickerDir = async (dirPath: string) => {
    setLoading(true);
    setError(null);
    try {
      const data = await pickBrowseLocal(dirPath);
      setBrowsePath(data.currentPath);
      setParentPath(data.parentPath);
      setSubfolders(data.folders);
      setInputValue(data.currentPath);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Cannot read folder');
    } finally {
      setLoading(false);
    }
  };

  const handleSubmit = async (e?: React.FormEvent, overrideInput?: string) => {
    if (e) e.preventDefault();
    const val = (overrideInput ?? inputValue).trim();
    if (!val) {
      setError('Please enter a link or select a folder.');
      return;
    }

    setLoading(true);
    setError(null);
    try {
      const hint = tab === 'gdrive' ? 'gdrive' : tab === 'local' ? 'local-path' : 'url';
      const result = await addServerSource(val, customName.trim() || undefined, hint, config);
      setInputValue('');
      setCustomName('');
      onAddedServerSource(result.source, result.sources, result.singleEntry);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to grant access');
    } finally {
      setLoading(false);
    }
  };

  const handleBrowserDirPicker = async () => {
    if (isAndroidNative()) {
      try {
        setLoading(true);
        setError(null);
        const result = await MarvelMedia.pickFolder({ name: customName.trim() || undefined });
        setCustomName('');
        onAddedServerSource(result.source, result.sources);
        onClose();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.toLowerCase().includes('cancelled')) {
          setError(msg);
        }
      } finally {
        setLoading(false);
      }
      return;
    }

    const picker = (window as unknown as {
      showDirectoryPicker?: (opts?: { mode?: 'read' }) => Promise<FileSystemDirectoryHandle>;
    }).showDirectoryPicker;

    if (!picker) {
      setError('Browser directory picker is not supported in this browser. Use the local drive browser below instead.');
      return;
    }

    try {
      const handle = await picker({ mode: 'read' });
      const id = `bdir:${handle.name}:${Date.now()}`;
      await saveBrowserDirHandle(id, customName.trim() || handle.name, handle);
      onAddedBrowserFolder();
      onClose();
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setError(err instanceof Error ? err.message : 'Could not access browser folder');
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="glass-panel"
        style={{
          width: 'min(640px, 95vw)',
          maxHeight: '88vh',
          borderRadius: 18,
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          style={{
            padding: '16px 20px',
            borderBottom: '1px solid var(--border)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
          }}
        >
          <div>
            <div style={{ fontSize: 16, fontWeight: 700 }}>Grant Drive or Folder Access</div>
            <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', marginTop: 2 }}>
              Mounted drives &amp; folders appear in your player browser for instant streaming.
            </div>
          </div>
          <button className="btn btn-ghost btn-icon" onClick={onClose}>
            <X size={18} />
          </button>
        </div>

        {/* Source Type Tabs */}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(3, 1fr)',
            gap: 8,
            padding: '14px 20px 0',
          }}
        >
          <button
            className={`btn ${tab === 'gdrive' ? 'btn-primary' : ''}`}
            onClick={() => {
              setTab('gdrive');
              setError(null);
            }}
          >
            <Cloud size={15} /> Google Drive Link
          </button>
          <button
            className={`btn ${tab === 'local' ? 'btn-primary' : ''}`}
            onClick={() => {
              setTab('local');
              setError(null);
            }}
          >
            <HardDrive size={15} /> Local Drive / Folder
          </button>
          <button
            className={`btn ${tab === 'url' ? 'btn-primary' : ''}`}
            onClick={() => {
              setTab('url');
              setError(null);
            }}
          >
            <Globe size={15} /> Stream / Web Folder
          </button>
        </div>

        <div style={{ padding: 20, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 14 }}>
          {tab === 'gdrive' && (
            <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div>
                <label style={{ display: 'block', fontSize: 12, color: 'var(--text-secondary)', marginBottom: 6 }}>
                  Google Drive Folder or Video Link
                </label>
                <input
                  className="input-field"
                  placeholder="https://drive.google.com/drive/folders/... or /file/d/.../view"
                  value={inputValue}
                  onChange={(e) => setInputValue(e.target.value)}
                  autoFocus
                />
              </div>

              <div>
                <label style={{ display: 'block', fontSize: 12, color: 'var(--text-secondary)', marginBottom: 6 }}>
                  Display Name (optional)
                </label>
                <input
                  className="input-field"
                  placeholder="e.g. Course Lectures, Anime Drive, Trip Videos..."
                  value={customName}
                  onChange={(e) => setCustomName(e.target.value)}
                />
              </div>

              <div
                style={{
                  background: 'rgba(239, 68, 68, 0.1)',
                  border: '1px solid rgba(248, 113, 113, 0.28)',
                  borderRadius: 12,
                  padding: 12,
                  fontSize: 12,
                  color: 'var(--text-secondary)',
                  lineHeight: 1.5,
                }}
              >
                <strong style={{ color: 'var(--text-primary)' }}>How it works:</strong> Public or
                &ldquo;Anyone with the link&rdquo; Google Drive folders &amp; videos work out of the box—subfolders,
                subtitles (.srt/.vtt/.ass), and HTTP Range seeking are streamed through the local proxy. For private
                Drive folders, add your API Key or OAuth token in <strong>Settings</strong>.
              </div>

              {error && (
                <div style={{ color: '#fda4af', fontSize: 12.5, background: 'rgba(244,63,94,0.12)', padding: 10, borderRadius: 10 }}>
                  {error}
                </div>
              )}

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
                <button type="button" className="btn" onClick={onClose}>
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary" disabled={loading}>
                  {loading ? <Loader2 size={15} className="spin" /> : <Check size={15} />}
                  Grant Drive Access
                </button>
              </div>
            </form>
          )}

          {tab === 'local' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <button type="button" className="btn btn-primary" onClick={handleBrowserDirPicker}>
                  <Laptop size={15} /> {isAndroidNative() ? 'Pick Phone / SD Folder' : 'Grant via Browser Picker'}
                </button>
                {isAndroidNative() && (
                  <button
                    type="button"
                    className="btn"
                    onClick={async () => {
                      await MarvelMedia.requestStoragePermission().catch(() => {});
                      fetchSystemRoots().then(setRoots).catch(() => {});
                    }}
                  >
                    Allow Storage Access
                  </button>
                )}
                <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                  or select/paste a local drive or folder below:
                </span>
              </div>

              <form onSubmit={handleSubmit} style={{ display: 'flex', gap: 8 }}>
                <input
                  className="input-field"
                  placeholder="e.g. D:\Movies or C:\Users\Name\Videos"
                  value={inputValue}
                  onChange={(e) => setInputValue(e.target.value)}
                />
                <button type="submit" className="btn btn-primary" disabled={loading}>
                  {loading ? <Loader2 size={15} /> : <Check size={15} />}
                  Grant Folder
                </button>
              </form>

              <div>
                <label style={{ display: 'block', fontSize: 12, color: 'var(--text-secondary)', marginBottom: 6 }}>
                  Label in Sidebar (optional)
                </label>
                <input
                  className="input-field"
                  placeholder="Custom folder name..."
                  value={customName}
                  onChange={(e) => setCustomName(e.target.value)}
                />
              </div>

              {/* Interactive System Drive & Folder Chooser */}
              <div
                style={{
                  border: '1px solid var(--border)',
                  borderRadius: 12,
                  background: 'rgba(8, 9, 13, 0.7)',
                  overflow: 'hidden',
                }}
              >
                <div
                  style={{
                    padding: '9px 12px',
                    borderBottom: '1px solid var(--border)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    fontSize: 12,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                    <FolderOpen size={14} color="var(--accent-bright)" />
                    <span className="mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {browsePath || 'Select a Drive or User Folder'}
                    </span>
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    {browsePath && (
                      <button
                        type="button"
                        className="btn"
                        style={{ padding: '4px 9px', fontSize: 11.5 }}
                        onClick={() => (parentPath ? openLocalPickerDir(parentPath) : setBrowsePath(null))}
                      >
                        Up
                      </button>
                    )}
                    {browsePath && (
                      <button
                        type="button"
                        className="btn btn-primary"
                        style={{ padding: '4px 10px', fontSize: 11.5 }}
                        onClick={() => handleSubmit(undefined, browsePath)}
                      >
                        Mount Current Folder
                      </button>
                    )}
                  </div>
                </div>

                <div style={{ maxHeight: 220, overflowY: 'auto', padding: 6 }}>
                  {!browsePath ? (
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(170px, 1fr))', gap: 6 }}>
                      {roots.map((r) => (
                        <button
                          key={r.path}
                          type="button"
                          className="btn"
                          style={{ justifyContent: 'flex-start', padding: '8px 10px' }}
                          onClick={() => openLocalPickerDir(r.path)}
                        >
                          {r.kind === 'drive' ? <HardDrive size={14} color="#fda4af" /> : <Folder size={14} color="#f87171" />}
                          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{r.name}</span>
                        </button>
                      ))}
                    </div>
                  ) : subfolders.length === 0 ? (
                    <div style={{ padding: 16, textAlign: 'center', fontSize: 12, color: 'var(--text-muted)' }}>
                      No subfolders here. Click &ldquo;Mount Current Folder&rdquo; to grant access to this folder.
                    </div>
                  ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                      {subfolders.map((f) => (
                        <button
                          key={f.path}
                          type="button"
                          className="btn btn-ghost"
                          style={{ justifyContent: 'space-between', padding: '6px 10px', fontSize: 12.5 }}
                          onClick={() => openLocalPickerDir(f.path)}
                        >
                          <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            <Folder size={14} color="#f87171" /> {f.name}
                          </span>
                          <ChevronRight size={14} color="var(--text-muted)" />
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {error && (
                <div style={{ color: '#fda4af', fontSize: 12.5, background: 'rgba(244,63,94,0.12)', padding: 10, borderRadius: 10 }}>
                  {error}
                </div>
              )}
            </div>
          )}

          {tab === 'url' && (
            <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div>
                <label style={{ display: 'block', fontSize: 12, color: 'var(--text-secondary)', marginBottom: 6 }}>
                  Direct Video URL (.mp4, .webm, .m3u8) or Web Directory Index URL
                </label>
                <input
                  className="input-field"
                  placeholder="https://example.com/media/ or https://example.com/video.mp4"
                  value={inputValue}
                  onChange={(e) => setInputValue(e.target.value)}
                  autoFocus
                />
              </div>

              <div>
                <label style={{ display: 'block', fontSize: 12, color: 'var(--text-secondary)', marginBottom: 6 }}>
                  Display Name (optional)
                </label>
                <input
                  className="input-field"
                  placeholder="e.g. Media Server, Live HLS..."
                  value={customName}
                  onChange={(e) => setCustomName(e.target.value)}
                />
              </div>

              {error && (
                <div style={{ color: '#fda4af', fontSize: 12.5, background: 'rgba(244,63,94,0.12)', padding: 10, borderRadius: 10 }}>
                  {error}
                </div>
              )}

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
                <button type="button" className="btn" onClick={onClose}>
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary" disabled={loading}>
                  {loading ? <Loader2 size={15} /> : <Check size={15} />}
                  Add URL Source
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
};
