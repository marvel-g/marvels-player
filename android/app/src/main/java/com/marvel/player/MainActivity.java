package com.marvel.player;

import android.content.res.Configuration;
import android.os.Bundle;
import android.webkit.WebSettings;
import android.webkit.WebView;
import androidx.activity.EdgeToEdge;
import androidx.activity.OnBackPressedCallback;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    private LocalMediaServer localMediaServer;
    private OnBackPressedCallback backCallback;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(MarvelMediaPlugin.class);
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
        MarvelMediaPlugin.applyEdgeToEdgeCutout(this);

        localMediaServer = new LocalMediaServer(this);
        localMediaServer.start();
        MarvelMediaPlugin.setServer(localMediaServer);

        if (getBridge() != null && getBridge().getWebView() != null) {
            WebSettings ws = getBridge().getWebView().getSettings();
            ws.setMediaPlaybackRequiresUserGesture(false);
            ws.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        }

        backCallback = new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                WebView wv = getBridge() != null ? getBridge().getWebView() : null;
                if (wv == null) {
                    setEnabled(false);
                    getOnBackPressedDispatcher().onBackPressed();
                    setEnabled(true);
                    return;
                }
                wv.evaluateJavascript(
                    "(window.__marvelHandleBack && window.__marvelHandleBack()) ? '1' : '0'",
                    value -> {
                        if ("\"1\"".equals(value) || "1".equals(value)) {
                            return;
                        }
                        setEnabled(false);
                        getOnBackPressedDispatcher().onBackPressed();
                        setEnabled(true);
                    }
                );
            }
        };
        getOnBackPressedDispatcher().addCallback(this, backCallback);
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) {
            MarvelMediaPlugin.reapplySystemBarState(this);
        }
    }

    @Override
    public void onConfigurationChanged(Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        MarvelMediaPlugin.reapplySystemBarState(this);
    }

    @Override
    public void onDestroy() {
        if (localMediaServer != null) {
            localMediaServer.stop();
        }
        super.onDestroy();
    }
}
