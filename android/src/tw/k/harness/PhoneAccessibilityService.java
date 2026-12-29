package tw.k.harness;

import android.accessibilityservice.AccessibilityService;
import android.accessibilityservice.GestureDescription;
import android.app.KeyguardManager;
import android.content.Intent;
import android.content.pm.ResolveInfo;
import android.graphics.Path;
import android.graphics.Rect;
import android.os.Build;
import android.provider.Settings;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;

import org.json.JSONArray;
import org.json.JSONObject;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;

/** One user-initiated phone task. Each action consumes the last read, including failed attempts. */
public final class PhoneAccessibilityService extends AccessibilityService {
    private static final String SETTINGS="com.android.settings", SYSTEM="com.android.systemui";
    private static volatile PhoneAccessibilityService connected;

    static final class Session {
        String snapshot="", target="";
        // Only fixed categories, never the identity or content of an unexpected window.
        String expected="K", observed="尚未核對";
        int window=-1;
        boolean panel;
        long launchingUntil;
        void begin(String pkg,boolean quick) {
            target=pkg;
            expected=quick ? (pkg.isEmpty()?"快捷面板":"快捷面板或設定") : pkg.isEmpty()?"K":SETTINGS.equals(pkg)?"設定":"指定 App";
            observed="切換待核對";
            panel=quick;
            launchingUntil=android.os.SystemClock.uptimeMillis()+5000;
        }
        boolean switching() { return launchingUntil>android.os.SystemClock.uptimeMillis(); }
        boolean awaitingWindow(String pkg,String home) {
            if (!switching()) return false;
            if (target.isEmpty() && !panel) return !home.equals(pkg);
            if (panel && SYSTEM.equals(pkg)) return false;
            return !target.equals(pkg) || pkg.isEmpty();
        }
        PhoneSurface previous;
        JSONObject lastPage;
        CompletableFuture<JSONObject> deferred;
        void invalidate() { snapshot=""; previous=null; lastPage=null; }
        void release() {
            invalidate();
            if (deferred!=null) deferred.cancel(false);
        }
    }

    @Override protected void onServiceConnected() { super.onServiceConnected(); connected=this; }
    @Override public void onAccessibilityEvent(AccessibilityEvent event) { /* No event collection. */ }
    @Override public void onInterrupt() { PhoneScreenConnection.disableScreens(); }
    private void disconnect() {
        if (connected==this) { connected=null; PhoneScreenConnection.disableScreens(); }
    }
    @Override public boolean onUnbind(Intent intent) { disconnect(); return super.onUnbind(intent); }
    @Override public void onDestroy() { disconnect(); super.onDestroy(); }
    static boolean available() { return connected!=null; }

    static JSONObject use(Session session,String tool,JSONObject args) throws Exception {
        PhoneAccessibilityService service=connected;
        if (service==null) throw new IllegalStateException("請本人在 Android 無障礙設定開啟 K 手機畫面工具。");
        try {
            validateArgs(tool,args);
            return service.access(session,tool,args);
        }
        catch (Exception failure) { session.invalidate(); throw failure; }
    }

    static void validateArgs(String tool,JSONObject args) {
        if (args==null) throw new IllegalArgumentException("手機工具參數無效。");
        if (("read_ui".equals(tool) || "return_to_k".equals(tool)) && args.length()==0) return;
        if ("find_apps".equals(tool) && args.length()==1 && field(args,"query",80)) return;
        if (field(args,"snapshot",64)) {
            switch (tool) {
                case "back": case "quick_settings": case "open_settings": case "screenshot":
                    if (args.length()==1) return;
                    break;
                case "open_app":
                    if (args.length()==2 && field(args,"app",240) && args.optString("app").matches("[A-Za-z0-9_]+(\\.[A-Za-z0-9_]+)+")) return;
                    break;
                case "scroll":
                    if (args.length()==2 && ("forward".equals(args.opt("direction")) || "backward".equals(args.opt("direction")))) return;
                    break;
                case "tap": case "long_press":
                    if (args.length()==2 && field(args,"target",16)) return;
                    break;
                case "set_text":
                    if (args.length()==3 && field(args,"target",16) && args.opt("text") instanceof String && args.optString("text").length()<=4096) return;
                    break;
                case "gesture":
                    if (args.length()!=6) break;
                    for (String k:new String[]{"x","y","endX","endY","durationMs"})
                        if (!(args.opt(k) instanceof Integer) || args.optInt(k)<0 || args.optInt(k)>32768)
                            throw new IllegalArgumentException("請提供有效的整數手勢參數。");
                    if (args.optInt("durationMs")>=1 && args.optInt("durationMs")<=2500) return;
            }
        }
        throw new IllegalArgumentException("手機工具或參數不正確。");
    }
    private static boolean field(JSONObject args,String key,int max) {
        return args.opt(key) instanceof String && !args.optString(key).trim().isEmpty() && args.optString(key).length()<=max;
    }

