package com.marvel.player;

import android.content.ContentResolver;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.res.AssetFileDescriptor;
import android.database.Cursor;
import android.net.Uri;
import android.os.Environment;
import android.provider.DocumentsContract;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Lightweight embedded HTTP proxy & media server running on 127.0.0.1:4173 inside Android.
 * Enables Google Drive streaming (Range 206), local/SAF folder browsing, subtitle conversion,
 * and remote web directory browsing with zero CORS restrictions.
 */
public class LocalMediaServer {
    private static final String TAG = "MarvelLocalServer";
    public static final int PORT = 4173;
    private static final String PREFS_NAME = "marvel_player_sources";
    private static final String KEY_SOURCES = "sources_json";
    private static final String BROWSER_UA =
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

    private static final Set<String> VIDEO_EXTS = new HashSet<>(Arrays.asList(
        ".mp4", ".mkv", ".webm", ".mov", ".avi", ".m4v", ".flv", ".wmv", ".ts", ".m3u8", ".mpd",
        ".ogv", ".ogm", ".3gp", ".3g2", ".mpg", ".mpeg", ".mts", ".m2ts", ".vob", ".divx", ".xvid",
        ".rmvb", ".rm", ".asf", ".f4v", ".mp3", ".m4a", ".aac", ".flac", ".wav", ".ogg", ".opus", ".wma"
    ));
    private static final Set<String> SUBTITLE_EXTS = new HashSet<>(Arrays.asList(
        ".vtt", ".srt", ".ass", ".ssa"
    ));

    private static class ResolvedDownload {
        final String url;
        final String cookies;
        final long expiresAt;
        ResolvedDownload(String url, String cookies, long expiresAt) {
            this.url = url;
            this.cookies = cookies;
            this.expiresAt = expiresAt;
        }
    }

    private final Context context;
    private final ExecutorService pool = Executors.newCachedThreadPool();
    private final Map<String, ResolvedDownload> driveCache = new ConcurrentHashMap<>();
    private volatile String activeOAuthToken = "";
    private volatile long activeOAuthExpiresAt = 0L;
    private ServerSocket serverSocket;
    private volatile boolean running = false;

    public void setOAuthSession(String token, long expiresAt) {
        this.activeOAuthToken = token != null ? token.trim() : "";
        this.activeOAuthExpiresAt = expiresAt;
    }

    public void clearOAuthSession() {
        this.activeOAuthToken = "";
        this.activeOAuthExpiresAt = 0L;
    }

    private String resolveOAuthToken(Map<String, String> headers, Map<String, String> query) {
        String explicit = query != null
            ? headerOrQuery(headers, query, "x-gdrive-oauth-token", "oauthToken")
            : headerOrEmpty(headers, "x-gdrive-oauth-token");
        String live = activeOAuthToken;
        if (!live.isEmpty() && (activeOAuthExpiresAt == 0L || activeOAuthExpiresAt > System.currentTimeMillis() + 30_000L)) {
            if (explicit.isEmpty() || !explicit.equals(live)) {
                return live;
            }
        }
        return !explicit.isEmpty() ? explicit : live;
    }

    public LocalMediaServer(Context context) {
        this.context = context.getApplicationContext();
    }

    public synchronized void start() {
        if (running) return;
        running = true;
        Thread acceptThread = new Thread(() -> {
            try {
                serverSocket = new ServerSocket(PORT, 50, InetAddress.getByName("127.0.0.1"));
                while (running) {
                    Socket client = serverSocket.accept();
                    pool.execute(() -> handleClient(client));
                }
            } catch (IOException e) {
                if (running) Log.e(TAG, "Server error", e);
            }
        }, "MarvelMediaServer");
        acceptThread.setDaemon(true);
        acceptThread.start();
    }

    public synchronized void stop() {
        running = false;
        if (serverSocket != null) {
            try { serverSocket.close(); } catch (IOException ignored) {}
            serverSocket = null;
        }
    }

    public synchronized JSONArray getStoredSources() {
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        String raw = prefs.getString(KEY_SOURCES, "[]");
        try {
            return new JSONArray(raw);
        } catch (Exception e) {
            return new JSONArray();
        }
    }

    public synchronized JSONArray addOrUpdateSource(JSONObject source) {
        JSONArray current = getStoredSources();
        JSONArray next = new JSONArray();
        next.put(source);
        String id = source.optString("id");
        String kind = source.optString("kind");
        String target = source.optString("target");
        for (int i = 0; i < current.length(); i++) {
            JSONObject item = current.optJSONObject(i);
            if (item == null) continue;
            if (id.equals(item.optString("id")) ||
                (kind.equals(item.optString("kind")) && target.equalsIgnoreCase(item.optString("target")))) {
                continue;
            }
            next.put(item);
        }
        saveSources(next);
        return next;
    }

    public synchronized JSONArray removeSource(String id) {
        JSONArray current = getStoredSources();
        JSONArray next = new JSONArray();
        for (int i = 0; i < current.length(); i++) {
            JSONObject item = current.optJSONObject(i);
            if (item != null && !id.equals(item.optString("id"))) {
                next.put(item);
            }
        }
        saveSources(next);
        return next;
    }

    private void saveSources(JSONArray arr) {
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putString(KEY_SOURCES, arr.toString())
            .apply();
    }

    private boolean isLocalTargetAllowed(String pathOrUri) {
        JSONArray sources = getStoredSources();
        for (int i = 0; i < sources.length(); i++) {
            JSONObject s = sources.optJSONObject(i);
            if (s == null || !"local-path".equals(s.optString("kind"))) continue;
            String root = s.optString("target");
            if (pathOrUri.equals(root)) return true;
            if (pathOrUri.startsWith("content://") && root.startsWith("content://")) {
                try {
                    String rootTree = DocumentsContract.getTreeDocumentId(Uri.parse(root));
                    String targetTree = DocumentsContract.getTreeDocumentId(Uri.parse(pathOrUri));
                    if (rootTree != null && rootTree.equals(targetTree)) return true;
                } catch (Exception ignored) {}
                String encRoot = Uri.parse(root).getEncodedPath();
                String encTarget = Uri.parse(pathOrUri).getEncodedPath();
                if (encRoot != null && encTarget != null && encTarget.startsWith(encRoot)) return true;
            } else if (!pathOrUri.startsWith("content://") && !root.startsWith("content://")) {
                String normRoot = root.endsWith("/") ? root : root + "/";
                if (pathOrUri.startsWith(normRoot)) return true;
            }
        }
        return false;
    }

    private void handleClient(Socket socket) {
        try (Socket s = socket) {
            s.setSoTimeout(30000);
            InputStream in = new BufferedInputStream(s.getInputStream());
            OutputStream out = new BufferedOutputStream(s.getOutputStream());

            String requestLine = readLine(in);
            if (requestLine == null || requestLine.isEmpty()) return;

            String[] parts = requestLine.split(" ");
            if (parts.length < 2) return;
            String method = parts[0].toUpperCase(Locale.US);
            String fullTarget = parts[1];

            Map<String, String> headers = new HashMap<>();
            String line;
            while ((line = readLine(in)) != null && !line.isEmpty()) {
                int colon = line.indexOf(':');
                if (colon > 0) {
                    headers.put(line.substring(0, colon).trim().toLowerCase(Locale.US), line.substring(colon + 1).trim());
                }
            }

            if ("OPTIONS".equals(method)) {
                sendCorsEmpty(out, 204);
                return;
            }

            byte[] bodyBytes = new byte[0];
            if (headers.containsKey("content-length")) {
                int len = Integer.parseInt(headers.get("content-length"));
                if (len > 0 && len < 2_000_000) {
                    bodyBytes = new byte[len];
                    int read = 0;
                    while (read < len) {
                        int n = in.read(bodyBytes, read, len - read);
                        if (n < 0) break;
                        read += n;
                    }
                }
            }

            int qIdx = fullTarget.indexOf('?');
            String path = qIdx >= 0 ? fullTarget.substring(0, qIdx) : fullTarget;
            Map<String, String> query = parseQuery(qIdx >= 0 ? fullTarget.substring(qIdx + 1) : "");

            try {
                routeRequest(method, path, query, headers, bodyBytes, out);
            } catch (Exception routeErr) {
                Log.e(TAG, "Route error on " + path, routeErr);
                String msg = routeErr.getMessage() != null ? routeErr.getMessage() : routeErr.getClass().getSimpleName();
                sendJsonError(out, 400, msg);
            }
        } catch (Exception e) {
            Log.d(TAG, "Client closed/error: " + e.getMessage());
        }
    }

    private void routeRequest(
        String method,
        String path,
        Map<String, String> query,
        Map<String, String> headers,
        byte[] bodyBytes,
        OutputStream out
    ) throws Exception {
        if ("/api/health".equals(path)) {
            JSONObject obj = new JSONObject();
            obj.put("ok", true);
            obj.put("platform", "android");
            obj.put("timestamp", System.currentTimeMillis());
            sendJson(out, 200, obj.toString());
            return;
        }

        if ("/api/sources".equals(path) && "GET".equals(method)) {
            JSONObject obj = new JSONObject();
            obj.put("sources", getStoredSources());
            sendJson(out, 200, obj.toString());
            return;
        }

        if ("/api/sources".equals(path) && "POST".equals(method)) {
            handleAddSource(new String(bodyBytes, StandardCharsets.UTF_8), headers, out);
            return;
        }

        if (path.startsWith("/api/sources/") && "DELETE".equals(method)) {
            String id = urlDecode(path.substring("/api/sources/".length()));
            JSONObject obj = new JSONObject();
            obj.put("sources", removeSource(id));
            sendJson(out, 200, obj.toString());
            return;
        }

        if ("/api/local/roots".equals(path)) {
            handleLocalRoots(out);
            return;
        }

        if ("/api/local/pick-browse".equals(path)) {
            handleLocalPickBrowse(query.get("path"), out);
            return;
        }

        if ("/api/local/list".equals(path)) {
            handleLocalList(query.get("sourceId"), query.get("path"), out);
            return;
        }

        if ("/api/local/search".equals(path)) {
            handleLocalSearch(query.get("sourceId"), query.get("path"), query.get("q"), out);
            return;
        }

        if ("/api/local/stream".equals(path)) {
            handleLocalStream(query.get("path"), headers, out);
            return;
        }

        if ("/api/local/subtitle".equals(path)) {
            handleLocalSubtitle(query.get("path"), out);
            return;
        }

        if ("/api/gdrive/list".equals(path)) {
            handleGDriveList(query, headers, out);
            return;
        }

        if (path.startsWith("/api/gdrive/stream/")) {
            String fileId = urlDecode(path.substring("/api/gdrive/stream/".length()));
            handleGDriveStream(fileId, query, headers, out);
            return;
        }

        if (path.startsWith("/api/gdrive/subtitle/")) {
            String fileId = urlDecode(path.substring("/api/gdrive/subtitle/".length()));
            handleGDriveSubtitle(fileId, query, headers, out);
            return;
        }

        if ("/api/url/list".equals(path)) {
            handleRemoteUrlList(query.get("sourceId"), query.get("url"), out);
            return;
        }

        if ("/api/url/stream".equals(path)) {
            handleRemoteStream(query.get("url"), headers, out);
            return;
        }

        if ("/api/url/subtitle".equals(path)) {
            handleRemoteSubtitle(query.get("url"), out);
            return;
        }

        if ("/api/subtitles/search".equals(path)) {
            String q = query.containsKey("q") ? query.get("q") : query.get("name");
            handleWebSubtitleSearch(q, out);
            return;
        }

        if ("/api/subtitles/fetch".equals(path)) {
            handleWebSubtitleFetch(query.get("url"), out);
            return;
        }

        if ("/api/ota/check".equals(path)) {
            handleOtaCheck(out);
            return;
        }

        if ("/api/oauth/session".equals(path)) {
            if ("POST".equals(method)) {
                JSONObject reqBody = new JSONObject(new String(bodyBytes, StandardCharsets.UTF_8));
                String tok = reqBody.optString("oauthToken", "");
                long exp = reqBody.optLong("expiresAt", System.currentTimeMillis() + 55L * 60L * 1000L);
                setOAuthSession(tok, exp);
            } else if ("DELETE".equals(method)) {
                clearOAuthSession();
            }
            JSONObject resp = new JSONObject();
            resp.put("signedIn", !activeOAuthToken.isEmpty());
            resp.put("expiresAt", activeOAuthExpiresAt);
            sendJson(out, 200, resp.toString());
            return;
        }

        sendJsonError(out, 404, "Endpoint not found: " + path);
    }

    // --- Source registration ---

