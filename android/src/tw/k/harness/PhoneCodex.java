package tw.k.harness;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.File;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.net.URI;
import java.net.URISyntaxException;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.ArrayList;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;

/** One official Codex app-server stdio connection, run as the app UID. No HTTP model calls. */
final class PhoneCodex implements AutoCloseable {
    interface Events {
        void account(String state, String detail);
        void thread(String id) throws Exception;
        default void discardThread(String id) { }
        default void expired() { }
        void output(String value) throws Exception;
        default void uncertain(String detail) { }
    }

    interface LoginChallenge { void show(String url,String code); }
    private final Map<String,Boolean> loginCompletions = new LinkedHashMap<>();
    private boolean awaitingLogin;
    private boolean missingAccount;
    private volatile boolean cancelLogin;
    private volatile long cancelLoginDeadline;
    private boolean waitingLoginId;

    static JSONObject obj(Object... pairs) throws Exception {
        JSONObject result = new JSONObject();
        for (int i = 0; i < pairs.length; i += 2) result.put((String) pairs[i], pairs[i + 1]);
        return result;
    }

    private final File executable, home, project, launchDirectory;
    private final Events events;
    private final BlockingQueue<Object> messages = new LinkedBlockingQueue<>(128);
    private final LinkedHashMap<String,String> items = new LinkedHashMap<>();
    private final ArrayList<JSONObject> earlyTurnEvents = new ArrayList<>();
    private final Object ended = new Object(), wake = new Object();
    private volatile Process process;
    private Thread reader;
    private BufferedWriter writer;
    private volatile boolean stopping, outputEnded;
    private boolean interruptAttempted;
    private volatile long stopAt;
    private boolean submitted;
    private boolean freshThread, loginMode;
    private int earlyDeltaChars;
    private volatile boolean forceEligible, forced, closing;
    private String threadId = "", turnId = "", terminalError = "";
    private volatile String terminal;
    private long nextId, interruptId = -1, turnRequestId = -1;
    private long lastDisplay;
    private volatile String diagnostic = "";
    private static final Pattern ERRNO = Pattern.compile("\\berror[= ]([0-9]{1,4})\\b",Pattern.CASE_INSENSITIVE);
    private static final String FORCE_LOST_PIPE = "已要求強制結束，原生核心連線已中斷，仍在等候 Android 確認程序退出。";

    private static final class RejectedRequest extends IOException {
        private static final long serialVersionUID = 1L;
        final String method;

        RejectedRequest(String method,int code) {
            super("Codex 未接受 " + method + "（" + code + "）。");
            this.method = method;
        }
    }

    private static final class CoreFailure extends IOException {
        private static final long serialVersionUID = 1L;
        CoreFailure(String safeDetail) { super(safeDetail); }
    }

    private static final class CancelledBeforeLoginId extends Exception {
        private static final long serialVersionUID = 1L;
    }

    static String failureDetail(Exception error) {
        if (error instanceof CoreFailure || error instanceof RejectedRequest) return error.getMessage();
        return "手機核心未完成原生協定查證。";
    }

    PhoneCodex(File executable, File home, File project, File launchDirectory, Events events) {
        this.executable = executable;
        this.home = home;
        this.project = project;
        this.launchDirectory = launchDirectory;
        this.events = events;
    }

