package tw.k.harness;

import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.os.Bundle;
import android.database.sqlite.SQLiteDatabase;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.LinkedHashSet;
import java.util.Map;
import java.util.UUID;

/** Phone-only storage and process ownership. The trusted local view supplies the JavascriptInterface. */
public final class PhoneBackend {
    private static PhoneBackend instance;
    public static synchronized PhoneBackend get(Context context) {
        if (instance == null) instance = new PhoneBackend(context.getApplicationContext());
        return instance;
    }

    private final SQLiteDatabase db;
    private final File projectsDir;
    private final PhoneTermux termux;
    private final Map<String,Work> active = new HashMap<>();
    private final Map<String,JSONObject> catalog = new HashMap<>();
    private final Map<String,String> catalogRequest = new HashMap<>();
    private Runnable listener;

    private PhoneBackend(Context context) {
        this(context,new PhoneTermux(context));
    }

    PhoneBackend(Context context, PhoneTermux termux) {
        projectsDir = directory(new File(context.getFilesDir(),"phone/projects"));
        this.termux = termux;
        db = context.openOrCreateDatabase("phone-work.db",Context.MODE_PRIVATE,null);
        db.beginTransaction();
        try {
            db.execSQL("CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, name TEXT NOT NULL)");
            db.execSQL("CREATE TABLE IF NOT EXISTS rooms (id TEXT PRIMARY KEY, projectId TEXT NOT NULL, title TEXT NOT NULL, nativeThread TEXT)");
            db.execSQL("CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, roomId TEXT NOT NULL, requestId TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, text TEXT NOT NULL, status TEXT NOT NULL, output TEXT NOT NULL DEFAULT '', exitCode INTEGER, error TEXT NOT NULL DEFAULT '')");
            if (db.getVersion() == 0) {
                db.execSQL("ALTER TABLE rooms ADD COLUMN provider TEXT NOT NULL DEFAULT 'gpt'");
                db.execSQL("ALTER TABLE rooms ADD COLUMN model TEXT");
                // Threads in the original APK's CODEX_HOME cannot be resumed by another Android UID.
                db.execSQL("UPDATE rooms SET provider='legacy' WHERE nativeThread IS NOT NULL OR id IN (SELECT roomId FROM runs WHERE kind='message')");
                db.execSQL("ALTER TABLE runs ADD COLUMN awaitingTermux INTEGER NOT NULL DEFAULT 0");
                db.execSQL("ALTER TABLE runs ADD COLUMN stopRequested INTEGER NOT NULL DEFAULT 0");
                db.setVersion(1);
            }
            if (db.getVersion() < 2) {
                db.execSQL("ALTER TABLE runs ADD COLUMN toolNotice TEXT NOT NULL DEFAULT ''");
                db.setVersion(2);
            }
            if (db.getVersion() < 3) {
                db.execSQL("ALTER TABLE rooms ADD COLUMN archived INTEGER NOT NULL DEFAULT 0");
                db.execSQL("ALTER TABLE rooms ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0");
                db.execSQL("ALTER TABLE rooms ADD COLUMN sortOrder INTEGER NOT NULL DEFAULT 0");
                db.execSQL("ALTER TABLE rooms ADD COLUMN effort TEXT NOT NULL DEFAULT ''");
                db.execSQL("UPDATE rooms SET sortOrder=rowid");
                // Match retries against the original turn even after the room changes model.
                db.execSQL("ALTER TABLE runs ADD COLUMN model TEXT");
                db.execSQL("ALTER TABLE runs ADD COLUMN effort TEXT NOT NULL DEFAULT ''");
                db.execSQL("UPDATE runs SET model=(SELECT model FROM rooms WHERE rooms.id=runs.roomId) WHERE kind='message'");
                db.execSQL("CREATE TABLE retiredRequests (requestId TEXT PRIMARY KEY)");
                db.setVersion(3);
            }
            if (db.getVersion() < 4) {
                db.execSQL("ALTER TABLE projects ADD COLUMN archived INTEGER NOT NULL DEFAULT 0");
                db.execSQL("ALTER TABLE projects ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0");
                db.execSQL("ALTER TABLE projects ADD COLUMN trashed INTEGER NOT NULL DEFAULT 0");
                db.execSQL("ALTER TABLE projects ADD COLUMN sortOrder INTEGER NOT NULL DEFAULT 0");
                db.execSQL("UPDATE projects SET sortOrder=rowid");
                db.setVersion(4);
            }
            db.execSQL("UPDATE runs SET status='unknown',error='App 程序曾中斷，原有工作結果待確認。' WHERE status IN ('running','stopping')");
            db.setTransactionSuccessful();
        } finally { db.endTransaction(); }
    }