    private void handleAddSource(String rawBody, Map<String, String> headers, OutputStream out) throws Exception {
        JSONObject req = new JSONObject(rawBody.isEmpty() ? "{}" : rawBody);
        String raw = req.optString("input", "").trim();
        String customName = req.optString("name", "").trim();
        String kindHint = req.optString("kindHint", "").trim();

        if (raw.isEmpty()) {
            sendJsonError(out, 400, "Please provide a folder path, Google Drive link, or stream URL.");
            return;
        }

        String apiKey = headerOrEmpty(headers, "x-gdrive-api-key");
        String oauthToken = resolveOAuthToken(headers, null);

        boolean looksLikeDrive = "gdrive".equals(kindHint) ||
            raw.contains("drive.google.com") ||
            raw.contains("docs.google.com") ||
            (raw.matches("^[a-zA-Z0-9_-]{20,64}$") && !raw.contains("/") && !raw.contains("\\"));

        if (looksLikeDrive) {
            String[] parsed = parseGoogleDriveInput(raw);
            if (parsed == null) {
                sendJsonError(out, 400, "Could not recognize a Google Drive folder or file ID in that link.");
                return;
            }
            String id = parsed[0];
            String kind = parsed[1];
            String resourceKey = extractQueryParam(raw, "resourcekey");

            if ("unknown".equals(kind)) {
                kind = detectDriveTargetKind(id, resourceKey, apiKey, oauthToken);
            }

            if ("folder".equals(kind)) {
                String folderName = fetchDriveFolderName(id, resourceKey, apiKey, oauthToken);
                // Verify accessible and ensure readable
                fetchDriveFolderEntries("gdrive:" + id, id, resourceKey, apiKey, oauthToken);

                JSONObject source = new JSONObject();
                source.put("id", "gdrive:" + id);
                source.put("name", customName.isEmpty() ? folderName : customName);
                source.put("kind", "gdrive");
                source.put("target", resourceKey.isEmpty() ? id : (id + "|" + resourceKey));
                source.put("rawInput", raw);
                source.put("isSingleFile", false);
                source.put("addedAt", System.currentTimeMillis());
                source.put("subtitle", "Google Drive Folder");

                JSONArray sources = addOrUpdateSource(source);
                JSONObject resp = new JSONObject();
                resp.put("source", source);
                resp.put("sources", sources);
                sendJson(out, 200, resp.toString());
                return;
            } else {
                JSONObject single = fetchDriveSingleEntry("gdrive-file:" + id, id, apiKey, oauthToken);
                JSONObject source = new JSONObject();
                source.put("id", "gdrive-file:" + id);
                source.put("name", customName.isEmpty() ? single.optString("name") : customName);
                source.put("kind", "gdrive");
                source.put("target", id);
                source.put("rawInput", raw);
                source.put("isSingleFile", true);
                source.put("addedAt", System.currentTimeMillis());
                source.put("subtitle", "Google Drive Video");

                JSONArray sources = addOrUpdateSource(source);
                JSONObject resp = new JSONObject();
                resp.put("source", source);
                resp.put("sources", sources);
                resp.put("singleEntry", single);
                sendJson(out, 200, resp.toString());
                return;
            }
        }

        if (raw.toLowerCase(Locale.US).startsWith("http://") ||
            raw.toLowerCase(Locale.US).startsWith("https://") ||
            "url".equals(kindHint)) {
            URL u = new URL(raw);
            String pathPart = u.getPath();
            String lastSeg = pathPart != null ? pathPart.replaceAll("/$", "") : "";
            int slash = lastSeg.lastIndexOf('/');
            String fallbackName = slash >= 0 ? urlDecode(lastSeg.substring(slash + 1)) : "";
            if (fallbackName.isEmpty()) fallbackName = u.getHost();

            JSONObject source = new JSONObject();
            source.put("id", "url:" + raw);
            source.put("name", customName.isEmpty() ? fallbackName : customName);
            source.put("kind", "url");
            source.put("target", raw);
            source.put("rawInput", raw);
            source.put("addedAt", System.currentTimeMillis());
            source.put("subtitle", u.getHost());

            JSONArray sources = addOrUpdateSource(source);
            JSONObject resp = new JSONObject();
            resp.put("source", source);
            resp.put("sources", sources);
            sendJson(out, 200, resp.toString());
            return;
        }

        // Local filesystem folder
        File dir = new File(raw);
        if (!dir.exists() || !dir.isDirectory()) {
            sendJsonError(out, 400, "Local folder not found or inaccessible: " + raw + ". Grant Storage permission or use Android Folder Picker.");
            return;
        }

        String abs = dir.getAbsolutePath();
        String baseName = dir.getName().isEmpty() ? abs : dir.getName();
        JSONObject source = new JSONObject();
        source.put("id", "local:" + abs);
        source.put("name", customName.isEmpty() ? baseName : customName);
        source.put("kind", "local-path");
        source.put("target", abs);
        source.put("rawInput", raw);
        source.put("addedAt", System.currentTimeMillis());
        source.put("subtitle", abs);

        JSONArray sources = addOrUpdateSource(source);
        JSONObject resp = new JSONObject();
        resp.put("source", source);
        resp.put("sources", sources);
        sendJson(out, 200, resp.toString());
    }

    // --- Local Android Storage & SAF ---

    private void handleLocalRoots(OutputStream out) throws Exception {
        JSONArray roots = new JSONArray();
        File primary = Environment.getExternalStorageDirectory();
        if (primary != null && primary.exists()) {
            roots.put(makeRoot("Internal Storage", primary.getAbsolutePath(), "drive"));
            for (String sub : Arrays.asList("Movies", "Download", "DCIM", "Documents")) {
                File f = new File(primary, sub);
                if (f.exists() && f.isDirectory()) {
                    roots.put(makeRoot(sub, f.getAbsolutePath(), "user-dir"));
                }
            }
        }
        File[] extDirs = context.getExternalFilesDirs(null);
        if (extDirs != null && extDirs.length > 1) {
            for (int i = 1; i < extDirs.length; i++) {
                if (extDirs[i] == null) continue;
                String p = extDirs[i].getAbsolutePath();
                int idx = p.indexOf("/Android/");
                if (idx > 0) {
                    String sdRoot = p.substring(0, idx);
                    File f = new File(sdRoot);
                    if (f.exists() && f.canRead()) {
                        roots.put(makeRoot("SD Card (" + f.getName() + ")", sdRoot, "drive"));
                    }
                }
            }
        }
        JSONObject resp = new JSONObject();
        resp.put("roots", roots);
        sendJson(out, 200, resp.toString());
    }

    private JSONObject makeRoot(String name, String path, String kind) throws Exception {
        JSONObject o = new JSONObject();
        o.put("name", name);
        o.put("path", path);
        o.put("kind", kind);
        return o;
    }

    private void handleLocalPickBrowse(String dirPath, OutputStream out) throws Exception {
        if (dirPath == null || dirPath.isEmpty()) {
            sendJsonError(out, 400, "Missing path");
            return;
        }
        File dir = new File(dirPath);
        if (!dir.exists() || !dir.isDirectory()) {
            sendJsonError(out, 400, "Directory cannot be read. Check storage permission.");
            return;
        }
        File[] children = dir.listFiles();
        JSONArray folders = new JSONArray();
        if (children != null) {
            Arrays.sort(children, (a, b) -> a.getName().compareToIgnoreCase(b.getName()));
            for (File c : children) {
                if (c.isDirectory() && !c.getName().startsWith(".")) {
                    JSONObject f = new JSONObject();
                    f.put("name", c.getName());
                    f.put("path", c.getAbsolutePath());
                    folders.put(f);
                }
            }
        }
        JSONObject resp = new JSONObject();
        resp.put("currentPath", dir.getAbsolutePath());
        resp.put("parentPath", dir.getParent() != null ? dir.getParent() : JSONObject.NULL);
        resp.put("folders", folders);
        sendJson(out, 200, resp.toString());
    }

    private void handleLocalList(String sourceId, String pathOrUri, OutputStream out) throws Exception {
        if (pathOrUri == null || pathOrUri.isEmpty()) {
            sendJsonError(out, 400, "Missing path");
            return;
        }
        if (!isLocalTargetAllowed(pathOrUri)) {
            sendJsonError(out, 403, "Access denied: directory is outside granted folders.");
            return;
        }

        if (pathOrUri.startsWith("content://")) {
            listSafTreeDirectory(sourceId, pathOrUri, out);
            return;
        }

        File dir = new File(pathOrUri);
        if (!dir.exists() || !dir.isDirectory()) {
            sendJsonError(out, 404, "Directory not found or permission denied.");
            return;
        }

        File[] files = dir.listFiles();
        if (files == null) {
            sendJsonError(out, 403, "Cannot read Android folder. Tap 'Allow Storage Access' or use 'Pick Phone / SD Folder' (recommended for Android 11+).");
            return;
        }
        List<JSONObject> folders = new ArrayList<>();
        List<JSONObject> videos = new ArrayList<>();
        List<JSONObject> subs = new ArrayList<>();

        {
            for (File f : files) {
                String name = f.getName();
                if (name.startsWith(".")) continue;
                String fullPath = f.getAbsolutePath();
                if (f.isDirectory()) {
                    JSONObject e = new JSONObject();
                    e.put("id", "local:" + fullPath);
                    e.put("sourceId", sourceId);
                    e.put("sourceKind", "local-path");
                    e.put("name", name);
                    e.put("kind", "folder");
                    e.put("path", fullPath);
                    e.put("parentPath", dir.getAbsolutePath());
                    e.put("modifiedAt", f.lastModified());
                    folders.add(e);
                } else if (isVideoFilename(name)) {
                    String ext = getExtension(name);
                    JSONObject e = new JSONObject();
                    e.put("id", "local:" + fullPath);
                    e.put("sourceId", sourceId);
                    e.put("sourceKind", "local-path");
                    e.put("name", name);
                    e.put("kind", "video");
                    e.put("path", fullPath);
                    e.put("parentPath", dir.getAbsolutePath());
                    e.put("size", f.length());
                    e.put("modifiedAt", f.lastModified());
                    e.put("extension", ext);
                    e.put("mimeType", getMimeType(name, "video/mp4"));
                    e.put("streamUrl", "/api/local/stream?path=" + urlEncode(fullPath));
                    videos.add(e);
                } else if (isSubtitleFilename(name)) {
                    String ext = getExtension(name);
                    JSONObject sub = new JSONObject();
                    sub.put("id", "local:" + fullPath);
                    sub.put("label", name);
                    sub.put("language", "en");
                    sub.put("url", "/api/local/subtitle?path=" + urlEncode(fullPath));
                    sub.put("format", ".vtt".equals(ext) ? "vtt" : ".ass".equals(ext) || ".ssa".equals(ext) ? "ass" : "srt");
                    subs.add(sub);
                } else {
                    String ext = getExtension(name);
                    JSONObject e = new JSONObject();
                    e.put("id", "local:" + fullPath);
                    e.put("sourceId", sourceId);
                    e.put("sourceKind", "local-path");
                    e.put("name", name);
                    e.put("kind", "other");
                    e.put("path", fullPath);
                    e.put("parentPath", dir.getAbsolutePath());
                    e.put("size", f.length());
                    e.put("modifiedAt", f.lastModified());
                    e.put("extension", ext);
                    e.put("mimeType", getMimeType(name, "application/octet-stream"));
                    e.put("streamUrl", "/api/local/stream?path=" + urlEncode(fullPath));
                    videos.add(e);
                }
            }
        }

        sendOrganizedDirectory(dir.getAbsolutePath(), folders, videos, subs, out);
    }