    private void connect() throws Exception {
        if (stopping) throw new InterruptedException();
        if (!executable.isFile()) throw new CoreFailure("找不到指定的手機 Codex 執行檔。");
        if (!executable.canExecute()) throw new CoreFailure("App 沒有這個 Codex 檔案的執行權限。");
        ProcessBuilder builder = new ProcessBuilder(executable.getAbsolutePath(), "app-server",
                "-c", "check_for_update_on_startup=false", "-c", "forced_login_method=\"chatgpt\"",
                "-c", "model_provider=\"openai\"");
        // App-server startup must not interpret a project-supplied relative program or startup config.
        // The native thread receives its actual project directory in thread/start and thread/resume.
        builder.directory(launchDirectory);
        Map<String,String> env = builder.environment();
        // The phone owns its home. Do not inherit an API key or a model endpoint.
        env.clear();
        for (String key : new String[]{"PATH","ANDROID_ROOT","ANDROID_DATA","ANDROID_RUNTIME_ROOT",
                "ANDROID_TZDATA_ROOT","ANDROID_I18N_ROOT","SYSTEMROOT","WINDIR"}) {
            String value = System.getenv(key);
            if (value != null) env.put(key,value);
        }
        env.put("HOME", home.getAbsolutePath());
        env.put("CODEX_HOME", home.getAbsolutePath());
        env.put("TMPDIR", new File(launchDirectory, "tmp").getAbsolutePath());
        if (new File("/system/bin/sh").isFile()) env.put("SHELL","/system/bin/sh");
        try { process = builder.start(); }
        catch (IOException error) {
            Matcher code = ERRNO.matcher(String.valueOf(error.getMessage()));
            throw new CoreFailure("Android 無法啟動手機核心" + (code.find() ? "（errno " + code.group(1) + "）" : "") + "。");
        }
        writer = new BufferedWriter(new OutputStreamWriter(process.getOutputStream(), StandardCharsets.UTF_8));
        Process child = process;
        reader = new Thread(() -> {
            try (BufferedReader in = new BufferedReader(new InputStreamReader(child.getInputStream(), StandardCharsets.UTF_8))) {
                String line;
                while ((line = in.readLine()) != null) {
                    if (!line.trim().isEmpty() && !closing) {
                        while (!closing && !messages.offer(line,200,TimeUnit.MILLISECONDS)) { /* backpressure */ }
                    }
                }
            } catch (IOException ignored) {
                // Report this through the single EOF path. Raw native diagnostics can contain account data.
            } catch (InterruptedException stop) {
                return;
            }
            if (!closing) try { messages.put(ended); } catch (InterruptedException ignored) { }
        }, "k-phone-codex-stdout");
        reader.setDaemon(true);
        reader.start();
        Thread errors = new Thread(() -> {
            try (java.io.InputStream stream = child.getErrorStream()) {
                byte[] bytes = new byte[4096];
                int count;
                while ((count = stream.read(bytes)) != -1) {
                    // Native stderr can contain private paths and account data. Keep only a known category.
                    String value = new String(bytes,0,count,StandardCharsets.UTF_8).toLowerCase(Locale.ROOT);
                    if (value.contains("permission denied") || value.contains("operation not permitted"))
                        diagnostic = "系統拒絕權限";
                    else if (value.contains("no such file or directory")) diagnostic = "核心回報缺少檔案";
                    else if (value.contains("panicked at") || value.contains("fatal runtime error"))
                        diagnostic = "核心回報執行錯誤";
                }
            } catch (IOException ignored) { }
        }, "k-phone-codex-stderr");
        errors.setDaemon(true);
        errors.start();
        request("initialize", obj("clientInfo",obj("name","k_harness_phone","version","1.0")));
        send(obj("method","initialized","params",obj()));
    }

    boolean canStop() { return !closing && !stopping && !outputEnded && terminal == null; }

    boolean canForceStop() { return forceEligible && !forced && (terminal == null || closing) && process != null && process.isAlive(); }

    synchronized boolean forceStop() {
        if (!canForceStop()) return false;
        forced = true;
        PhoneToolProcess.requestForce(process,detail -> events.uncertain(outputEnded ? FORCE_LOST_PIPE : detail));
        messages.offer(wake);
        return true;
    }

    synchronized boolean stop() {
        if (!canStop()) return false;
        stopAt = System.nanoTime() + TimeUnit.SECONDS.toNanos(12);
        stopping = true;
        messages.offer(wake);
        return true;
    }

    private void send(JSONObject message) throws Exception {
        try {
            writer.write(message.toString());
            writer.write('\n');
            writer.flush();
        } catch (IOException error) { throw transportError("無法寫入手機核心的標準輸入"); }
    }

    private CoreFailure transportError(String message) {
        StringBuilder detail = new StringBuilder(message);
        try {
            if (process != null && process.waitFor(100,TimeUnit.MILLISECONDS))
                detail.append("（退出碼 ").append(process.exitValue()).append("）");
        } catch (InterruptedException e) { Thread.currentThread().interrupt(); }
        if (!diagnostic.isEmpty()) detail.append("，").append(diagnostic);
        return new CoreFailure(detail + "。");
    }

