import React from 'react';
import { KeyRound, RefreshCw, Save, X } from 'lucide-react';
import type { PlayerConfig } from '../types';
import { APP_VERSION, GITHUB_REPO, OTA_BUILD } from '../version';

interface SettingsModalProps {
  open: boolean;
  config: PlayerConfig;
  onClose: () => void;
  onSave: (cfg: PlayerConfig) => void;
  onCheckUpdates: () => Promise<string>;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  open,
  config,
  onClose,
  onSave,
  onCheckUpdates,
}) => {
  const [draft, setDraft] = React.useState<PlayerConfig>(config);
  const [updateMsg, setUpdateMsg] = React.useState<string | null>(null);
  const [checkingUpdates, setCheckingUpdates] = React.useState(false);

  React.useEffect(() => {
    if (open) {
      setDraft(config);
      setUpdateMsg(null);
    }
  }, [open, config]);

  if (!open) return null;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="glass-panel"
        style={{ width: 'min(540px, 94vw)', borderRadius: 18, overflow: 'hidden' }}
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
          <strong style={{ fontSize: 15 }}>Player &amp; Drive Settings</strong>
          <button className="btn btn-ghost btn-icon" onClick={onClose}>
            <X size={18} />
          </button>
        </div>

        <div style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 16, maxHeight: '75vh', overflowY: 'auto' }}>
          <div style={{ background: 'rgba(255,255,255,0.03)', padding: 14, borderRadius: 12, border: '1px solid var(--border)' }}>
            <div style={{ fontSize: 13, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 7, marginBottom: 8 }}>
              <KeyRound size={15} color="var(--accent-bright)" /> Google Drive API Credentials (Optional)
            </div>
            <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 10, lineHeight: 1.45 }}>
              Leave blank for public &ldquo;Anyone with the link&rdquo; Drive folders. Add an API Key or OAuth Bearer Token
              to unlock private folders, full file sizes, thumbnails, and high-quota streaming.
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
              <div>
                <label style={{ display: 'block', fontSize: 11.5, color: 'var(--text-secondary)', marginBottom: 4 }}>
                  Google Drive API Key
                </label>
                <input
                  className="input-field mono"
                  type="password"
                  placeholder="AIzaSy..."
                  value={draft.gdriveApiKey}
                  onChange={(e) => setDraft({ ...draft, gdriveApiKey: e.target.value })}
                />
              </div>
              <div>
                <label style={{ display: 'block', fontSize: 11.5, color: 'var(--text-secondary)', marginBottom: 4 }}>
                  Google Drive OAuth Access Token (for private folders)
                </label>
                <input
                  className="input-field mono"
                  type="password"
                  placeholder="ya29...."
                  value={draft.gdriveOAuthToken}
                  onChange={(e) => setDraft({ ...draft, gdriveOAuthToken: e.target.value })}
                />
              </div>
            </div>
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <div>
              <div style={{ fontSize: 13, fontWeight: 500 }}>Skip Forward / Backward Interval</div>
              <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>Used by J/L and Left/Right arrow keys</div>
            </div>
            <select
              className="input-field"
              style={{ width: 110 }}
              value={draft.skipSeconds}
              onChange={(e) => setDraft({ ...draft, skipSeconds: Number(e.target.value) })}
            >
              {[5, 10, 15, 20, 30].map((s) => (
                <option key={s} value={s}>
                  {s} seconds
                </option>
              ))}
            </select>
          </div>

          {[
            ['Auto-Play Next Video in Folder Queue', 'Automatically advance after 5s countdown', 'autoPlayNext'],
            ['Auto-Resume Watch Position', 'Pick up where you left off on previously watched videos', 'autoResume'],
            ['Ambient Cinema Glow', 'Sample video colors for subtle theater background aura', 'ambientMode'],
            ['Hold Spacebar for 2× Speed', 'Tap Space to play/pause, hold Space to fast-forward at 2×', 'holdSpaceFor2x'],
          ].map(([title, desc, key]) => {
            const k = key as keyof PlayerConfig;
            const checked = Boolean(draft[k]);
            return (
              <label
                key={String(key)}
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: 12,
                  cursor: 'pointer',
                }}
              >
                <div>
                  <div style={{ fontSize: 13, fontWeight: 500 }}>{title}</div>
                  <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>{desc}</div>
                </div>
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={(e) => setDraft({ ...draft, [k]: e.target.checked })}
                  style={{ width: 18, height: 18, accentColor: 'var(--accent)' }}
                />
              </label>
            );
          })}

          <div style={{ background: 'rgba(255,255,255,0.03)', padding: 14, borderRadius: 12, border: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
              <div>
                <div style={{ fontSize: 13, fontWeight: 600 }}>App Updates (GitHub OTA)</div>
                <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                  Version v{APP_VERSION} (Build #{OTA_BUILD}) · {GITHUB_REPO}
                </div>
              </div>
              <button
                type="button"
                className="btn"
                disabled={checkingUpdates}
                onClick={async () => {
                  setCheckingUpdates(true);
                  setUpdateMsg(null);
                  try {
                    const msg = await onCheckUpdates();
                    setUpdateMsg(msg);
                  } finally {
                    setCheckingUpdates(false);
                  }
                }}
              >
                <RefreshCw size={14} /> {checkingUpdates ? 'Checking...' : 'Check for Updates'}
              </button>
            </div>
            {updateMsg && (
              <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{updateMsg}</div>
            )}
          </div>
        </div>

        <div
          style={{
            padding: '14px 20px',
            borderTop: '1px solid var(--border)',
            display: 'flex',
            justifyContent: 'flex-end',
            gap: 8,
          }}
        >
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn btn-primary"
            onClick={() => {
              onSave(draft);
              onClose();
            }}
          >
            <Save size={15} /> Save Settings
          </button>
        </div>
      </div>
    </div>
  );
};