    private void listSafTreeDirectory(String sourceId, String treeOrDocUriStr, OutputStream out) throws Exception {
        Uri uri = Uri.parse(treeOrDocUriStr);
        String docId;
        if (DocumentsContract.isDocumentUri(context, uri)) {
            docId = DocumentsContract.getDocumentId(uri);
        } else {
            docId = DocumentsContract.getTreeDocumentId(uri);
        }
        Uri childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(uri, docId);
        ContentResolver cr = context.getContentResolver();

        List<JSONObject> folders = new ArrayList<>();
        List<JSONObject> videos = new ArrayList<>();
        List<JSONObject> subs = new ArrayList<>();

        String[] projection = new String[]{
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
            DocumentsContract.Document.COLUMN_MIME_TYPE,
            DocumentsContract.Document.COLUMN_SIZE,
            DocumentsContract.Document.COLUMN_LAST_MODIFIED
        };

        try (Cursor c = cr.query(childrenUri, projection, null, null, null)) {
            if (c != null) {
                int idxId = c.getColumnIndex(DocumentsContract.Document.COLUMN_DOCUMENT_ID);
                int idxName = c.getColumnIndex(DocumentsContract.Document.COLUMN_DISPLAY_NAME);
                int idxMime = c.getColumnIndex(DocumentsContract.Document.COLUMN_MIME_TYPE);
                int idxSize = c.getColumnIndex(DocumentsContract.Document.COLUMN_SIZE);
                int idxMod = c.getColumnIndex(DocumentsContract.Document.COLUMN_LAST_MODIFIED);

                while (c.moveToNext()) {
                    String childId = idxId >= 0 ? c.getString(idxId) : null;
                    String name = idxName >= 0 ? c.getString(idxName) : null;
                    String mime = idxMime >= 0 ? c.getString(idxMime) : null;
                    long size = (idxSize >= 0 && !c.isNull(idxSize)) ? c.getLong(idxSize) : 0;
                    long modified = (idxMod >= 0 && !c.isNull(idxMod)) ? c.getLong(idxMod) : 0;
                    if (childId == null || name == null || name.startsWith(".")) continue;

                    Uri childUri = DocumentsContract.buildDocumentUriUsingTree(uri, childId);
                    String childUriStr = childUri.toString();
                    boolean isFolder = DocumentsContract.Document.MIME_TYPE_DIR.equals(mime);

                    if (isFolder) {
                        JSONObject e = new JSONObject();
                        e.put("id", "local:" + childUriStr);
                        e.put("sourceId", sourceId);
                        e.put("sourceKind", "local-path");
                        e.put("name", name);
                        e.put("kind", "folder");
                        e.put("path", childUriStr);
                        e.put("parentPath", treeOrDocUriStr);
                        e.put("modifiedAt", modified);
                        folders.add(e);
                    } else if (isVideoFilename(name) || (mime != null && mime.startsWith("video/"))) {
                        String ext = getExtension(name);
                        JSONObject e = new JSONObject();
                        e.put("id", "local:" + childUriStr);
                        e.put("sourceId", sourceId);
                        e.put("sourceKind", "local-path");
                        e.put("name", name);
                        e.put("kind", "video");
                        e.put("path", childUriStr);
                        e.put("parentPath", treeOrDocUriStr);
                        e.put("size", size);
                        e.put("modifiedAt", modified);
                        e.put("extension", ext);
                        e.put("mimeType", mime != null ? mime : getMimeType(name, "video/mp4"));
                        e.put("streamUrl", "/api/local/stream?path=" + urlEncode(childUriStr));
                        videos.add(e);
                    } else if (isSubtitleFilename(name)) {
                        String ext = getExtension(name);
                        JSONObject sub = new JSONObject();
                        sub.put("id", "local:" + childUriStr);
                        sub.put("label", name);
                        sub.put("language", "en");
                        sub.put("url", "/api/local/subtitle?path=" + urlEncode(childUriStr));
                        sub.put("format", ".vtt".equals(ext) ? "vtt" : ".ass".equals(ext) || ".ssa".equals(ext) ? "ass" : "srt");
                        subs.add(sub);
                    } else {
                        String ext = getExtension(name);
                        JSONObject e = new JSONObject();
                        e.put("id", "local:" + childUriStr);
                        e.put("sourceId", sourceId);
                        e.put("sourceKind", "local-path");
                        e.put("name", name);
                        e.put("kind", "other");
                        e.put("path", childUriStr);
                        e.put("parentPath", treeOrDocUriStr);
                        e.put("size", size);
                        e.put("modifiedAt", modified);
                        e.put("extension", ext);
                        e.put("mimeType", mime != null ? mime : getMimeType(name, "application/octet-stream"));
                        e.put("streamUrl", "/api/local/stream?path=" + urlEncode(childUriStr));
                        videos.add(e);
                    }
                }
            }
        }

        sendOrganizedDirectory(treeOrDocUriStr, folders, videos, subs, out);
    }

    private static int naturalCompareNames(String a, String b) {
        int ia = 0, ib = 0;
        int la = a.length(), lb = b.length();
        while (ia < la && ib < lb) {
            char ca = a.charAt(ia), cb = b.charAt(ib);
            if (Character.isDigit(ca) && Character.isDigit(cb)) {
                while (ia < la && a.charAt(ia) == '0') ia++;
                while (ib < lb && b.charAt(ib) == '0') ib++;
                int startA = ia, startB = ib;
                while (ia < la && Character.isDigit(a.charAt(ia))) ia++;
                while (ib < lb && Character.isDigit(b.charAt(ib))) ib++;
                int lenA = ia - startA, lenB = ib - startB;
                if (lenA != lenB) return Integer.compare(lenA, lenB);
                for (int k = 0; k < lenA; k++) {
                    char da = a.charAt(startA + k), db = b.charAt(startB + k);
                    if (da != db) return Character.compare(da, db);
                }
            } else {
                int diff = Character.compare(Character.toLowerCase(ca), Character.toLowerCase(cb));
                if (diff != 0) return diff;
                ia++;
                ib++;
            }
        }
        return Integer.compare(la - ia, lb - ib);
    }

    private void sendOrganizedDirectory(
        String currentPath,
        List<JSONObject> folders,
        List<JSONObject> videos,
        List<JSONObject> subs,
        OutputStream out
    ) throws Exception {
        Collections.sort(folders, (a, b) -> naturalCompareNames(a.optString("name"), b.optString("name")));
        Collections.sort(videos, (a, b) -> {
            String ka = a.optString("kind", "video"), kb = b.optString("kind", "video");
            if (!ka.equals(kb)) return "video".equals(ka) ? -1 : 1;
            return naturalCompareNames(a.optString("name"), b.optString("name"));
        });

        JSONArray allSubsArr = new JSONArray();
        for (JSONObject s : subs) allSubsArr.put(s);

        for (JSONObject v : videos) {
            if (!"video".equals(v.optString("kind"))) continue;
            String base = getBaseName(v.optString("name")).toLowerCase(Locale.US);
            JSONArray matched = new JSONArray();
            for (JSONObject s : subs) {
                if (getBaseName(s.optString("label")).toLowerCase(Locale.US).startsWith(base)) {
                    matched.put(s);
                }
            }
            v.put("subtitles", matched.length() > 0 ? matched : allSubsArr);
        }

        JSONArray entries = new JSONArray();
        for (JSONObject f : folders) entries.put(f);
        for (JSONObject v : videos) entries.put(v);

        JSONObject resp = new JSONObject();
        resp.put("currentPath", currentPath);
        resp.put("entries", entries);
        resp.put("subtitles", allSubsArr);
        sendJson(out, 200, resp.toString());
    }

    private void handleLocalSearch(String sourceId, String rootPath, String q, OutputStream out) throws Exception {
        if (rootPath == null || !isLocalTargetAllowed(rootPath) || q == null || q.trim().isEmpty()) {
            JSONObject resp = new JSONObject();
            resp.put("entries", new JSONArray());
            sendJson(out, 200, resp.toString());
            return;
        }
        String query = q.trim().toLowerCase(Locale.US);
        JSONArray results = new JSONArray();
        if (!rootPath.startsWith("content://")) {
            List<File> queue = new ArrayList<>();
            queue.add(new File(rootPath));
            int visited = 0;
            while (!queue.isEmpty() && results.length() < 150 && visited < 400) {
                File dir = queue.remove(0);
                visited++;
                File[] children = dir.listFiles();
                if (children == null) continue;
                for (File c : children) {
                    if (results.length() >= 150) break;
                    if (c.getName().startsWith(".")) continue;
                    boolean hit = c.getName().toLowerCase(Locale.US).contains(query);
                    if (c.isDirectory()) {
                        queue.add(c);
                        if (hit) {
                            JSONObject e = new JSONObject();
                            e.put("id", "local:" + c.getAbsolutePath());
                            e.put("sourceId", sourceId);
                            e.put("sourceKind", "local-path");
                            e.put("name", c.getName());
                            e.put("kind", "folder");
                            e.put("path", c.getAbsolutePath());
                            e.put("parentPath", dir.getAbsolutePath());
                            results.put(e);
                        }
                    } else if (hit && isVideoFilename(c.getName())) {
                        JSONObject e = new JSONObject();
                        e.put("id", "local:" + c.getAbsolutePath());
                        e.put("sourceId", sourceId);
                        e.put("sourceKind", "local-path");
                        e.put("name", c.getName());
                        e.put("kind", "video");
                        e.put("path", c.getAbsolutePath());
                        e.put("parentPath", dir.getAbsolutePath());
                        e.put("size", c.length());
                        e.put("modifiedAt", c.lastModified());
                        e.put("extension", getExtension(c.getName()));
                        e.put("mimeType", getMimeType(c.getName(), "video/mp4"));
                        e.put("streamUrl", "/api/local/stream?path=" + urlEncode(c.getAbsolutePath()));
                        results.put(e);
                    }
                }
            }
        }
        JSONObject resp = new JSONObject();
        resp.put("entries", results);
        sendJson(out, 200, resp.toString());
    }

    private void handleLocalStream(String pathOrUri, Map<String, String> headers, OutputStream out) throws Exception {
        if (pathOrUri == null || !isLocalTargetAllowed(pathOrUri)) {
            sendJsonError(out, 403, "Access denied");
            return;
        }
        String rangeHeader = headers.get("range");
        if (pathOrUri.startsWith("content://")) {
            Uri uri = Uri.parse(pathOrUri);
            ContentResolver cr = context.getContentResolver();
            String mime = cr.getType(uri);
            if (mime == null || "application/octet-stream".equals(mime)) mime = "video/mp4";
            try (AssetFileDescriptor afd = cr.openAssetFileDescriptor(uri, "r")) {
                if (afd == null) {
                    sendJsonError(out, 404, "File not found");
                    return;
                }
                long fileSize = afd.getLength();
                if (fileSize < 0) {
                    try (InputStream is = afd.createInputStream()) {
                        sendUnknownSizeStream(out, mime, is);
                    }
                    return;
                }
                try (FileInputStream fis = afd.createInputStream()) {
                    streamSeekableInput(fis, fileSize, mime, rangeHeader, out);
                }
            }
            return;
        }

        File file = new File(pathOrUri);
        if (!file.exists() || !file.isFile()) {
            sendJsonError(out, 404, "File not found");
            return;
        }
        String mime = getMimeType(file.getName(), "video/mp4");
        try (FileInputStream fis = new FileInputStream(file)) {
            streamSeekableInput(fis, file.length(), mime, rangeHeader, out);
        }
    }

    private void streamSeekableInput(
        FileInputStream fis,
        long fileSize,
        String mime,
        String rangeHeader,
        OutputStream out
    ) throws IOException {
        long start = 0;
        long end = fileSize - 1;
        boolean partial = false;

        if (rangeHeader != null && rangeHeader.startsWith("bytes=")) {
            partial = true;
            String spec = rangeHeader.substring(6).trim();
            int dash = spec.indexOf('-');
            if (dash >= 0) {
                String s = spec.substring(0, dash).trim();
                String e = spec.substring(dash + 1).trim();
                if (!s.isEmpty()) start = Long.parseLong(s);
                if (!e.isEmpty()) end = Math.min(fileSize - 1, Long.parseLong(e));
            }
        }

        if (start >= fileSize || start > end) {
            String respHdr = "HTTP/1.1 416 Range Not Satisfiable\r\n" +
                corsHeaders() +
                "Content-Range: bytes */" + fileSize + "\r\n\r\n";
            out.write(respHdr.getBytes(StandardCharsets.US_ASCII));
            out.flush();
            return;
        }

        long contentLength = end - start + 1;
        StringBuilder hdr = new StringBuilder();
        hdr.append(partial ? "HTTP/1.1 206 Partial Content\r\n" : "HTTP/1.1 200 OK\r\n");
        hdr.append(corsHeaders());
        hdr.append("Content-Type: ").append(mime).append("\r\n");
        hdr.append("Accept-Ranges: bytes\r\n");
        hdr.append("Content-Length: ").append(contentLength).append("\r\n");
        if (partial) {
            hdr.append("Content-Range: bytes ").append(start).append("-").append(end).append("/").append(fileSize).append("\r\n");
        }
        hdr.append("Connection: close\r\n\r\n");
        out.write(hdr.toString().getBytes(StandardCharsets.US_ASCII));

        if (start > 0) {
            fis.getChannel().position(start);
        }

        byte[] buf = new byte[65536];
        long remaining = contentLength;
        while (remaining > 0) {
            int toRead = (int) Math.min(buf.length, remaining);
            int n = fis.read(buf, 0, toRead);
            if (n < 0) break;
            out.write(buf, 0, n);
            remaining -= n;
        }
        out.flush();
    }

    private void handleLocalSubtitle(String pathOrUri, OutputStream out) throws Exception {
        if (pathOrUri == null || !isLocalTargetAllowed(pathOrUri)) {
            sendText(out, 403, "text/plain", "Access denied");
            return;
        }
        String raw;
        String ext = getExtension(pathOrUri);
        if (pathOrUri.startsWith("content://")) {
            try (InputStream is = context.getContentResolver().openInputStream(Uri.parse(pathOrUri))) {
                raw = readAllUtf8(is);
            }
        } else {
            try (InputStream is = new FileInputStream(new File(pathOrUri))) {
                raw = readAllUtf8(is);
            }
        }
        String vtt = convertToWebVtt(raw, ext);
        sendText(out, 200, "text/vtt; charset=utf-8", vtt);
    }

    // --- Google Drive Proxy ---

