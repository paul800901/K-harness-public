package tw.k.harness;

import android.accessibilityservice.AccessibilityService;
import android.app.KeyguardManager;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.graphics.Rect;
import android.os.Build;
import android.provider.Settings;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayDeque;
import java.util.LinkedHashMap;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.UUID;

/** Semantic actions are limited to the current phone workflow. */
public final class PhoneAccessibilityService extends AccessibilityService {
    private static final String SETTINGS = "com.android.settings";
    private static final String ONE_UI_FONT = "字體大小與樣式", ONE_UI_ZOOM = "螢幕縮放";
    private static final String[] DISPLAY = {"顯示螢幕", "顯示", "顯示設定", "Display"};
    private static final String[] FONT = {ONE_UI_FONT, "字型大小與樣式", "字型大小和樣式", "字型大小", "Font size and style",
            "Font size", "顯示大小和文字", "顯示大小與文字", "Display size and text"};
    private static final String[] ZOOM = {ONE_UI_ZOOM, "螢幕縮放比例", "顯示大小", "Screen zoom", "Display size"};
    private static volatile PhoneAccessibilityService connected;

    static final class Session {
        String snapshot = "", screen = "";
        int window = -1, displayWindow = -1;
        boolean openedDisplay;
        String openedChild = "";
        boolean openedCalculator, calculatorChecked, calculatorExisting;
        int calculatorWindow = -1;
        String formulaAtRead = "";
        final Map<String,AccessibilityNodeInfo> shown = new LinkedHashMap<>();

        boolean sameDisplayWindow(int windowId) {
            return openedDisplay && displayWindow >= 0 && displayWindow == windowId && openedChild.isEmpty();
        }
    }

    static boolean hasCollapsedDisplayEvidence(Map<String,?> visibleRows, boolean emptyActionBar) {
        Object font = visibleRows.get(ONE_UI_FONT), zoom = visibleRows.get(ONE_UI_ZOOM);
        return emptyActionBar && font != null && zoom != null && !font.equals(zoom);
    }

    static final class Page {
        final String name, title;
        final AccessibilityNodeInfo root;
        final Map<String,AccessibilityNodeInfo> rows = new LinkedHashMap<>();
        AccessibilityNodeInfo scroll;
        PhoneCalculatorScreen calculator;
        String unavailableReason;
        Page(String name, String title, AccessibilityNodeInfo root) {
            this.name = name; this.title = title; this.root = root;
        }
        boolean returnsDirectlyToPhone() {
            return "display".equals(name) || calculator != null || "calculator_unavailable".equals(name);
        }
    }

    @Override protected void onServiceConnected() { super.onServiceConnected(); connected = this; }
    @Override public void onAccessibilityEvent(AccessibilityEvent event) { /* No event content is collected. */ }
    @Override public void onInterrupt() { PhoneScreenConnection.disableScreens(); }
    @Override public boolean onUnbind(Intent intent) {
        if (connected == this) { connected = null; PhoneScreenConnection.disableScreens(); }
        return super.onUnbind(intent);
    }
    @Override public void onDestroy() {
        if (connected == this) { connected = null; PhoneScreenConnection.disableScreens(); }
        super.onDestroy();
    }

    static boolean available() { return connected != null; }

    static JSONObject use(Session session, String tool, JSONObject args) throws Exception {
        PhoneAccessibilityService service = connected;
        if (service == null) throw new IllegalStateException("請本人在 Android 無障礙設定開啟 K 手機畫面工具。");
        return service.access(session, tool, args);
    }