    private static File directory(File dir) {
        if (!dir.isDirectory() && !dir.mkdirs() && !dir.isDirectory()) throw new IllegalStateException("無法開啟手機專案的私有目錄。");
        return dir;
    }

    public synchronized void setListener(Runnable callback) { listener = callback; }
    public synchronized void removeListener(Runnable callback) { if (listener == callback) listener = null; }

    synchronized boolean hasPendingWork() {
        if (!active.isEmpty()) return true;
        try (Cursor c = db.rawQuery("SELECT 1 FROM runs WHERE awaitingTermux=1 OR status IN ('running','stopping') LIMIT 1",null)) {
            return c.moveToFirst();
        }
    }

    private void changed() {
        Runnable target;
        synchronized (this) { target = listener; }
        if (target != null) {
            try { target.run(); } catch (RuntimeException ignored) { /* A departing view cannot cancel a run. */ }
        }
    }

    private String first(String sql,String arg) {
        try (Cursor c = db.rawQuery(sql,new String[]{arg})) { return c.moveToFirst() ? c.getString(0) : null; }
    }

    private static String required(JSONObject p,String key) throws Exception {
        Object value = p.opt(key);
        if (!(value instanceof String) || ((String)value).trim().isEmpty()) throw new IllegalArgumentException("需要填寫完整資料。");
        return (String)value;
    }

    private static String title(JSONObject p,String field) throws Exception {
        String value = required(p,field).trim();
        if (value.length() > 200) throw new IllegalArgumentException("名稱請在 200 字元以內。");
        return value;
    }

    private static ContentValues values(String... pairs) {
        ContentValues data = new ContentValues();
        for (int i = 0; i < pairs.length; i += 2) data.put(pairs[i],pairs[i+1]);
        return data;
    }

    private static String optionalString(JSONObject p,String key) {
        if (!p.has(key)) return "";
        Object value = p.opt(key);
        if (!(value instanceof String)) throw new IllegalArgumentException("型號與推理程度須使用核心提供的文字。");
        return (String)value;
    }

    public String call(String json) {
        try {
            JSONObject request = new JSONObject(json);
            JSONObject params = request.optJSONObject("params");
            if (params == null) params = new JSONObject();
            JSONObject data;
            String method = request.getString("method");
            synchronized (this) { data = dispatch(method,params); }
            if (!"snapshot".equals(method) && !"listProjectFiles".equals(method) && !"readProjectFile".equals(method)) changed();
            return PhoneCodex.obj("ok",true,"data",data).toString();
        } catch (Exception error) {
            String reason = (error instanceof IllegalArgumentException || error instanceof IllegalStateException)
                    && error.getMessage() != null ? error.getMessage() : "手機本機資料或要求無法處理。";
            try { return PhoneCodex.obj("ok",false,"error",reason).toString(); }
            catch (Exception impossible) { throw new IllegalStateException(impossible); }
        }
    }

    private JSONObject dispatch(String method,JSONObject p) throws Exception {
        switch (method) {
            case "snapshot":
                return PhoneCodex.obj("projects",rows("SELECT id,name,archived,pinned,trashed FROM projects ORDER BY trashed,archived,pinned DESC,sortOrder,rowid"),
                        "rooms",rows("SELECT id,projectId,title,provider,model,effort,archived,pinned FROM rooms ORDER BY archived,pinned DESC,sortOrder,rowid"),
                        "runs",runRows(), "screenTools",PhoneAccessibilityService.available(),
                        "cores",PhoneCodex.obj("gpt",core("gpt"),"gemini",core("gemini")));
            case "createProject": {
                String name = title(p,"name");
                String id = UUID.randomUUID().toString();
                directory(new File(projectsDir,id));
                ContentValues project = values("id",id,"name",name);
                project.put("sortOrder",nextProjectPosition(0));
                db.insertOrThrow("projects",null,project);
                return PhoneCodex.obj("id",id);
            }
            case "updateProject":
            case "moveProject":
            case "archiveProject":
            case "restoreProject":
            case "deleteProject":
            case "recoverProject": return manageProject(method,p);
            case "createRoom": {
                String projectId = required(p,"projectId"), name = title(p,"title");
                requireVisibleProject(projectId);
                String id = UUID.randomUUID().toString();
                String provider = provider(p), model = optionalString(p,"model"), effort = optionalString(p,"effort");
                ContentValues room = values("id",id,"projectId",projectId,"title",name,"provider",provider);
                if (!model.isEmpty() || !effort.isEmpty()) {
                    validateSelection(provider,model,effort);
                    room.put("model",model);
                    room.put("effort",effort);
                }
                room.put("sortOrder",nextPosition(projectId,0));
                db.insertOrThrow("rooms",null,room);
                return PhoneCodex.obj("id",id);
            }
            case "updateRoom":
            case "moveRoom":
            case "archiveRoom":
            case "restoreRoom": return manageRoom(method,p);
            case "deleteRoom":
                String roomId = required(p,"roomId");
                deleteRooms(new JSONArray().put(roomId),p);
                return PhoneCodex.obj("id",roomId);
            case "deleteRooms": return deleteRooms(p.optJSONArray("roomIds"),p);
            case "refreshCore": return checkModels(provider(p));
            case "listProjectFiles": return filesForProject(required(p,"projectId")).list();
            case "readProjectFile": return readProjectFile(required(p,"projectId"),required(p,"name"));
            case "startRun": return start(p);
            case "stopRun": return stop(p);
            case "forceStopRun": return forceStop(p);
            default: throw new IllegalArgumentException("不支援這項手機操作。");
        }
    }