    private void handleGDriveList(Map<String, String> query, Map<String, String> headers, OutputStream out) throws Exception {
        String sourceId = query.getOrDefault("sourceId", "");
        String rawFolderTarget = query.getOrDefault("folderId", "");
        boolean isSingle = "true".equals(query.get("single"));
        if (rawFolderTarget.isEmpty()) {
            sendJsonError(out, 400, "Missing folderId");
            return;
        }
        String folderId = rawFolderTarget;
        String resourceKey = "";
        int pipeIdx = rawFolderTarget.indexOf('|');
        if (pipeIdx > 0) {
            folderId = rawFolderTarget.substring(0, pipeIdx);
            resourceKey = rawFolderTarget.substring(pipeIdx + 1);
        }

        String apiKey = headerOrQuery(headers, query, "x-gdrive-api-key", "apiKey");
        String oauthToken = resolveOAuthToken(headers, query);

        if (isSingle) {
            JSONObject single = fetchDriveSingleEntry(sourceId, folderId, apiKey, oauthToken);
            JSONObject resp = new JSONObject();
            JSONArray arr = new JSONArray();
            arr.put(single);
            resp.put("entries", arr);
            resp.put("subtitles", new JSONArray());
            sendJson(out, 200, resp.toString());
            return;
        }

        JSONObject resp = fetchDriveFolderEntries(sourceId, folderId, resourceKey, apiKey, oauthToken);
        sendJson(out, 200, resp.toString());
    }

    private String detectDriveTargetKind(String id, String resourceKey, String apiKey, String oauthToken) {
        try {
            if (!apiKey.isEmpty() || !oauthToken.isEmpty()) {
                String u = "https://www.googleapis.com/drive/v3/files/" + urlEncode(id) +
                    "?fields=mimeType&supportsAllDrives=true" +
                    (oauthToken.isEmpty() && !apiKey.isEmpty() ? "&key=" + urlEncode(apiKey) : "");
                HttpURLConnection conn = openConn(u, oauthToken, null);
                if (!resourceKey.isEmpty()) conn.setRequestProperty("X-Goog-Drive-Resource-Keys", id + "/" + resourceKey);
                if (conn.getResponseCode() == 200) {
                    JSONObject obj = new JSONObject(readAllUtf8(conn.getInputStream()));
                    return "application/vnd.google-apps.folder".equals(obj.optString("mimeType")) ? "folder" : "file";
                }
            } else {
                String probeUrl = "https://drive.google.com/embeddedfolderview?id=" + urlEncode(id) +
                    (resourceKey.isEmpty() ? "" : "&resourcekey=" + urlEncode(resourceKey)) + "#list";
                HttpURLConnection conn = openConn(probeUrl, "", null);
                int code = conn.getResponseCode();
                if (code == 200) {
                    String html = readAllUtf8(conn.getInputStream());
                    if (html.contains("flip-entry") || html.contains("entry-") || html.contains("/folders/")) {
                        return "folder";
                    }
                }
                String folderUrl = "https://drive.google.com/drive/folders/" + urlEncode(id) +
                    (resourceKey.isEmpty() ? "" : "?resourcekey=" + urlEncode(resourceKey));
                HttpURLConnection fconn = openConn(folderUrl, "", null);
                String finalUrl = fconn.getURL() != null ? fconn.getURL().toString() : "";
                if (finalUrl.contains("/folders/")) return "folder";
                if (finalUrl.contains("/file/d/")) return "file";
            }
        } catch (Exception ignored) {}
        return "folder";
    }

    private String fetchDriveFolderName(String folderId, String resourceKey, String apiKey, String oauthToken) {
        try {
            if (!apiKey.isEmpty() || !oauthToken.isEmpty()) {
                String u = "https://www.googleapis.com/drive/v3/files/" + urlEncode(folderId) +
                    "?fields=id,name,mimeType&supportsAllDrives=true" +
                    (oauthToken.isEmpty() && !apiKey.isEmpty() ? "&key=" + urlEncode(apiKey) : "");
                HttpURLConnection conn = openConn(u, oauthToken, null);
                if (!resourceKey.isEmpty()) conn.setRequestProperty("X-Goog-Drive-Resource-Keys", folderId + "/" + resourceKey);
                if (conn.getResponseCode() == 200) {
                    JSONObject obj = new JSONObject(readAllUtf8(conn.getInputStream()));
                    return obj.optString("name", "Google Drive");
                }
                conn.disconnect();
            }
            String folderUrl = "https://drive.google.com/drive/folders/" + urlEncode(folderId) +
                (resourceKey.isEmpty() ? "" : "?resourcekey=" + urlEncode(resourceKey));
            HttpURLConnection conn = openConn(folderUrl, "", null);
            if (conn.getResponseCode() == 200) {
                String html = readAllUtf8(conn.getInputStream());
                Matcher m = Pattern.compile("<title>([^<]+)</title>", Pattern.CASE_INSENSITIVE).matcher(html);
                if (m.find()) {
                    String title = decodeHtml(m.group(1)).replaceAll("\\s*-\\s*Google Drive\\s*$", "").trim();
                    if (!title.isEmpty() && !"Google Drive".equals(title)) return title;
                }
            }
        } catch (Exception ignored) {}
        return "Google Drive (" + folderId.substring(0, Math.min(8, folderId.length())) + "...)";
    }

    private JSONObject fetchDriveSingleEntry(String sourceId, String fileId, String apiKey, String oauthToken) throws Exception {
        String name = "Drive Video (" + fileId.substring(0, Math.min(8, fileId.length())) + ").mp4";
        long size = -1;
        if (!apiKey.isEmpty() || !oauthToken.isEmpty()) {
            String u = "https://www.googleapis.com/drive/v3/files/" + urlEncode(fileId) +
                "?fields=id,name,mimeType,size&supportsAllDrives=true" +
                (oauthToken.isEmpty() && !apiKey.isEmpty() ? "&key=" + urlEncode(apiKey) : "");
            HttpURLConnection conn = openConn(u, oauthToken, null);
            if (conn.getResponseCode() == 200) {
                JSONObject obj = new JSONObject(readAllUtf8(conn.getInputStream()));
                name = obj.optString("name", name);
                if (obj.has("size")) size = Long.parseLong(obj.optString("size", "-1"));
            }
        } else {
            HttpURLConnection conn = openConn("https://drive.google.com/file/d/" + urlEncode(fileId) + "/view", "", null);
            if (conn.getResponseCode() == 200) {
                String html = readAllUtf8(conn.getInputStream());
                Matcher m = Pattern.compile("<meta\\s+property=\"og:title\"\\s+content=\"([^\"]+)\"", Pattern.CASE_INSENSITIVE).matcher(html);
                if (m.find()) {
                    String t = decodeHtml(m.group(1)).replaceAll("\\s*-\\s*Google Drive\\s*$", "").trim();
                    if (!t.isEmpty() && !"Google Drive".equals(t)) name = t;
                }
            }
        }
        JSONObject e = new JSONObject();
        e.put("id", "gdrive:" + fileId);
        e.put("sourceId", sourceId);
        e.put("sourceKind", "gdrive");
        e.put("name", name);
        e.put("kind", "video");
        e.put("path", fileId);
        e.put("parentPath", fileId);
        if (size >= 0) e.put("size", size);
        e.put("extension", getExtension(name).isEmpty() ? ".mp4" : getExtension(name));
        e.put("mimeType", getMimeType(name, "video/mp4"));
        e.put("streamUrl", "/api/gdrive/stream/" + urlEncode(fileId) + "?name=" + urlEncode(name));
        return e;
    }

    private JSONObject fetchDriveFolderEntries(String sourceId, String folderId, String resourceKey, String apiKey, String oauthToken) throws Exception {
        List<JSONObject> folders = new ArrayList<>();
        List<JSONObject> videos = new ArrayList<>();
        List<JSONObject> subs = new ArrayList<>();
        Set<String> seenIds = new HashSet<>();

        boolean usedApi = false;
        if (!apiKey.isEmpty() || !oauthToken.isEmpty()) {
            String pageToken = null;
            boolean fallbackPublic = false;
            do {
                StringBuilder u = new StringBuilder("https://www.googleapis.com/drive/v3/files?q=");
                u.append(urlEncode("'" + folderId + "' in parents and trashed = false"));
                u.append("&pageSize=1000&fields=").append(urlEncode("nextPageToken,files(id,name,mimeType,size,modifiedTime,thumbnailLink)"));
                u.append("&orderBy=folder,name_natural&supportsAllDrives=true&includeItemsFromAllDrives=true");
                if (pageToken != null) u.append("&pageToken=").append(urlEncode(pageToken));
                if (oauthToken.isEmpty() && !apiKey.isEmpty()) u.append("&key=").append(urlEncode(apiKey));

                HttpURLConnection conn = openConn(u.toString(), oauthToken, null);
                if (!resourceKey.isEmpty()) conn.setRequestProperty("X-Goog-Drive-Resource-Keys", folderId + "/" + resourceKey);
                if (conn.getResponseCode() == 401 && !oauthToken.isEmpty()) {
                    conn.disconnect();
                    String refreshed = MarvelMediaPlugin.refreshTokenSilentlyBlocking(oauthToken);
                    if (!refreshed.isEmpty()) {
                        oauthToken = refreshed;
                        conn = openConn(u.toString(), oauthToken, null);
                        if (!resourceKey.isEmpty()) conn.setRequestProperty("X-Goog-Drive-Resource-Keys", folderId + "/" + resourceKey);
                    }
                }
                int code = conn.getResponseCode();
                if ((code == 401 || code == 403) && folders.isEmpty() && videos.isEmpty() && subs.isEmpty()) {
                    conn.disconnect();
                    fallbackPublic = true;
                    break;
                }
                if (code != 200) {
                    conn.disconnect();
                    throw new IOException("Google Drive API error (" + code + ")");
                }
                JSONObject data = new JSONObject(readAllUtf8(conn.getInputStream()));
                conn.disconnect();
                usedApi = true;
                JSONArray files = data.optJSONArray("files");
                if (files != null) {
                    for (int i = 0; i < files.length(); i++) {
                        JSONObject f = files.getJSONObject(i);
                        String fid = f.getString("id");
                        if (seenIds.add(fid)) {
                            classifyDriveItem(sourceId, folderId, fid, f.getString("name"), f.optString("mimeType"), f.optString("size", ""), f.optString("thumbnailLink", ""), folders, videos, subs);
                        }
                    }
                }
                pageToken = data.optString("nextPageToken", "");
                if (pageToken.isEmpty()) pageToken = null;
            } while (pageToken != null);
            if (!fallbackPublic && usedApi) {
                // Skip public HTML scraping when API succeeded cleanly
            }
        }
        if (!usedApi) {
            // Strategy 1: Fetch drive.google.com/drive/folders/<ID> and parse _DRIVE_ivd JSON (includes exact mimeType + file sizes)
            boolean sawAuthWall = false;
            int folderStatus = 0;
            try {
                String folderPageUrl = "https://drive.google.com/drive/folders/" + urlEncode(folderId) +
                    (resourceKey.isEmpty() ? "" : "?resourcekey=" + urlEncode(resourceKey));
                HttpURLConnection fconn = openConn(folderPageUrl, "", null);
                folderStatus = fconn.getResponseCode();
                String finalUrl = fconn.getURL() != null ? fconn.getURL().toString() : "";
                if (finalUrl.contains("accounts.google.com")) {
                    sawAuthWall = true;
                } else if (folderStatus == 200) {
                    String folderHtml = readAllUtf8(fconn.getInputStream());
                    if (isDrivePrivateHtml(folderHtml)) {
                        sawAuthWall = true;
                    } else {
                        parseDriveIvdFromHtml(folderHtml, sourceId, folderId, seenIds, folders, videos, subs);
                    }
                }
            } catch (Exception e) {
                Log.d(TAG, "Folder page parse note: " + e.getMessage());
            }

            // Strategy 2: Fetch embeddedfolderview when Strategy 1 found no entries OR hit Drive's 50-item _DRIVE_ivd cap
            int ivdCount = folders.size() + videos.size() + subs.size();
            if (ivdCount == 0 || seenIds.size() >= 40) {
                String embeddedUrl = "https://drive.google.com/embeddedfolderview?id=" + urlEncode(folderId) +
                    (resourceKey.isEmpty() ? "" : "&resourcekey=" + urlEncode(resourceKey)) + "#list";
                HttpURLConnection conn = openConn(embeddedUrl, "", null);
                int code = conn.getResponseCode();
                String finalUrl = conn.getURL() != null ? conn.getURL().toString() : "";
                if (finalUrl.contains("accounts.google.com")) {
                    if (ivdCount == 0) {
                        throw new IOException("This Google Drive folder is private or requires Google sign-in. Set sharing to 'Anyone with the link' or configure Drive API credentials in Settings.");
                    }
                } else if (code == 200) {
                    String html = readAllUtf8(conn.getInputStream());
                    if (isDrivePrivateHtml(html)) {
                        if (ivdCount == 0) {
                            throw new IOException("This Google Drive folder is private. Set sharing to 'Anyone with the link' or add API credentials in Settings.");
                        }
                    } else {
                        parseEmbeddedFolderViewHtml(html, sourceId, folderId, seenIds, folders, videos, subs);
                    }
                } else if (ivdCount == 0) {
                    if (sawAuthWall || code == 401 || code == 403) {
                        throw new IOException("Cannot access Google Drive folder (" + code + "). Make sure sharing is set to 'Anyone with the link', or configure Drive credentials in Settings.");
                    } else if (folderStatus != 200) {
                        throw new IOException("Cannot access Google Drive folder (HTTP " + code + "). Check that the link is valid and shared.");
                    }
                }
            }
        }

        java.util.Comparator<JSONObject> byName = (a, b) -> {
            String ka = a.optString("kind", "video"), kb = b.optString("kind", "video");
            if (!ka.equals(kb)) return "video".equals(ka) ? -1 : 1;
            return naturalCompareNames(a.optString("name", ""), b.optString("name", ""));
        };
        folders.sort((a, b) -> naturalCompareNames(a.optString("name", ""), b.optString("name", "")));
        videos.sort(byName);

        JSONArray allSubs = new JSONArray();
        for (JSONObject s : subs) allSubs.put(s);
        for (JSONObject v : videos) {
            if (!"video".equals(v.optString("kind"))) continue;
            String base = getBaseName(v.optString("name")).toLowerCase(Locale.US);
            JSONArray matched = new JSONArray();
            for (JSONObject s : subs) {
                if (getBaseName(s.optString("label")).toLowerCase(Locale.US).startsWith(base)) {
                    matched.put(s);
                }
            }
            v.put("subtitles", matched.length() > 0 ? matched : allSubs);
        }
        JSONArray entries = new JSONArray();
        for (JSONObject f : folders) entries.put(f);
        for (JSONObject v : videos) entries.put(v);

        JSONObject resp = new JSONObject();
        resp.put("entries", entries);
        resp.put("subtitles", allSubs);
        return resp;
    }

