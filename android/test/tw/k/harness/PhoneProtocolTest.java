package tw.k.harness;

import android.content.Context;
import android.content.ContextWrapper;
import android.content.pm.ApplicationInfo;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;

import org.json.JSONObject;
import org.json.JSONArray;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.FutureTask;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.Arrays;

/** Run with app_process on a development emulator. The simulated protocol peer never contacts a model. */
public final class PhoneProtocolTest {
    private static File base, fixture;
    private static int checks;

    private static void check(boolean value,String note) {
        if (!value) throw new AssertionError(note);
        checks++;
    }

    private static class Capture implements PhoneCodex.Events {
        String account, thread;
        Runnable afterThread;
        int discarded;
        CountDownLatch partial = new CountDownLatch(1);
        CountDownLatch unknown = new CountDownLatch(1);
        public void account(String state,String detail) { account = state; }
        public void thread(String id) { thread = id; if (afterThread != null) afterThread.run(); }
        public void discardThread(String id) { if (id.equals(thread)) thread = null; discarded++; }
        public void output(String text) { if (text.equals("partial")) partial.countDown(); }
        public void uncertain(String detail) { unknown.countDown(); }
    }

    private static File scenario(String mode) throws Exception {
        File dir = new File(base,mode);
        check(dir.mkdir(),"clean test dir " + mode);
        Files.copy(fixture.toPath(),new File(dir,"app-server").toPath());
        Files.write(new File(dir,"scenario").toPath(),mode.getBytes(StandardCharsets.UTF_8));
        return dir;
    }

    private static String trace(File cwd) throws Exception {
        return new String(Files.readAllBytes(new File(cwd,"trace").toPath()),StandardCharsets.UTF_8);
    }

    private static void waitFile(File file) throws Exception {
        for (int i = 0; i < 200 && !file.isFile(); i++) Thread.sleep(20);
        if (!file.isFile()) throw new AssertionError("missing fixture signal " + file.getName());
    }

    private static PhoneCodex peer(File cwd,Capture events) {
        // sh interprets the fixture named app-server from this test directory; the APK never ships the fixture.
        return new PhoneCodex(new File("/system/bin/sh"),base,cwd,cwd,events);
    }

    private static void deviceUrls() {
        String official = "https://auth.openai.com/codex/device";
        check(official.equals(PhoneCodex.deviceUrl(official)),"official endpoint");
        check((official + "?op=a%2Bb&lang=zh-TW").equals(PhoneCodex.deviceUrl("HTTPS://AUTH.OPENAI.COM:443/codex/device?op=a%2Bb&lang=zh-TW")),"canonical HTTPS and intact escaped query");
        for (String bad : Arrays.asList("http://auth.openai.com/codex/device","https://auth.openai.com.evil/codex/device",
                "https://user@auth.openai.com/codex/device","https://:password@auth.openai.com/codex/device",
                "https://auth.openai.com:444/codex/device","https://auth.openai.com/oauth/authorize",
                official + "/extra",official + "#section",official + "?x=a b",official + "\n",official + "\u007f"))
            check(PhoneCodex.deviceUrl(bad) == null,"reject non-official challenge URL");
    }

    private static void finalLineRace() throws Exception {
        File cwd = scenario("drainexit");
        PhoneCodex core = peer(cwd,new Capture());
        java.lang.reflect.Field queue = PhoneCodex.class.getDeclaredField("messages");
        java.lang.reflect.Field owned = PhoneCodex.class.getDeclaredField("process");
        queue.setAccessible(true);
        owned.setAccessible(true);
        // Set up exactly the ordering under review. The reader still gets the final
        // line from a real pipe; only the quiet poll's return is held for process reaping.
        queue.set(core,new LinkedBlockingQueue<Object>(128) {
            private static final long serialVersionUID = 1L;
            boolean quiet = true;
            @Override public Object poll(long timeout,TimeUnit unit) throws InterruptedException {
                if (quiet && unit == TimeUnit.SECONDS && timeout == 3) {
                    quiet = false;
                    try {
                        new File(cwd,"release-drain").createNewFile();
                        if (!((Process)owned.get(core)).waitFor(3,TimeUnit.SECONDS)) throw new AssertionError("fixture failed to exit");
                    } catch (java.io.IOException | IllegalAccessException e) { throw new AssertionError(e); }
                    return null;
                }
                return super.poll(timeout,unit);
            }
        });
        check("completed".equals(core.run(null,"last line").status),"retired process with queued final lines");
    }

    private static void loginRequestDeadline() throws Exception {
        File late = scenario("latecancel"), timeout = scenario("logintimeout");
        PhoneCodex.LoginChallenge noChallenge = (url,code) -> { throw new AssertionError("unexpected fixture challenge"); };
        try (PhoneCodex cancelled = peer(late,new Capture()); PhoneCodex untouched = peer(timeout,new Capture())) {
            FutureTask<String> control = new FutureTask<>(() -> untouched.login(noChallenge));
            FutureTask<String> attempt = new FutureTask<>(() -> cancelled.login(noChallenge));
            new Thread(control).start();
            waitFile(new File(timeout,"waiting-challenge"));
            new Thread(attempt).start();
            waitFile(new File(late,"waiting-challenge"));
            // The 25 s native request deadline now precedes the explicit cancel's 3 s grace.
            Thread.sleep(23000);
            check(!attempt.isDone(),"late cancellation occurs during login/start");
            cancelled.cancelLogin();
            check("idle".equals(attempt.get(5,TimeUnit.SECONDS)),"already-cancelled login at original 25 s deadline");
            try { control.get(5,TimeUnit.SECONDS); throw new AssertionError("uncancelled login timeout ignored"); }
            catch (java.util.concurrent.ExecutionException expected) {
                check(expected.getCause() instanceof java.io.IOException &&
                        "等待手機原生核心回覆逾時。".equals(PhoneCodex.failureDetail((Exception)expected.getCause())),
                        "uncancelled login preserves actual timeout");
            }
        }
    }