    private void requireVisibleProject(String id) {
        if (first("SELECT id FROM projects WHERE id=? AND archived=0 AND trashed=0",id) == null)
            throw new IllegalArgumentException("找不到可使用的手機專案。");
    }

    private long nextProjectPosition(int pinned) {
        return Long.parseLong(first("SELECT COALESCE(MAX(sortOrder),0)+1 FROM projects WHERE pinned=?",String.valueOf(pinned)));
    }

    private void requireProjectIdle(String id) {
        for (Work owner : active.values()) {
            if (id.equals(first("SELECT projectId FROM rooms WHERE id=?",owner.room)))
                throw new IllegalStateException("這個專案仍有對話持有執行中的工作。");
        }
        if (first("SELECT r.id FROM runs r JOIN rooms t ON t.id=r.roomId WHERE t.projectId=? AND " +
                "(r.awaitingTermux=1 OR r.status IN ('running','stopping')) LIMIT 1",id) != null)
            throw new IllegalStateException("這個專案仍有對話在等候工作結果。");
    }

    private JSONObject manageProject(String method,JSONObject p) throws Exception {
        String id = required(p,"projectId");
        db.beginTransaction();
        try {
            JSONArray matches = rows("SELECT archived,pinned,trashed FROM projects WHERE id=?",id);
            if (matches.length() == 0) throw new IllegalArgumentException("找不到這個手機專案。");
            JSONObject project = matches.getJSONObject(0);
            boolean archived = project.getInt("archived") == 1, trashed = project.getInt("trashed") == 1;
            int pinned = project.getInt("pinned");
            ContentValues edits = new ContentValues();
            if (trashed && !"recoverProject".equals(method)) throw new IllegalStateException("請先從回收筒還原專案。");
            switch (method) {
                case "recoverProject":
                    if (!trashed) throw new IllegalStateException("這個專案不在回收筒。");
                    edits.put("trashed",0);
                    break;
                case "deleteProject":
                    if (!Boolean.TRUE.equals(p.opt("confirmed"))) throw new IllegalArgumentException("請確認將專案移到回收筒。");
                    requireProjectIdle(id);
                    edits.put("trashed",1);
                    break;
                case "archiveProject":
                    requireProjectIdle(id);
                    edits.put("archived",1);
                    break;
                case "restoreProject":
                    edits.put("archived",0);
                    break;
                case "moveProject":
                    if (archived) throw new IllegalStateException("請先還原專案再調整順序。");
                    moveInGroup("projects","pinned=? AND archived=0 AND trashed=0",new String[]{String.valueOf(pinned)},id,p);
                    break;
                case "updateProject":
                    if (archived) throw new IllegalStateException("請先還原專案再調整設定。");
                    if (p.has("name")) edits.put("name",title(p,"name"));
                    if (p.has("pinned")) {
                        if (!(p.opt("pinned") instanceof Boolean)) throw new IllegalArgumentException("釘選設定無法辨認。");
                        int target = p.getBoolean("pinned") ? 1 : 0;
                        if (target != pinned) edits.put("sortOrder",nextProjectPosition(target));
                        edits.put("pinned",target);
                    }
                    if (edits.size() == 0) throw new IllegalArgumentException("請選擇要更新的專案設定。");
                    break;
            }
            if (edits.size() > 0) db.update("projects",edits,"id=?",new String[]{id});
            db.setTransactionSuccessful();
        } finally { db.endTransaction(); }
        return PhoneCodex.obj("id",id);
    }

    private JSONObject roomById(String id) throws Exception {
        JSONArray result = rows("SELECT id,projectId,provider,model,effort,nativeThread,pinned,archived FROM rooms WHERE id=?",id);
        if (result.length() == 0) throw new IllegalArgumentException("找不到這個手機對話。");
        JSONObject room = result.getJSONObject(0);
        requireVisibleProject(room.getString("projectId"));
        return room;
    }