    private boolean isDrivePrivateHtml(String html) {
        if (html == null) return false;
        if (html.contains("_DRIVE_ivd") || html.contains("flip-entry")) return false;
        return html.contains("You need access") ||
            html.contains("Request access") ||
            html.contains("Sign in - Google Accounts") ||
            html.contains("<title>Google Drive: Sign-in");
    }

    private void parseDriveIvdFromHtml(
        String html,
        String sourceId,
        String folderId,
        Set<String> seenIds,
        List<JSONObject> folders,
        List<JSONObject> videos,
        List<JSONObject> subs
    ) {
        Matcher ivdM = Pattern.compile("window\\['_DRIVE_ivd'\\]\\s*=\\s*'([\\s\\S]*?)';").matcher(html);
        if (!ivdM.find()) return;
        String unescaped = unescapeJsSingleQuoted(ivdM.group(1));
        try {
            JSONArray root = new JSONArray(unescaped);
            JSONArray items = root.optJSONArray(0);
            if (items == null) return;
            for (int i = 0; i < items.length(); i++) {
                JSONArray item = items.optJSONArray(i);
                if (item == null || item.length() < 4) continue;
                String itemId = item.optString(0, "");
                String name = item.optString(2, "");
                String mimeType = item.optString(3, "");
                if (itemId.length() < 10 || name.isEmpty() || itemId.equals(folderId)) continue;
                String sizeStr = "";
                if (item.length() > 13 && !item.isNull(13)) {
                    String candidate = item.optString(13, "");
                    if (candidate.matches("^\\d+$")) sizeStr = candidate;
                }
                if (seenIds.add(itemId)) {
                    classifyDriveItem(sourceId, folderId, itemId, name, mimeType, sizeStr, "", folders, videos, subs);
                }
            }
        } catch (Exception e) {
            Log.d(TAG, "_DRIVE_ivd parse error: " + e.getMessage());
        }
    }

    private void parseEmbeddedFolderViewHtml(
        String html,
        String sourceId,
        String folderId,
        Set<String> seenIds,
        List<JSONObject> folders,
        List<JSONObject> videos,
        List<JSONObject> subs
    ) throws Exception {
        // Match entry-<ID> regardless of attribute order around class="flip-entry"
        Pattern entryStart = Pattern.compile("id=[\"']entry-([a-zA-Z0-9_-]{10,})[\"']", Pattern.CASE_INSENSITIVE);
        Matcher sm = entryStart.matcher(html);
        List<Integer> positions = new ArrayList<>();
        List<String> ids = new ArrayList<>();
        while (sm.find()) {
            positions.add(sm.start());
            ids.add(sm.group(1));
        }

        for (int i = 0; i < ids.size(); i++) {
            String itemId = ids.get(i);
            int start = positions.get(i);
            int end = (i + 1 < positions.size()) ? positions.get(i + 1) : html.length();
            String block = html.substring(start, Math.min(end, start + 4000));

            Matcher tm = Pattern.compile("flip-entry-title[\"'][^>]*>([\\s\\S]*?)</div>", Pattern.CASE_INSENSITIVE).matcher(block);
            String name = tm.find() ? decodeHtml(tm.group(1).replaceAll("<[^>]+>", "").trim()) : "";
            if (name.isEmpty()) {
                Matcher altTm = Pattern.compile("<a[^>]*>([\\s\\S]*?)</a>", Pattern.CASE_INSENSITIVE).matcher(block);
                if (altTm.find()) name = decodeHtml(altTm.group(1).replaceAll("<[^>]+>", "").trim());
            }
            if (name.isEmpty()) name = itemId;

            Matcher hm = Pattern.compile("<a[^>]*href=[\"']([^\"']+)[\"']", Pattern.CASE_INSENSITIVE).matcher(block);
            String href = hm.find() ? hm.group(1) : "";

            Matcher mimeM = Pattern.compile("drive-thirdparty\\.googleusercontent\\.com/\\d+/type/([^\"'\\s>]+)", Pattern.CASE_INSENSITIVE).matcher(block);
            String iconMime = mimeM.find() ? decodeHtml(mimeM.group(1)) : "";

            Matcher thumbM = Pattern.compile("flip-entry-thumb[\"'][^>]*>[\\s\\S]*?<img[^>]*src=[\"']([^\"']+)[\"']", Pattern.CASE_INSENSITIVE).matcher(block);
            String thumb = thumbM.find() ? decodeHtml(thumbM.group(1)) : "";

            boolean isFolder = href.contains("/folders/") || href.contains("folderview") ||
                block.contains("icon_folder") || block.contains("folder_shared") || block.contains("type=folder") ||
                block.contains("aria-label=\"Folder\"");
            boolean isVideoHint = !isFolder && (
                iconMime.startsWith("video/") ||
                block.contains("alt=\"Video\"") ||
                block.contains("icon_10_video") ||
                block.contains("icon_11_video") ||
                block.contains("video_x16")
            );
            String mimeHint = isFolder
                ? "application/vnd.google-apps.folder"
                : (!iconMime.isEmpty() ? iconMime : (isVideoHint && !isVideoFilename(name) ? "video/mp4" : ""));

            if (seenIds.add(itemId)) {
                classifyDriveItem(sourceId, folderId, itemId, name, mimeHint, "", thumb, folders, videos, subs);
            }
        }

        // Fallback link extraction if no entry-<ID> markers were present
        if (folders.isEmpty() && videos.isEmpty() && subs.isEmpty()) {
            Pattern linkPat = Pattern.compile(
                "<a[^>]*href=[\"']((?:https?://drive\\.google\\.com)?/(?:drive/(?:u/\\d+/)?folders/|file/d/|open\\?id=)([a-zA-Z0-9_-]{10,})[^\"']*)[\"'][^>]*>([\\s\\S]*?)</a>",
                Pattern.CASE_INSENSITIVE
            );
            Matcher lm = linkPat.matcher(html);
            while (lm.find()) {
                String href = lm.group(1);
                String itemId = lm.group(2);
                if (itemId.equals(folderId) || !seenIds.add(itemId)) continue;
                String name = decodeHtml(lm.group(3).replaceAll("<[^>]+>", "").trim());
                if (name.isEmpty()) name = itemId;
                boolean isFolder = href.contains("/folders/") || href.contains("folderview");
                classifyDriveItem(sourceId, folderId, itemId, name, isFolder ? "application/vnd.google-apps.folder" : "", "", "", folders, videos, subs);
            }
        }
    }

    private static String unescapeJsSingleQuoted(String raw) {
        StringBuilder sb = new StringBuilder(raw.length());
        for (int i = 0; i < raw.length(); i++) {
            char ch = raw.charAt(i);
            if (ch == '\\' && i + 1 < raw.length()) {
                char next = raw.charAt(i + 1);
                if (next == 'x' && i + 3 < raw.length()) {
                    try {
                        int code = Integer.parseInt(raw.substring(i + 2, i + 4), 16);
                        sb.append((char) code);
                        i += 3;
                        continue;
                    } catch (NumberFormatException ignored) {}
                } else if (next == '\'') {
                    sb.append('\'');
                    i++;
                    continue;
                } else if (next == '\\') {
                    sb.append("\\\\");
                    i++;
                    continue;
                }
            }
            sb.append(ch);
        }
        return sb.toString();
    }

    private void classifyDriveItem(
        String sourceId,
        String parentId,
        String itemId,
        String name,
        String mimeType,
        String sizeStr,
        String thumb,
        List<JSONObject> folders,
        List<JSONObject> videos,
        List<JSONObject> subs
    ) throws Exception {
        boolean isFolder = "application/vnd.google-apps.folder".equals(mimeType);
        boolean isVid = !isFolder && (isVideoFilename(name) || (mimeType != null && (mimeType.startsWith("video/") || mimeType.startsWith("audio/"))));
        boolean isSub = !isFolder && isSubtitleFilename(name);

        if (isSub) {
            String ext = getExtension(name);
            JSONObject sub = new JSONObject();
            sub.put("id", "gdrive:" + itemId);
            sub.put("label", name);
            sub.put("language", "en");
            sub.put("url", "/api/gdrive/subtitle/" + urlEncode(itemId) + "?name=" + urlEncode(name));
            sub.put("format", ".vtt".equals(ext) ? "vtt" : ".ass".equals(ext) || ".ssa".equals(ext) ? "ass" : "srt");
            subs.add(sub);
            return;
        }

        JSONObject e = new JSONObject();
        e.put("id", "gdrive:" + itemId);
        e.put("sourceId", sourceId);
        e.put("sourceKind", "gdrive");
        e.put("name", name);
        e.put("kind", isFolder ? "folder" : isVid ? "video" : "other");
        e.put("path", itemId);
        e.put("parentPath", parentId);
        if (!sizeStr.isEmpty()) {
            try {
                e.put("size", Long.parseLong(sizeStr));
            } catch (NumberFormatException ignored) {}
        }
        if (!thumb.isEmpty()) e.put("thumbnailUrl", thumb);
        if (isFolder) {
            e.put("mimeType", "application/vnd.google-apps.folder");
            folders.add(e);
        } else {
            e.put("extension", getExtension(name));
            e.put("mimeType", mimeType != null && !mimeType.isEmpty() ? mimeType : getMimeType(name, isVid ? "video/mp4" : "application/octet-stream"));
            e.put("streamUrl", "/api/gdrive/stream/" + urlEncode(itemId) + "?name=" + urlEncode(name));
            videos.add(e);
        }
    }

    private static final long DRIVE_CACHE_TTL_MS = 25L * 60L * 1000L;

    private static class DriveQuotaException extends IOException {
        final String previewUrl;
        DriveQuotaException(String message, String fileId) {
            super(message);
            this.previewUrl = "https://drive.google.com/file/d/" + urlEncode(fileId) + "/preview";
        }
    }

    private static String normalizeDriveRange(String rangeHeader) {
        return (rangeHeader != null && !rangeHeader.isEmpty()) ? rangeHeader : null;
    }