    private static void protocol() throws Exception {
        Capture state = new Capture();
        File turn = scenario("turn");
        PhoneToolProcess.Result done = peer(turn,state).run(null,"first");
        check("completed".equals(done.status) && "fixture result".equals(done.output),"actual fixture turn " + done.status + " " + done.error);
        check("ready".equals(state.account) && "local-thread".equals(state.thread),"subscribed identity/thread");
        check("completed".equals(peer(turn,state).run(state.thread,"followup").status),"native resume");
        String log = trace(turn);
        check(log.contains("thread/resume") && log.contains("workspace-write") && log.contains("on-request")
                && log.contains("\"decision\":\"decline\""),"native sandbox/approval");
        File lost = scenario("lost");
        PhoneToolProcess.Result uncertain = peer(lost,new Capture()).run(null,"once");
        check("unknown".equals(uncertain.status) && "partial".equals(uncertain.output),"lost process after submission");
        File refusedDir = scenario("refused");
        Capture fresh = new Capture();
        PhoneToolProcess.Result refused = peer(refusedDir,fresh).run(null,"no");
        check("failed".equals(refused.status) && refused.error.contains("-32602"),"native rejection distinct from lost output");
        check(fresh.thread == null && fresh.discarded == 1,"new empty thread removed after definite rejection");
        fresh.thread = "local-thread";
        peer(refusedDir,fresh).run(fresh.thread,"again");
        check("local-thread".equals(fresh.thread) && fresh.discarded == 1,"resumed history retained after rejection");
        File empty = scenario("empty");
        Capture cancelledStart = new Capture();
        PhoneCodex earlyStop = peer(empty,cancelledStart);
        cancelledStart.afterThread = earlyStop::stop;
        check("stopped".equals(earlyStop.run(null,"skip").status) && cancelledStart.thread == null &&
                !trace(empty).contains("turn/start"),"cancel during first room binding");
        PhoneToolProcess.Result combined = peer(scenario("events"),new Capture()).run(null,"snapshot");
        check("completed".equals(combined.status) && "early\nfinal snapshot".equals(combined.output),"early delta, nullable item and final-only text");
        PhoneToolProcess.Result quota = peer(scenario("quota"),new Capture()).run(null,"limit");
        check("failed".equals(quota.status) && quota.error.contains("額度") && quota.error.contains("2026-12-09T04:12:00Z") &&
                !quota.error.contains("Private"),"native quota code and retry time without raw error");
        File finalItem = scenario("finalitem");
        CountDownLatch finalOutput = new CountDownLatch(1);
        Capture immediate = new Capture() {
            public void output(String text) { if ("final now".equals(text)) finalOutput.countDown(); }
        };
        FutureTask<PhoneToolProcess.Result> finalTask = new FutureTask<>(() -> peer(finalItem,immediate).run(null,"stream close"));
        new Thread(finalTask).start();
        try { check(finalOutput.await(4,TimeUnit.SECONDS),"immediate complete item before terminal"); }
        finally { new File(finalItem,"saw-final").createNewFile(); }
        check("completed".equals(finalTask.get(4,TimeUnit.SECONDS).status),"last line before exit drained");
        finalLineRace();
        File hold = scenario("hold");
        Capture events = new Capture();
        PhoneCodex live = peer(hold,events);
        FutureTask<PhoneToolProcess.Result> task = new FutureTask<>(() -> live.run(null,"stop"));
        new Thread(task).start();
        check(events.partial.await(5,TimeUnit.SECONDS),"actual partial before stop");
        live.stop();
        check("stopped".equals(task.get(5,TimeUnit.SECONDS).status) && trace(hold).contains("turn/interrupt"),"native stop receipt");

        File rejectedStop = scenario("stopreject");
        Capture refusedStop = new Capture();
        PhoneCodex pending = peer(rejectedStop,refusedStop);
        FutureTask<PhoneToolProcess.Result> later = new FutureTask<>(() -> pending.run(null,"once"));
        new Thread(later).start();
        check(refusedStop.partial.await(5,TimeUnit.SECONDS) && pending.stop(),"ask native stop");
        check(refusedStop.unknown.await(5,TimeUnit.SECONDS) && !later.isDone() && !pending.stop(),"reject stop, retain original ownership");
        check("completed".equals(later.get(5,TimeUnit.SECONDS).status),"late natural receipt after rejected stop");
        File detached = scenario("detached");
        Capture closedPipe = new Capture();
        PhoneCodex disconnected = peer(detached,closedPipe);
        FutureTask<PhoneToolProcess.Result> disconnectedTask = new FutureTask<>(() -> disconnected.run(null,"once"));
        new Thread(disconnectedTask).start();
        check(closedPipe.unknown.await(5,TimeUnit.SECONDS) && !disconnectedTask.isDone() && !disconnected.canStop(),"closed pipe, live child owned");
        check("unknown".equals(disconnectedTask.get(5,TimeUnit.SECONDS).status) && new File(detached,"survived").exists(),"child survived until natural exit");
        File eof = scenario("eof");
        check("unknown".equals(peer(eof,new Capture()).run(null,"eof").status) && new File(eof,"eof-received").exists(),"close stdin after stdout loss");

        File billing = scenario("billing");
        try (PhoneCodex wrong = peer(billing,state)) {
            check(!wrong.probe() && "unavailable".equals(state.account),"API identity refused");
        }
        File login = scenario("login");
        try (PhoneCodex auth = peer(login,state)) {
            check("complete".equals(auth.login((url,code) -> check("ABCD-TEST".equals(code) &&
                            "https://auth.openai.com/codex/device?op=fixture%2Bvalue".equals(url),"official challenge with intact query")))
                    && "ready".equals(state.account),"matching completion and identity recheck");
        }
        File cancel = scenario("cancel");
        try (PhoneCodex auth = peer(cancel,state)) {
            check("idle".equals(auth.login((url,code) -> auth.cancelLogin())) && trace(cancel).contains("account/login/cancel"),"native cancel receipt");
        }
        File bad = scenario("badlogin");
        try (PhoneCodex auth = peer(bad,state)) {
            try { auth.login((url,code) -> { throw new AssertionError("unsafe challenge exposed"); }); throw new AssertionError("unsafe URL accepted"); }
            catch (java.io.IOException expected) {
                String detail = PhoneCodex.failureDetail(expected);
                check(detail.contains("官方網址核對") && !detail.contains("never-show"),"reject non-provider URL with safe reason");
            }
        }
        try (PhoneCodex auth = peer(scenario("badcode"),state)) {
            try { auth.login((url,code) -> { throw new AssertionError("unsafe code exposed"); }); throw new AssertionError("unsafe code accepted"); }
            catch (java.io.IOException expected) {
                String detail = PhoneCodex.failureDetail(expected);
                check(detail.contains("格式不符") && !detail.contains("private"),"malformed challenge with safe reason");
            }
        }
        File fails = scenario("failchallenge");
        try (PhoneCodex auth = peer(fails,state)) {
            FutureTask<String> start = new FutureTask<>(() -> auth.login((url,code) -> { throw new AssertionError(); }));
            new Thread(start).start();
            waitFile(new File(fails,"waiting-challenge"));
            auth.cancelLogin();
            new File(fails,"fail-challenge").createNewFile();
            try { start.get(5,TimeUnit.SECONDS); throw new AssertionError("cancel masked transport failure"); }
            catch (java.util.concurrent.ExecutionException expected) {
                check(expected.getCause() instanceof java.io.IOException &&
                        PhoneCodex.failureDetail((Exception)expected.getCause()).contains("管線已關閉"),"cancel does not mask pipe loss before deadline");
            }
        }
        loginRequestDeadline();
        File race = scenario("cancelcomplete");
        try (PhoneCodex auth = peer(race,state)) {
            check("complete".equals(auth.login((url,code) -> auth.cancelLogin())) && "ready".equals(state.account),"completion wins cancel error");
        }
        File gone = scenario("cancelnotfound");
        try (PhoneCodex auth = peer(gone,state)) {
            check("idle".equals(auth.login((url,code) -> auth.cancelLogin())),"cancel notFound without notification");
        }
        File slow = scenario("slowinit");
        try (PhoneCodex auth = peer(slow,state)) {
            FutureTask<String> start = new FutureTask<>(() -> auth.login((url,code) -> { throw new AssertionError(); }));
            new Thread(start).start();
            waitFile(new File(slow,"trace"));
            auth.cancelLogin();
            try { check("idle".equals(start.get(2,TimeUnit.SECONDS)) && !trace(slow).contains("account/login/start"),"cancel during initialize before native login"); }
            finally { new File(slow,"continue-init").createNewFile(); }
        }
        File toolReady = new File(base,"tool-ready");
        CountDownLatch toolPending = new CountDownLatch(1);
        CountDownLatch forcePending = new CountDownLatch(1);
        PhoneToolProcess stubborn = new PhoneToolProcess(detail -> {
            if (detail.contains("強制")) forcePending.countDown(); else toolPending.countDown();
        });
        FutureTask<PhoneToolProcess.Result> waiting = new FutureTask<>(() -> stubborn.run(Arrays.asList("/system/bin/sh","-c",
                "trap '' TERM; echo ready > tool-ready; exec /system/bin/sleep 10"),base,false));
        new Thread(waiting).start();
        waitFile(toolReady);
        check(!stubborn.canForceStop() && stubborn.stop() && toolPending.await(5,TimeUnit.SECONDS) &&
                !waiting.isDone() && stubborn.canForceStop(),"TERM-ignoring process retained until explicit force");
        check(stubborn.forceStop(),"force request sent to owned process");
        check(forcePending.await(3,TimeUnit.SECONDS) || waiting.isDone(),"force request yields real exit or pending receipt");
        check("unknown".equals(waiting.get(10,TimeUnit.SECONDS).status),"direct tool exit after force leaves work unknown");
    }