    private void requireIdle(String room) {
        for (Work work : active.values()) if (work.room.equals(room)) throw new IllegalStateException("這個對話仍有工作執行中。");
        if (first("SELECT id FROM runs WHERE roomId=? AND (awaitingTermux=1 OR status IN ('running','stopping')) LIMIT 1",room) != null)
            throw new IllegalStateException("這個對話仍在等候原工作的結果。");
    }

    private long nextPosition(String project,int pinned) {
        try (Cursor c = db.rawQuery("SELECT COALESCE(MAX(sortOrder),0)+1 FROM rooms WHERE projectId=? AND pinned=? AND archived=0",
                new String[]{project,String.valueOf(pinned)})) {
            c.moveToFirst();
            return c.getLong(0);
        }
    }

    private JSONObject deleteRooms(JSONArray ids,JSONObject p) throws Exception {
        if (!Boolean.TRUE.equals(p.opt("confirmed"))) throw new IllegalArgumentException("請先確認刪除封存對話。");
        if (ids == null || ids.length() == 0) throw new IllegalArgumentException("請勾選要刪除的封存對話。");
        LinkedHashSet<String> selected = new LinkedHashSet<>();
        db.beginTransaction();
        try {
            for (int i=0;i<ids.length();i++) {
                Object value = ids.opt(i);
                if (!(value instanceof String) || !selected.add((String)value))
                    throw new IllegalArgumentException("請提供正確且不重複的對話識別碼。");
                String id = (String)value;
                if (roomById(id).getInt("archived") != 1) throw new IllegalArgumentException("請先封存對話，再確認刪除。");
                requireIdle(id);
            }
            for (String id : selected) {
                String[] where = {id};
                db.execSQL("INSERT INTO retiredRequests(requestId) SELECT requestId FROM runs WHERE roomId=?",where);
                db.delete("runs","roomId=?",where);
                db.delete("rooms","id=?",where);
            }
            db.setTransactionSuccessful();
        } finally { db.endTransaction(); }
        return PhoneCodex.obj("roomIds",ids);
    }

    private JSONObject manageRoom(String method,JSONObject p) throws Exception {
        String id = required(p,"roomId");
        String[] where = {id};
        db.beginTransaction();
        try {
            JSONObject room = roomById(id);
            boolean archived = room.getInt("archived") == 1;
            ContentValues edits = new ContentValues();
            switch (method) {
                case "archiveRoom":
                    requireIdle(id);
                    edits.put("archived",1);
                    break;
                case "restoreRoom":
                    if (archived) {
                        edits.put("archived",0);
                        edits.put("sortOrder",nextPosition(room.getString("projectId"),room.getInt("pinned")));
                    }
                    break;
                case "moveRoom":
                    if (archived) throw new IllegalStateException("請先還原對話再調整順序。");
                    moveInGroup("rooms","projectId=? AND pinned=? AND archived=0",
                            new String[]{room.getString("projectId"),String.valueOf(room.getInt("pinned"))},id,p);
                    break;
                case "updateRoom":
                    if (archived) throw new IllegalStateException("請先還原對話再調整設定。");
                    if (p.has("provider") && !room.getString("provider").equals(p.opt("provider")))
                        throw new IllegalArgumentException("請使用這個對話原有的核心。");
                    if (p.has("title")) edits.put("title",title(p,"title"));
                    if (p.has("pinned")) {
                        if (!(p.opt("pinned") instanceof Boolean)) throw new IllegalArgumentException("釘選設定無法辨認。");
                        int pinned = p.getBoolean("pinned") ? 1 : 0;
                        if (pinned != room.getInt("pinned")) edits.put("sortOrder",nextPosition(room.getString("projectId"),pinned));
                        edits.put("pinned",pinned);
                    }
                    if (p.has("model") || p.has("effort")) {
                        requireIdle(id);
                        String model = required(p,"model"), effort = optionalString(p,"effort");
                        validateSelection(room.getString("provider"),model,effort);
                        edits.put("model",model);
                        edits.put("effort",effort);
                    }
                    if (edits.size() == 0) throw new IllegalArgumentException("請選擇要更新的對話設定。");
                    break;
            }
            if (edits.size() > 0) db.update("rooms",edits,"id=?",where);
            db.setTransactionSuccessful();
        } finally { db.endTransaction(); }
        return PhoneCodex.obj("id",id);
    }