    private void handleGDriveStream(String fileId, Map<String, String> query, Map<String, String> headers, OutputStream out) throws Exception {
        String name = query.getOrDefault("name", "video.mp4");
        String apiKey = headerOrQuery(headers, query, "x-gdrive-api-key", "apiKey");
        String oauthToken = resolveOAuthToken(headers, query);
        String rangeHeader = normalizeDriveRange(headers.get("range"));

        Exception lastErr = null;
        HttpURLConnection conn = null;
        for (int attempt = 0; attempt < 2; attempt++) {
            try {
                if (!apiKey.isEmpty() || !oauthToken.isEmpty()) {
                    String u = "https://www.googleapis.com/drive/v3/files/" + urlEncode(fileId) + "?alt=media&supportsAllDrives=true" +
                        (oauthToken.isEmpty() && !apiKey.isEmpty() ? "&key=" + urlEncode(apiKey) : "");
                    conn = openConnFollowAll(u, oauthToken, null, rangeHeader);
                } else {
                    conn = openPublicDriveDownload(fileId, rangeHeader);
                }

                int status = conn.getResponseCode();
                String ct = conn.getContentType();
                boolean badHtml = ct != null && ct.toLowerCase(Locale.US).contains("text/html") && status < 400;
                if (status == 401 && !oauthToken.isEmpty() && attempt == 0) {
                    conn.disconnect();
                    String refreshed = MarvelMediaPlugin.refreshTokenSilentlyBlocking(oauthToken);
                    if (!refreshed.isEmpty()) {
                        oauthToken = refreshed;
                    }
                    continue;
                }
                if ((status == 401 || status == 403) && (!apiKey.isEmpty() || !oauthToken.isEmpty())) {
                    conn.disconnect();
                    apiKey = "";
                    oauthToken = "";
                    conn = openPublicDriveDownload(fileId, rangeHeader);
                    break;
                }
                if ((status == 401 || status == 403 || status >= 500 || badHtml) && attempt == 0) {
                    conn.disconnect();
                    driveCache.remove(fileId);
                    try { Thread.sleep(250); } catch (InterruptedException ignored) {}
                    continue;
                }
                break;
            } catch (DriveQuotaException dq) {
                if (conn != null) conn.disconnect();
                driveCache.remove(fileId);
                JSONObject errJson = new JSONObject();
                errJson.put("error", dq.getMessage());
                errJson.put("code", "GDRIVE_QUOTA_EXCEEDED");
                errJson.put("previewUrl", dq.previewUrl);
                sendJson(out, 429, errJson.toString());
                return;
            } catch (Exception ex) {
                lastErr = ex;
                if (conn != null) conn.disconnect();
                driveCache.remove(fileId);
                if (attempt == 0) {
                    try { Thread.sleep(250); } catch (InterruptedException ignored) {}
                    continue;
                }
                throw ex;
            }
        }
        if (conn == null && lastErr != null) throw lastErr;

        proxyUpstreamConnection(conn, getMimeType(name, "video/mp4"), out);
    }

    private void handleGDriveSubtitle(String fileId, Map<String, String> query, Map<String, String> headers, OutputStream out) throws Exception {
        String name = query.getOrDefault("name", "subtitle.srt");
        String apiKey = headerOrQuery(headers, query, "x-gdrive-api-key", "apiKey");
        String oauthToken = resolveOAuthToken(headers, query);

        HttpURLConnection conn;
        if (!apiKey.isEmpty() || !oauthToken.isEmpty()) {
            String u = "https://www.googleapis.com/drive/v3/files/" + urlEncode(fileId) + "?alt=media&supportsAllDrives=true" +
                (oauthToken.isEmpty() && !apiKey.isEmpty() ? "&key=" + urlEncode(apiKey) : "");
            conn = openConnFollowAll(u, oauthToken, null, null);
        } else {
            conn = openPublicDriveDownload(fileId, null);
        }
        try {
            String raw = readAllUtf8(conn.getInputStream());
            sendText(out, 200, "text/vtt; charset=utf-8", convertToWebVtt(raw, getExtension(name)));
        } finally {
            conn.disconnect();
        }
    }

    private HttpURLConnection openPublicDriveDownload(String fileId, String rangeHeader) throws Exception {
        ResolvedDownload cached = driveCache.get(fileId);
        if (cached != null && cached.expiresAt > System.currentTimeMillis()) {
            HttpURLConnection c = openConnFollowAll(cached.url, "", cached.cookies, rangeHeader);
            String ct = c.getContentType();
            if (c.getResponseCode() < 400 && (ct == null || !ct.toLowerCase(Locale.US).contains("text/html"))) {
                return c;
            }
            c.disconnect();
            driveCache.remove(fileId);
        }

        String initUrl = "https://drive.usercontent.google.com/download?id=" + urlEncode(fileId) + "&export=download&confirm=t";
        HttpURLConnection first = openConnFollowAll(initUrl, "", null, rangeHeader);
        String ct = first.getContentType();
        if (ct == null || !ct.toLowerCase(Locale.US).contains("text/html")) {
            if (first.getResponseCode() < 400) {
                driveCache.put(fileId, new ResolvedDownload(first.getURL().toString(), null, System.currentTimeMillis() + DRIVE_CACHE_TTL_MS));
            }
            return first;
        }

        String html = readAllUtf8(first.getInputStream());
        List<String> setCookies = first.getHeaderFields().get("Set-Cookie");
        StringBuilder cookieJoin = new StringBuilder();
        if (setCookies != null) {
            for (String sc : setCookies) {
                int semi = sc.indexOf(';');
                if (cookieJoin.length() > 0) cookieJoin.append("; ");
                cookieJoin.append(semi > 0 ? sc.substring(0, semi) : sc);
            }
        }
        String cookieStr = cookieJoin.toString();
        first.disconnect();

        Matcher formM = Pattern.compile("<form[^>]*id=\"download-form\"[^>]*action=\"([^\"]+)\"", Pattern.CASE_INSENSITIVE).matcher(html);
        if (formM.find()) {
            StringBuilder action = new StringBuilder(decodeHtml(formM.group(1)));
            char sep = action.indexOf("?") >= 0 ? '&' : '?';
            Matcher inpM = Pattern.compile("<input[^>]*type=\"hidden\"[^>]*name=\"([^\"]+)\"[^>]*value=\"([^\"]*)\"", Pattern.CASE_INSENSITIVE).matcher(html);
            while (inpM.find()) {
                action.append(sep).append(urlEncode(inpM.group(1))).append("=").append(urlEncode(decodeHtml(inpM.group(2))));
                sep = '&';
            }
            String confirmedUrl = action.toString();
            driveCache.put(fileId, new ResolvedDownload(confirmedUrl, cookieStr, System.currentTimeMillis() + DRIVE_CACHE_TTL_MS));
            return openConnFollowAll(confirmedUrl, "", cookieStr, rangeHeader);
        }

        Matcher errM = Pattern.compile("<p[^>]*class=\"uc-error-caption\"[^>]*>([\\s\\S]*?)</p>", Pattern.CASE_INSENSITIVE).matcher(html);
        if (errM.find()) {
            String caption = decodeHtml(errM.group(1).replaceAll("<[^>]+>", " ").replaceAll("\\s+", " ").trim());
            String low = caption.toLowerCase(Locale.US);
            if (low.contains("can't view or download") || low.contains("too many users") || low.contains("quota")) {
                throw new DriveQuotaException("Google Drive error: " + caption, fileId);
            }
            throw new IOException("Google Drive error: " + caption);
        }

        String plainHtml = decodeHtml(html.replaceAll("<[^>]+>", " ").replaceAll("\\s+", " ")).toLowerCase(Locale.US);
        if (plainHtml.contains("too many users have viewed or downloaded") ||
            plainHtml.contains("download quota exceeded") ||
            plainHtml.contains("can't view or download this file")) {
            throw new DriveQuotaException("Google Drive temporary download quota exceeded for this file.", fileId);
        }

        throw new IOException("Google Drive returned HTML instead of video bytes. Check link permissions.");
    }

    // --- Remote URL / Web Directory ---

    private void handleRemoteUrlList(String sourceId, String targetUrl, OutputStream out) throws Exception {
        if (targetUrl == null || targetUrl.isEmpty()) {
            sendJsonError(out, 400, "Missing url");
            return;
        }
        URL parsed = new URL(targetUrl);
        if (isVideoFilename(parsed.getPath()) || targetUrl.toLowerCase(Locale.US).contains(".m3u8")) {
            String fname = urlDecode(new File(parsed.getPath()).getName());
            if (fname.isEmpty()) fname = "Remote Video.mp4";
            JSONObject v = new JSONObject();
            v.put("id", "url:" + targetUrl);
            v.put("sourceId", sourceId);
            v.put("sourceKind", "url");
            v.put("name", fname);
            v.put("kind", "video");
            v.put("path", targetUrl);
            v.put("parentPath", targetUrl);
            v.put("extension", getExtension(fname));
            v.put("mimeType", getMimeType(fname, "video/mp4"));
            v.put("streamUrl", targetUrl.toLowerCase(Locale.US).endsWith(".m3u8") ? targetUrl : "/api/url/stream?url=" + urlEncode(targetUrl));
            JSONArray entries = new JSONArray();
            entries.put(v);
            JSONObject resp = new JSONObject();
            resp.put("entries", entries);
            resp.put("subtitles", new JSONArray());
            sendJson(out, 200, resp.toString());
            return;
        }

        HttpURLConnection conn = openConn(targetUrl, "", null);
        String html = readAllUtf8(conn.getInputStream());
        Matcher m = Pattern.compile("<a[^>]*href=\"([^\"]+)\"[^>]*>([\\s\\S]*?)</a>", Pattern.CASE_INSENSITIVE).matcher(html);
        List<JSONObject> folders = new ArrayList<>();
        List<JSONObject> videos = new ArrayList<>();
        List<JSONObject> subs = new ArrayList<>();
        Set<String> seen = new HashSet<>();

        while (m.find()) {
            String rawHref = decodeHtml(m.group(1)).trim();
            if (rawHref.isEmpty() || rawHref.startsWith("?") || rawHref.startsWith("#") || "../".equals(rawHref) || "/".equals(rawHref)) continue;
            URL resolved = new URL(parsed, rawHref);
            String href = resolved.toString();
            if (href.equals(targetUrl) || !seen.add(href)) continue;

            String label = decodeHtml(m.group(2).replaceAll("<[^>]+>", "").trim());
            String pathName = urlDecode(new File(resolved.getPath().replaceAll("/$", "")).getName());
            String name = !label.isEmpty() && !"..".equals(label) ? label.replaceAll("/$", "") : pathName;

            if (rawHref.endsWith("/")) {
                JSONObject f = new JSONObject();
                f.put("id", "url:" + href);
                f.put("sourceId", sourceId);
                f.put("sourceKind", "url");
                f.put("name", name);
                f.put("kind", "folder");
                f.put("path", href);
                f.put("parentPath", targetUrl);
                folders.add(f);
            } else if (isVideoFilename(pathName)) {
                String ext = getExtension(pathName);
                JSONObject v = new JSONObject();
                v.put("id", "url:" + href);
                v.put("sourceId", sourceId);
                v.put("sourceKind", "url");
                v.put("name", pathName);
                v.put("kind", "video");
                v.put("path", href);
                v.put("parentPath", targetUrl);
                v.put("extension", ext);
                v.put("mimeType", getMimeType(pathName, "video/mp4"));
                v.put("streamUrl", ".m3u8".equals(ext) ? href : "/api/url/stream?url=" + urlEncode(href));
                videos.add(v);
            } else if (isSubtitleFilename(pathName)) {
                String ext = getExtension(pathName);
                JSONObject s = new JSONObject();
                s.put("id", "url:" + href);
                s.put("label", pathName);
                s.put("language", "en");
                s.put("url", "/api/url/subtitle?url=" + urlEncode(href));
                s.put("format", ".vtt".equals(ext) ? "vtt" : ".ass".equals(ext) || ".ssa".equals(ext) ? "ass" : "srt");
                subs.add(s);
            } else if (!pathName.isEmpty()) {
                String ext = getExtension(pathName);
                JSONObject v = new JSONObject();
                v.put("id", "url:" + href);
                v.put("sourceId", sourceId);
                v.put("sourceKind", "url");
                v.put("name", pathName);
                v.put("kind", "other");
                v.put("path", href);
                v.put("parentPath", targetUrl);
                v.put("extension", ext);
                v.put("mimeType", getMimeType(pathName, "application/octet-stream"));
                v.put("streamUrl", "/api/url/stream?url=" + urlEncode(href));
                videos.add(v);
            }
        }
        sendOrganizedDirectory(targetUrl, folders, videos, subs, out);
    }

    private void handleRemoteStream(String targetUrl, Map<String, String> headers, OutputStream out) throws Exception {
        if (targetUrl == null || targetUrl.isEmpty()) {
            sendJsonError(out, 400, "Missing url");
            return;
        }
        HttpURLConnection conn = openConn(targetUrl, "", headers.get("range"));
        proxyUpstreamConnection(conn, getMimeType(targetUrl, "video/mp4"), out);
    }

    private void handleRemoteSubtitle(String targetUrl, OutputStream out) throws Exception {
        HttpURLConnection conn = openConn(targetUrl, "", null);
        String raw = readAllUtf8(conn.getInputStream());
        sendText(out, 200, "text/vtt; charset=utf-8", convertToWebVtt(raw, getExtension(targetUrl)));
    }

    // --- Web Subtitle Search & Proxy ---

    private static final Set<String> SUB_NOISE_TOKENS = new HashSet<>(Arrays.asList(
        "1080p", "720p", "480p", "360p", "2160p", "4k", "8k", "uhd", "hd", "sd",
        "bluray", "blu-ray", "bdrip", "brrip", "webrip", "web-dl", "webdl", "web",
        "hdrip", "dvdrip", "hdtv", "cam", "ts", "tc", "remux", "proper", "repack",
        "extended", "unrated", "directors", "cut", "theatrical", "imax", "nf", "amzn",
        "x264", "x265", "h264", "h265", "hevc", "avc", "xvid", "divx", "10bit", "8bit",
        "hdr", "hdr10", "dv", "dolby", "atmos", "aac", "ac3", "eac3", "dts", "ddp5",
        "truehd", "flac", "mp3", "5.1", "7.1", "2.0", "yts", "yify", "rarbg", "sparks",
        "evo", "fgt", "psa", "etrg", "ganool", "shaanig", "mkv", "mp4", "avi", "mov",
        "dual", "audio", "hindi", "english", "eng", "esub", "esubs", "hc", "sub", "subs"
    ));

