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
import java.util.concurrent.ScheduledExecutorService;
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
    private final boolean filesEnabled, captureEnabled, commandsEnabled;
    private final byte[] key = new byte[32];
    private final ServerSocket listener;
    private PhoneAccessibilityService.Session screen;
    private final ScheduledExecutorService io = Executors.newSingleThreadScheduledExecutor();
    private PhoneNavigation navigation;
    private java.util.function.Consumer<String> answer;
    private boolean answered;
    private Socket peer;
    private boolean authenticated, pending, screenRevoked;
    private long lastSeq;
    private java.util.concurrent.CompletableFuture<JSONObject> waiting;

    private PhoneScreenConnection(PhoneBackend backend, String id, boolean filesEnabled, boolean screenEnabled, boolean captureEnabled, boolean commandsEnabled, Executor ui, Action action) throws IOException {
        this.backend = backend; this.id = id;
        this.filesEnabled = filesEnabled;
        this.captureEnabled = screenEnabled && captureEnabled;
        this.commandsEnabled = commandsEnabled;
        this.screen = screenEnabled ? new PhoneAccessibilityService.Session() : null;
        this.ui = ui; this.action = action;
        random.nextBytes(key);
        listener = new ServerSocket(0, 4, InetAddress.getByAddress(new byte[]{127,0,0,1}));
    }

    static synchronized JSONObject open(PhoneBackend backend, String id, boolean filesEnabled, boolean screenEnabled, boolean captureEnabled, boolean commandsEnabled) throws Exception {
        return open(backend, id, filesEnabled, screenEnabled && PhoneAccessibilityService.available(), captureEnabled, commandsEnabled, task -> {
            if (!new Handler(Looper.getMainLooper()).post(task)) throw new IllegalStateException("手機畫面執行緒已停止。");
        }, PhoneAccessibilityService::use);
    }

    static synchronized JSONObject open(PhoneBackend backend, String id, boolean filesEnabled, boolean screenEnabled, boolean captureEnabled, boolean commandsEnabled, Executor ui, Action action) throws Exception {
        if (backend!=null && !filesEnabled && !screenEnabled && !commandsEnabled) throw new IllegalStateException("這個回合沒有可用的手機工具。");
        if (live.containsKey(id)) throw new IllegalStateException("這個回合已有手機工具連線。");
        PhoneScreenConnection c = new PhoneScreenConnection(backend, id, filesEnabled, screenEnabled, captureEnabled, commandsEnabled, ui, action);
        JSONObject address = PhoneCodex.obj("port", c.listener.getLocalPort(), "nonce", encode(c.key), "filesEnabled",filesEnabled, "screenEnabled",screenEnabled, "captureEnabled",c.captureEnabled, "commandsEnabled",commandsEnabled);
        live.put(id, c);
        new Thread(c::serve, "k-phone-screen").start();
        return address;
    }

    static synchronized void revoke(String id) {
        revoke(id,false);
    }

    private static void revoke(String id,boolean lost) {
        PhoneScreenConnection c = live.remove(id);
        if (c == null) return;
        if (owner == c) {
            owner = null;
            PhoneProgress.end(id,lost?"interrupted":"disconnected");
        }
        c.authenticated = false;
        if (c.screen!=null) c.screen.release();
        if (c.waiting!=null) c.waiting.cancel(false);
        Arrays.fill(c.key, (byte)0);
        close(c.listener);
        close(c.peer);
        c.io.shutdownNow();
        if (c.answer!=null && !c.answered) c.answer.accept(null);
    }

    // Same mutually authenticated transport, but a separate, single-purpose session.
    // No tool request from this connection can reach the action loop.
    static synchronized JSONObject forDictation(String id, java.util.function.Consumer<String> answer) throws Exception {
        JSONObject address=open(null,id,false,false,false,false,null,null);
        live.get(id).answer=answer;
        return address;
    }

    static synchronized void disableScreens() {
        PhoneProgress.disconnect();
        owner = null;
        for (PhoneScreenConnection c : live.values()) {
            if (c.screen!=null) {
                c.screenRevoked=true;
                c.screen.release();
                c.screen=null;
            }
        }
    }

    private void closeOwnConnection() { closeOwnConnection(false); }

    private void closeOwnConnection(boolean replyLost) {
        synchronized (PhoneScreenConnection.class) {
            if (live.get(id) == this) revoke(id,pending || replyLost);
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
                Socket candidate = listener.accept();
                try {
                    synchronized (PhoneScreenConnection.class) {
                        if (live.get(id) != this) return;
                        peer = candidate;
                    }
                    candidate.setSoTimeout(Math.min(remaining, 2500));
                    BufferedInputStream input = new BufferedInputStream(candidate.getInputStream());
                    if (!handshake(candidate, input)) continue;
                    listener.close();
                    candidate.setSoTimeout(0);
                    if (answer!=null) {
                        JSONObject reply=read(input);
                        if (reply!=null) {
                            String sdp=reply.getString("sdp");
                            if (sdp.startsWith("v=0") && sdp.length()<=65536) {
                                synchronized (PhoneScreenConnection.class) {
                                    if (live.get(id)!=this) return;
                                    answered=true;
                                    answer.accept(sdp);
                                }
                                read(input); // Only EOF is expected after the answer.
                            }
                        }
                        return;
                    }
                    for (JSONObject msg; (msg = read(input)) != null; ) {
                        final long seq = msg.getLong("seq");
                        String tool = msg.getString("tool");
                        JSONObject args = msg.getJSONObject("args");
                        boolean file = "list_files".equals(tool) || "read_file".equals(tool) || "create_file".equals(tool);
                        Executor target;
                        synchronized (PhoneScreenConnection.class) {
                            if (live.get(id) != this || pending || seq != lastSeq + 1) return;
                            lastSeq = seq; pending = true;
                            target = file || (screen == null && !"run_command".equals(tool)) ? io : ui;
                        }
                        target.execute(() -> runAction(seq, tool, args, file));
                    }
                    return;
                } catch (Exception malformed) {
                    // An unauthenticated local app cannot consume the driver's receipt or acquire the screen.
                    if (authenticated || listener.isClosed()) return;
                } finally {
                    // Revoke a verified stream before the peer observes EOF. A UI task
                    // already in the main queue must not see a live grant after close.
                    if (authenticated) closeOwnConnection();
                    close(candidate);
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
                        if ("screenshot".equals(tool) && !captureEnabled) throw new IllegalStateException("這個回合未允許截圖。");
                        if ("run_command".equals(tool) && !commandsEnabled) throw new IllegalStateException("這個回合未允許手機指令。");
                        if ("phone_status".equals(tool)) {
                            backend.projectForLiveRun(id);
                            if (args.length()!=0) throw new IllegalArgumentException("狀態查詢不接受參數。");
                            data=PhoneAccessibilityService.status(screen,screenRevoked,owner!=null && owner!=this,commandsEnabled);
                        } else if (file) {
                            if (owner==this) PhoneProgress.otherTool(id,tool);
                            if (!filesEnabled) throw new IllegalStateException("這個回合未允許手機專案檔案工具。");
                            data = backend.useProjectFileTool(id,tool,args);
                        } else if ("run_command".equals(tool)) {
                            backend.projectForLiveRun(id);
                            if (owner==this) PhoneProgress.otherTool(id,tool);
                            defer(seq,PhoneCommand.request(args,backend.roomForCommand(id)),null,"未核准指令，沒有執行。");
                            return;
                        } else {
                            backend.projectForLiveRun(id);
                            if (screen == null) throw new IllegalStateException(screenRevoked
                                    ?"本回合畫面授權已中斷，目前未啟用。請確認協助工具連線，下一回合重新核對，勿重送。"
                                    :"這個回合未啟用手機畫面工具。");
                            if (owner != null && owner != this) throw new IllegalStateException("另一個手機對話正在使用畫面。");
                            owner = this;
                            if (navigation==null) PhoneProgress.begin(id,backend,tool);
                            if ("navigate_ui".equals(tool) || "wait_ui".equals(tool)) {
                                if (navigation==null) navigation=new PhoneNavigation(tool,args);
                                navigation.showStep(id);
                                data=navigation.advance(screen,action);
                                if (data==null) {
                                    // Release both locks and the main thread. Every subsequent read and action
                                    // returns through the live-run, owner and accessibility checks above.
                                    io.schedule(()->{
                                        try { ui.execute(()->runAction(seq,tool,args,false)); }
                                        catch (RuntimeException rejected) { closeOwnConnection(); }
                                    },navigation.delay,TimeUnit.MILLISECONDS);
                                    return;
                                }
                                navigation=null;
                            } else data = action.use(screen,tool,args);
                            if (data==null) {
                                defer(seq,screen.deferred,screen,("gesture".equals(tool) || "long_press".equals(tool)) ? "手勢中斷或結果未確認，請先讀回，不要重送。" : "未取得安全的視窗截圖。");
                                return;
                            }
                        }
                        reply = PhoneCodex.obj("seq", seq, "data", data);
                    } catch (Exception e) {
                        String reason = e instanceof FileAlreadyExistsException ? "同名專案檔案已存在。"
                                : e instanceof IllegalStateException || e instanceof IllegalArgumentException ? e.getMessage()
                                : "手機操作未確認，請先讀回，不要重送。";
                        if (navigation!=null) {
                            if (screen!=null) screen.invalidate();
                            reply=PhoneCodex.obj("seq",seq,"data",navigation.result("stopped",reason,null));
                            navigation=null;
                        } else reply = PhoneCodex.obj("seq", seq, "error", reason);
                    }
                    boolean status="phone_status".equals(tool);
                    respond(reply,file || status?null:screen,!status);
                } catch (Exception lost) { closeOwnConnection(); }
            }
        }
    }

    private void defer(long seq, java.util.concurrent.CompletableFuture<JSONObject> future,PhoneAccessibilityService.Session grant,String failure) {
        waiting=future;
        future.whenComplete((data,error)->{
            synchronized (PhoneScreenConnection.class) {
                if (!authenticated || live.get(id)!=this || !pending || seq!=lastSeq || waiting!=future) return;
                waiting=null;
                if (grant!=null) grant.deferred=null;
                try {
                    if (error==null && (grant==null || screen==grant && owner==this)) respond(PhoneCodex.obj("seq",seq,"data",data),grant);
                    else {
                        // Only these fixed, content-free diagnostics may leave an asynchronous capture.
                        boolean known=grant!=null && screen==grant && owner==this &&
                                (error instanceof PhoneSurface.StaleTarget || error instanceof PhoneWindowCapture.Rejected);
                        respond(PhoneCodex.obj("seq",seq,"error",known?error.getMessage():failure),known?grant:null);
                    }
                } catch (Exception lost) { closeOwnConnection(); }
            }
        });
    }

    private void respond(JSONObject response,PhoneAccessibilityService.Session grant) {
        respond(response,grant,true);
    }

    private void respond(JSONObject response,PhoneAccessibilityService.Session grant,boolean showProgress) {
        io.execute(()->{
            try {
                boolean revoked;
                synchronized (PhoneScreenConnection.class) {
                    if (live.get(id)!=this) return;
                    revoked=grant!=null && screen!=grant;
                    if (showProgress && owner==this && !revoked) PhoneProgress.reply(id,response);
                    pending=false;
                }
                write(peer,revoked ? PhoneCodex.obj("seq",response.getLong("seq"),"error","畫面工具已停用，操作結果未確認。") : response);
            } catch (Exception lost) { closeOwnConnection(true); }
        });
    }
}