    private void moveInGroup(String table,String scope,String[] args,String id,JSONObject p) throws Exception {
        ArrayList<String> order = new ArrayList<>();
        ArrayList<Long> positions = new ArrayList<>();
        try (Cursor c = db.rawQuery("SELECT id,sortOrder FROM "+table+" WHERE "+scope+" ORDER BY sortOrder,rowid",args)) {
            while (c.moveToNext()) {
                order.add(c.getString(0));
                positions.add(c.getLong(1));
            }
        }
        int before = order.indexOf(id), after;
        if (p.has("position")) {
            Object position = p.opt("position");
            if (p.has("direction") || !(position instanceof Number) || ((Number)position).doubleValue() != ((Number)position).intValue()
                    || ((Number)position).intValue() < 1 || ((Number)position).intValue() > order.size())
                throw new IllegalArgumentException("請輸入這個群組內的有效位置。");
            after = ((Number)position).intValue()-1;
        } else {
            String direction = required(p,"direction");
            if ("up".equals(direction)) after = Math.max(0,before-1);
            else if ("down".equals(direction)) after = Math.min(order.size()-1,before+1);
            else throw new IllegalArgumentException("請選擇上移或下移。");
        }
        if (before == after) return;
        order.remove(before);
        order.add(after,id);
        for (int i=0;i<order.size();i++)
            db.execSQL("UPDATE "+table+" SET sortOrder=? WHERE id=?",new Object[]{positions.get(i),order.get(i)});
    }

    private JSONArray rows(String sql,String... args) throws Exception {
        JSONArray result = new JSONArray();
        try (Cursor c = db.rawQuery(sql,args)) {
            String[] names = c.getColumnNames();
            while (c.moveToNext()) {
                JSONObject row = new JSONObject();
                for (int i = 0; i < names.length; i++) {
                    if (c.isNull(i)) row.put(names[i],JSONObject.NULL);
                    else if (c.getType(i) == Cursor.FIELD_TYPE_INTEGER) row.put(names[i],c.getLong(i));
                    else row.put(names[i],c.getString(i));
                }
                result.put(row);
            }
        }
        return result;
    }

    private JSONArray runRows() throws Exception {
        JSONArray runs = rows("SELECT id,roomId,requestId,kind,text,status,output,exitCode,error,toolNotice,awaitingTermux,stopRequested FROM runs ORDER BY rowid");
        for (int i = 0; i < runs.length(); i++) {
            JSONObject run = runs.getJSONObject(i);
            Work owner = active.get(run.getString("id"));
            boolean pending = run.optInt("awaitingTermux") == 1;
            run.put("awaitingTermux",pending);
            run.put("owned",owner != null);
            run.put("canStop",pending ? run.optInt("stopRequested") == 0 : owner != null && owner.tool.canStop());
            run.put("canForceStop",owner != null && owner.tool.canForceStop());
        }
        return runs;
    }

    private static String provider(JSONObject p) throws Exception {
        String value = required(p,"provider");
        if (!"gpt".equals(value) && !"gemini".equals(value)) throw new IllegalArgumentException("請選擇 GPT 或 Gemini。");
        return value;
    }

    private JSONObject core(String provider) throws Exception {
        String issue = termux.unavailable();
        if (issue != null) return PhoneCodex.obj("status","unavailable","detail",issue,"permissionNeeded",issue.contains("Android 設定"));
        JSONObject cached = catalog.get(provider);
        return cached != null ? cached : PhoneCodex.obj("status","unchecked","detail","請讀取手機核心提供的型號。");
    }

    private JSONObject checkModels(String provider) throws Exception {
        String id = UUID.randomUUID().toString();
        termux.dispatch(PhoneCodex.obj("op","models","provider",provider,"id",id));
        catalogRequest.put(provider,id);
        catalog.put(provider,PhoneCodex.obj("status","checking","detail","正在讀取手機核心的模型目錄。"));
        return PhoneCodex.obj();
    }

    private static boolean contains(JSONArray list,String value) {
        if (list != null) for (int i = 0; i < list.length(); i++) if (value.equals(list.opt(i))) return true;
        return false;
    }

    private void validateSelection(String provider,String model,String effort) {
        JSONObject info = catalog.get(provider);
        if (model.isEmpty() || info == null || !"ready".equals(info.optString("status")) || !contains(info.optJSONArray("models"),model))
            throw new IllegalArgumentException("請從這個核心讀取的目錄選擇型號。");
        if (effort.isEmpty()) return;
        JSONObject efforts = info.optJSONObject("efforts");
        if (!"gpt".equals(provider) || efforts == null || !contains(efforts.optJSONArray(model),effort))
            throw new IllegalArgumentException("請使用這個型號支援的推理程度。");
    }