    private JSONObject access(Session session, String tool, JSONObject args) throws Exception {
        validateArgs(tool,args);
        KeyguardManager keyguard = getSystemService(KeyguardManager.class);
        if (keyguard == null || keyguard.isKeyguardLocked()) throw new IllegalStateException("請本人先解鎖手機。");
        if (getSharedPreferences("k", MODE_PRIVATE).getBoolean("computerSide", true))
            throw new IllegalStateException("請本人切回 K 的手機端。");
        // A failed read or action on a changed surface must not leave its old target references usable.
        Page page;
        try { page = page(session); }
        catch (RuntimeException error) { session.snapshot = ""; throw error; }
        if ("read_ui".equals(tool)) return readPage(session,page);
        consumeSnapshot(session,page,tool,args);
        boolean sent;
        switch (tool) {
            case "open_app": {
                if (!"phone".equals(page.name)) throw new IllegalStateException("請從 K 手機端開啟計算機。");
                Intent launch = getPackageManager().getLaunchIntentForPackage(PhoneCalculatorScreen.PACKAGE);
                ResolveInfo resolved = launch == null ? null : getPackageManager().resolveActivity(launch, 0);
                if (resolved == null || resolved.activityInfo == null || !PhoneCalculatorScreen.PACKAGE.equals(resolved.activityInfo.packageName))
                    throw new IllegalStateException("找不到已授權的三星計算機。");
                launch.setClassName(PhoneCalculatorScreen.PACKAGE, resolved.activityInfo.name);
                startActivity(launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP));
                session.openedCalculator = true;
                session.calculatorWindow = -1;
                session.calculatorChecked = false;
                session.openedDisplay = false;
                sent = true;
                break;
            }
            case "open_settings":
                if (!"phone".equals(page.name)) throw new IllegalStateException("請從 K 手機端開啟顯示設定。");
                Intent display = new Intent(Settings.ACTION_DISPLAY_SETTINGS).setPackage(SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                if (getPackageManager().resolveActivity(display, PackageManager.MATCH_SYSTEM_ONLY) == null)
                    throw new IllegalStateException("Android 無法開啟系統顯示設定。");
                startActivity(display);
                session.openedDisplay = true;
                session.openedCalculator = false;
                session.displayWindow = -1;
                session.openedChild = "";
                sent = true;
                break;
            case "tap":
                sent = tap(session,page,args.getString("target"));
                break;
            case "scroll": {
                String direction = args.optString("direction", "");
                int action = "forward".equals(direction) ? AccessibilityNodeInfo.ACTION_SCROLL_FORWARD
                        : "backward".equals(direction) ? AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD : 0;
                if (action == 0 || !supports(page.scroll, action)) throw new IllegalStateException("這個畫面目前無法朝指定方向捲動。");
                sent = page.scroll.performAction(action);
                break;
            }
            case "back":
                if ("phone".equals(page.name)) throw new IllegalStateException("已在 K 手機端。");
                if (page.returnsDirectlyToPhone()) {
                    // External apps may restore an older task. Bring K back without opening that stack.
                    startActivity(new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_REORDER_TO_FRONT));
                    session.openedDisplay = false;
                    session.openedCalculator = false;
                    session.displayWindow = -1;
                    sent = true;
                } else {
                    sent = performGlobalAction(GLOBAL_ACTION_BACK);
                }
                if (sent) session.openedChild = "";
                break;
            default: throw new IllegalArgumentException("不支援這項手機畫面工具。");
        }
        if (!sent) throw new IllegalStateException("Android 未確認接受這個動作，請讀取目前畫面，不要重送。");
        return PhoneCodex.obj("status", "submitted", "detail", "Android 已接受要求。請呼叫 read_ui 核對畫面。");
    }

    static void validateArgs(String tool, JSONObject args) {
        if (args == null) throw new IllegalArgumentException("手機工具參數無效。");
        if ("read_ui".equals(tool) && args.length() == 0) return;
        if (args.opt("snapshot") instanceof String && ((String)args.opt("snapshot")).length() <= 160) {
            if (("back".equals(tool) || "open_settings".equals(tool)) && args.length() == 1) return;
            if (args.length() == 2 && ("open_app".equals(tool) && "calculator".equals(args.opt("app")) ||
                    "scroll".equals(tool) && ("forward".equals(args.opt("direction")) || "backward".equals(args.opt("direction"))) ||
                    "tap".equals(tool) && args.opt("target") instanceof String && ((String)args.opt("target")).length() <= 160)) return;
        }
        throw new IllegalArgumentException("手機工具或參數不在允許範圍。");
    }

    static JSONObject readPage(Session session, Page page) throws Exception {
        session.snapshot = "";
        session.window = page.root.getWindowId();
        session.screen = page.name;
        session.shown.clear();
        if ("display".equals(page.name) && !page.title.isEmpty()) session.displayWindow = session.window;
        JSONObject reply = PhoneCodex.obj("screen",page.name,"title",page.title,
                "scrollForward",supports(page.scroll,AccessibilityNodeInfo.ACTION_SCROLL_FORWARD),
                "scrollBackward",supports(page.scroll,AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD));
        if (page.calculator != null) page.calculator.describe(session,reply);
        else if ("calculator_unavailable".equals(page.name)) {
            session.calculatorWindow = session.window;
            session.formulaAtRead = "";
            reply.put("calculatorState","unavailable").put("reason",page.unavailableReason)
                    .put("scope","無法確認普通計算機鍵盤。僅可返回 K。");
        } else {
            session.shown.putAll(page.rows);
            reply.put("scope","phone".equals(page.name) ? "已確認手機模式。聊天與輸入內容已省略。" :
                    page.title.isEmpty() ? "目前未顯示頁面標題。此顯示設定視窗可見字體與螢幕縮放導覽項目。未擷取設定值或影像。" :
                    "Android 顯示設定的可見標題與可開啟的顯示項目。未擷取設定值或畫面影像。");
        }
        session.snapshot = UUID.randomUUID().toString();
        return reply.put("tapTargets",new JSONArray(session.shown.keySet())).put("snapshot",session.snapshot);
    }

    static void consumeSnapshot(Session session, Page page, String tool, JSONObject args) {
        if (session.snapshot.isEmpty() || !session.snapshot.equals(args.opt("snapshot"))
                || session.window != page.root.getWindowId() || !session.screen.equals(page.name))
            throw new IllegalStateException("畫面已變更或這份畫面資訊已使用，請先重新讀取畫面。");
        session.snapshot = "";
        if ("calculator_unavailable".equals(page.name) && !"back".equals(tool))
            throw new IllegalStateException("目前只能從計算機返回 K。");
    }

    static boolean tap(Session session, Page page, String label) {
        AccessibilityNodeInfo issued = session.shown.get(label);
        if (page.calculator != null) page.calculator.collectKeys(session,page.rows);
        AccessibilityNodeInfo current = page.rows.get(label);
        if (issued == null || current == null || (page.calculator != null && !issued.equals(current))
                || !current.refresh() || !current.isClickable() || current.isCheckable())
            throw new IllegalStateException("這個可按項目已不在畫面上。");
        if (page.calculator != null) page.calculator.checkClick(session,current,label);
        else if (!usable(current)) throw new IllegalStateException("這個設定項目目前無法開啟。");
        boolean sent = current.performAction(AccessibilityNodeInfo.ACTION_CLICK);
        if (sent && page.calculator == null) session.openedChild = label;
        return sent;
    }

    private Page page(Session session) {
        AccessibilityNodeInfo root = Build.VERSION.SDK_INT >= 33 ? getRootInActiveWindow(0) : getRootInActiveWindow();
        AccessibilityWindowInfo window = root == null ? null : root.getWindow();
        if (window == null || !window.isActive() || !window.isFocused() || window.getType() != AccessibilityWindowInfo.TYPE_APPLICATION)
            throw new IllegalStateException("目前沒有可供工具操作的前景 App 畫面。");
        if (getPackageName().contentEquals(root.getPackageName() == null ? "" : root.getPackageName())) {
            for (AccessibilityNodeInfo page : root.findAccessibilityNodeInfosByViewId(getPackageName() + ":id/phone_local_page")) {
                if (page.isVisibleToUser() && android.text.TextUtils.equals(MainActivity.PhonePage.class.getName(), page.getClassName()))
                    return new Page("phone", "手機模式", root);
            }
        } else if (PhoneCalculatorScreen.PACKAGE.contentEquals(root.getPackageName() == null ? "" : root.getPackageName())) {
            if (!session.openedCalculator) throw new IllegalStateException("這個回合尚未開啟計算機。");
            List<Rect> higher = new ArrayList<>();
            boolean current = false;
            for (AccessibilityWindowInfo other : getWindows()) {
                if (other.getId() == window.getId()) current = true;
                else if (other.getLayer() > window.getLayer()) {
                    Rect bounds = new Rect();
                    other.getBoundsInScreen(bounds);
                    higher.add(bounds);
                }
            }
            if (!current) return PhoneCalculatorScreen.backOnly(session,root);
            return PhoneCalculatorScreen.page(session,root,higher);
        } else if (session.openedDisplay && SETTINGS.contentEquals(root.getPackageName() == null ? "" : root.getPackageName())) {
            String heading = header(root, DISPLAY);
            Page page;
            if (heading != null || session.sameDisplayWindow(root.getWindowId())) {
                page = new Page("display", heading == null ? "" : heading, root);
                addRows(page, FONT);
                addRows(page, ZOOM);
                if (heading == null && !hasCollapsedDisplayEvidence(page.rows, hasEmptyActionBar(root)))
                    throw new IllegalStateException("目前無法從可見標題與導覽項目確認顯示設定頁。");
            } else {
                String[] allowed = Arrays.asList(FONT).contains(session.openedChild) ? FONT :
                        Arrays.asList(ZOOM).contains(session.openedChild) ? ZOOM : null;
                heading = allowed == null ? null : header(root, allowed);
                if (heading == null) throw new IllegalStateException("目前不在這個回合開啟的顯示設定頁。");
                page = new Page("display_detail", heading, root);
            }
            page.scroll = scrollList(root, "display".equals(page.name));
            return page;
        }
        throw new IllegalStateException("目前畫面超出這個回合開啟的手機工具範圍。");
    }

    private static boolean usable(AccessibilityNodeInfo n) {
        return n != null && n.isVisibleToUser() && n.isEnabled() && !n.isPassword() && !n.isEditable()
                && (Build.VERSION.SDK_INT < 34 || !n.isAccessibilityDataSensitive()) && SETTINGS.contentEquals(n.getPackageName() == null ? "" : n.getPackageName());
    }

    private static String textOf(AccessibilityNodeInfo n) {
        CharSequence value = n.getText();
        return value == null ? "" : value.toString();
    }

    private static boolean hasEmptyActionBar(AccessibilityNodeInfo root) {
        List<AccessibilityNodeInfo> bars = root.findAccessibilityNodeInfosByViewId(SETTINGS + ":id/action_bar");
        if (bars.size() != 1 || !usable(bars.get(0)) || bars.get(0).getChildCount() == 0) return false;
        ArrayDeque<AccessibilityNodeInfo> nodes = new ArrayDeque<>();
        AccessibilityNodeInfo bar = bars.get(0);
        nodes.add(bar);
        boolean visibleChild = false;
        for (int seen = 0; !nodes.isEmpty() && seen < 32; seen++) {
            AccessibilityNodeInfo n = nodes.removeFirst();
            if (!n.isVisibleToUser()) continue;
            if (n != bar) visibleChild = true;
            if (!usable(n) || !textOf(n).isEmpty()) return false;
            for (int i = 0; i < n.getChildCount(); i++) {
                AccessibilityNodeInfo child = n.getChild(i);
                if (child != null) nodes.addLast(child);
            }
        }
        return visibleChild && nodes.isEmpty();
    }

    private static String header(AccessibilityNodeInfo root, String[] labels) {
        for (String label : labels) for (AccessibilityNodeInfo n : root.findAccessibilityNodeInfosByText(label)) {
            if (!usable(n) || !label.equals(textOf(n))) continue;
            String id = n.getViewIdResourceName();
            if (id != null && (id.endsWith("/action_bar_title") || id.endsWith("/toolbar_title")
                    || id.endsWith("/collapsing_appbar_extended_title") || id.endsWith("/collapsing_toolbar_title"))) return label;
            for (AccessibilityNodeInfo parent = n.getParent(); parent != null; parent = parent.getParent()) {
                String container = parent.getViewIdResourceName();
                if (container != null && (container.endsWith("/action_bar") || container.endsWith("/toolbar")
                        || container.endsWith("/collapsing_toolbar"))) return label;
            }
        }
        return null;
    }

    private static void addRows(Page page, String[] labels) {
        for (String label : labels) for (AccessibilityNodeInfo n : page.root.findAccessibilityNodeInfosByText(label)) {
            if (!usable(n) || !label.equals(textOf(n)) || n.isHeading()) continue;
            AccessibilityNodeInfo row = n;
            for (int depth = 0; depth < 5 && usable(row) && !row.isScrollable() && !row.isCheckable(); depth++) {
                if (row.isClickable() && supports(row, AccessibilityNodeInfo.ACTION_CLICK)) {
                    page.rows.put(label, row);
                    break;
                }
                row = row.getParent();
            }
        }
    }

    private static boolean supports(AccessibilityNodeInfo n, int action) {
        return n != null && (n.getActions() & action) != 0;
    }

    static AccessibilityNodeInfo scrollList(AccessibilityNodeInfo root, boolean displayPage) {
        if (displayPage) {
            List<AccessibilityNodeInfo> lists = root.findAccessibilityNodeInfosByViewId(SETTINGS + ":id/recycler_view");
            if (!lists.isEmpty()) {
                if (lists.size() != 1) return null;
                AccessibilityNodeInfo list = lists.get(0);
                return usable(list) && list.isScrollable() && String.valueOf(list.getClassName()).endsWith("RecyclerView") ? list : null;
            }
        }
        ArrayDeque<AccessibilityNodeInfo> todo = new ArrayDeque<>();
        todo.add(root);
        for (int seen = 0; !todo.isEmpty() && seen < 240; seen++) {
            AccessibilityNodeInfo n = todo.removeFirst();
            if (!usable(n)) continue;
            String role = String.valueOf(n.getClassName());
            boolean appBar = displayPage && (SETTINGS + ":id/coordinator").equals(n.getViewIdResourceName());
            if (!appBar && n.isScrollable() && (role.endsWith("ListView") || role.endsWith("RecyclerView") || role.endsWith("ScrollView"))
                    && (supports(n, AccessibilityNodeInfo.ACTION_SCROLL_FORWARD) || supports(n, AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD))) return n;
            for (int i = 0; i < n.getChildCount() && todo.size() < 240; i++) {
                AccessibilityNodeInfo c = n.getChild(i);
                if (c != null) todo.addLast(c);
            }
        }
        return null;
    }
}