    private long begin(String method, JSONObject params) throws Exception {
        long id = ++nextId;
        if ("turn/start".equals(method)) turnRequestId = id;
        send(obj("id",id,"method",method,"params",params));
        return id;
    }

    private JSONObject request(String method, JSONObject params) throws Exception {
        long id = begin(method, params);
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(25);
        while (true) {
            JSONObject message = next(deadline);
            if (message == null || message.has("method") || message.optLong("id",-1) != id) continue;
            if (message.has("error")) throw new RejectedRequest(method,errorCode(message));
            JSONObject result = message.optJSONObject("result");
            if (result == null) throw new CoreFailure("Codex 的 " + method + " 回應格式不符。");
            return result;
        }
    }

    private static int errorCode(JSONObject response) {
        JSONObject value = response.optJSONObject("error");
        return value == null ? 0 : value.optInt("code");
    }

    private JSONObject next(long deadline) throws Exception {
        if (loginMode && cancelLogin && !awaitingLogin) throw new InterruptedException("login cancelled");
        if (cancelLogin && waitingLoginId && (deadline == 0 || cancelLoginDeadline < deadline)) deadline = cancelLoginDeadline;
        if (stopping) {
            if (!submitted) throw new InterruptedException();
            if (!turnId.isEmpty() && !interruptAttempted && terminal == null) {
                // A failed pipe write might already have reached the core.
                interruptAttempted = true;
                stopAt = System.nanoTime() + TimeUnit.SECONDS.toNanos(12);
                interruptId = begin("turn/interrupt",obj("threadId",threadId,"turnId",turnId));
            }
            if (stopAt != 0 && (deadline == 0 || stopAt < deadline)) deadline = stopAt;
        }
        long remaining = deadline == 0 ? 0 : deadline - System.nanoTime();
        Object entry = deadline == 0 ? messages.poll(3,TimeUnit.SECONDS)
                : remaining <= 0 ? null : messages.poll(remaining, TimeUnit.NANOSECONDS);
        if (entry == null && deadline == 0) {
            if (process.isAlive()) return null;
            // Process reaping can precede the reader delivering the final protocol lines.
            entry = messages.poll(1,TimeUnit.SECONDS);
            if (entry == null) entry = ended;
        }
        if (entry == null) {
            if (waitingLoginId && cancelLogin) throw new CancelledBeforeLoginId();
            if (stopping) forceEligible = true;
            throw new CoreFailure("等待手機原生核心回覆逾時。");
        }
        if (entry == ended) {
            outputEnded = true;
            throw transportError("手機原生核心管線已關閉");
        }
        if (entry == wake) return null;
        JSONObject message = new JSONObject((String)entry);
        if (message.has("method")) {
            if (message.has("id")) answerRequest(message);
            else notification(message);
        } else {
            long id = message.optLong("id",-1);
            if (interruptId >= 0 && id == interruptId && message.has("error")) {
                forceEligible = true;
                throw new IOException("原生核心未接受停止請求。");
            }
            if (turnRequestId >= 0 && id == turnRequestId) {
                if (message.has("error")) throw new RejectedRequest("turn/start",errorCode(message));
                String actual = message.getJSONObject("result").getJSONObject("turn").getString("id");
                if (actual.isEmpty() || (!turnId.isEmpty() && !turnId.equals(actual)))
                    throw new IOException("原生工作識別碼不符。");
                turnId = actual;
                for (JSONObject event : earlyTurnEvents) notification(event);
                earlyTurnEvents.clear();
            }
        }
        return message;
    }

    private void answerRequest(JSONObject message) throws Exception {
        String method = message.optString("method");
        if ("item/commandExecution/requestApproval".equals(method) || "item/fileChange/requestApproval".equals(method)) {
            JSONObject params = message.optJSONObject("params");
            JSONArray decisions = params == null ? null : params.optJSONArray("availableDecisions");
            boolean decline = decisions == null || !"item/commandExecution/requestApproval".equals(method);
            if (decisions != null) for (int i = 0; i < decisions.length(); i++) decline |= "decline".equals(decisions.opt(i));
            send(obj("id",message.get("id"),"result",obj("decision",decline ? "decline" : "cancel")));
        }
        else send(obj("id",message.get("id"),"error",obj("code",-32601,"message","Phone client cannot grant this request.")));
    }

