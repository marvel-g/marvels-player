package com.marvel.player;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ActivityInfo;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.provider.DocumentsContract;
import android.provider.Settings;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;
import android.webkit.WebView;

import androidx.activity.result.ActivityResult;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.IntentSenderRequest;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import androidx.core.content.FileProvider;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.WebViewListener;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.android.gms.auth.api.identity.AuthorizationRequest;
import com.google.android.gms.auth.api.identity.AuthorizationResult;
import com.google.android.gms.auth.api.identity.ClearTokenRequest;
import com.google.android.gms.auth.api.identity.Identity;
import com.google.android.gms.common.api.Scope;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.Arrays;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

@CapacitorPlugin(name = "MarvelMedia")
public class MarvelMediaPlugin extends Plugin {
    private static final List<Scope> DRIVE_SCOPES = Arrays.asList(
        new Scope("https://www.googleapis.com/auth/drive.readonly"),
        new Scope("https://www.googleapis.com/auth/userinfo.email"),
        new Scope("https://www.googleapis.com/auth/userinfo.profile")
    );
    private static LocalMediaServer sharedServer;
    private static volatile MarvelMediaPlugin instance;

    private ActivityResultLauncher<IntentSenderRequest> oauthLauncher;
    private PluginCall pendingOAuthCall;

    public static void setServer(LocalMediaServer server) {
        sharedServer = server;
    }

    @Override
    public void load() {
        super.load();
        instance = this;
        installSafeAreaInsetsListener();
        if (getActivity() != null) {
            oauthLauncher = getActivity().getActivityResultRegistry().register(
                "marvel_gdrive_oauth",
                new ActivityResultContracts.StartIntentSenderForResult(),
                this::handleOAuthActivityResult
            );
        }
    }

    @Override
    protected void handleOnDestroy() {
        if (oauthLauncher != null) {
            oauthLauncher.unregister();
            oauthLauncher = null;
        }
        if (instance == this) instance = null;
        super.handleOnDestroy();
    }

    @PluginMethod
    public void pickFolder(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
        intent.addFlags(
            Intent.FLAG_GRANT_READ_URI_PERMISSION |
            Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION |
            Intent.FLAG_GRANT_PREFIX_URI_PERMISSION
        );
        startActivityForResult(call, intent, "onFolderPicked");
    }

    @ActivityCallback
    private void onFolderPicked(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null) {
            call.reject("Folder selection cancelled");
            return;
        }
        Uri treeUri = result.getData().getData();
        if (treeUri == null) {
            call.reject("No folder URI returned");
            return;
        }

        try {
            int flags = result.getData().getFlags() & Intent.FLAG_GRANT_READ_URI_PERMISSION;
            if (flags == 0) flags = Intent.FLAG_GRANT_READ_URI_PERMISSION;
            getContext().getContentResolver().takePersistableUriPermission(treeUri, flags);
        } catch (Exception ignored) {}

        String displayName = resolveTreeDisplayName(treeUri);
        String customName = call.getString("name", "");
        String finalName = (customName != null && !customName.trim().isEmpty()) ? customName.trim() : displayName;