    private static Context context() {
        return context(base);
    }

    private static Context context(File directory) {
        return new ContextWrapper(null) {
            @Override public Context getApplicationContext() { return this; }
            @Override public String getPackageName() { return "tw.k.harness"; }
            @Override public File getFilesDir() { return directory; }
            @Override public ApplicationInfo getApplicationInfo() {
                ApplicationInfo info = new ApplicationInfo();
                info.nativeLibraryDir = base.getAbsolutePath();
                return info;
            }
            @Override public SQLiteDatabase openOrCreateDatabase(String name,int mode,SQLiteDatabase.CursorFactory f) {
                return SQLiteDatabase.openOrCreateDatabase(new File(directory,name),f);
            }
        };
    }

    private static JSONObject call(PhoneBackend b,String method,Object... fields) throws Exception {
        return new JSONObject(b.call(PhoneCodex.obj("method",method,"params",PhoneCodex.obj(fields)).toString()));
    }

    private static JSONObject data(PhoneBackend b,String method,Object... fields) throws Exception {
        return call(b,method,fields).getJSONObject("data");
    }

    private static JSONObject runByKey(JSONObject state,String key) throws Exception {
        JSONArray runs = state.getJSONArray("runs");
        for (int i = 0; i < runs.length(); i++) {
            JSONObject run = runs.getJSONObject(i);
            if (key.equals(run.getString("requestId"))) return run;
        }
        throw new AssertionError("missing receipt " + key);
    }

    private static class TestTermux extends PhoneTermux {
        JSONObject last;
        int turns;
        TestTermux() { super(context()); }
        @Override String unavailable() { return null; }
        @Override void dispatch(JSONObject request) {
            last = request;
            if ("turn".equals(request.optString("op"))) turns++;
        }
    }

    private static android.os.Bundle bundle(JSONObject packet) {
        String stdout = packet.toString();
        android.os.Bundle result = new android.os.Bundle();
        result.putInt("err",android.app.Activity.RESULT_OK);
        result.putInt("exitCode",0);
        result.putString("stdout",stdout);
        result.putString("stdout_original_length",String.valueOf(stdout.length()));
        result.putString("stderr","");
        result.putString("stderr_original_length","0");
        return result;
    }

    private static void report(PhoneBackend backend,JSONObject request,Object... fields) throws Exception {
        JSONObject packet = PhoneCodex.obj(fields);
        for (String key : Arrays.asList("op","provider","id")) packet.put(key,request.getString(key));
        backend.termuxResult(packet.getString("op"),packet.getString("provider"),packet.getString("id"),bundle(packet));
    }

    private static final String ROOM_SESSION = "aaaa0000-89ab-4cde-8fab-0123456789ab";

    private static void oldRooms(Context sandbox) {
        try (SQLiteDatabase db = sandbox.openOrCreateDatabase("phone-work.db",Context.MODE_PRIVATE,null)) {
            db.execSQL("CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL)");
            db.execSQL("CREATE TABLE rooms (id TEXT PRIMARY KEY, projectId TEXT NOT NULL, title TEXT NOT NULL, nativeThread TEXT, provider TEXT NOT NULL DEFAULT 'gpt',model TEXT)");
            db.execSQL("CREATE TABLE runs (id TEXT PRIMARY KEY, roomId TEXT NOT NULL, requestId TEXT NOT NULL UNIQUE, kind TEXT NOT NULL,text TEXT NOT NULL,status TEXT NOT NULL,output TEXT NOT NULL DEFAULT '',exitCode INTEGER,error TEXT NOT NULL DEFAULT '',awaitingTermux INTEGER NOT NULL DEFAULT 0,stopRequested INTEGER NOT NULL DEFAULT 0,toolNotice TEXT NOT NULL DEFAULT '')");
            db.execSQL("INSERT INTO projects VALUES ('project','原專案'), ('other','另個專案')");
            db.execSQL("INSERT INTO rooms VALUES ('a','project','舊房',?,'gpt','gpt-old'),('x','other','不同專案',NULL,'gpt',NULL),('b','project','B',NULL,'gpt',NULL),('c','project','C',NULL,'gpt',NULL)",new Object[]{ROOM_SESSION});
            db.execSQL("INSERT INTO runs (id,roomId,requestId,kind,text,status,output) VALUES ('old-turn','a','old-key','message','舊訊息','completed','舊回覆')");
            db.execSQL("INSERT INTO projects VALUES ('pending','等待中的工作')");
            for (String state : Arrays.asList("running","stopping")) {
                db.execSQL("INSERT INTO rooms VALUES (?,'pending',?,NULL,'gpt','gpt-old')",new Object[]{state,state});
                db.execSQL("INSERT INTO runs (id,roomId,requestId,kind,text,status,awaitingTermux,stopRequested) VALUES (?,?,?,'message','舊工作',?,1,?)",
                        new Object[]{"turn-"+state,state,"pending-"+state,state,"stopping".equals(state) ? 1 : 0});
            }
            db.setVersion(2);
        }
    }

    private static JSONObject findRoom(PhoneBackend b,String id) throws Exception {
        JSONArray rooms = data(b,"snapshot").getJSONArray("rooms");
        for (int i=0;i<rooms.length();i++) if (id.equals(rooms.getJSONObject(i).getString("id"))) return rooms.getJSONObject(i);
        return null;
    }