    private void notification(JSONObject message) throws Exception {
        if (awaitingLogin && "account/login/completed".equals(message.optString("method"))) {
            JSONObject params = message.optJSONObject("params");
            if (params != null && params.opt("loginId") instanceof String && params.opt("success") instanceof Boolean)
                loginCompletions.put(params.getString("loginId"),params.getBoolean("success"));
            return;
        }
        if (!submitted) return;
        JSONObject params = message.optJSONObject("params");
        if (params == null || !threadId.equals(params.optString("threadId"))) return;
        String method = message.optString("method");
        if (turnId.isEmpty()) {
            // The same resumed thread can receive a prior turn's final event. Only the response
            // to this exact turn/start identifies which output and stop belong to the new work.
            if ("item/agentMessage/delta".equals(method) && earlyDeltaChars < PhoneToolProcess.OUTPUT_LIMIT) {
                String delta = string(params,"delta");
                if (!delta.isEmpty() && !string(params,"itemId").isEmpty()) {
                    int keep = Math.min(delta.length(),PhoneToolProcess.OUTPUT_LIMIT - earlyDeltaChars);
                    earlyDeltaChars += keep;
                    JSONObject compact = obj("threadId",threadId,"turnId",string(params,"turnId"),"itemId",string(params,"itemId"),
                            "delta",delta.substring(0,keep) + (keep < delta.length() ? PhoneToolProcess.CUT : ""));
                    earlyTurnEvents.add(obj("method",method,"params",compact));
                }
            } else if ("turn/completed".equals(method) || ("item/completed".equals(method) &&
                    params.optJSONObject("item") != null && "agentMessage".equals(params.getJSONObject("item").optString("type"))))
                earlyTurnEvents.add(message);
            return;
        }
        JSONObject turn = params.optJSONObject("turn");
        String eventTurn = turn == null ? params.optString("turnId") : turn.optString("id");
        if (!eventTurn.equals(turnId)) return;
        if ("turn/completed".equals(method) && turn != null) {
            terminal = turn.optString("status");
            JSONArray finalItems = turn.optJSONArray("items");
            if (finalItems != null) for (int i = 0; i < finalItems.length(); i++) finishItem(finalItems.optJSONObject(i));
            events.output(output());
            if ("failed".equals(terminal)) {
                JSONObject error = turn.optJSONObject("error");
                boolean expired = authExpired(error);
                terminalError = expired ? "手機 Codex 訂閱登入已失效，請重新登入。" : turnFailure(error);
                if (expired) events.expired();
            }
            return;
        }
        if ("item/agentMessage/delta".equals(method)) {
            String id = string(params,"itemId"), delta = string(params,"delta");
            if (id.isEmpty() || delta.isEmpty()) return;
            String old = items.get(id);
            if (old == null) old = "";
            if (old.length() <= PhoneToolProcess.OUTPUT_LIMIT)
                items.put(id, limited(old + delta));
        } else if ("item/completed".equals(method)) {
            if (!finishItem(params.optJSONObject("item"))) return;
        } else return;
        long now = System.nanoTime();
        if ("item/completed".equals(method) || now - lastDisplay >= TimeUnit.MILLISECONDS.toNanos(180)) {
            lastDisplay = now;
            events.output(output());
        }
    }

    private static String string(JSONObject obj,String key) {
        Object value = obj.opt(key);
        return value instanceof String ? (String)value : "";
    }

    private boolean finishItem(JSONObject item) {
        if (item == null || !"agentMessage".equals(item.optString("type")) || string(item,"id").isEmpty()
                || !(item.opt("text") instanceof String)) return false;
        items.put(string(item,"id"),limited(string(item,"text")));
        return true;
    }

    private static boolean authExpired(JSONObject error) {
        if (error == null) return false;
        Object info = error.opt("codexErrorInfo");
        if ("unauthorized".equals(info) || string(error,"message").matches("^Your access token could not be refreshed\\b[\\s\\S]*")) return true;
        return httpStatus(info) == 401;
    }

    private static int httpStatus(Object info) {
        if (info instanceof JSONObject) {
            JSONObject fields = (JSONObject)info;
            for (java.util.Iterator<String> keys = fields.keys(); keys.hasNext();) {
                JSONObject code = fields.optJSONObject(keys.next());
                if (code != null && code.has("httpStatusCode")) return code.optInt("httpStatusCode");
            }
        }
        return 0;
    }