    private static String mapLangName(String code) {
        switch (code.toLowerCase(Locale.US)) {
            case "eng": case "en": return "English";
            case "spa": case "es": return "Spanish";
            case "fre": case "fra": case "fr": return "French";
            case "ger": case "deu": case "de": return "German";
            case "ita": case "it": return "Italian";
            case "por": case "pt": return "Portuguese";
            case "pob": return "Portuguese (BR)";
            case "hin": case "hi": return "Hindi";
            case "tam": case "ta": return "Tamil";
            case "tel": case "te": return "Telugu";
            case "mal": case "ml": return "Malayalam";
            case "ben": case "bn": return "Bengali";
            case "ara": case "ar": return "Arabic";
            case "rus": case "ru": return "Russian";
            case "jpn": case "ja": return "Japanese";
            case "kor": case "ko": return "Korean";
            case "chi": case "zho": case "zh": return "Chinese";
            case "tur": case "tr": return "Turkish";
            case "dut": case "nld": return "Dutch";
            case "ind": case "id": return "Indonesian";
            case "vie": return "Vietnamese";
            case "tha": return "Thai";
            case "pol": return "Polish";
            case "swe": return "Swedish";
            default: return code.toUpperCase(Locale.US);
        }
    }

    private void handleWebSubtitleSearch(String rawQuery, OutputStream out) throws Exception {
        if (rawQuery == null || rawQuery.trim().isEmpty()) {
            JSONObject empty = new JSONObject();
            empty.put("parsedTitle", "");
            empty.put("subtitles", new JSONArray());
            sendJson(out, 200, empty.toString());
            return;
        }

        String noExt = rawQuery.replaceAll("\\.[a-zA-Z0-9]{2,5}$", "");
        String cleaned = noExt
            .replaceAll("[\\[\\(][^\\]\\)]*[\\]\\)]", " ")
            .replaceAll("[._+]+", " ")
            .replaceAll("\\s+", " ")
            .trim();

        int season = -1;
        int episode = -1;
        Matcher seM = Pattern.compile("\\bS(\\d{1,2})\\s*E(\\d{1,2})\\b", Pattern.CASE_INSENSITIVE).matcher(cleaned);
        if (!seM.find()) {
            seM = Pattern.compile("\\b(\\d{1,2})x(\\d{1,2})\\b", Pattern.CASE_INSENSITIVE).matcher(cleaned);
            if (!seM.find()) seM = null;
        }
        if (seM != null) {
            season = Integer.parseInt(seM.group(1));
            episode = Integer.parseInt(seM.group(2));
            String before = cleaned.substring(0, seM.start()).trim();
            if (before.length() >= 2) cleaned = before;
        }

        int year = -1;
        Matcher yrM = Pattern.compile("\\b(19\\d{2}|20\\d{2})\\b").matcher(cleaned);
        if (yrM.find()) {
            year = Integer.parseInt(yrM.group(1));
            String beforeY = cleaned.substring(0, yrM.start()).trim();
            if (beforeY.length() >= 2) cleaned = beforeY;
        }

        StringBuilder titleSb = new StringBuilder();
        for (String w : cleaned.split("\\s+")) {
            if (w.isEmpty()) continue;
            String low = w.toLowerCase(Locale.US).replaceAll("[^a-z0-9-]", "");
            if (SUB_NOISE_TOKENS.contains(low)) {
                if (titleSb.length() > 0) break;
                continue;
            }
            if (titleSb.length() > 0) titleSb.append(' ');
            titleSb.append(w);
        }
        String queryTitle = (titleSb.length() > 0 ? titleSb.toString() : noExt).replaceAll("[-:\\s]+$", "").trim();
        if (queryTitle.isEmpty()) {
            JSONObject empty = new JSONObject();
            empty.put("parsedTitle", "");
            empty.put("subtitles", new JSONArray());
            sendJson(out, 200, empty.toString());
            return;
        }

        Set<String> fileTokens = new HashSet<>();
        for (String t : noExt.toLowerCase(Locale.US).split("[^a-z0-9]+")) {
            if (t.length() >= 2) fileTokens.add(t);
        }

        String suggestUrl = "https://v3.sg.media-imdb.com/suggestion/x/" + urlEncode(queryTitle.toLowerCase(Locale.US)) + ".json";
        HttpURLConnection imdbConn = openConn(suggestUrl, "", null);
        if (imdbConn.getResponseCode() != 200) {
            sendJsonError(out, 400, "Subtitle title lookup failed (" + imdbConn.getResponseCode() + ")");
            return;
        }
        JSONObject imdbJson = new JSONObject(readAllUtf8(imdbConn.getInputStream()));
        JSONArray dArr = imdbJson.optJSONArray("d");
        List<JSONObject> candidates = new ArrayList<>();
        if (dArr != null) {
            for (int i = 0; i < dArr.length(); i++) {
                JSONObject item = dArr.optJSONObject(i);
                if (item != null && item.optString("id", "").startsWith("tt")) {
                    candidates.add(item);
                }
            }
        }

        if (candidates.isEmpty()) {
            JSONObject resp = new JSONObject();
            resp.put("parsedTitle", queryTitle);
            resp.put("subtitles", new JSONArray());
            sendJson(out, 200, resp.toString());
            return;
        }

        boolean isSeriesQuery = season >= 0 && episode >= 0;
        JSONObject best = candidates.get(0);
        int bestScore = -1;
        for (JSONObject c : candidates) {
            int sc = 0;
            String qid = c.optString("qid", "");
            boolean isTv = "tvSeries".equals(qid) || "tvMiniSeries".equals(qid);
            if (isSeriesQuery && isTv) sc += 10;
            if (!isSeriesQuery && !isTv) sc += 4;
            if (year > 0 && c.optInt("y", -1) == year) sc += 8;
            if (queryTitle.equalsIgnoreCase(c.optString("l", ""))) sc += 6;
            if (sc > bestScore) {
                bestScore = sc;
                best = c;
            }
        }

        String imdbId = best.getString("id");
        String matchedTitle = best.optString("l", queryTitle);
        int matchedYear = best.optInt("y", 0);
        boolean isTvMatch = isSeriesQuery || "tvSeries".equals(best.optString("qid")) || "tvMiniSeries".equals(best.optString("qid"));
        String stremioPath = (isTvMatch && season >= 0 && episode >= 0)
            ? ("series/" + imdbId + ":" + season + ":" + episode + ".json")
            : ("movie/" + imdbId + ".json");

        HttpURLConnection subConn = openConn("https://opensubtitles-v3.strem.io/subtitles/" + stremioPath, "", null);
        JSONArray finalSubs = new JSONArray();
        if (subConn.getResponseCode() == 200) {
            JSONObject subJson = new JSONObject(readAllUtf8(subConn.getInputStream()));
            JSONArray rawSubs = subJson.optJSONArray("subtitles");
            if (rawSubs != null) {
                List<Object[]> scored = new ArrayList<>();
                for (int i = 0; i < rawSubs.length(); i++) {
                    JSONObject s = rawSubs.optJSONObject(i);
                    if (s == null) continue;
                    String dlUrl = s.optString("url", "");
                    if (dlUrl.isEmpty()) continue;
                    String langCode = s.optString("lang", "eng").toLowerCase(Locale.US);
                    String langName = mapLangName(langCode);
                    String subName = s.optString("subtitleFileName", "");
                    String relName = s.optString("movieReleaseName", "");
                    String label = !subName.isEmpty() ? subName : (!relName.isEmpty() ? relName : (matchedTitle + "." + langCode + ".srt"));

                    int mScore = ("eng".equals(langCode) || "en".equals(langCode)) ? 10 : 0;
                    for (String t : (subName + " " + relName).toLowerCase(Locale.US).split("[^a-z0-9]+")) {
                        if (t.length() >= 2 && fileTokens.contains(t)) mScore += 3;
                    }

                    JSONObject track = new JSONObject();
                    track.put("id", "websub:" + s.optString("id", String.valueOf(i)) + ":" + langCode);
                    track.put("label", label);
                    track.put("language", langCode);
                    track.put("languageName", langName);
                    track.put("url", "/api/subtitles/fetch?url=" + urlEncode(dlUrl));
                    track.put("format", "srt");
                    track.put("source", "web");
                    scored.add(new Object[]{mScore, i, track});
                }

                Collections.sort(scored, (a, b) -> {
                    int cmp = Integer.compare((Integer) b[0], (Integer) a[0]);
                    return cmp != 0 ? cmp : Integer.compare((Integer) a[1], (Integer) b[1]);
                });

                Set<String> seen = new HashSet<>();
                for (Object[] row : scored) {
                    JSONObject track = (JSONObject) row[2];
                    String key = track.optString("language") + ":" + track.optString("label").toLowerCase(Locale.US);
                    if (seen.add(key)) {
                        finalSubs.put(track);
                        if (finalSubs.length() >= 40) break;
                    }
                }
            }
        }

        JSONObject resp = new JSONObject();
        resp.put("parsedTitle", queryTitle);
        resp.put("matchedTitle", matchedTitle);
        if (matchedYear > 0) resp.put("matchedYear", matchedYear);
        resp.put("imdbId", imdbId);
        resp.put("subtitles", finalSubs);
        sendJson(out, 200, resp.toString());
    }

    private void handleWebSubtitleFetch(String targetUrl, OutputStream out) throws Exception {
        if (targetUrl == null || targetUrl.isEmpty()) {
            sendText(out, 400, "text/plain", "Missing url");
            return;
        }
        HttpURLConnection conn = openConn(targetUrl, "", null);
        if (conn.getResponseCode() >= 400) {
            sendText(out, conn.getResponseCode(), "text/plain", "Subtitle download failed");
            return;
        }
        String raw = readAllUtf8(conn.getInputStream());
        sendText(out, 200, "text/vtt; charset=utf-8", convertToWebVtt(raw, ".srt"));
    }

    // --- GitHub OTA Manifest Check ---

    private void handleOtaCheck(OutputStream out) {
        final String repo = "marvel-g/marvels-player";
        try {
            String directUrl = "https://github.com/" + repo + "/releases/latest/download/ota-manifest.json?t=" + System.currentTimeMillis();
            HttpURLConnection conn = openConnFollowAll(directUrl);
            if (conn.getResponseCode() == 200) {
                JSONObject manifest = new JSONObject(readAllUtf8(conn.getInputStream()));
                JSONObject resp = new JSONObject();
                resp.put("manifest", manifest);
                sendJson(out, 200, resp.toString());
                return;
            }

            HttpURLConnection apiConn = openConnFollowAll("https://api.github.com/repos/" + repo + "/releases/latest");
            apiConn.setRequestProperty("Accept", "application/vnd.github+json");
            if (apiConn.getResponseCode() == 200) {
                JSONObject rel = new JSONObject(readAllUtf8(apiConn.getInputStream()));
                JSONArray assets = rel.optJSONArray("assets");
                String manifestUrl = "";
                String bundleUrl = "";
                String apkUrl = "";
                if (assets != null) {
                    for (int i = 0; i < assets.length(); i++) {
                        JSONObject a = assets.optJSONObject(i);
                        if (a == null) continue;
                        String n = a.optString("name", "");
                        String dl = a.optString("browser_download_url", "");
                        if ("ota-manifest.json".equals(n)) manifestUrl = dl;
                        else if ("ota-bundle.zip".equals(n)) bundleUrl = dl;
                        else if (n.endsWith(".apk")) apkUrl = dl;
                    }
                }
                if (!manifestUrl.isEmpty()) {
                    HttpURLConnection mConn = openConnFollowAll(manifestUrl);
                    if (mConn.getResponseCode() == 200) {
                        JSONObject manifest = new JSONObject(readAllUtf8(mConn.getInputStream()));
                        JSONObject resp = new JSONObject();
                        resp.put("manifest", manifest);
                        sendJson(out, 200, resp.toString());
                        return;
                    }
                }
                String tag = rel.optString("tag_name", "1.0.0").replaceFirst("^[vV]", "");
                Matcher numM = Pattern.compile("(\\d+)$").matcher(tag);
                int buildNum = numM.find() ? Integer.parseInt(numM.group(1)) : 1;
                JSONObject manifest = new JSONObject();
                manifest.put("version", tag);
                manifest.put("buildNumber", buildNum);
                manifest.put("minNativeVersion", 1);
                manifest.put("notes", rel.optString("body", rel.optString("name", "")));
                manifest.put("publishedAt", rel.optString("published_at", ""));
                if (!bundleUrl.isEmpty()) manifest.put("bundleUrl", bundleUrl);
                if (!apkUrl.isEmpty()) manifest.put("apkUrl", apkUrl);
                JSONObject resp = new JSONObject();
                resp.put("manifest", manifest);
                sendJson(out, 200, resp.toString());
                return;
            }
        } catch (Exception e) {
            Log.d(TAG, "OTA check skipped/offline: " + e.getMessage());
        }
        try {
            JSONObject resp = new JSONObject();
            resp.put("manifest", JSONObject.NULL);
            sendJson(out, 200, resp.toString());
        } catch (Exception ignored) {}
    }