    synchronized void termuxResult(String op,String provider,String id,Bundle bundle) {
        try {
            if ("models".equals(op)) {
                if (!id.equals(catalogRequest.get(provider))) return;
                JSONObject reply = PhoneTermux.receipt(op,provider,id,bundle);
                JSONArray models = reply.optJSONArray("models");
                boolean ready = "ready".equals(reply.optString("status")) && models != null && models.length() > 0;
                JSONObject entry = PhoneCodex.obj("status",ready ? "ready" : "unavailable","models",models,
                        "detail",ready ? "已讀取手機核心的模型目錄。" : reply.optString("error","無法讀取模型目錄。"));
                if ("gpt".equals(provider)) {
                    JSONObject efforts = reply.optJSONObject("efforts");
                    entry.put("efforts",efforts != null ? efforts : new JSONObject());
                }
                catalog.put(provider,entry);
            } else {
                String room = first("SELECT roomId FROM runs WHERE id=? AND awaitingTermux=1",id);
                if (room == null || !provider.equals(first("SELECT provider FROM rooms WHERE id=?",room))) return;
                if ("turn".equals(op)) PhoneScreenConnection.revoke(id);
                JSONObject reply = PhoneTermux.receipt(op,provider,id,bundle);
                if ("stop".equals(op)) {
                    if ("failed".equals(reply.optString("status"))) {
                        db.update("runs",values("status","unknown","error",reply.optString("error","無法送出停止要求。"),"stopRequested","0"),"id=?",new String[]{id});
                        PhoneProgress.end(id,"unknown");
                    }
                } else if ("turn".equals(op)) {
                    String state = reply.getString("status");
                    if (!Arrays.asList("completed","failed","stopped","unknown").contains(state))
                        throw new IllegalArgumentException("原生核心尚未回報可辨認的終態。");
                    String nativeId = reply.optString("session","");
                    String bound = first("SELECT nativeThread FROM rooms WHERE id=?",room);
                    if (!nativeId.isEmpty() && (!nativeId.matches("[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}") || (bound != null && !bound.equals(nativeId))))
                        throw new IllegalArgumentException("原生對話識別碼與這個房間不符。");
                    String output = reply.optString("output","");
                    if ("completed".equals(state) && (nativeId.isEmpty() || output.trim().isEmpty() || reply.optInt("exitCode",-1) != 0))
                        throw new IllegalArgumentException("原生回傳缺少文字、對話識別碼或成功退出碼。");
                    boolean stillAwaiting = "unknown".equals(state) && !Boolean.TRUE.equals(reply.opt("processExited"));
                    ContentValues fields = values("status",state,"output",output,"error",reply.optString("error",""),
                            "awaitingTermux",stillAwaiting ? "1" : "0");
                    if (reply.has("toolNotice")) fields.put("toolNotice",reply.optString("toolNotice"));
                    if (!stillAwaiting) fields.put("stopRequested",1);
                    if (!reply.isNull("exitCode")) fields.put("exitCode",reply.getInt("exitCode"));
                    db.beginTransaction();
                    try {
                        if (!nativeId.isEmpty() && bound == null) db.update("rooms",values("nativeThread",nativeId),"id=?",new String[]{room});
                        db.update("runs",fields,"id=?",new String[]{id});
                        db.setTransactionSuccessful();
                    } finally { db.endTransaction(); }
                    boolean localExit="unknown".equals(state) && !stillAwaiting;
                    PhoneProgress.end(id,localExit?"localExit":state);
                }
            }
        } catch (Exception e) {
            PhoneProgress.end(id,"unknown");
            String why = e instanceof IllegalArgumentException ? e.getMessage() : "Termux 回傳內容無法核對。";
            try {
                if ("models".equals(op)) catalog.put(provider,PhoneCodex.obj("status","unavailable","detail",why));
                else db.update("runs",values("status","unknown","error",why),"id=? AND awaitingTermux=1",new String[]{id});
            } catch (Exception ignored) { /* An unreadable receipt can never start another command. */ }
        } finally { changed(); }
    }