    // TurnError has no structured reset time in 0.174.0. Retain only a recognizable native
    // time/date when present, never free-form error text that may include private information.
    private static final Pattern RESET_TIME = Pattern.compile(
            "(?i)\\b(?:try again at|resets? at)\\s+(" +
            "(?:\\d{4}-\\d\\d-\\d\\d[T ]\\d\\d:\\d\\d(?::\\d\\d)?(?:Z|[+-]\\d\\d:\\d\\d)?|" +
            "(?:(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|" +
            "Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\\s+\\d{1,2}(?:,\\s*\\d{4})?[, ]+)?"+
            "\\d{1,2}:\\d{2}(?:\\s*[AP]M)?))(?![a-z0-9:])");

    private static String turnFailure(JSONObject error) {
        String generic = "手機原生核心回報工作失敗。";
        if (error == null) return generic;
        String detail;
        switch (string(error,"codexErrorInfo")) {
            case "usageLimitExceeded": detail = "手機 Codex 已達使用額度上限。"; break;
            case "sessionBudgetExceeded": detail = "手機 Codex 已達這次工作階段的預算上限。"; break;
            case "rateLimitExceeded": detail = "手機 Codex 暫時達到請求速率限制。"; break;
            case "contextWindowExceeded": return "手機 Codex 對話已超出內容長度上限。";
            case "sandboxError": return "手機 Codex 沙盒執行失敗。";
            case "serverOverloaded": return "手機 Codex 服務暫時過載。";
            default:
                if (httpStatus(error.opt("codexErrorInfo")) != 429) return generic;
                detail = "手機 Codex 暫時達到請求速率限制。";
        }
        Matcher reset = RESET_TIME.matcher(string(error,"message") + "\n" + string(error,"additionalDetails"));
        return reset.find() ? detail + "原生核心提供的重試時間為 " + reset.group(1) + "。" : detail;
    }

    private static String limited(String value) {
        return value.length() <= PhoneToolProcess.OUTPUT_LIMIT ? value
                : value.substring(0,PhoneToolProcess.OUTPUT_LIMIT) + PhoneToolProcess.CUT;
    }

    private String output() {
        StringBuilder text = new StringBuilder();
        for (String part : items.values()) {
            if (text.length() > 0) text.append('\n');
            text.append(part);
            if (text.length() > PhoneToolProcess.OUTPUT_LIMIT) break;
        }
        return limited(text.toString());
    }

    boolean probe() throws Exception {
        connect();
        return readAccount();
    }

    private boolean readAccount() throws Exception {
        JSONObject result = request("account/read",obj("refreshToken",false));
        if (!result.has("account")) throw new IOException("核心未回報登入狀態。");
        JSONObject account = result.optJSONObject("account");
        missingAccount = result.isNull("account");
        if (missingAccount) {
            events.account("needsLogin","請先在這支手機完成 Codex 官方訂閱登入。");
            return false;
        }
        if (account == null || !"chatgpt".equals(account.optString("type"))) {
            events.account("unavailable","手機核心未回報 ChatGPT 訂閱身分。");
            return false;
        }
        events.account("ready","手機原生核心已連線，已查證 ChatGPT 訂閱登入。");
        return true;
    }

    synchronized void cancelLogin() {
        if (cancelLogin) return;
        cancelLoginDeadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(3);
        cancelLogin = true;
        messages.offer(wake);
    }

    String login(LoginChallenge challenge) throws Exception { return login(false,challenge); }

    // Match the desktop device endpoint policy. Return a canonical origin and path
    // to the external browser, preserving only the validated URL's raw query.
    static String deviceUrl(String value) {
        for (int i = 0; i < value.length(); i++) if (value.charAt(i) <= 0x20 || value.charAt(i) == 0x7f) return null;
        try {
            URI uri = new URI(value);
            if (!"https".equalsIgnoreCase(uri.getScheme()) || !"auth.openai.com".equalsIgnoreCase(uri.getHost()) ||
                    uri.getRawUserInfo() != null || (uri.getPort() != -1 && uri.getPort() != 443) ||
                    uri.getRawFragment() != null || !"/codex/device".equals(uri.getRawPath())) return null;
            return "https://auth.openai.com/codex/device" + (uri.getRawQuery() == null ? "" : "?" + uri.getRawQuery());
        } catch (URISyntaxException invalid) { return null; }
    }