    static PhoneAccessibilityService forProgress() {
        PhoneAccessibilityService service=connected;
        return service!=null && service.readyForProgress()?service:null;
    }

    boolean readyForProgress() {
        try { requirePhone(); return true; }
        catch (IllegalStateException unavailable) { return false; }
    }

    static JSONObject status(Session s,boolean revoked,boolean busy,boolean commandsEnabled) throws Exception {
        PhoneAccessibilityService service=connected;
        String state=service==null?"協助工具未連接":service.unavailableReason();
        if (state==null && s==null) state="本回合沒有畫面授權";
        if (state==null && busy) state="其他對話正在操作畫面";
        JSONObject result=PhoneCodex.obj("toolConnection","本回合已連線","androidSdk",Build.VERSION.SDK_INT,
                "accessibilityConnected",service!=null,"screenGrant",s!=null?"active":revoked?"revoked":"absent",
                "screenState",state==null?"可要求核對畫面":state,
                "singleWindowCaptureApi",Build.VERSION.SDK_INT>=34,"screenBusy",busy,
                "commandPolicy",commandsEnabled?"進階指令需在 K 前景核准":"本次未允許指令",
                "commandScope","Termux 現有權限，未提供 ADB 或 root","files","目前專案文字檔");
        if (s!=null) result.put("expected",s.expected).put("lastWindowCheck",s.observed)
                .put("canRequestReturn",state==null && (s.panel || !s.target.isEmpty()));
        return result;
    }

    private String unavailableReason() {
        KeyguardManager lock=getSystemService(KeyguardManager.class);
        if (connected!=this) return "協助工具未連接";
        if (lock==null || lock.isKeyguardLocked()) return "請本人解鎖手機。";
        if (!getSystemService(android.os.PowerManager.class).isInteractive()) return "請本人喚醒手機。";
        if (getSharedPreferences("k",MODE_PRIVATE).getBoolean("computerSide",true)) return "請本人切回 K 手機端。";
        return null;
    }

    private void requirePhone() {
        String reason=unavailableReason();
        if (reason!=null) throw new IllegalStateException(reason);
    }

    private AccessibilityNodeInfo active(boolean allowTransition) {
        requirePhone();
        if (Build.VERSION.SDK_INT>=33) clearCache();
        AccessibilityNodeInfo root=Build.VERSION.SDK_INT>=33 ? getRootInActiveWindow(0) : getRootInActiveWindow();
        AccessibilityWindowInfo w=root==null?null:root.getWindow();
        if (w==null || !w.isActive() || !w.isFocused() || (Build.VERSION.SDK_INT>=30 && w.getDisplayId()!=0)) {
            if (allowTransition) return null;
            throw new IllegalStateException("[no_focus] 目前沒有可供操作的前景視窗，請先核對畫面，勿重送動作。");
        }
        return root;
    }

    private boolean phone(AccessibilityNodeInfo root) {
        if (!getPackageName().contentEquals(String.valueOf(root.getPackageName()))) return false;
        for (AccessibilityNodeInfo marker:root.findAccessibilityNodeInfosByViewId(getPackageName()+":id/phone_local_page"))
            if (marker.isVisibleToUser() && MainActivity.PhonePage.class.getName().contentEquals(marker.getClassName())) return true;
        throw new IllegalStateException("尚未確認 K 手機頁面，請本人切回手機端。");
    }