    private static String activeRooms(PhoneBackend b,String project) throws Exception {
        JSONArray rooms = data(b,"snapshot").getJSONArray("rooms");
        java.util.ArrayList<String> ids = new java.util.ArrayList<>();
        for (int i=0;i<rooms.length();i++) {
            JSONObject room = rooms.getJSONObject(i);
            if (project.equals(room.getString("projectId")) && room.getInt("archived") == 0) ids.add(room.getString("id"));
        }
        return String.join(",",ids);
    }

    private static void upgradedPendingRuns(PhoneBackend b,TestTermux transport,Context sandbox) throws Exception {
        int turns = transport.turns;
        data(b,"refreshCore","provider","gpt");
        report(b,transport.last,"status","ready","models",new JSONArray().put("gpt-old").put("gpt-new"),
                "efforts",PhoneCodex.obj("gpt-new",new JSONArray().put("high")));
        JSONObject snapshot = data(b,"snapshot");
        for (String state : Arrays.asList("running","stopping")) {
            JSONObject pending = runByKey(snapshot,"pending-"+state);
            check("unknown".equals(pending.getString("status")) && pending.getBoolean("awaitingTermux")
                    && pending.getBoolean("canStop") == "running".equals(state),"v2 pending "+state+" retains receipt and stop state");
            check(!call(b,"archiveRoom","roomId",state).getBoolean("ok"),"cannot archive upgraded "+state);
            check(!call(b,"deleteRoom","roomId",state,"confirmed",true).getBoolean("ok"),"cannot delete upgraded "+state);
            check(!call(b,"updateRoom","roomId",state,"model","gpt-new","effort","high").getBoolean("ok"),"cannot change selection on upgraded "+state);
            check(!call(b,"startRun","kind","message","roomId",state,"model","gpt-old","text","新訊息","requestId","new-"+state).getBoolean("ok"),
                    "cannot submit another turn over upgraded "+state);
            JSONObject room = findRoom(b,state);
            check(room.getInt("archived")==0 && "gpt-old".equals(room.getString("model")),"upgraded busy room retains its binding");
        }
        // Arrange an already archived busy fixture so the delete guard must check the outstanding receipt as well.
        try (SQLiteDatabase db = sandbox.openOrCreateDatabase("phone-work.db",Context.MODE_PRIVATE,null)) {
            db.execSQL("UPDATE rooms SET archived=1 WHERE id='stopping'");
        }
        check(!call(b,"deleteRoom","roomId","stopping","confirmed",true).getBoolean("ok")
                && findRoom(b,"stopping").getInt("archived")==1,"confirmed deletion still checks archived pending receipt");
        JSONObject after = data(b,"snapshot");
        check(after.getJSONArray("runs").length()==snapshot.getJSONArray("runs").length()
                && runByKey(after,"pending-stopping").getBoolean("awaitingTermux") && transport.turns==turns,
                "upgrade and blocked actions dispatch no work or duplicate records");
    }