    String login(boolean renew,LoginChallenge challenge) throws Exception {
        loginMode = true;
        boolean wasSigned;
        try {
            if (cancelLogin) return "idle";
            wasSigned = probe();
        } catch (InterruptedException e) {
            if (cancelLogin) return "idle";
            throw e;
        }
        if (wasSigned && !renew) return "complete";
        if (!wasSigned && !missingAccount) return "error";
        if (cancelLogin) return "idle";
        awaitingLogin = true;
        waitingLoginId = true;
        JSONObject result;
        try { result = request("account/login/start",obj("type","chatgptDeviceCode")); }
        catch (CancelledBeforeLoginId cancelled) { return "idle"; }
        finally { waitingLoginId = false; }
        String id = string(result,"loginId"), code = string(result,"userCode");
        String url = deviceUrl(string(result,"verificationUrl"));
        if (url == null) throw new CoreFailure("手機核心回傳的裝置登入網址未通過官方網址核對。");
        if (!"chatgptDeviceCode".equals(string(result,"type")) || id.isEmpty() || !code.matches("[A-Za-z0-9-]{4,32}"))
            throw new CoreFailure("手機核心回傳的裝置登入資料不完整或格式不符。");
        if (!cancelLogin && !loginCompletions.containsKey(id)) challenge.show(url,code);
        while (!loginCompletions.containsKey(id)) {
            if (cancelLogin) {
                JSONObject reply = null;
                try { reply = request("account/login/cancel",obj("loginId",id)); }
                catch (RejectedRequest e) {
                    // The native completion can be queued immediately after the cancel response.
                    long finish = System.nanoTime() + TimeUnit.SECONDS.toNanos(2);
                    while (!loginCompletions.containsKey(id)) next(finish);
                }
                if (loginCompletions.containsKey(id)) break;
                String cancelStatus = reply == null ? "" : string(reply,"status");
                if ("notFound".equals(cancelStatus)) {
                    // The attempt may have just finished. account/read provides a protocol
                    // round trip that also drains a matching completion queued after cancel.
                    boolean signedNow = readAccount();
                    if (loginCompletions.containsKey(id)) break;
                    if (!wasSigned && signedNow) return "complete";
                }
                if ("canceled".equals(cancelStatus) || "notFound".equals(cancelStatus)) return "idle";
                throw new CoreFailure("無法確認原生登入取消結果，請重新檢查身分。");
            }
            next(0);
        }
        if (Boolean.TRUE.equals(loginCompletions.get(id))) return readAccount() ? "complete" : "error";
        return cancelLogin ? "idle" : "error";
    }

    PhoneToolProcess.Result run(String existingThread, String text) {
        try {
            try {
                if (!probe()) return result("failed","手機 Codex 尚未就緒。");
            } catch (Exception error) {
                if (!stopping) events.account("unavailable",failureDetail(error));
                throw error;
            }
            JSONObject config = obj("cwd",project.getAbsolutePath(),"sandbox","workspace-write",
                    "approvalPolicy","on-request","modelProvider","openai",
                    "config",obj("sandbox_workspace_write",obj("writable_roots",new JSONArray().put(project.getAbsolutePath()),
                            "network_access",false,"exclude_tmpdir_env_var",true,"exclude_slash_tmp",true)));
            boolean resume = existingThread != null && !existingThread.isEmpty();
            freshThread = !resume;
            if (resume) config.put("threadId",existingThread);
            JSONObject start = request(resume ? "thread/resume" : "thread/start",config);
            threadId = start.getJSONObject("thread").getString("id");
            if (threadId.isEmpty() || (resume && !threadId.equals(existingThread)))
                throw new IOException("原生對話識別碼不符。");
            JSONObject params = obj("threadId",threadId,"input",new JSONArray().put(obj("type","text","text",text)));
            if (stopping) throw new InterruptedException();
            if (freshThread) events.thread(threadId);
            synchronized (this) { if (!stopping) submitted = true; }
            if (!submitted) {
                if (freshThread) events.discardThread(threadId);
                throw new InterruptedException();
            }
            request("turn/start",params);
            while (terminal == null) next(0);
            return nativeResult();
        } catch (Exception error) {
            if (stopping && !submitted) return result("stopped","");
            String reason = error instanceof IOException ? error.getMessage() : "無法確認原生核心協定回應。";
            if (error instanceof RejectedRequest && "turn/start".equals(((RejectedRequest)error).method) && turnId.isEmpty()) {
                if (freshThread) events.discardThread(threadId);
                return result("failed",reason);
            }
            if (submitted) return observeUncertain(reason);
            return result("failed",reason);
        } finally { close(); }
    }