    private static final class App {
        final String pkg,label;
        final Intent launcher;
        App(ResolveInfo info,String label) {
            pkg=info.activityInfo.packageName;
            this.label=label;
            launcher=Intent.makeMainActivity(new android.content.ComponentName(pkg,info.activityInfo.name));
        }
    }

    private Map<String,App> apps(String query,boolean exact) {
        Map<String,App> result=new LinkedHashMap<>();
        Intent intent=new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER);
        if (exact) intent.setPackage(query);
        for (ResolveInfo info:getPackageManager().queryIntentActivities(intent,0)) {
            if (info.activityInfo==null || !info.activityInfo.exported || !info.activityInfo.enabled) continue;
            String pkg=info.activityInfo.packageName, label=info.loadLabel(getPackageManager()).toString();
            if (pkg.equals(getPackageName()) || SYSTEM.equals(pkg) || PhoneSurface.protectedApp(pkg,label)
                    || PhoneSurface.protectedApp(pkg,info.activityInfo.applicationInfo.loadLabel(getPackageManager()).toString())) continue;
            if (exact ? pkg.equals(query) : (label+" "+pkg).toLowerCase(Locale.ROOT).contains(query.toLowerCase(Locale.ROOT)))
                result.putIfAbsent(pkg,new App(info,label));
        }
        return result;
    }

    private PhoneSurface surface(Session s,AccessibilityNodeInfo root) {
        String pkg=String.valueOf(root.getPackageName());
        AccessibilityWindowInfo win=root.getWindow();
        boolean panel=s.panel && SYSTEM.equals(pkg) && win!=null && win.getType()==AccessibilityWindowInfo.TYPE_SYSTEM;
        if (!panel && (win==null || win.getType()!=AccessibilityWindowInfo.TYPE_APPLICATION || !pkg.equals(s.target)
                || (!SETTINGS.equals(pkg) && !apps(pkg,true).containsKey(pkg)))) {
            s.observed="視窗不符";
            throw new IllegalStateException(s.target.isEmpty() && !s.panel
                    ?"[outside_app] 本回合未開啟目前的畫面，請本人切回 K，勿重送。"
                    :"[outside_app] 前景視窗不符合本回合的目標或範圍。停止操作，請本人接手或切回 K，勿重送。");
        }
        s.observed=panel?"快捷面板待檢查":SETTINGS.equals(pkg)?"已到設定，子頁未確認":"已到指定 App，內容未確認";
        PhoneSurface page;
        try { page=new PhoneSurface(root,panel); }
        catch (PhoneSurface.ProtectedPage denied) {
            s.observed=SETTINGS.equals(pkg)?"已到設定，受保護而未確認子頁":"受保護畫面";
            if (SETTINGS.equals(pkg))
                throw new IllegalStateException("[protected_page] 已到設定，但目前是受保護畫面，不能確認是否到達「"+s.expected+"」。請回 K，勿重送。");
            throw denied;
        }
        boolean listed=false;
        for (AccessibilityWindowInfo other:getWindows()) {
            if (other.getId()==win.getId()) listed=true;
            else if (other.getLayer()>win.getLayer() && !PhoneProgress.owns(other)) {
                Rect r=new Rect();
                other.getBoundsInScreen(r);
                if (Rect.intersects(page.area,r)) page.covered.add(r);
            }
        }
        if (!listed) throw new IllegalStateException("無法核對目標視窗，請重新讀取，勿重送動作。");
        return page;
    }

    private JSONObject access(Session s,String tool,JSONObject args) throws Exception {
        requirePhone();
        if ("return_to_k".equals(tool)) {
            if (s.target.isEmpty() && !s.panel) throw new IllegalStateException("本回合未從 K 開啟外部畫面。如已離開，請本人切回 K 手機端。");
            s.invalidate();
            if (s.panel && Build.VERSION.SDK_INT>=31) performGlobalAction(GLOBAL_ACTION_DISMISS_NOTIFICATION_SHADE);
            startActivity(new Intent(this,MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_REORDER_TO_FRONT));
            s.begin("",false);
            return submitted(true);
        }
        boolean transition="read_ui".equals(tool) && s.switching();
        s.observed="尚未核對前景視窗";
        AccessibilityNodeInfo root=active(transition);
        if (transition && (root==null || s.awaitingWindow(String.valueOf(root.getPackageName()),getPackageName()))) {
            s.invalidate();
            s.observed="正在切換";
            return PhoneCodex.obj("screen","launching","detail","正在切換，請稍後再讀取，不要重送動作。");
        }
        boolean atK=phone(root);
        if (atK) s.observed="K 手機端";
        if ("find_apps".equals(tool)) {
            if (!atK) throw new IllegalStateException("請先用 return_to_k 回到 K 再查找 App。");
            JSONArray list=new JSONArray();
            Map<String,App> matches=apps(args.getString("query"),false);
            for (App item:matches.values()) {
                list.put(PhoneCodex.obj("app",item.pkg,"label",item.label));
                if (list.length()==30) break;
            }
            return PhoneCodex.obj("matches",list,"truncated",matches.size()>list.length());
        }
        PhoneSurface now;
        try { now=atK?null:surface(s,root); }
        catch (PhoneSurface.EmptyPanel empty) {
            if (!transition) throw empty;
            s.invalidate();
            return PhoneCodex.obj("screen","launching","detail","快捷面板正在切換，請稍後再讀取，不要重送動作。");
        }
        if ("read_ui".equals(tool)) {
            // A tile can stay visible briefly before Settings takes focus.
            if (atK || !now.panel || s.target.isEmpty()) s.launchingUntil=0;
            if (!atK && !now.panel) s.panel=false;
            s.previous=now;
            s.window=root.getWindowId();
            s.snapshot=UUID.randomUUID().toString();
            JSONObject reply;
            if (atK) {
                s.target=""; s.panel=false; s.expected="K";
                reply=PhoneCodex.obj("screen","phone","scope","K 手機端。對話內容已省略。");
            } else {
                reply=now.describe();
                if (SETTINGS.equals(now.pkg)) reply.put("requested",s.expected)
                        .put("verify","只確認設定 App，請依標題或內容核對子頁。");
                else s.observed=now.panel?"快捷面板":"已核對指定 App";
            }
            s.lastPage=reply.put("snapshot",s.snapshot);
            return s.lastPage;
        }
        PhoneSurface previous=s.previous;
        boolean match=!s.snapshot.isEmpty() && s.snapshot.equals(args.optString("snapshot")) && s.window==root.getWindowId()
                && (atK?previous==null:now.same(previous));
        s.invalidate();
        if (!match) throw PhoneSurface.changed();
        if (atK) {
            if ("quick_settings".equals(tool)) {
                JSONObject receipt=submitted(performGlobalAction(GLOBAL_ACTION_QUICK_SETTINGS));
                s.begin("",true);
                return receipt;
            }
            if ("open_settings".equals(tool)) {
                launchSettings(Settings.ACTION_DISPLAY_SETTINGS);
                s.begin(SETTINGS,false);
                s.expected="顯示設定";
                return submitted(true);
            }
            if ("open_app".equals(tool)) {
                String pkg=args.getString("app");
                App app=apps(pkg,true).get(pkg);
                if (app==null) throw new IllegalStateException("查無可開啟的一般 App，或此 App 屬保護範圍。");
                if (SETTINGS.equals(pkg))
                    launchSettings(Settings.ACTION_SETTINGS);
                else startActivity(app.launcher.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED));
                s.begin(pkg,false);
                return submitted(true);
            }
            throw new IllegalStateException("K 本身不提供截圖、輸入或點按。");
        }
        if ("back".equals(tool)) {
            JSONObject receipt=submitted(performGlobalAction(GLOBAL_ACTION_BACK));
            if (SETTINGS.equals(now.pkg)) s.expected="設定";
            return receipt;
        }
        if ("screenshot".equals(tool)) {
            if (now.items.length()==0) throw PhoneSurface.blocked();
            if (Build.VERSION.SDK_INT<34 || now.panel) throw new IllegalStateException("僅支援 Android 14 以上的一般 App 單一視窗截圖。");
            s.deferred=PhoneWindowCapture.start(this,now,()->now.same(surface(s,active(false))));
            return null;
        }
        if (now.panel && "long_press".equals(tool)) {
            Rect tile=now.tileForHold(previous,args.getString("target"));
            if (tile!=null) {
                int timeout=android.view.ViewConfiguration.getLongPressTimeout();
                if (timeout<1 || timeout>3000) throw PhoneSurface.blocked();
                stroke(s,tile.centerX(),tile.centerY(),tile.centerX(),tile.centerY(),Math.max(1100,timeout+400));
                s.begin(SETTINGS,true);
                return null;
            }
        }
        if ("gesture".equals(tool)) {
            int x=args.getInt("x"), y=args.getInt("y"), x2=args.getInt("endX"), y2=args.getInt("endY");
            now.checkPath(x,y,x2,y2);
            stroke(s,x,y,x2,y2,args.getInt("durationMs"));
            if (SETTINGS.equals(now.pkg)) s.expected="設定";
            return null;
        }
        if ("tap".equals(tool) || "long_press".equals(tool) || "scroll".equals(tool) || "set_text".equals(tool)) {
            AccessibilityNodeInfo node=now.targets.get(args.optString("target"));
            if (node!=null) {
                Rect target=new Rect();
                node.getBoundsInScreen(target);
                PhoneProgress.avoid(target);
            }
            JSONObject receipt=submitted(now.operate(previous,tool,args));
            if ("tap".equals(tool) || "long_press".equals(tool)) {
                if (now.panel) s.begin(SETTINGS,true);
                else if (SETTINGS.equals(now.pkg)) s.expected="設定";
            }
            return receipt;
        }
        throw new IllegalStateException("請先用 return_to_k 回到 K 再開啟其他 App。");
    }

    // Starting from the foreground Activity avoids bringing a stale Settings task to the front.
    private void launchSettings(String action) {
        MainActivity host=PhoneCommand.foreground;
        if (host==null || host.isFinishing() || host.isDestroyed() || !host.hasWindowFocus())
            throw new IllegalStateException("K 手機頁面尚未取得焦點，未開啟設定。請先讀回畫面。");
        try { host.startActivity(new Intent(action).setPackage(SETTINGS)); }
        catch (android.content.ActivityNotFoundException unavailable) {
            throw new IllegalStateException("這支手機找不到對應的設定入口，未開啟設定。");
        } catch (SecurityException denied) {
            throw new IllegalStateException("Android 拒絕開啟這個設定入口，勿重送。");
        }
    }

    private void stroke(Session s,int x,int y,int x2,int y2,int duration) throws Exception {
        Path path=new Path();
        path.moveTo(x,y);
        if (x!=x2 || y!=y2) path.lineTo(x2,y2);
        GestureDescription.StrokeDescription stroke=new GestureDescription.StrokeDescription(path,0,duration);
        CompletableFuture<JSONObject> result=new CompletableFuture<>();
        GestureResultCallback callback=new GestureResultCallback() {
            @Override public void onCompleted(GestureDescription gesture) {
                try { result.complete(submitted(true)); }
                catch (Exception failure) { result.completeExceptionally(failure); }
            }
            @Override public void onCancelled(GestureDescription gesture) { result.cancel(false); }
        };
        // The touch-down selects the recipient of the whole stroke.
        PhoneProgress.avoid(new Rect(x,y,x+1,y+1));
        submitted(dispatchGesture(new GestureDescription.Builder().addStroke(stroke).build(),callback,null));
        // CompletableFuture.orTimeout needs API 31. The gesture path also runs on 29–30.
        new android.os.Handler(getMainLooper()).postDelayed(()->result.cancel(false),duration+3000L);
        s.deferred=result;
    }
    private static JSONObject submitted(boolean accepted) throws Exception {
        if (!accepted) throw new IllegalStateException("Android 未確認接受動作，請先讀取畫面，不要重送。");
        return PhoneCodex.obj("status","submitted","detail","已送出，請等畫面穩定後用 read_ui 核對結果。");
    }
}