    private JSONObject start(JSONObject p) throws Exception {
        String room = required(p,"roomId"), key = required(p,"requestId"), kind = required(p,"kind");
        String text = "message".equals(kind) ? required(p,"text") : "";
        boolean allowFiles = Boolean.TRUE.equals(p.opt("allowFiles"));
        boolean allowScreen = Boolean.TRUE.equals(p.opt("allowScreen"));
        boolean allowCapture = allowScreen && Boolean.TRUE.equals(p.opt("allowCapture"));
        boolean allowCommands = Boolean.TRUE.equals(p.opt("allowCommands"));
        if (allowScreen && !PhoneAccessibilityService.available())
            throw new IllegalStateException("請先在 Android 無障礙設定開啟 K 手機畫面工具。");
        if (key.length() > 200 || text.length() > 131072) throw new IllegalArgumentException("工作識別碼或訊息過長。");
        JSONObject binding = roomById(room);
        if (binding.getInt("archived") != 0) throw new IllegalStateException("請先還原對話再開始工作。");
        if (first("SELECT requestId FROM retiredRequests WHERE requestId=?",key) != null)
            throw new IllegalArgumentException("這個請求識別碼已用於刪除的對話。");
        String model = "message".equals(kind) ? required(p,"model") : "";
        String effort = "message".equals(kind) ? optionalString(p,"effort") : "";
        try (Cursor c = db.rawQuery("SELECT id,roomId,kind,text,model,effort FROM runs WHERE requestId=?",new String[]{key})) {
            if (c.moveToFirst()) {
                if (!room.equals(c.getString(1)) || !kind.equals(c.getString(2)) || !text.equals(c.getString(3))
                        || (!c.isNull(4) && !model.equals(c.getString(4))) || !effort.equals(c.getString(5)))
                    throw new IllegalArgumentException("這個請求識別碼已用於其他工作。");
                return PhoneCodex.obj("runId",c.getString(0));
            }
        }
        if (!"message".equals(kind) && !"projectFiles".equals(kind)) throw new IllegalArgumentException("不支援這項手機工作。");
        String project = binding.getString("projectId");
        requireIdle(room);
        String id = UUID.randomUUID().toString();
        ContentValues record = values("id",id,"roomId",room,"requestId",key,"kind",kind,"text",text,"status","running");
        if ("projectFiles".equals(kind)) {
            db.insertOrThrow("runs",null,record);
            Work work = new Work(id,room,new File(projectsDir,project));
            active.put(id,work);
            new Thread(work,"k-phone-files").start();
        } else {
            String provider = binding.getString("provider");
            if ("legacy".equals(provider)) throw new IllegalStateException("這是舊版 App 的對話。請另開手機對話使用 Termux。");
            String unavailable = termux.unavailable();
            if (unavailable != null) throw new IllegalStateException(unavailable);
            boolean firstSelection = binding.isNull("model");
            if (firstSelection) {
                validateSelection(provider,model,effort);
            } else {
                if (!model.equals(binding.getString("model")) || !effort.equals(binding.getString("effort")))
                    throw new IllegalStateException("請使用這個對話所選的原生型號與推理程度。");
                model = binding.getString("model");
                effort = binding.getString("effort");
            }
            JSONObject request = PhoneCodex.obj("op","turn","id",id,"provider",provider,"model",model,"effort",effort,"project",project,
                    "session",binding.opt("nativeThread"),"text",text);
            record.put("model",model);
            record.put("effort",effort);
            record.put("awaitingTermux",1);
            db.beginTransaction();
            try {
                db.insertOrThrow("runs",null,record);
                if (firstSelection) db.update("rooms",values("model",model,"effort",effort),"id=?",new String[]{room});
                db.setTransactionSuccessful();
            } finally { db.endTransaction(); }
            try {
                if (allowFiles || allowScreen || allowCommands) {
                    try { request.put("screen",PhoneScreenConnection.open(this,id,allowFiles,allowScreen,allowCapture,allowCommands)); }
                    catch (Exception unavailableTools) { request.put("screenUnavailable",true); }
                }
                termux.dispatch(request);
            }
            catch (IllegalStateException | IllegalArgumentException rejected) {
                PhoneScreenConnection.revoke(id);
                db.update("runs",values("status","failed","error",rejected.getMessage(),"awaitingTermux","0"),"id=?",new String[]{id});
            } catch (Exception lost) {
                PhoneScreenConnection.revoke(id);
                db.update("runs",values("status","unknown","error","Android 未確認 Termux 是否收到要求。"),"id=?",new String[]{id});
            }
        }
        return PhoneCodex.obj("runId",id);
    }

    synchronized void stopScreenRun(String id) {
        try {
            String room=first("SELECT roomId FROM runs WHERE id=? AND awaitingTermux=1 AND stopRequested=0",id);
            if (room!=null) stop(PhoneCodex.obj("roomId",room,"runId",id));
        } catch (Exception failure) {
            PhoneScreenConnection.revoke(id);
            PhoneProgress.end(id,"unknown");
        } finally { changed(); }
    }

    private JSONObject stop(JSONObject p) throws Exception {
        String room = required(p,"roomId"), id = required(p,"runId");
        if (!room.equals(first("SELECT roomId FROM runs WHERE id=?",id))) throw new IllegalArgumentException("這項工作不屬於目前對話。");
        PhoneScreenConnection.revoke(id);
        if (first("SELECT id FROM runs WHERE id=? AND awaitingTermux=1 AND stopRequested=0",id) != null) {
            String provider = first("SELECT provider FROM rooms WHERE id=?",room);
            db.update("runs",values("status","stopping","stopRequested","1"),"id=?",new String[]{id});
            PhoneProgress.end(id,"stopping");
            try { termux.dispatch(PhoneCodex.obj("op","stop","provider",provider,"id",id)); }
            catch (IllegalStateException | IllegalArgumentException refused) {
                PhoneProgress.end(id,"unknown");
                db.update("runs",values("status","unknown","error",refused.getMessage(),"stopRequested","0"),"id=?",new String[]{id});
            } catch (Exception lost) {
                PhoneProgress.end(id,"unknown");
                db.update("runs",values("status","unknown","error","停止要求的送達狀況未確認。"),"id=?",new String[]{id});
            }
            return PhoneCodex.obj("runId",id);
        }
        Work work = active.get(id);
        if (work != null) {
            boolean requested = work.tool.stop();
            if (requested) db.update("runs",values("status","stopping"),"id=?",new String[]{id});
        }
        return PhoneCodex.obj("runId",id);
    }

