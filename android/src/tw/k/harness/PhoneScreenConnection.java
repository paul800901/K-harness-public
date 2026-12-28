package tw.k.harness;

import android.os.Handler;
import android.os.Looper;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.Closeable;
import java.io.IOException;
import java.io.InputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.nio.file.FileAlreadyExistsException;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Arrays;
import java.util.Base64;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executor;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

/** One authenticated driver stream per live run. A screen action is authorized again on the UI thread. */
final class PhoneScreenConnection {
    private static final int MAX_FRAME = 256 * 1024;
    private static final Map<String,PhoneScreenConnection> live = new HashMap<>();
    private static PhoneScreenConnection owner;
    private static final SecureRandom random = new SecureRandom();
    private final String id;
    private final PhoneBackend backend;
    interface Action { JSONObject use(PhoneAccessibilityService.Session screen, String tool, JSONObject args) throws Exception; }
    private final Executor ui;
    private final Action action;
    private final boolean filesEnabled;
    private final byte[] key = new byte[32];
    private final ServerSocket listener;
    private PhoneAccessibilityService.Session screen;
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private Socket peer;
    private boolean authenticated, pending;
    private long lastSeq;

    private PhoneScreenConnection(PhoneBackend backend, String id, boolean filesEnabled, boolean screenEnabled, Executor ui, Action action) throws IOException {
        this.backend = backend; this.id = id;
        this.filesEnabled = filesEnabled;
        this.screen = screenEnabled ? new PhoneAccessibilityService.Session() : null;
        this.ui = ui; this.action = action;
        random.nextBytes(key);
        listener = new ServerSocket(0, 4, InetAddress.getByAddress(new byte[]{127,0,0,1}));
    }

    static synchronized JSONObject open(PhoneBackend backend, String id, boolean filesEnabled, boolean screenEnabled) throws Exception {
        return open(backend, id, filesEnabled, screenEnabled && PhoneAccessibilityService.available(), task -> {
            if (!new Handler(Looper.getMainLooper()).post(task)) throw new IllegalStateException("手機畫面執行緒已停止。");
        }, PhoneAccessibilityService::use);
    }

    static synchronized JSONObject open(PhoneBackend backend, String id, boolean filesEnabled, boolean screenEnabled, Executor ui, Action action) throws Exception {
        if (!filesEnabled && !screenEnabled) throw new IllegalStateException("這個回合沒有可用的手機工具。");
        if (live.containsKey(id)) throw new IllegalStateException("這個回合已有手機工具連線。");
        PhoneScreenConnection c = new PhoneScreenConnection(backend, id, filesEnabled, screenEnabled, ui, action);
        JSONObject address = PhoneCodex.obj("port", c.listener.getLocalPort(), "nonce", encode(c.key), "filesEnabled",filesEnabled, "screenEnabled",screenEnabled);
        live.put(id, c);
        new Thread(c::serve, "k-phone-screen").start();
        return address;
    }

    static synchronized void revoke(String id) {
        PhoneScreenConnection c = live.remove(id);
        if (c == null) return;
        if (owner == c) owner = null;
        c.authenticated = false;
        Arrays.fill(c.key, (byte)0);
        close(c.listener);
        close(c.peer);
        c.io.shutdownNow();
    }

    static synchronized void disableScreens() {
        owner = null;
        for (PhoneScreenConnection c : live.values()) c.screen = null;
    }

    private void closeOwnConnection() {
        synchronized (PhoneScreenConnection.class) {
            if (live.get(id) == this) revoke(id);
        }
    }

    static synchronized void revokeAll() {
        for (String id : live.keySet().toArray(new String[0])) revoke(id);
    }

    private static void close(Closeable c) {
        try { if (c != null) c.close(); } catch (IOException ignored) {}
    }

    private static String encode(byte[] bytes) { return Base64.getEncoder().encodeToString(bytes); }