    private static void roomManagement() throws Exception {
        File directory = new File(base,"room-upgrade");
        check(directory.mkdir(),"isolated old database");
        Context sandbox = context(directory);
        oldRooms(sandbox);
        TestTermux transport = new TestTermux();
        PhoneBackend b = new PhoneBackend(sandbox,transport);
        JSONObject old = findRoom(b,"a");
        check("a,b,c".equals(activeRooms(b,"project")) && "x".equals(activeRooms(b,"other")) && "gpt-old".equals(old.getString("model"))
                && old.getInt("pinned")==0 && old.getString("effort").isEmpty(),"v2 preserves order and binding");
        String oldReceipt = data(b,"startRun","kind","message","roomId","a","model","gpt-old","text","舊訊息","requestId","old-key").getString("runId");
        check("old-turn".equals(oldReceipt) && transport.turns==0,"old receipts survive migration without dispatch");
        data(b,"startRun","kind","message","roomId","a","model","gpt-old","text","接續","requestId","before-refresh");
        check(ROOM_SESSION.equals(transport.last.getString("session")) && transport.last.getString("effort").isEmpty(),"legacy binding resumes before catalogue reload");
        report(b,transport.last,"status","completed","session",ROOM_SESSION,"exitCode",0,"output","接續完成");
        check(!call(b,"updateRoom","roomId","a","model","unlisted").getBoolean("ok"),"changing a model requires a catalogue");
        upgradedPendingRuns(b,transport,sandbox);
        data(b,"moveRoom","roomId","c","direction","up");
        check("a,c,b".equals(activeRooms(b,"project")),"move skips other projects");
        data(b,"updateRoom","roomId","b","pinned",true);
        data(b,"updateRoom","roomId","a","pinned",true);
        check("b,a,c".equals(activeRooms(b,"project")),"pin order");
        data(b,"moveRoom","roomId","a","position",1);
        check("a,b,c".equals(activeRooms(b,"project")) && !call(b,"moveRoom","roomId","a","position",3).getBoolean("ok")
                && !call(b,"moveRoom","roomId","a","position",1.5).getBoolean("ok"),"move only within pin group");
        data(b,"moveRoom","roomId","b","direction","down");
        data(b,"updateRoom","roomId","b","title"," 改名 ");
        b = new PhoneBackend(sandbox,transport);
        check("a,b,c".equals(activeRooms(b,"project")) && "x".equals(activeRooms(b,"other")) && findRoom(b,"a").getInt("pinned")==1
                && "改名".equals(findRoom(b,"b").getString("title")),"group order and name survive reopen");

        data(b,"refreshCore","provider","gpt");
        report(b,transport.last,"status","ready","models",new JSONArray().put("gpt-new").put("gpt-old"),
                "efforts",PhoneCodex.obj("gpt-new",new JSONArray().put("high"),"gpt-old",new JSONArray().put("low")));
        JSONObject core = data(b,"snapshot").getJSONObject("cores").getJSONObject("gpt");
        check(core.getJSONArray("models").length()==2 && "high".equals(core.getJSONObject("efforts").getJSONArray("gpt-new").getString(0)),"native per-model effort catalogue");
        check(!call(b,"updateRoom","roomId","a","title","不應保存","model","gpt-new","effort","low").getBoolean("ok")
                && "舊房".equals(findRoom(b,"a").getString("title")),"reject mismatched effort atomically");
        check(!call(b,"createRoom","title","未列型號","projectId","project","provider","gpt","model","gpt-fake").getBoolean("ok"),"cannot create unlisted model");
        data(b,"updateRoom","roomId","a","model","gpt-new","effort","high");
        check("old-turn".equals(data(b,"startRun","kind","message","roomId","a","model","gpt-old","text","舊訊息","requestId","old-key").getString("runId"))
                && !call(b,"startRun","kind","message","roomId","a","model","gpt-new","effort","high","text","舊訊息","requestId","old-key").getBoolean("ok")
                && transport.turns==1,"deduplicate by original turn selection after model change");
        data(b,"refreshCore","provider","gemini");
        report(b,transport.last,"status","ready","models",new JSONArray().put("gemini-fixture-high"));
        check(!call(b,"createRoom","title","無效","projectId","other","provider","gemini","model","gemini-fixture-high","effort","high").getBoolean("ok"),"Gemini rejects separate effort");
        String gemini = data(b,"createRoom","title","完整型號","projectId","other","provider","gemini","model","gemini-fixture-high").getString("id");
        data(b,"startRun","kind","message","roomId",gemini,"model","gemini-fixture-high","text","新房","requestId","gemini-key");
        check("gemini-fixture-high".equals(transport.last.getString("model")) && transport.last.getString("effort").isEmpty(),"Gemini dispatches exact native id");
        report(b,transport.last,"status","failed","error","fixture");
        b = new PhoneBackend(sandbox,transport);
        check(!call(b,"startRun","kind","message","roomId","a","model","gpt-new","text","接續","requestId","stale").getBoolean("ok")
                && !call(b,"startRun","kind","message","roomId","a","model","gpt-old","effort","high","text","接續","requestId","stale").getBoolean("ok"),"stale UI cannot run with a different binding");
        data(b,"startRun","kind","message","roomId","a","model","gpt-new","effort","high","text","換模接續","requestId","updated");
        JSONObject live = transport.last;
        check(ROOM_SESSION.equals(live.getString("session")) && "gpt-new".equals(live.getString("model")) && "high".equals(live.getString("effort"))
                && transport.turns==3,"selected model and effort persist and resume original native session");
        report(b,live,"status","unknown","error","尚待退出");
        check(!call(b,"archiveRoom","roomId","a").getBoolean("ok") && !call(b,"updateRoom","roomId","a","model","gpt-new","effort","high").getBoolean("ok")
                && !call(b,"deleteRoom","roomId","a","confirmed",true).getBoolean("ok"),"unresolved turn blocks archive and rebind");
        report(b,live,"status","unknown","processExited",true,"error","已退出");
        check(!call(b,"deleteRoom","roomId","a","confirmed",true).getBoolean("ok"),"can delete only from archive");
        data(b,"archiveRoom","roomId","a");
        check(findRoom(b,"a").getInt("archived")==1 && !call(b,"startRun","kind","projectFiles","roomId","a","requestId","archived").getBoolean("ok")
                && !call(b,"deleteRoom","roomId","a","confirmed","true").getBoolean("ok"),"archived rooms hold history and require explicit delete confirmation");
        int archivedRuns = data(b,"snapshot").getJSONArray("runs").length();
        check(!call(b,"startRun","kind","message","roomId","a","model","gpt-new","effort","high","text","已封存","requestId","archived-message").getBoolean("ok")
                && transport.turns==3 && data(b,"snapshot").getJSONArray("runs").length()==archivedRuns,"archived room rejects a valid bound message before dispatch");
        check(!call(b,"updateRoom","roomId","a","title","不可改名").getBoolean("ok") && "舊房".equals(findRoom(b,"a").getString("title")),
                "archived room rejects updates");
        check(!call(b,"moveRoom","roomId","a","direction","up").getBoolean("ok") && "b,c".equals(activeRooms(b,"project")),
                "archived room rejects moves");
        b = new PhoneBackend(sandbox,transport);
        check(findRoom(b,"a").getInt("archived")==1 && "舊回覆".equals(runByKey(data(b,"snapshot"),"old-key").getString("output")),"archive survives restart with history");
        data(b,"restoreRoom","roomId","a");
        check("b,a,c".equals(activeRooms(b,"project")) && findRoom(b,"a").getInt("pinned")==1,"restore includes pinned room");
        data(b,"startRun","kind","message","roomId","a","model","gpt-new","effort","high","text","還原","requestId","restored");
        check(ROOM_SESSION.equals(transport.last.getString("session")),"restored native binding");
        report(b,transport.last,"status","completed","session",ROOM_SESSION,"exitCode",0,"output","還原");
        File projectDir = new File(directory,"phone/projects/project");
        check(projectDir.mkdir(),"old private project directory");
        File retained = new File(projectDir,"keep.txt");
        Files.write(retained.toPath(),"專案檔案".getBytes(StandardCharsets.UTF_8));
        data(b,"archiveRoom","roomId","a");
        data(b,"deleteRoom","roomId","a","confirmed",true);
        b = new PhoneBackend(sandbox,transport);
        JSONObject remaining = data(b,"snapshot");
        check(findRoom(b,"a")==null && remaining.getJSONArray("runs").length()==3 && runByKey(remaining,"gemini-key")!=null
                && runByKey(remaining,"pending-running").getBoolean("awaitingTermux") && runByKey(remaining,"pending-stopping").getBoolean("awaitingTermux") && retained.isFile(),
                "delete removes only selected local room and history");
        check(!call(b,"startRun","kind","message","roomId",gemini,"model","gemini-fixture-high","text","再用","requestId","old-key").getBoolean("ok")
                && transport.turns==4,"deleted request remains retired after restart");
    }

    private static final String OLD_PROJECT = "bc70e6bd-e879-4606-ba0e-cc784296589f";

    private static void versionThree(Context sandbox) {
        oldRooms(sandbox);
        try (SQLiteDatabase db = sandbox.openOrCreateDatabase("phone-work.db",Context.MODE_PRIVATE,null)) {
            db.execSQL("ALTER TABLE rooms ADD COLUMN archived INTEGER NOT NULL DEFAULT 0");
            db.execSQL("ALTER TABLE rooms ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0");
            db.execSQL("ALTER TABLE rooms ADD COLUMN sortOrder INTEGER NOT NULL DEFAULT 0");
            db.execSQL("ALTER TABLE rooms ADD COLUMN effort TEXT NOT NULL DEFAULT ''");
            db.execSQL("UPDATE rooms SET sortOrder=rowid");
            db.execSQL("ALTER TABLE runs ADD COLUMN model TEXT");
            db.execSQL("ALTER TABLE runs ADD COLUMN effort TEXT NOT NULL DEFAULT ''");
            db.execSQL("UPDATE runs SET model=(SELECT model FROM rooms WHERE rooms.id=runs.roomId)");
            db.execSQL("CREATE TABLE retiredRequests (requestId TEXT PRIMARY KEY)");
            db.execSQL("INSERT INTO retiredRequests VALUES ('v3-retired')");
            db.execSQL("UPDATE projects SET id=? WHERE id='project'",new Object[]{OLD_PROJECT});
            db.execSQL("UPDATE rooms SET projectId=? WHERE projectId='project'",new Object[]{OLD_PROJECT});
            db.execSQL("UPDATE rooms SET archived=1,pinned=1 WHERE id='b'");
            db.execSQL("UPDATE rooms SET effort='high' WHERE id='a'");
            db.setVersion(3);
        }
    }

    private static JSONObject findProject(PhoneBackend b,String id) throws Exception {
        JSONArray projects = data(b,"snapshot").getJSONArray("projects");
        for (int i=0;i<projects.length();i++) if (id.equals(projects.getJSONObject(i).getString("id"))) return projects.getJSONObject(i);
        throw new AssertionError("missing project " + id);
    }