    private HttpURLConnection openConnFollowAll(String urlStr) throws IOException {
        return openConnFollowAll(urlStr, "", null, null);
    }

    private HttpURLConnection openConnFollowAll(String urlStr, String bearerToken, String initialCookies, String rangeHeader) throws IOException {
        String current = urlStr;
        String initialHost = new URL(urlStr).getHost();
        Map<String, String> cookieJar = new java.util.LinkedHashMap<>();
        if (initialCookies != null && !initialCookies.isEmpty()) {
            for (String pair : initialCookies.split(";")) {
                int eq = pair.indexOf('=');
                if (eq > 0) {
                    cookieJar.put(pair.substring(0, eq).trim(), pair.substring(eq + 1).trim());
                }
            }
        }

        for (int i = 0; i < 8; i++) {
            URL parsedCurrent = new URL(current);
            String tokenForHost = parsedCurrent.getHost().equalsIgnoreCase(initialHost) ? bearerToken : "";
            StringBuilder cookieHeader = new StringBuilder();
            for (Map.Entry<String, String> entry : cookieJar.entrySet()) {
                if (cookieHeader.length() > 0) cookieHeader.append("; ");
                cookieHeader.append(entry.getKey()).append('=').append(entry.getValue());
            }

            HttpURLConnection conn = openConnWithCookies(current, cookieHeader.toString(), tokenForHost, rangeHeader);
            conn.setInstanceFollowRedirects(false);
            int code = conn.getResponseCode();

            List<String> setCookies = conn.getHeaderFields().get("Set-Cookie");
            if (setCookies != null) {
                for (String sc : setCookies) {
                    int semi = sc.indexOf(';');
                    String kv = semi > 0 ? sc.substring(0, semi) : sc;
                    int eq = kv.indexOf('=');
                    if (eq > 0) {
                        cookieJar.put(kv.substring(0, eq).trim(), kv.substring(eq + 1).trim());
                    }
                }
            }

            if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                String loc = conn.getHeaderField("Location");
                conn.disconnect();
                if (loc == null || loc.isEmpty()) return conn;
                current = new URL(parsedCurrent, loc).toString();
                continue;
            }
            return conn;
        }
        return openConnWithCookies(current, "", "", rangeHeader);
    }

    // --- HTTP helpers ---

    private HttpURLConnection openConn(String urlStr, String bearerToken, String rangeHeader) throws IOException {
        HttpURLConnection conn = (HttpURLConnection) new URL(urlStr).openConnection();
        conn.setInstanceFollowRedirects(true);
        conn.setConnectTimeout(15000);
        conn.setReadTimeout(60000);
        conn.setRequestProperty("User-Agent", BROWSER_UA);
        if (bearerToken != null && !bearerToken.isEmpty()) {
            conn.setRequestProperty("Authorization", "Bearer " + bearerToken);
        }
        if (rangeHeader != null && !rangeHeader.isEmpty()) {
            conn.setRequestProperty("Range", rangeHeader);
        }
        return conn;
    }

    private HttpURLConnection openConnWithCookies(String urlStr, String cookies, String bearerToken, String rangeHeader) throws IOException {
        HttpURLConnection conn = openConn(urlStr, bearerToken, rangeHeader);
        if (cookies != null && !cookies.isEmpty()) {
            conn.setRequestProperty("Cookie", cookies);
        }
        return conn;
    }

    private HttpURLConnection openConnWithCookies(String urlStr, String cookies, String rangeHeader) throws IOException {
        return openConnWithCookies(urlStr, cookies, "", rangeHeader);
    }

    private void proxyUpstreamConnection(HttpURLConnection conn, String fallbackMime, OutputStream out) throws IOException {
        InputStream stream = null;
        try {
            int status = conn.getResponseCode();
            stream = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
            String ct = conn.getContentType();
            if (ct == null || "application/octet-stream".equals(ct) || "binary/octet-stream".equals(ct)) {
                ct = fallbackMime;
            }
            StringBuilder hdr = new StringBuilder();
            String reason = status == 206 ? "Partial Content" : status == 200 ? "OK" : "Response";
            hdr.append("HTTP/1.1 ").append(status).append(' ').append(reason).append("\r\n");
            hdr.append(corsHeaders());
            hdr.append("Content-Type: ").append(ct).append("\r\n");
            hdr.append("Accept-Ranges: bytes\r\n");
            long cl = conn.getContentLengthLong();
            if (cl >= 0) hdr.append("Content-Length: ").append(cl).append("\r\n");
            String cr = conn.getHeaderField("Content-Range");
            if (cr != null) hdr.append("Content-Range: ").append(cr).append("\r\n");
            hdr.append("Connection: close\r\n\r\n");
            out.write(hdr.toString().getBytes(StandardCharsets.US_ASCII));

            if (stream != null) {
                byte[] buf = new byte[65536];
                int n;
                while ((n = stream.read(buf)) >= 0) {
                    out.write(buf, 0, n);
                }
            }
            out.flush();
        } finally {
            if (stream != null) {
                try { stream.close(); } catch (Exception ignored) {}
            }
            conn.disconnect();
        }
    }

    private void sendUnknownSizeStream(OutputStream out, String mime, InputStream is) throws IOException {
        String hdr = "HTTP/1.1 200 OK\r\n" +
            corsHeaders() +
            "Content-Type: " + mime + "\r\n" +
            "Connection: close\r\n\r\n";
        out.write(hdr.getBytes(StandardCharsets.US_ASCII));
        byte[] buf = new byte[65536];
        int n;
        while ((n = is.read(buf)) >= 0) {
            out.write(buf, 0, n);
        }
        out.flush();
    }

    private static String corsHeaders() {
        return "Access-Control-Allow-Origin: *\r\n" +
            "Access-Control-Allow-Methods: GET, POST, DELETE, OPTIONS\r\n" +
            "Access-Control-Allow-Headers: *\r\n";
    }

    private static void sendCorsEmpty(OutputStream out, int status) throws IOException {
        String hdr = "HTTP/1.1 " + status + " No Content\r\n" + corsHeaders() + "Connection: close\r\n\r\n";
        out.write(hdr.getBytes(StandardCharsets.US_ASCII));
        out.flush();
    }

    private static void sendJson(OutputStream out, int status, String json) throws IOException {
        sendText(out, status, "application/json; charset=utf-8", json);
    }

    private static void sendJsonError(OutputStream out, int status, String message) {
        try {
            JSONObject err = new JSONObject();
            err.put("error", message);
            sendJson(out, status, err.toString());
        } catch (Exception ignored) {}
    }

    private static void sendText(OutputStream out, int status, String contentType, String text) throws IOException {
        byte[] bytes = text.getBytes(StandardCharsets.UTF_8);
        String hdr = "HTTP/1.1 " + status + " OK\r\n" +
            corsHeaders() +
            "Content-Type: " + contentType + "\r\n" +
            "Content-Length: " + bytes.length + "\r\n" +
            "Connection: close\r\n\r\n";
        out.write(hdr.getBytes(StandardCharsets.US_ASCII));
        out.write(bytes);
        out.flush();
    }

    private static String readLine(InputStream in) throws IOException {
        ByteArrayOutputStream baos = new ByteArrayOutputStream();
        int b;
        while ((b = in.read()) != -1) {
            if (b == '\n') break;
            if (b != '\r') baos.write(b);
        }
        if (b == -1 && baos.size() == 0) return null;
        return baos.toString("UTF-8");
    }

    private static String readAllUtf8(InputStream is) throws IOException {
        if (is == null) return "";
        BufferedReader br = new BufferedReader(new InputStreamReader(is, StandardCharsets.UTF_8));
        StringBuilder sb = new StringBuilder();
        char[] buf = new char[8192];
        int n;
        while ((n = br.read(buf)) >= 0) {
            sb.append(buf, 0, n);
        }
        return sb.toString();
    }

    private static Map<String, String> parseQuery(String q) {
        Map<String, String> map = new HashMap<>();
        if (q == null || q.isEmpty()) return map;
        for (String pair : q.split("&")) {
            int eq = pair.indexOf('=');
            if (eq > 0) {
                map.put(urlDecode(pair.substring(0, eq)), urlDecode(pair.substring(eq + 1)));
            }
        }
        return map;
    }

    private static String urlEncode(String s) {
        try {
            return URLEncoder.encode(s, "UTF-8").replace("+", "%20");
        } catch (Exception e) {
            return s;
        }
    }

    private static String urlDecode(String s) {
        try {
            return URLDecoder.decode(s, "UTF-8");
        } catch (Exception e) {
            return s;
        }
    }

    private static String headerOrEmpty(Map<String, String> headers, String key) {
        String v = headers.get(key.toLowerCase(Locale.US));
        return v != null ? v.trim() : "";
    }

    private static String headerOrQuery(Map<String, String> headers, Map<String, String> query, String hKey, String qKey) {
        String v = headerOrEmpty(headers, hKey);
        if (!v.isEmpty()) return v;
        String qv = query.get(qKey);
        return qv != null ? qv.trim() : "";
    }

    private static String extractQueryParam(String url, String key) {
        Matcher m = Pattern.compile("[?&]" + Pattern.quote(key) + "=([^&#]+)").matcher(url);
        return m.find() ? urlDecode(m.group(1)) : "";
    }

    private static String[] parseGoogleDriveInput(String input) {
        Matcher folderM = Pattern.compile("(?:/folders/|folderview\\?id=)([a-zA-Z0-9_-]{10,})").matcher(input);
        if (folderM.find()) return new String[]{folderM.group(1), "folder"};

        Matcher filePathM = Pattern.compile("/file/d/([a-zA-Z0-9_-]{10,})").matcher(input);
        if (filePathM.find()) return new String[]{filePathM.group(1), "file"};

        Matcher idParamM = Pattern.compile("[?&]id=([a-zA-Z0-9_-]{10,})").matcher(input);
        if (idParamM.find()) {
            if (input.contains("folderview") || input.contains("/folders/")) {
                return new String[]{idParamM.group(1), "folder"};
            }
            return new String[]{idParamM.group(1), "unknown"};
        }
        if (input.matches("^[a-zA-Z0-9_-]{15,64}$")) return new String[]{input, "unknown"};
        return null;
    }

    private static String getExtension(String filename) {
        String clean = filename.split("\\?")[0].split("#")[0];
        int dot = clean.lastIndexOf('.');
        return dot >= 0 ? clean.substring(dot).toLowerCase(Locale.US) : "";
    }

    private static String getBaseName(String filename) {
        String ext = getExtension(filename);
        return ext.isEmpty() ? filename : filename.substring(0, filename.length() - ext.length());
    }

    private static boolean isVideoFilename(String name) {
        return VIDEO_EXTS.contains(getExtension(name));
    }

    private static boolean isSubtitleFilename(String name) {
        return SUBTITLE_EXTS.contains(getExtension(name));
    }

    private static String getMimeType(String filename, String fallback) {
        switch (getExtension(filename)) {
            case ".mp4": case ".m4v": return "video/mp4";
            case ".webm": return "video/webm";
            case ".mkv": return "video/x-matroska";
            case ".mov": return "video/quicktime";
            case ".avi": return "video/x-msvideo";
            case ".m3u8": return "application/vnd.apple.mpegurl";
            case ".vtt": return "text/vtt";
            default: return fallback;
        }
    }

    private static String decodeHtml(String s) {
        return s.replace("&amp;", "&")
            .replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&quot;", "\"")
            .replace("&#39;", "'")
            .replace("&#x27;", "'");
    }

    private static String convertToWebVtt(String raw, String ext) {
        String normalized = raw.replace("\uFEFF", "").replace("\r\n", "\n").replace("\r", "\n");
        if (normalized.trim().startsWith("WEBVTT")) return normalized;
        if (".srt".equals(ext)) {
            StringBuilder out = new StringBuilder("WEBVTT\n\n");
            String[] lines = normalized.split("\n");
            for (int i = 0; i < lines.length; i++) {
                String line = lines[i];
                if (line.matches("^\\d{1,2}:\\d{2}:\\d{2},\\d{3}\\s+-->\\s+\\d{1,2}:\\d{2}:\\d{2},\\d{3}.*")) {
                    out.append(line.replace(',', '.')).append('\n');
                } else if (line.trim().matches("^\\d+$") && i + 1 < lines.length && lines[i + 1].contains("-->")) {
                    continue;
                } else {
                    out.append(line).append('\n');
                }
            }
            return out.toString();
        }
        return "WEBVTT\n\n" + normalized;
    }
}