    private PhoneToolProcess.Result nativeResult() {
        forceEligible = false;
        if ("completed".equals(terminal)) return result("completed","");
        if ("interrupted".equals(terminal)) return result("stopped","");
        if ("failed".equals(terminal)) return result("failed",terminalError);
        return result("unknown","原生核心未回報可辨認的結束狀態。");
    }

    /** Keep the same process and drain events after a missing receipt. No resend or forced termination. */
    private PhoneToolProcess.Result observeUncertain(String reason) {
        String detail = reason + " 原有工作結果待確認。";
        events.uncertain(detail);
        if (stopping) stopAt = 0;
        while (terminal == null && !outputEnded) {
            try { next(0); }
            catch (Exception error) {
                if (error instanceof RejectedRequest && "turn/start".equals(((RejectedRequest)error).method) && turnId.isEmpty()) {
                    if (freshThread) events.discardThread(threadId);
                    return result("failed",error.getMessage());
                }
                boolean wasStopping = stopping && stopAt != 0;
                if (stopping) stopAt = 0;
                String update = forced ? PhoneToolProcess.FORCE_PENDING :
                        error instanceof IOException ? error.getMessage() + " 原有工作結果待確認。" : detail;
                if (wasStopping || !detail.equals(update)) {
                    detail = update;
                    events.uncertain(detail);
                }
            }
        }
        if (terminal != null) return nativeResult();
        // A closed stdout or a stop acknowledgement failure is not evidence the child exited.
        // Keep the room owned while the child is live, even if neither stream can accept another request.
        if (process != null && process.isAlive()) {
            closeInput();
            try { process.waitFor(1500,TimeUnit.MILLISECONDS); } catch (InterruptedException ignored) { }
            if (process.isAlive()) {
                forceEligible = true;
                detail = forced ? FORCE_LOST_PIPE : "原生核心連線中斷，程序仍在執行，未確認工作或停止結果。";
                events.uncertain(detail);
                waitForExit(process);
            }
        }
        if (forced) detail = "已要求強制結束，這次工作持有的手機核心程序已退出，原生回合的執行結果未確認。";
        return result("unknown",detail);
    }

    private static void waitForExit(Process child) {
        boolean interrupted = false;
        while (child.isAlive()) {
            try { child.waitFor(); }
            catch (InterruptedException e) { interrupted = true; }
        }
        if (interrupted) Thread.currentThread().interrupt();
    }

    private PhoneToolProcess.Result result(String state,String error) {
        return new PhoneToolProcess.Result(state,output(),null,error);
    }

    private void closeInput() {
        try { process.getOutputStream().close(); } catch (IOException ignored) { }
    }

    @Override public void close() {
        Process child = process;
        if (child == null) return;
        closing = true;
        messages.clear();
        closeInput();
        try {
            if (!child.waitFor(1500,TimeUnit.MILLISECONDS)) {
                child.destroy(); // Ordinary termination of a settled/idle connection, never an automatic force kill.
                if (!child.waitFor(1500,TimeUnit.MILLISECONDS)) {
                    forceEligible = true;
                    events.uncertain(forced ? PhoneToolProcess.FORCE_PENDING : "原生連線的程序尚未結束，正在等候原程序退出。");
                    waitForExit(child);
                }
            }
        } catch (InterruptedException e) { waitForExit(child); Thread.currentThread().interrupt(); }
        finally {
            if (reader != null) reader.interrupt();
            try { child.getInputStream().close(); } catch (IOException ignored) { }
            try { child.getErrorStream().close(); } catch (IOException ignored) { }
        }
    }
}