    private static void hiddenProject(PhoneBackend b) throws Exception {
        String id = OLD_PROJECT;
        check(!call(b,"createRoom","projectId",id,"title","延遲建房","provider","gpt").getBoolean("ok")
                && !call(b,"startRun","roomId","a","kind","message","requestId","hidden-run","model","gpt-old","effort","high","text","延遲送出").getBoolean("ok"),
                "hidden project refuses creation and a valid native binding");
        check(!call(b,"updateProject","projectId",id,"name","不應變更").getBoolean("ok")
                && !call(b,"moveProject","projectId",id,"direction","down").getBoolean("ok"),"hidden project refuses edits");
        check(!call(b,"updateRoom","roomId","a","title","不應變更").getBoolean("ok")
                && !call(b,"moveRoom","roomId","a","direction","down").getBoolean("ok")
                && !call(b,"archiveRoom","roomId","a").getBoolean("ok")
                && !call(b,"restoreRoom","roomId","b").getBoolean("ok")
                && !call(b,"deleteRoom","roomId","b","confirmed",true).getBoolean("ok"),"hidden project refuses room changes");
        check(!call(b,"listProjectFiles","projectId",id).getBoolean("ok")
                && !call(b,"readProjectFile","projectId",id,"name","keep.txt").getBoolean("ok"),"hidden project refuses listing and reading");
        try {
            b.importProjectFile(id,"late.txt","延遲匯入");
            throw new AssertionError("delayed hidden import succeeded");
        } catch (IllegalArgumentException expected) {
            check(!new File(base,"project-upgrade/phone/projects/"+id+"/late.txt").exists(),"delayed import created no file");
        }
        check(findRoom(b,"a").getInt("archived")==0 && "舊房".equals(findRoom(b,"a").getString("title"))
                && findRoom(b,"b").getInt("archived")==1 && findRoom(b,"b").getInt("pinned")==1
                && "舊回覆".equals(runByKey(data(b,"snapshot"),"old-key").getString("output")),"room states and old receipts retained");
    }

    private static void projectManagement() throws Exception {
        File directory = new File(base,"project-upgrade");
        check(directory.mkdir(),"isolated version 3 database");
        Context sandbox = context(directory);
        versionThree(sandbox);
        TestTermux transport = new TestTermux();
        PhoneBackend b = new PhoneBackend(sandbox,transport);
        JSONArray projects = data(b,"snapshot").getJSONArray("projects");
        JSONObject migrated = projects.getJSONObject(0);
        check(OLD_PROJECT.equals(migrated.getString("id")) && "other".equals(projects.getJSONObject(1).getString("id"))
                && "pending".equals(projects.getJSONObject(2).getString("id")) && "原專案".equals(migrated.getString("name"))
                && migrated.getInt("archived")==0 && migrated.getInt("pinned")==0 && migrated.getInt("trashed")==0,
                "version 3 order, names and new project fields");
        File oldDir = new File(directory,"phone/projects/"+OLD_PROJECT);
        check(oldDir.mkdir(),"old project private directory");
        b.importProjectFile(OLD_PROJECT,"keep.txt","專案資料");
        check(!call(b,"archiveProject","projectId","pending").getBoolean("ok")
                && !call(b,"deleteProject","projectId","pending","confirmed",true).getBoolean("ok"),"upgraded unresolved native work holds project");
        check(OLD_PROJECT.equals(data(b,"updateProject","projectId",OLD_PROJECT,"name"," 改名 ","pinned",true).getString("id"))
                && !call(b,"moveProject","projectId",OLD_PROJECT,"position",2).getBoolean("ok"),"project rename and pinned group boundary");
        data(b,"updateProject","projectId","other","pinned",true);
        data(b,"moveProject","projectId","other","position",1);
        check("other".equals(data(b,"snapshot").getJSONArray("projects").getJSONObject(0).getString("id")),"project positional move");
        data(b,"moveProject","projectId","other","direction","down");
        data(b,"archiveProject","projectId",OLD_PROJECT);
        hiddenProject(b);
        check(!call(b,"deleteProject","projectId",OLD_PROJECT,"confirmed","true").getBoolean("ok"),"project trash needs exact confirmation");
        data(b,"deleteProject","projectId",OLD_PROJECT,"confirmed",true);
        b = new PhoneBackend(sandbox,transport);
        JSONObject trashed = findProject(b,OLD_PROJECT);
        check(trashed.getInt("archived")==1 && trashed.getInt("trashed")==1 && trashed.getInt("pinned")==1
                && "改名".equals(trashed.getString("name")) && !call(b,"restoreProject","projectId",OLD_PROJECT).getBoolean("ok"),
                "reopen retains archived project in trash");
        data(b,"recoverProject","projectId",OLD_PROJECT);
        check(findProject(b,OLD_PROJECT).getInt("archived")==1 && findProject(b,OLD_PROJECT).getInt("trashed")==0,"recover to archive");
        data(b,"restoreProject","projectId",OLD_PROJECT);
        data(b,"deleteProject","projectId",OLD_PROJECT,"confirmed",true);
        hiddenProject(b);
        data(b,"recoverProject","projectId",OLD_PROJECT);
        JSONObject restored = data(b,"snapshot").getJSONArray("projects").getJSONObject(0);
        check(OLD_PROJECT.equals(restored.getString("id")) && restored.getInt("archived")==0 && restored.getInt("trashed")==0
                && restored.getInt("pinned")==1 && "專案資料".equals(b.readProjectFile(OLD_PROJECT,"keep.txt").getString("text")),
                "recover active project with original ordering and file contents");
        check("old-turn".equals(data(b,"startRun","roomId","a","kind","message","model","gpt-old","text","舊訊息","requestId","old-key").getString("runId"))
                && !call(b,"startRun","roomId","a","kind","message","model","gpt-old","effort","high","text","重送","requestId","v3-retired").getBoolean("ok")
                && transport.turns==0,"version 3 receipts and retired keys persist without new dispatch");
        data(b,"startRun","roomId","a","kind","message","model","gpt-old","effort","high","text","還原後接續","requestId","new-key");
        check(ROOM_SESSION.equals(transport.last.getString("session")) && "high".equals(transport.last.getString("effort"))
                && !call(b,"archiveProject","projectId",OLD_PROJECT).getBoolean("ok"),"project recovery resumes the native session and protects active work");
        JSONObject live = transport.last;
        data(b,"stopRun","roomId","a","runId",live.getString("id"));
        check(!call(b,"deleteProject","projectId",OLD_PROJECT,"confirmed",true).getBoolean("ok"),"stopping turn holds project");
        report(b,live,"status","completed","session",ROOM_SESSION,"exitCode",0,"output","還原完成");
        batchRooms(b,sandbox,transport);
    }