    private JSONObject forceStop(JSONObject p) throws Exception {
        String room = required(p,"roomId"), id = required(p,"runId");
        Work owner = active.get(id);
        if (!Boolean.TRUE.equals(p.opt("confirmed"))) throw new IllegalArgumentException("強制結束需要再次確認。");
        if (owner == null || !room.equals(owner.room)) throw new IllegalArgumentException("找不到這個對話持有的程序。");
        boolean sent = owner.tool.forceStop();
        if (!sent) throw new IllegalStateException("這個程序目前不需要或無法強制結束。");
        String detail = "已送出強制結束要求，正在等候手機程序的退出結果。";
        db.update("runs",values("status","unknown","error",detail),"id=?",new String[]{id});
        return PhoneCodex.obj("runId",id,"status","unknown","detail",detail);
    }


    String roomForCommand(String id) {
        return first("SELECT t.title FROM rooms t JOIN runs r ON r.roomId=t.id WHERE r.id=?",id);
    }

    String projectForLiveRun(String id) {
        String project = first("SELECT p.id FROM runs r JOIN rooms t ON t.id=r.roomId JOIN projects p ON p.id=t.projectId " +
                "WHERE r.id=? AND r.kind='message' AND r.status='running' AND r.awaitingTermux=1 AND r.stopRequested=0 " +
                "AND p.archived=0 AND p.trashed=0",id);
        if (project == null) throw new IllegalStateException("原回合已停止或失去歸屬。");
        return project;
    }

    private PhoneProjectFiles filesForProject(String projectId) throws Exception {
        requireVisibleProject(projectId);
        return new PhoneProjectFiles(projectsDir,projectId);
    }

    synchronized JSONObject importProjectFile(String projectId,String name,String text) throws Exception {
        JSONObject saved = filesForProject(projectId).create(name,text);
        changed();
        return saved;
    }

    synchronized JSONObject readProjectFile(String projectId,String name) throws Exception {
        return filesForProject(projectId).read(name);
    }

    JSONObject useProjectFileTool(String runId, String tool, JSONObject args) throws Exception {
        PhoneProjectFiles files = new PhoneProjectFiles(projectsDir,projectForLiveRun(runId));
        switch (tool) {
            case "list_files":
                if (args.length() == 0) return files.list();
                break;
            case "read_file":
                if (args.length() == 1) return files.read(required(args,"name"));
                break;
            case "create_file":
                if (args.length() == 2 && args.opt("text") instanceof String) {
                    JSONObject saved = files.create(required(args,"name"),args.getString("text"));
                    changed();
                    return saved;
                }
                break;
        }
        throw new IllegalArgumentException("專案檔案工具參數不符。");
    }

    private final class Work implements Runnable {
        final String id, room;
        final File cwd;
        final PhoneToolProcess tool = new PhoneToolProcess(this::uncertain);
        Work(String id,String room,File cwd) { this.id=id; this.room=room; this.cwd=cwd; }
        public void uncertain(String detail) {
            synchronized (PhoneBackend.this) {
                if (active.get(id) != this) return;
                db.update("runs",values("status","unknown","error",detail),"id=?",new String[]{id});
            }
            changed();
        }
        public void run() {
            PhoneToolProcess.Result result;
            try {
                result = tool.run(Arrays.asList("/system/bin/ls","-la","."),cwd,false);
            } catch (java.io.IOException e) {
                result = new PhoneToolProcess.Result("failed","",null,"無法執行手機的檔案列舉工具。");
            } catch (Exception e) {
                result = new PhoneToolProcess.Result("unknown","",null,"手機工作結果未確認。");
            }
            synchronized (PhoneBackend.this) {
                ContentValues fields = values("status",result.status,"output",result.output,"error",result.error);
                if (result.exitCode == null) fields.putNull("exitCode"); else fields.put("exitCode",result.exitCode);
                try { db.update("runs",fields,"id=?",new String[]{id}); }
                finally { active.remove(id); }
            }
            changed();
        }
    }
}
