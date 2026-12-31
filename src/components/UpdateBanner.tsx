import React from 'react';
import { Download, Loader2, RefreshCw, Sparkles, X } from 'lucide-react';
import type { OtaManifest } from '../version';
import { APP_VERSION, NATIVE_VERSION, OTA_BUILD } from '../version';
import { isAndroidNative } from '../utils/nativeAndroid';

interface UpdateBannerProps {
  manifest: OtaManifest | null;
  updating: boolean;
  error: string | null;
  onUpdateNow: () => void;
  onDismiss: () => void;
}

export const UpdateBanner: React.FC<UpdateBannerProps> = ({
  manifest,
  updating,
  error,
  onUpdateNow,
  onDismiss,
}) => {
  if (!manifest) return null;

  const needsApk =
    (manifest.minNativeVersion ?? 1) > NATIVE_VERSION || !manifest.bundleUrl;

  return (
    <div
      className="glass-panel"
      style={{
        position: 'fixed',
        top: 'max(14px, env(safe-area-inset-top, 14px))',
        left: '50%',
        transform: 'translateX(-50%)',
        width: 'min(480px, calc(100vw - 24px))',
        borderRadius: 16,
        padding: '14px 16px',
        zIndex: 180,
        border: '1px solid rgba(248, 113, 113, 0.55)',
        boxShadow: '0 20px 60px rgba(0, 0, 0, 0.85)',
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <div
            style={{
              width: 36,
              height: 36,
              borderRadius: 10,
              background: 'linear-gradient(135deg, #ef4444, #991b1b)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            <Sparkles size={18} color="#fff" />
          </div>
          <div>
            <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--text-primary)' }}>
              Update Available
            </div>
            <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
              v{manifest.version} (Build #{manifest.buildNumber}) · Current: v{APP_VERSION} (#{OTA_BUILD})
            </div>
          </div>
        </div>
        <button className="btn btn-ghost btn-icon" style={{ padding: 4 }} onClick={onDismiss} disabled={updating}>
          <X size={16} />
        </button>
      </div>

      {manifest.notes && (
        <div
          style={{
            fontSize: 12.5,
            color: 'var(--text-secondary)',
            background: 'rgba(255,255,255,0.04)',
            borderRadius: 10,
            padding: '8px 10px',
            maxHeight: 90,
            overflowY: 'auto',
            lineHeight: 1.45,
          }}
        >
          {manifest.notes}
        </div>
      )}

      {error && (
        <div style={{ fontSize: 12, color: '#fda4af', background: 'rgba(244,63,94,0.14)', padding: '7px 10px', borderRadius: 8 }}>
          {error}
        </div>
      )}

      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
        <button className="btn" onClick={onDismiss} disabled={updating}>
          Later
        </button>
        <button className="btn btn-primary" onClick={onUpdateNow} disabled={updating}>
          {updating ? (
            <>
              <Loader2 size={15} /> Installing Update...
            </>
          ) : isAndroidNative() ? (
            needsApk ? (
              <>
                <Download size={15} /> Update Now (APK)
              </>
            ) : (
              <>
                <RefreshCw size={15} /> Update Now
              </>
            )
          ) : (
            <>
              <Download size={15} /> Update Now
            </>
          )}
        </button>
      </div>
    </div>
  );
};