    private static void batchRooms(PhoneBackend b,Context sandbox,TestTermux transport) throws Exception {
        data(b,"archiveRoom","roomId","a");
        data(b,"archiveRoom","roomId","x");
        JSONArray pair = new JSONArray().put("x").put("a");
        data(b,"archiveProject","projectId",OLD_PROJECT);
        check(!call(b,"deleteRooms","roomIds",pair,"confirmed",true).getBoolean("ok") && findRoom(b,"x")!=null,
                "hidden project blocks entire batch across projects");
        data(b,"restoreProject","projectId",OLD_PROJECT);
        for (JSONArray invalid : Arrays.asList(new JSONArray(),new JSONArray().put("a").put("a"),
                new JSONArray().put("a").put(7),new JSONArray().put("a").put("x "),new JSONArray().put("a").put("c"))) {
            check(!call(b,"deleteRooms","roomIds",invalid,"confirmed",true).getBoolean("ok") && findRoom(b,"a")!=null
                    && "舊回覆".equals(runByKey(data(b,"snapshot"),"old-key").getString("output")),"invalid batch preserves first room and its receipts");
        }
        check(!call(b,"deleteRooms","roomIds",pair,"confirmed","true").getBoolean("ok") && findRoom(b,"x")!=null,"batch requires exact confirmation");
        try (SQLiteDatabase db = sandbox.openOrCreateDatabase("phone-work.db",Context.MODE_PRIVATE,null)) {
            db.execSQL("UPDATE rooms SET archived=1 WHERE id='running'");
        }
        check(!call(b,"deleteRooms","roomIds",new JSONArray().put("a").put("running"),"confirmed",true).getBoolean("ok")
                && findRoom(b,"a")!=null && runByKey(data(b,"snapshot"),"pending-running").getBoolean("awaitingTermux"),
                "unresolved archived room rejects the whole batch");
        check(pair.toString().equals(data(b,"deleteRooms","roomIds",pair,"confirmed",true).getJSONArray("roomIds").toString()),
                "successful batch returns exactly the selected ids in order");
        b = new PhoneBackend(sandbox,transport);
        JSONObject state = data(b,"snapshot");
        check(findRoom(b,"a")==null && findRoom(b,"x")==null && findRoom(b,"b").getInt("archived")==1
                && findRoom(b,"c")!=null && state.getJSONArray("runs").length()==2
                && runByKey(state,"pending-running").getBoolean("awaitingTermux") && runByKey(state,"pending-stopping").getBoolean("awaitingTermux")
                && "專案資料".equals(b.readProjectFile(OLD_PROJECT,"keep.txt").getString("text")),"batch removes only selected histories");
        for (String key : Arrays.asList("old-key","new-key","v3-retired"))
            check(!call(b,"startRun","roomId","c","kind","projectFiles","requestId",key).getBoolean("ok"),
                    "reopened database rejects retired request "+key);
        check(!call(b,"deleteRooms","roomIds",pair,"confirmed",true).getBoolean("ok") && transport.turns==1,
                "stale batch cannot change unrelated rooms or replay work");
        ownedProjectWork(b,sandbox);
    }

    private static void ownedProjectWork(PhoneBackend b,Context sandbox) throws Exception {
        String project = data(b,"createProject","name","本機工作").getString("id");
        String room = data(b,"createRoom","projectId",project,"title","檔案列舉","provider","gpt").getString("id");
        CountDownLatch released = new CountDownLatch(1);
        synchronized (b) {
            String run = data(b,"startRun","roomId",room,"kind","projectFiles","requestId","local-work").getString("runId");
            // The worker cannot release ownership until this monitor is released.
            try (SQLiteDatabase db = sandbox.openOrCreateDatabase("phone-work.db",Context.MODE_PRIVATE,null)) {
                db.execSQL("UPDATE runs SET status='unknown' WHERE id=?",new Object[]{run});
            }
            check(runByKey(data(b,"snapshot"),"local-work").getBoolean("owned")
                    && !call(b,"archiveProject","projectId",project).getBoolean("ok")
                    && !call(b,"deleteProject","projectId",project,"confirmed",true).getBoolean("ok"),
                    "owned local work protects the project even with an unknown database status");
            b.setListener(released::countDown);
        }
        check(released.await(5,TimeUnit.SECONDS),"local worker delivered its terminal receipt");
        b.setListener(null);
        check(project.equals(data(b,"archiveProject","projectId",project).getString("id")),"project can be archived once ownership releases");
    }

    private static void store() throws Exception {
        roomManagement();
        projectManagement();
        TestTermux transport = new TestTermux();
        PhoneBackend backend = new PhoneBackend(context(),transport);
        String project = data(backend,"createProject","name","手機專案").getString("id");
        String room = data(backend,"createRoom","projectId",project,"title","本機對話","provider","gemini").getString("id");
        String otherRoom = data(backend,"createRoom","projectId",project,"title","空對話","provider","gpt").getString("id");
        check(!call(backend,"startRun","kind","rootCheck","roomId",room,"requestId","denied").getBoolean("ok"),"root is unavailable");
        check(!call(backend,"startRun","kind","message","roomId",room,"text","once","model","gemini-test","requestId","no-catalog").getBoolean("ok"),"no guessed model");
        data(backend,"refreshCore","provider","gemini");
        report(backend,transport.last,"status","ready","models",new JSONArray().put("gemini-test"));
        String id = data(backend,"startRun","kind","message","roomId",room,"text","once","model","gemini-test","requestId","once").getString("runId");
        JSONObject first = transport.last;
        check(transport.turns == 1 && first.isNull("session"),"first model turn");
        check(!first.has("screen"),"a normal message opens no tool connection");
        check(id.equals(data(backend,"startRun","kind","message","roomId",room,"text","once","model","gemini-test","requestId","once").getString("runId")) && transport.turns == 1,"idempotent receipt");
        check(!call(backend,"stopRun","roomId",otherRoom,"runId",id).getBoolean("ok"),"stop room scope");
        data(backend,"stopRun","roomId",room,"runId",id);
        report(backend,transport.last,"status","requested");
        JSONObject stopped = runByKey(data(backend,"snapshot"),"once");
        check(stopped.getBoolean("awaitingTermux") && !stopped.getBoolean("canStop") && "stopping".equals(stopped.getString("status")),"stop request is not terminal");
        String session = "01234567-89ab-4cde-8fab-0123456789ab";
        report(backend,first,"status","completed","session",session,"exitCode",0,"output","晚到回覆");
        JSONObject done = runByKey(data(backend,"snapshot"),"once");
        check("completed".equals(done.getString("status")) && "晚到回覆".equals(done.getString("output")) && !done.getBoolean("awaitingTermux"),"natural completion after stop");
        data(backend,"startRun","kind","message","roomId",room,"text","again","model","gemini-test","requestId","again");
        check(session.equals(transport.last.getString("session")) && transport.turns == 2,"resume originating session");
        JSONObject second = transport.last;
        check(!call(backend,"startRun","kind","message","roomId",room,"text","early","model","gemini-test","requestId","early").getBoolean("ok") &&
                transport.turns == 2,"missing callback still holds room without replay");
        data(backend,"stopRun","roomId",room,"runId",second.getString("id"));
        JSONObject stopSecond = transport.last;
        report(backend,second,"status","unknown","processExited",true,"session",session,"output","部分文字","error","原生回合沒有終態");
        JSONObject ended = runByKey(data(backend,"snapshot"),"again");
        check(!ended.getBoolean("awaitingTermux") && !ended.getBoolean("canStop") && "unknown".equals(ended.getString("status")) &&
                "部分文字".equals(ended.getString("output")) && "原生回合沒有終態".equals(ended.getString("error")),"child closed with unknown outcome releases room and keeps receipt");
        data(backend,"startRun","kind","message","roomId",room,"text","again","model","gemini-test","requestId","again");
        check(transport.turns == 2,"old request returns its receipt without a second submission");
        data(backend,"startRun","kind","message","roomId",room,"text","new message","model","gemini-test","requestId","third","allowFiles",true);
        JSONObject third = transport.last;
        check(transport.turns == 3 && session.equals(third.getString("session")),"a new manual message resumes the known session");
        report(backend,stopSecond,"status","failed","error","晚到的停止回條");
        report(backend,second,"status","completed","session",session,"exitCode",0,"output","舊工作的遲到回條");
        JSONObject after = data(backend,"snapshot");
        check("unknown".equals(runByKey(after,"again").getString("status")) && "running".equals(runByKey(after,"third").getString("status")) &&
                runByKey(after,"third").getBoolean("canStop") && transport.turns == 3,"late stop and turn cannot change either run");
        android.os.Bundle unknown = bundle(PhoneCodex.obj("op","turn","id",third.getString("id"),"provider","gemini",
                "status","unknown","processExited","true","error","沒有可信的退出證明"));
        PhoneScreenProtocolTest.endTurn(third,()->backend.termuxResult("turn","gemini",third.optString("id"),unknown));
        check(runByKey(data(backend,"snapshot"),"third").getBoolean("awaitingTermux"),"an unproven close cannot release a live run");
        android.os.Bundle shortResult = bundle(PhoneCodex.obj("op","turn","id",third.getString("id"),"provider","gemini","status","unknown","processExited",true));
        shortResult.putString("stdout_original_length","1000");
        backend.termuxResult("turn","gemini",third.getString("id"),shortResult);
        JSONObject lost = runByKey(data(backend,"snapshot"),"third");
        check(lost.getBoolean("awaitingTermux") && "unknown".equals(lost.getString("status")),"truncated callback holds room");
        check(!call(backend,"startRun","kind","message","roomId",room,"text","retry","model","gemini-test","requestId","retry").getBoolean("ok"),"no replay in unresolved room");
        // Leave a durable unresolved turn for the independent process-restart test.
    }

