package tw.k.harness;

import android.os.SystemClock;
import org.json.JSONArray;
import org.json.JSONObject;
import java.util.function.LongSupplier;

/** A single live tool request. Each turn through advance performs at most one ordinary screen operation. */
final class PhoneNavigation {
    private final JSONArray steps;
    private final int timeout;
    private final LongSupplier clock;
    private JSONObject expect;
    private String snapshot;
    private int attempted, verified;
    private long deadline;
    int delay;

    PhoneNavigation(String tool, JSONObject args) {
        this(tool,args,SystemClock::elapsedRealtime);
    }
    PhoneNavigation(String tool, JSONObject args,LongSupplier clock) {
        this.clock=clock;
        if ("wait_ui".equals(tool)) {
            steps=null;
            require(args.length()==2 && args.opt("timeoutMs") instanceof Integer);
            timeout=args.optInt("timeoutMs");
            require(timeout>=1 && timeout<=8000);
            expect=condition(args.optJSONObject("expect"));
            deadline=clock.getAsLong()+timeout;
        } else {
            steps=args.optJSONArray("steps");
            require(args.length()==2 && text(args,"snapshot",64) && steps!=null && steps.length()>=1 && steps.length()<=4);
            snapshot=args.optString("snapshot");
            timeout=5000;
            // Validate even the last step before submitting the first one.
            for (int i=0;i<steps.length();i++) {
                JSONObject step=steps.optJSONObject(i);
                require(step!=null && text(step,"action",24));
                condition(step.optJSONObject("expect"));
                switch (step.optString("action")) {
                    case "open_app": require(step.length()==3 && pkg(step,"app")); break;
                    case "tap": case "long_press": require(step.length()==3 && text(step,"label",180)); break;
                    case "open_settings": case "quick_settings": require(step.length()==2); break;
                    default: require(false);
                }
            }
        }
    }
    private static void require(boolean ok) {
        if (!ok) throw new IllegalArgumentException("手機導覽步驟或畫面條件無效。");
    }
    private static boolean text(JSONObject o,String key,int max) {
        return o.opt(key) instanceof String && !o.optString(key).trim().isEmpty() && o.optString(key).length()<=max;
    }
    private static boolean pkg(JSONObject o,String key) {
        return text(o,key,240) && o.optString(key).matches("[A-Za-z0-9_]+(\\.[A-Za-z0-9_]+)+");
    }
    private static JSONObject condition(JSONObject e) {
        require(e!=null && ("phone".equals(e.opt("screen")) || "app".equals(e.opt("screen")) || "quick_settings".equals(e.opt("screen"))));
        require(e.length()==1+(e.has("label")?1:0)+(e.has("package")?1:0));
        require((!e.has("label") || text(e,"label",180)) && (!e.has("package") || pkg(e,"package")));
        return e;
    }
    private static boolean exact(JSONObject node,String label) {
        return !node.optBoolean("labelTruncated") && label.equals(node.opt("label"));
    }
    private static boolean matches(JSONObject page,JSONObject expected,boolean before) {
        if (!page.has("snapshot") || !expected.optString("screen").equals(page.optString("screen")) ||
                (expected.has("package") && !expected.optString("package").equals(page.optString("package")))) return false;
        if (!expected.has("label")) return true;
        JSONArray nodes=page.optJSONArray("nodes");
        if (nodes!=null) for (int i=0;i<nodes.length();i++)
            if (exact(nodes.optJSONObject(i),expected.optString("label"))) return true;
        if (before && page.optBoolean("truncated")) throw new IllegalStateException("畫面清單已截短，無法核對動作前的條件。");
        return false;
    }
    private static String uniqueTarget(JSONObject page,String action,String label) {
        if (page.optBoolean("truncated")) throw new IllegalStateException("畫面清單已截短，無法確認唯一目標。");
        String capability="tap".equals(action)?"tap":"hold";
        JSONArray nodes=page.optJSONArray("nodes");
        String target=null;
        if (nodes!=null) for (int i=0;i<nodes.length();i++) {
            JSONObject node=nodes.optJSONObject(i);
            if (node.optBoolean(capability) && exact(node,label)) {
                if (target!=null) throw new IllegalStateException("畫面有多個可操作的同名目標。");
                target=node.optString("id");
            }
        }
        if (target==null) throw new IllegalStateException("目前畫面找不到指定的可操作目標。");
        return target;
    }

    void showStep(String id) {
        if (steps!=null && expect==null) PhoneProgress.step(id,verified+1,steps.length());
    }

    JSONObject advance(PhoneAccessibilityService.Session screen,PhoneScreenConnection.Action action) throws Exception {
        delay=0;
        if (expect==null) {
            if (verified>0 && clock.getAsLong()>=deadline) {
                screen.invalidate();
                return expired(null);
            }
            JSONObject before=screen.lastPage;
            if (before==null || !snapshot.equals(screen.snapshot)) throw PhoneSurface.changed();
            JSONObject step=steps.getJSONObject(verified);
            String tool=step.getString("action");
            expect=step.getJSONObject("expect");
            if (matches(before,expect,true)) throw new IllegalStateException("畫面已符合預期條件，無法藉此核對動作；已停止。");
            JSONObject args=PhoneCodex.obj("snapshot",snapshot);
            if (step.has("app")) args.put("app",step.getString("app"));
            if (step.has("label")) args.put("target",uniqueTarget(before,tool,step.getString("label")));
            attempted++;
            // The original action consumes the token and compares the full live surface before dispatch.
            JSONObject result=action.use(screen,tool,args);
            if (result==null && "long_press".equals(tool) && screen.deferred!=null) delay=100;
            else if (result==null || !"submitted".equals(result.opt("status"))) throw new IllegalStateException("無法確認手機已接受動作，勿重送。");
            deadline=clock.getAsLong()+timeout;
            return null;
        }
        // A held touch completes asynchronously. Only observe the result, never submit it twice.
        if (screen.deferred!=null) {
            var held=screen.deferred;
            if (!held.isDone() && clock.getAsLong()<deadline) { delay=100; return null; }
            screen.deferred=null;
            if (!held.isDone() || held.isCompletedExceptionally() || !"submitted".equals(held.join().opt("status")))
                throw new IllegalStateException("長按結果未確認，請先讀回，勿重送。");
        }
        JSONObject page=null;
        try { page=action.use(screen,"read_ui",new JSONObject()); }
        catch (PhoneSurface.IncompleteTree rebuilding) {
            // The accessibility tree changed during collection. Its partial contents are never exposed.
            screen.invalidate();
        }
        long remaining=deadline-clock.getAsLong();
        if (remaining<=0) return expired(page);
        if (page!=null && matches(page,expect,false)) {
            if (steps==null || ++verified==steps.length()) return result("verified",null,page);
            snapshot=page.getString("snapshot");
            expect=null;
            return null;
        }
        delay=(int)Math.min(150,remaining);
        return null;
    }
    private JSONObject expired(JSONObject page) throws Exception {
        return result("stopped","畫面核對已逾時，請依目前狀態處理，勿重送。",page);
    }
    JSONObject result(String status,String reason,JSONObject page) throws Exception {
        JSONObject result=PhoneCodex.obj("status",status,"verifiedSteps",verified,"attemptedSteps",attempted);
        if (reason!=null) result.put("reason",reason);
        if (page!=null && page.has("snapshot")) result.put("page",page);
        return result;
    }
}