        try {
            String uriStr = treeUri.toString();
            JSONObject source = new JSONObject();
            source.put("id", "local:" + uriStr);
            source.put("name", finalName);
            source.put("kind", "local-path");
            source.put("target", uriStr);
            source.put("rawInput", uriStr);
            source.put("addedAt", System.currentTimeMillis());
            source.put("subtitle", "Android Folder");

            JSONArray all = sharedServer != null ? sharedServer.addOrUpdateSource(source) : new JSONArray().put(source);

            JSObject ret = new JSObject();
            ret.put("source", JSObject.fromJSONObject(source));
            ret.put("sources", new com.getcapacitor.JSArray(all.toString()));
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("Failed to register folder: " + e.getMessage());
        }
    }

    @PluginMethod
    public void requestStoragePermission(PluginCall call) {
        String perm = Build.VERSION.SDK_INT >= 33
            ? Manifest.permission.READ_MEDIA_VIDEO
            : Manifest.permission.READ_EXTERNAL_STORAGE;

        if (ContextCompat.checkSelfPermission(getContext(), perm) == PackageManager.PERMISSION_GRANTED) {
            JSObject ret = new JSObject();
            ret.put("granted", true);
            call.resolve(ret);
            return;
        }

        ActivityCompat.requestPermissions(getActivity(), new String[]{perm}, 1042);
        JSObject ret = new JSObject();
        ret.put("granted", false);
        ret.put("requested", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void installOtaUpdate(PluginCall call) {
        String bundleUrl = call.getString("bundleUrl", "");
        String apkUrl = call.getString("apkUrl", "");
        int buildNumber = call.getInt("buildNumber", 0);
        boolean forceApk = Boolean.TRUE.equals(call.getBoolean("forceApk", false));

        new Thread(() -> {
            try {
                if (!forceApk && bundleUrl != null && !bundleUrl.isEmpty()) {
                    File otaRoot = new File(getContext().getFilesDir(), "ota_bundles/build_" + buildNumber);
                    deleteRecursive(otaRoot);
                    if (!otaRoot.mkdirs() && !otaRoot.exists()) {
                        throw new IOException("Cannot create OTA bundle directory");
                    }

                    downloadAndUnzip(bundleUrl, otaRoot);

                    File serveDir = findIndexRoot(otaRoot);
                    if (serveDir == null) {
                        throw new IOException("Downloaded OTA bundle is missing index.html");
                    }

                    SharedPreferences prefs = getContext().getSharedPreferences(
                        com.getcapacitor.plugin.WebView.WEBVIEW_PREFS_NAME,
                        Context.MODE_PRIVATE
                    );
                    prefs.edit()
                        .putString(com.getcapacitor.plugin.WebView.CAP_SERVER_PATH, serveDir.getAbsolutePath())
                        .apply();

                    if (getActivity() != null && getBridge() != null) {
                        getActivity().runOnUiThread(() -> {
                            getBridge().setServerBasePath(serveDir.getAbsolutePath());
                        });
                    }

                    JSObject ret = new JSObject();
                    ret.put("applied", true);
                    ret.put("mode", "bundle");
                    call.resolve(ret);
                    return;
                }

                if (apkUrl == null || apkUrl.isEmpty()) {
                    call.reject("No update package URL found in release");
                    return;
                }

                File cacheDir = new File(getContext().getCacheDir(), "ota");
                if (!cacheDir.exists()) cacheDir.mkdirs();
                File apkFile = new File(cacheDir, "Marvels-Player-v" + buildNumber + ".apk");
                File[] oldApks = cacheDir.listFiles();
                if (oldApks != null) {
                    for (File old : oldApks) {
                        if (old.isFile() && old.getName().endsWith(".apk") && !old.equals(apkFile)) {
                            old.delete();
                        }
                    }
                }
                downloadFile(apkUrl, apkFile);

                if (apkFile.length() < 500_000 || !isZipHeader(apkFile)) {
                    apkFile.delete();
                    throw new IOException("Downloaded APK file was incomplete or invalid.");
                }

                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !getContext().getPackageManager().canRequestPackageInstalls()) {
                    Intent permIntent = new Intent(
                        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + getContext().getPackageName())
                    );
                    permIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    getContext().startActivity(permIntent);
                    call.reject("Allow 'Install unknown apps' for Marvel's Player in Android Settings, then tap Update Now again.");
                    return;
                }

                Uri apkUri = FileProvider.getUriForFile(
                    getContext(),
                    getContext().getPackageName() + ".fileprovider",
                    apkFile
                );
                Intent installIntent = new Intent(Intent.ACTION_VIEW);
                installIntent.setDataAndType(apkUri, "application/vnd.android.package-archive");
                installIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(installIntent);

                JSObject ret = new JSObject();
                ret.put("applied", true);
                ret.put("mode", "apk");
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("Update failed: " + e.getMessage());
            }
        }, "MarvelOtaInstaller").start();
    }

    private static boolean isZipHeader(File file) {
        byte[] sig = new byte[2];
        try (FileInputStream fis = new FileInputStream(file)) {
            return fis.read(sig) == 2 && sig[0] == 'P' && sig[1] == 'K';
        } catch (IOException e) {
            return false;
        }
    }

    private HttpURLConnection openFollowRedirects(String urlStr) throws IOException {
        String current = urlStr;
        for (int i = 0; i < 6; i++) {
            HttpURLConnection conn = (HttpURLConnection) new URL(current).openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(60000);
            conn.setRequestProperty("User-Agent", "MarvelsPlayer/1.0");
            int code = conn.getResponseCode();
            if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                String loc = conn.getHeaderField("Location");
                conn.disconnect();
                if (loc == null || loc.isEmpty()) throw new IOException("Empty redirect location");
                current = new URL(new URL(current), loc).toString();
                continue;
            }
            if (code >= 400) {
                conn.disconnect();
                throw new IOException("Download failed (HTTP " + code + ")");
            }
            return conn;
        }
        throw new IOException("Too many redirects");
    }

    private void downloadFile(String urlStr, File outFile) throws IOException {
        HttpURLConnection conn = openFollowRedirects(urlStr);
        try (InputStream is = new BufferedInputStream(conn.getInputStream());
             FileOutputStream fos = new FileOutputStream(outFile)) {
            byte[] buf = new byte[32768];
            int n;
            while ((n = is.read(buf)) >= 0) {
                fos.write(buf, 0, n);
            }
        } finally {
            conn.disconnect();
        }
    }

    private void downloadAndUnzip(String urlStr, File destDir) throws IOException {
        HttpURLConnection conn = openFollowRedirects(urlStr);
        String baseCanonical = destDir.getCanonicalPath();
        try (ZipInputStream zis = new ZipInputStream(new BufferedInputStream(conn.getInputStream()))) {
            ZipEntry entry;
            byte[] buf = new byte[32768];
            while ((entry = zis.getNextEntry()) != null) {
                File outFile = new File(destDir, entry.getName());
                String outCanonical = outFile.getCanonicalPath();
                if (!outCanonical.equals(baseCanonical) && !outCanonical.startsWith(baseCanonical + File.separator)) {
                    throw new IOException("Blocked unsafe zip entry: " + entry.getName());
                }
                if (entry.isDirectory()) {
                    outFile.mkdirs();
                } else {
                    File parent = outFile.getParentFile();
                    if (parent != null && !parent.exists()) parent.mkdirs();
                    try (FileOutputStream fos = new FileOutputStream(outFile)) {
                        int n;
                        while ((n = zis.read(buf)) >= 0) {
                            fos.write(buf, 0, n);
                        }
                    }
                }
                zis.closeEntry();
            }
        } finally {
            conn.disconnect();
        }
    }

    private File findIndexRoot(File dir) {
        if (new File(dir, "index.html").exists()) return dir;
        File distSub = new File(dir, "dist");
        if (new File(distSub, "index.html").exists()) return distSub;
        File[] children = dir.listFiles();
        if (children != null) {
            for (File c : children) {
                if (c.isDirectory() && new File(c, "index.html").exists()) return c;
            }
        }
        return null;
    }

    private void deleteRecursive(File f) {
        if (f == null || !f.exists()) return;
        File[] children = f.listFiles();
        if (children != null) {
            for (File c : children) deleteRecursive(c);
        }
        f.delete();
    }

    @PluginMethod
    public void authorizeGoogleDrive(PluginCall call) {
        Activity activity = getActivity();
        if (activity == null) {
            call.reject("Android activity unavailable");
            return;
        }
        boolean silentOnly = Boolean.TRUE.equals(call.getBoolean("silent", false));
        String staleToken = call.getString("staleToken", "");

        Runnable runAuth = () -> {
            AuthorizationRequest authReq = AuthorizationRequest.builder()
                .setRequestedScopes(DRIVE_SCOPES)
                .build();

            Identity.getAuthorizationClient(activity)
                .authorize(authReq)
                .addOnSuccessListener(result -> {
                    if (result.hasResolution()) {
                        if (silentOnly) {
                            call.reject("SILENT_AUTH_REQUIRED");
                            return;
                        }
                        if (result.getPendingIntent() == null || oauthLauncher == null) {
                            call.reject("Google Sign-In consent launcher unavailable");
                            return;
                        }
                        pendingOAuthCall = call;
                        try {
                            IntentSenderRequest senderReq = new IntentSenderRequest.Builder(
                                result.getPendingIntent().getIntentSender()
                            ).build();
                            oauthLauncher.launch(senderReq);
                        } catch (Exception ex) {
                            pendingOAuthCall = null;
                            call.reject("Failed to launch Google Sign-In: " + ex.getMessage());
                        }
                        return;
                    }

                    String token = result.getAccessToken();
                    if (token == null || token.isEmpty()) {
                        call.reject("Google Sign-In did not return an access token");
                        return;
                    }
                    long expiresAt = System.currentTimeMillis() + 55L * 60L * 1000L;
                    if (sharedServer != null) {
                        sharedServer.setOAuthSession(token, expiresAt);
                    }
                    JSObject ret = new JSObject();
                    ret.put("accessToken", token);
                    ret.put("expiresAt", expiresAt);
                    call.resolve(ret);
                })
                .addOnFailureListener(err ->
                    call.reject("Google Sign-In failed: " + (err != null ? err.getMessage() : "unknown error"))
                );
        };

        if (staleToken != null && !staleToken.isEmpty()) {
            Identity.getAuthorizationClient(activity)
                .clearToken(ClearTokenRequest.builder().setToken(staleToken).build())
                .addOnCompleteListener(t -> runAuth.run());
        } else {
            runAuth.run();
        }
    }

    private void handleOAuthActivityResult(ActivityResult result) {
        PluginCall call = pendingOAuthCall;
        pendingOAuthCall = null;
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null) {
            call.reject("Google Sign-In cancelled");
            return;
        }
        Activity activity = getActivity();
        if (activity == null) {
            call.reject("Android activity unavailable");
            return;
        }
        try {
            AuthorizationResult authRes = Identity.getAuthorizationClient(activity)
                .getAuthorizationResultFromIntent(result.getData());
            String token = authRes.getAccessToken();
            if (token == null || token.isEmpty()) {
                call.reject("Google Sign-In did not return an access token");
                return;
            }
            long expiresAt = System.currentTimeMillis() + 55L * 60L * 1000L;
            if (sharedServer != null) {
                sharedServer.setOAuthSession(token, expiresAt);
            }
            JSObject ret = new JSObject();
            ret.put("accessToken", token);
            ret.put("expiresAt", expiresAt);
            call.resolve(ret);
        } catch (Exception ex) {
            call.reject("Google Sign-In failed: " + ex.getMessage());
        }
    }

    @PluginMethod
    public void signOutGoogleDrive(PluginCall call) {
        String token = call.getString("token", "");
        if (sharedServer != null) {
            sharedServer.clearOAuthSession();
        }
        Activity activity = getActivity();
        if (activity != null && token != null && !token.isEmpty()) {
            Identity.getAuthorizationClient(activity)
                .clearToken(ClearTokenRequest.builder().setToken(token).build())
                .addOnCompleteListener(t -> {
                    JSObject ret = new JSObject();
                    ret.put("signedOut", true);
                    call.resolve(ret);
                });
            return;
        }
        JSObject ret = new JSObject();
        ret.put("signedOut", true);
        call.resolve(ret);
    }

    public static String refreshTokenSilentlyBlocking(String staleToken) {
        MarvelMediaPlugin plugin = instance;
        if (plugin == null) return "";
        Activity activity = plugin.getActivity();
        if (activity == null) return "";

        CountDownLatch latch = new CountDownLatch(1);
        AtomicReference<String> freshRef = new AtomicReference<>("");

        Runnable trigger = () -> {
            AuthorizationRequest authReq = AuthorizationRequest.builder()
                .setRequestedScopes(DRIVE_SCOPES)
                .build();
            Identity.getAuthorizationClient(activity)
                .authorize(authReq)
                .addOnSuccessListener(res -> {
                    if (!res.hasResolution() && res.getAccessToken() != null && !res.getAccessToken().isEmpty()) {
                        String tok = res.getAccessToken();
                        freshRef.set(tok);
                        if (sharedServer != null) {
                            sharedServer.setOAuthSession(tok, System.currentTimeMillis() + 55L * 60L * 1000L);
                        }
                    }
                    latch.countDown();
                })
                .addOnFailureListener(err -> latch.countDown());
        };

        if (staleToken != null && !staleToken.isEmpty()) {
            Identity.getAuthorizationClient(activity)
                .clearToken(ClearTokenRequest.builder().setToken(staleToken).build())
                .addOnCompleteListener(t -> trigger.run());
        } else {
            trigger.run();
        }

        try {
            latch.await(4, TimeUnit.SECONDS);
        } catch (InterruptedException ignored) {}
        return freshRef.get();
    }

    @PluginMethod
    public void setOrientation(PluginCall call) {
        String orientation = call.getString("orientation", "auto");
        Activity activity = getActivity();
        if (activity == null) {
            JSObject ret = new JSObject();
            ret.put("applied", false);
            call.resolve(ret);
            return;
        }
        activity.runOnUiThread(() -> {
            if ("landscape".equalsIgnoreCase(orientation)) {
                activity.setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
            } else if ("portrait".equalsIgnoreCase(orientation)) {
                activity.setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_PORTRAIT);
            } else {
                activity.setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
            }
            JSObject ret = new JSObject();
            ret.put("applied", true);
            ret.put("orientation", orientation);
            call.resolve(ret);
        });
    }

    private static volatile boolean immersiveFullscreen = false;

    public static void applyEdgeToEdgeCutout(Activity activity) {
        if (activity == null) return;
        Window window = activity.getWindow();
        if (window == null) return;
        WindowCompat.setDecorFitsSystemWindows(window, false);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            WindowManager.LayoutParams lp = window.getAttributes();
            lp.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS;
            window.setAttributes(lp);
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            WindowManager.LayoutParams lp = window.getAttributes();
            lp.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
            window.setAttributes(lp);
        }
        View decor = window.getDecorView();
        WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(window, decor);
        controller.setAppearanceLightStatusBars(false);
        controller.setAppearanceLightNavigationBars(false);
    }

    public static void reapplySystemBarState(Activity activity) {
        if (activity == null) return;
        activity.runOnUiThread(() -> applyImmersiveFullscreen(activity, immersiveFullscreen));
    }

    public static void applyImmersiveFullscreen(Activity activity, boolean enabled) {
        if (activity == null) return;
        Window window = activity.getWindow();
        if (window == null) return;
        applyEdgeToEdgeCutout(activity);
        View decor = window.getDecorView();
        decor.setPadding(0, 0, 0, decor.getPaddingBottom());
        WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(window, decor);
        controller.setSystemBarsBehavior(WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
        controller.setAppearanceLightStatusBars(false);
        controller.setAppearanceLightNavigationBars(false);
        if (enabled) {
            controller.hide(WindowInsetsCompat.Type.systemBars());
        } else {
            controller.show(WindowInsetsCompat.Type.systemBars());
        }
        ViewCompat.requestApplyInsets(decor);
    }

    private void installSafeAreaInsetsListener() {
        Activity activity = getActivity();
        if (activity == null || activity.getWindow() == null) return;
        View decor = activity.getWindow().getDecorView();
        applyEdgeToEdgeCutout(activity);
        ViewCompat.setOnApplyWindowInsetsListener(decor, (v, insets) -> {
            Insets imeInsets = insets.getInsets(WindowInsetsCompat.Type.ime());
            boolean keyboardVisible = insets.isVisible(WindowInsetsCompat.Type.ime());
            v.setPadding(0, 0, 0, keyboardVisible ? imeInsets.bottom : 0);

            Insets safe = insets.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
            float density = activity.getResources().getDisplayMetrics().density;
            if (density <= 0f) density = 1f;
            int top = (int) Math.ceil(safe.top / density);
            int right = (int) Math.ceil(safe.right / density);
            int bottom = (int) Math.ceil(safe.bottom / density);
            int left = (int) Math.ceil(safe.left / density);

            if (getBridge() != null && getBridge().getWebView() != null) {
                final String script = String.format(
                    java.util.Locale.US,
                    "try{var s=document.documentElement.style;" +
                    "s.setProperty('--safe-area-inset-top','%dpx');" +
                    "s.setProperty('--safe-area-inset-right','%dpx');" +
                    "s.setProperty('--safe-area-inset-bottom','%dpx');" +
                    "s.setProperty('--safe-area-inset-left','%dpx');" +
                    "}catch(e){}",
                    top, right, bottom, left
                );
                getBridge().executeOnMainThread(() -> {
                    if (getBridge() != null && getBridge().getWebView() != null) {
                        getBridge().getWebView().evaluateJavascript(script, null);
                    }
                });
            }
            return insets;
        });
        if (getBridge() != null) {
            getBridge().addWebViewListener(new WebViewListener() {
                @Override
                public void onPageCommitVisible(WebView view, String url) {
                    super.onPageCommitVisible(view, url);
                    ViewCompat.requestApplyInsets(decor);
                }
            });
        }
        ViewCompat.requestApplyInsets(decor);
    }

    @PluginMethod
    public void setFullscreen(PluginCall call) {
        boolean enabled = Boolean.TRUE.equals(call.getBoolean("enabled", false));
        immersiveFullscreen = enabled;
        Activity activity = getActivity();
        if (activity == null) {
            JSObject ret = new JSObject();
            ret.put("applied", false);
            ret.put("enabled", enabled);
            call.resolve(ret);
            return;
        }
        activity.runOnUiThread(() -> {
            applyImmersiveFullscreen(activity, enabled);
            JSObject ret = new JSObject();
            ret.put("applied", true);
            ret.put("enabled", enabled);
            call.resolve(ret);
        });
    }

    private String resolveTreeDisplayName(Uri treeUri) {
        try {
            String docId = DocumentsContract.getTreeDocumentId(treeUri);
            Uri docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId);
            try (Cursor c = getContext().getContentResolver().query(
                docUri,
                new String[]{DocumentsContract.Document.COLUMN_DISPLAY_NAME},
                null, null, null
            )) {
                if (c != null && c.moveToFirst()) {
                    String n = c.getString(0);
                    if (n != null && !n.trim().isEmpty()) return n;
                }
            }
            if (docId != null && docId.contains(":")) {
                String after = docId.substring(docId.indexOf(':') + 1);
                if (!after.isEmpty()) {
                    int slash = after.lastIndexOf('/');
                    return slash >= 0 ? after.substring(slash + 1) : after;
                }
            }
        } catch (Exception ignored) {}
        return "Android Folder";
    }
}