    public static void main(String[] args) {
        try { test(args); }
        catch (Throwable error) { error.printStackTrace(System.out); System.exit(1); }
    }

    /** An emulator-only local test peer. Production code never contains this class. */
    static final class ScreenRun implements AutoCloseable {
        final PhoneScreenProtocolTest.Peer peer;
        final TestTermux transport;
        final PhoneBackend backend;
        final JSONObject turn;

        ScreenRun(PhoneBackend backend,TestTermux transport,String run) throws Exception {
            this.backend=backend;
            this.transport=transport;
            turn=transport.last;
            peer=new PhoneScreenProtocolTest.Peer(turn.getJSONObject("screen"),run,true);
        }
        void localExit() throws Exception {
            report(backend,turn,"status","unknown","processExited",true,
                    "session",ROOM_SESSION,"error","手機上的執行程序已結束。AI 未回報最終結果。");
            JSONObject state=runByKey(data(backend,"snapshot"),"avd");
            check("unknown".equals(state.getString("status")) && !state.getBoolean("awaitingTermux")
                    && !state.getBoolean("canStop") && transport.turns==1,"closed locally without provider outcome");
        }
        void finish(boolean stopped) throws Exception {
            if (stopped) {
                check("stop".equals(transport.last.optString("op")) && turn.getString("id").equals(transport.last.getString("id")),"same run");
                check("stopping".equals(runByKey(data(backend,"snapshot"),"avd").getString("status")),"request only");
            }
            report(backend,turn,"status",stopped?"stopped":"completed","session",ROOM_SESSION,"exitCode",0,"output","fixture");
            check((stopped?"stopped":"completed").equals(runByKey(data(backend,"snapshot"),"avd").getString("status")),"confirmed receipt");
        }
        public void close() throws java.io.IOException { peer.close(); }
    }
    static ScreenRun screenPeer(File directory) throws Exception {
        base=directory;
        TestTermux transport=new TestTermux();
        PhoneBackend backend=new PhoneBackend(context(),transport);
        data(backend,"refreshCore","provider","gpt");
        report(backend,transport.last,"status","ready","models",new JSONArray().put("gpt-fixture"));
        String project=data(backend,"createProject","name","AVD").getString("id");
        String room=data(backend,"createRoom","projectId",project,"title","AVD","provider","gpt").getString("id");
        String run=data(backend,"startRun","kind","message","roomId",room,"text","fixture","model","gpt-fixture","requestId","avd").getString("runId");
        return new ScreenRun(backend,transport,run);
    }

    private static void screen() throws Exception {
        TestTermux transport = new TestTermux();
        PhoneBackend backend = new PhoneBackend(context(),transport);
        data(backend,"refreshCore","provider","gpt");
        report(backend,transport.last,"status","ready","models",new JSONArray().put("gpt-fixture"));
        String[] projects = new String[2], rooms = new String[2], runs = new String[2];
        JSONObject[] addresses = new JSONObject[2];
        for (int i=0;i<2;i++) {
            projects[i]=data(backend,"createProject","name","測試專案 "+i).getString("id");
            rooms[i]=data(backend,"createRoom","projectId",projects[i],"title","測試 "+i,"provider","gpt").getString("id");
            runs[i]=data(backend,"startRun","kind","message","roomId",rooms[i],"text","fixture","model","gpt-fixture","requestId","screen-"+i,"allowFiles",true).getString("runId");
            addresses[i]=transport.last.getJSONObject("screen");
        }
        PhoneScreenProtocolTest.files(backend, projects, runs, addresses);
        PhoneScreenProtocolTest.run(backend,rooms[0],runs[0],runs[1]);
        PhoneProjectFilesTest.run(new File(base,"phone/projects"),projects[0]);
    }

    private static void test(String[] args) throws Exception {
        if ("device-urls".equals(args[0])) {
            deviceUrls();
            System.out.println("phone device URLs: " + checks + " checks passed");
            return;
        }
        base = new File(args[0]);
        if (!base.getCanonicalPath().startsWith("/data/local/tmp/k-phone-backend-")) throw new IllegalArgumentException("test path");
        fixture = new File(base,"fixture.sh");
        if ("restart".equals(args[1])) {
            TestTermux transport = new TestTermux();
            JSONObject state = data(new PhoneBackend(context(),transport),"snapshot");
            check(state.getJSONArray("projects").length() == 1 && state.getJSONArray("rooms").length() == 2,"persistent rooms");
            JSONObject old = runByKey(state,"third");
            check(old.getBoolean("awaitingTermux") && "unknown".equals(old.getString("status")) && transport.turns == 0,"restart holds unresolved job and never resends");
            check(!runByKey(state,"again").getBoolean("awaitingTermux"),"a previously closed unknown run remains released after restart");
        } else if ("store".equals(args[1])) { store(); }
        else if ("screen".equals(args[1])) { screen(); return; }
        else { deviceUrls(); protocol(); store(); }
        System.out.println("phone emulator " + args[1] + ": " + checks + " checks passed");
    }
}