    private static String proof(byte[] key, String role, String id, String challenge, String client) throws Exception {
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(key, "HmacSHA256"));
        return encode(mac.doFinal((role + "\n" + id + "\n" + challenge + "\n" + client).getBytes(StandardCharsets.UTF_8)));
    }

    private static JSONObject read(InputStream in) throws Exception {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        for (int b; ; ) {
            b = in.read();
            if (b == -1) return null;
            if (b == '\n') return new JSONObject(StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(out.toByteArray())).toString());
            if (out.size() == MAX_FRAME) throw new IOException("frame size");
            out.write(b);
        }
    }

    private static void write(Socket socket, JSONObject value) throws IOException {
        byte[] frame = (value.toString() + '\n').getBytes(StandardCharsets.UTF_8);
        if (frame.length - 1 > MAX_FRAME) throw new IOException("frame size");
        socket.getOutputStream().write(frame);
    }

    private void serve() {
        long until = System.nanoTime() + TimeUnit.SECONDS.toNanos(45);
        try {
            while (!listener.isClosed()) {
                int remaining = (int)TimeUnit.NANOSECONDS.toMillis(until - System.nanoTime());
                if (remaining <= 0) return;
                listener.setSoTimeout(remaining);
                try (Socket candidate = listener.accept()) {
                    synchronized (PhoneScreenConnection.class) {
                        if (live.get(id) != this) return;
                        peer = candidate;
                    }
                    candidate.setSoTimeout(Math.min(remaining, 2500));
                    BufferedInputStream input = new BufferedInputStream(candidate.getInputStream());
                    if (!handshake(candidate, input)) continue;
                    listener.close();
                    candidate.setSoTimeout(0);
                    for (JSONObject msg; (msg = read(input)) != null; ) {
                        final long seq = msg.getLong("seq");
                        String tool = msg.getString("tool");
                        JSONObject args = msg.getJSONObject("args");
                        boolean file = "list_files".equals(tool) || "read_file".equals(tool) || "create_file".equals(tool);
                        Executor target;
                        synchronized (PhoneScreenConnection.class) {
                            if (live.get(id) != this || pending || seq != lastSeq + 1) return;
                            lastSeq = seq; pending = true;
                            target = file || screen == null ? io : ui;
                        }
                        target.execute(() -> runAction(seq, tool, args, file));
                    }
                    return;
                } catch (Exception malformed) {
                    // An unauthenticated local app cannot consume the driver's receipt or acquire the screen.
                    if (authenticated || listener.isClosed()) return;
                }
            }
        } catch (Exception ended) {
            // An expired handshake, EOF, or malformed authenticated stream revokes tools only.
        } finally { closeOwnConnection(); }
    }

    private boolean handshake(Socket socket, InputStream input) throws Exception {
        byte[] bytes = new byte[32];
        random.nextBytes(bytes);
        String challenge = encode(bytes);
        write(socket, PhoneCodex.obj("challenge",challenge));
        JSONObject response = read(input);
        if (response == null) return false;
        String client = response.optString("client", "");
        if (!client.matches("[A-Za-z0-9+/]{43}=")) return false;
        synchronized (PhoneScreenConnection.class) {
            if (live.get(id) != this) return false;
            String expected = proof(key, "driver", id, challenge, client);
            if (!MessageDigest.isEqual(expected.getBytes(StandardCharsets.US_ASCII), response.optString("proof").getBytes(StandardCharsets.US_ASCII))) return false;
            write(socket, PhoneCodex.obj("proof", proof(key, "app", id, challenge, client)));
            authenticated = true;
            Arrays.fill(key, (byte)0);
            return true;
        }
    }

    private void runAction(long seq, String tool, JSONObject args, boolean file) {
        // All callers that take both locks take the backend first, including stop and receipt delivery.
        synchronized (backend) {
            synchronized (PhoneScreenConnection.class) {
                if (!authenticated || live.get(id) != this || !pending || seq != lastSeq) return;
                try {
                    JSONObject reply;
                    try {
                        JSONObject data;
                        if (file) {
                            if (!filesEnabled) throw new IllegalStateException("這個回合未允許手機專案檔案工具。");
                            data = backend.useProjectFileTool(id,tool,args);
                        } else {
                            backend.projectForLiveRun(id);
                            if (screen == null) throw new IllegalStateException("這個回合未啟用手機畫面工具。");
                            if (owner != null && owner != this) throw new IllegalStateException("另一個手機對話正在使用畫面。");
                            owner = this;
                            data = action.use(screen,tool,args);
                        }
                        reply = PhoneCodex.obj("seq", seq, "data", data);
                    } catch (Exception e) {
                        String reason = e instanceof FileAlreadyExistsException ? "同名專案檔案已存在。"
                                : e instanceof IllegalStateException || e instanceof IllegalArgumentException ? e.getMessage() : "Android 無法確認這次手機工具操作。";
                        reply = PhoneCodex.obj("seq", seq, "error", reason);
                    }
                    JSONObject response = reply;
                    io.execute(() -> {
                        try {
                            synchronized (PhoneScreenConnection.class) {
                                if (live.get(id) != this) return;
                                pending = false;
                            }
                            write(peer, response);
                        } catch (Exception lost) { closeOwnConnection(); }
                    });
                } catch (Exception lost) { closeOwnConnection(); }
            }
        }
    }
}
