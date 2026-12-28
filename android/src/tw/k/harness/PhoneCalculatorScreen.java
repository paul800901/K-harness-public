package tw.k.harness;

import android.graphics.Rect;
import android.os.Build;
import android.view.accessibility.AccessibilityNodeInfo;
import org.json.JSONObject;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/** The approved external surface supplies two read-only fields and one keyboard of semantic targets. */
final class PhoneCalculatorScreen {
    static final String PACKAGE = "com.sec.android.app.popupcalculator";
    private static final String ID = PACKAGE + ":id/";
    private final AccessibilityNodeInfo main, keyboard, formulaParent, formula, visibleResult;

    private PhoneCalculatorScreen(AccessibilityNodeInfo main, AccessibilityNodeInfo keyboard,
                                  AccessibilityNodeInfo formulaParent, AccessibilityNodeInfo formula, AccessibilityNodeInfo visibleResult) {
        this.main = main;
        this.keyboard = keyboard;
        this.formulaParent = formulaParent;
        this.formula = formula;
        this.visibleResult = visibleResult;
    }

    static PhoneAccessibilityService.Page page(PhoneAccessibilityService.Session session, AccessibilityNodeInfo root,
                                                List<Rect> higherWindows) {
        verifyWindow(session,root);
        try { return ordinaryPage(root,higherWindows); }
        catch (SurfaceMismatch known) { return unavailablePage(root,known.getMessage()); }
        catch (IllegalStateException platformError) { return unavailablePage(root,"Android 未能完成計算機節點查詢。"); }
    }

    static PhoneAccessibilityService.Page backOnly(PhoneAccessibilityService.Session session, AccessibilityNodeInfo root) {
        verifyWindow(session,root);
        return unavailablePage(root,"無障礙服務的視窗清單未列出目前計算機視窗。");
    }

    private static PhoneAccessibilityService.Page unavailablePage(AccessibilityNodeInfo root, String reason) {
        PhoneAccessibilityService.Page page = new PhoneAccessibilityService.Page("calculator_unavailable","計算機",root);
        page.unavailableReason = reason;
        return page;
    }

    // Only locally authored reasons may reach read_ui; Android exception messages can contain external data.
    private static final class SurfaceMismatch extends IllegalStateException {
        SurfaceMismatch(String reason) { super(reason); }
    }

    private static void verifyWindow(PhoneAccessibilityService.Session session, AccessibilityNodeInfo root) {
        if (!session.openedCalculator || !PACKAGE.equals(String.valueOf(root.getPackageName())) ||
                session.calculatorWindow >= 0 && session.calculatorWindow != root.getWindowId()) throw unavailable();
    }

    private static PhoneAccessibilityService.Page ordinaryPage(AccessibilityNodeInfo root, List<Rect> higherWindows) {
        requireSafe(root,false,"計算機根節點");
        for (String id : new String[]{"calc_history","calc_history_list_view","calc_history_view_group"})
            for (AccessibilityNodeInfo panel : root.findAccessibilityNodeInfosByViewId(ID+id))
                if (panel.isVisibleToUser()) throw new SurfaceMismatch("目前有可見的計算歷史面板。");
        AccessibilityNodeInfo main = unique(root,"calc_layout_main_group",false,"主頁容器");
        AccessibilityNodeInfo keyboard = unique(main,"calc_keypad",false,"普通鍵盤");
        if (keyboard.getChildCount() < 1 || keyboard.getChildCount() > 64) throw new SurfaceMismatch("普通鍵盤的直接子節點數不符。");
        AccessibilityNodeInfo formulaParent = unique(main,"relative_of_formula",false,"算式容器");
        AccessibilityNodeInfo formula = unique(formulaParent,"calc_edt_formula",true,"算式欄");
        AccessibilityNodeInfo result = unique(main,"calc_tv_result",false,"結果欄");
        if (!main.equals(keyboard.getParent())) throw new SurfaceMismatch("普通鍵盤的直接父容器不符。");
        if (!main.equals(result.getParent())) throw new SurfaceMismatch("結果欄的直接父容器不符。");
        if (!formulaParent.equals(formula.getParent())) throw new SurfaceMismatch("算式欄的直接父容器不符。");
        if (!"android.widget.EditText".equals(String.valueOf(formula.getClassName()))) throw new SurfaceMismatch("算式欄的節點類型不符。");
        if (!"android.widget.TextView".equals(String.valueOf(result.getClassName()))) throw new SurfaceMismatch("結果欄的節點類型不符。");
        boolean collapsed = !result.isVisibleToUser();
        for (AccessibilityNodeInfo node : new AccessibilityNodeInfo[]{keyboard,formula,result}) {
            String part = node == keyboard ? "普通鍵盤" : node == formula ? "算式欄" : "結果欄";
            Rect bounds = new Rect();
            node.getBoundsInScreen(bounds);
            if (node == result && collapsed) {
                Rect container = new Rect(), editor = new Rect(), keys = new Rect();
                main.getBoundsInScreen(container);
                formula.getBoundsInScreen(editor);
                keyboard.getBoundsInScreen(keys);
                if (container.isEmpty() || bounds.left != bounds.right || bounds.top >= bounds.bottom
                        || bounds.left < container.left || bounds.right > container.right
                        || bounds.top < container.top || bounds.bottom > container.bottom
                        || bounds.top < editor.bottom || bounds.bottom > keys.top
                        || result.isClickable() || result.isLongClickable() || result.isCheckable()
                        || (result.getActions() & (AccessibilityNodeInfo.ACTION_CLICK | AccessibilityNodeInfo.ACTION_LONG_CLICK)) != 0)
                    throw new SurfaceMismatch("無法確認隱藏結果欄是收合的預覽。");
                // A zero-width rectangle cannot reliably establish that this preview row is uncovered.
                bounds.left = container.left;
                bounds.right = container.right;
            }
            if (bounds.isEmpty()) throw new SurfaceMismatch(part+"的螢幕範圍是空的。");
            for (Rect other : higherWindows) if (Rect.intersects(bounds,other))
                throw new SurfaceMismatch(part+"的螢幕範圍與較高層視窗相交。");
        }
        if (collapsed) {
            // Samsung 12.6 collapses the empty preview to a vertical line. Never return hidden text.
            CharSequence text = result.getText();
            if (text != null && text.length() != 0) throw new SurfaceMismatch("無法確認隱藏結果欄是收合的預覽。");
        }
        PhoneAccessibilityService.Page page = new PhoneAccessibilityService.Page("calculator","計算機",root);
        page.calculator = new PhoneCalculatorScreen(main,keyboard,formulaParent,formula,collapsed ? null : result);
        return page;
    }

    void describe(PhoneAccessibilityService.Session session, JSONObject reply) throws Exception {
        session.calculatorWindow = session.window;
        boolean first = !session.calculatorChecked;
        if (first) {
            session.calculatorExisting = session.calculatorExisting || !empty(formula) || visibleResult != null && !empty(visibleResult);
            session.calculatorChecked = true;
        }
        if (session.calculatorExisting) {
            session.formulaAtRead = "";
            reply.put("calculatorState","existing").put("scope","計算機已有內容。本回合保留原內容，只能返回 K。");
            return;
        }
        session.formulaAtRead = first ? "" : value(formula);
        reply.put("calculatorState","ready").put("formula",session.formulaAtRead).put("result",first || visibleResult == null ? "" : value(visibleResult))
                .put("scope","本回合開啟的計算機目前顯示的算式及結果。");
        collectKeys(session,session.shown);
    }

    void collectKeys(PhoneAccessibilityService.Session session, Map<String,AccessibilityNodeInfo> targets) {
        targets.clear();
        if (!session.calculatorChecked || session.calculatorExisting) return;
        int count = keyboard.getChildCount();
        if (count > 64) throw unavailable();
        Set<String> issued = new HashSet<>();
        for (int i = 0; i < count; i++) {
            AccessibilityNodeInfo node = keyboard.getChild(i);
            String label = key(node);
            if (label == null) continue;
            if (issued.add(label)) targets.put(label,node);
            else targets.remove(label);
        }
    }

    void checkClick(PhoneAccessibilityService.Session session, AccessibilityNodeInfo current, String target) {
        if (!target.equals(key(current)) || !formula.refresh() || !safe(formula,true)
                || !(ID+"calc_edt_formula").equals(formula.getViewIdResourceName())
                || formula.getWindowId() != main.getWindowId() || !formulaParent.equals(formula.getParent())
                || !session.formulaAtRead.equals(value(formula))
                || session.formulaAtRead.isEmpty() && visibleResult != null && !empty(visibleResult))
            throw new IllegalStateException("計算機畫面或算式已變更，請先重新讀取。");
    }

    private String key(AccessibilityNodeInfo node) {
        if (!safe(node,false) || node.getWindowId() != keyboard.getWindowId() || !keyboard.equals(node.getParent())
                || !main.equals(keyboard.getParent()) || !node.isClickable() || node.isCheckable()
                || (node.getActions() & AccessibilityNodeInfo.ACTION_CLICK) == 0) return null;
        String id = node.getViewIdResourceName(), prefix = ID+"calc_keypad_btn_";
        if (id == null || !id.startsWith(prefix)) return null;
        String suffix = id.substring(prefix.length());
        if ("backspace".equals(suffix)) {
            return "android.view.ViewGroup".equals(String.valueOf(node.getClassName()))
                    && "退格鍵".equals(String.valueOf(node.getContentDescription())) ? "退格鍵" : null;
        }
        if (!"android.widget.Button".equals(String.valueOf(node.getClassName()))) return null;
        String label;
        switch (suffix) {
            case "dot": label = "."; break;
            case "add": label = "+"; break;
            case "sub": label = "−"; break;
            case "mul": label = "×"; break;
            case "div": label = "÷"; break;
            case "equal": label = "="; break;
            case "clear": label = "C"; break;
            default:
                if (suffix.length() != 2 || suffix.charAt(0) != '0' || suffix.charAt(1) < '0' || suffix.charAt(1) > '9') return null;
                label = suffix.substring(1);
        }
        return label.equals(String.valueOf(node.getText())) ? label : null;
    }

    private static AccessibilityNodeInfo unique(AccessibilityNodeInfo root, String id, boolean allowEditable, String part) {
        List<AccessibilityNodeInfo> matches = root.findAccessibilityNodeInfosByViewId(ID+id);
        if (matches.isEmpty()) throw new SurfaceMismatch("無障礙服務找不到"+part+"。");
        if (matches.size() != 1) throw new SurfaceMismatch(part+"有多個同名節點。");
        AccessibilityNodeInfo node = matches.get(0);
        // Only the exact result lookup may defer visibility to the collapsed-preview checks above.
        String reason = unsafeReason(node,allowEditable,!"calc_tv_result".equals(id));
        if (reason != null) throw new SurfaceMismatch(part+reason);
        if (node.getWindowId() != root.getWindowId()) throw new SurfaceMismatch(part+"的視窗不符。");
        if (!(ID+id).equals(node.getViewIdResourceName())) throw new SurfaceMismatch(part+"的資源識別不符。");
        // Check ancestors without inspecting their text. An editable formula is the only field exception.
        if (root.equals(node)) return node;
        AccessibilityNodeInfo p = node.getParent();
        for (int depth = 0; depth < 32 && p != null; depth++, p = p.getParent()) {
            requireSafe(p,false,part+"的上層節點");
            if (root.equals(p)) return node;
        }
        throw new SurfaceMismatch(part+"的上層容器關係無法核對。");
    }

    private static boolean safe(AccessibilityNodeInfo n, boolean allowEditable) {
        return unsafeReason(n,allowEditable,true) == null;
    }

    private static void requireSafe(AccessibilityNodeInfo node, boolean allowEditable, String part) {
        String reason = unsafeReason(node,allowEditable,true);
        if (reason != null) throw new SurfaceMismatch(part+reason);
    }

    private static String unsafeReason(AccessibilityNodeInfo n, boolean allowEditable, boolean requireVisible) {
        if (n == null) return "無法取得。";
        if (!PACKAGE.equals(String.valueOf(n.getPackageName()))) return "的套件不符。";
        if (requireVisible && !n.isVisibleToUser()) return "對無障礙服務不可見。";
        if (!n.isEnabled()) return "未啟用。";
        if (n.isPassword()) return "設有密碼保護。";
        if (!allowEditable && n.isEditable()) return "標記為可編輯。";
        if (Build.VERSION.SDK_INT >= 34 && n.isAccessibilityDataSensitive()) return "設有無障礙敏感標記。";
        return null;
    }

    private boolean empty(AccessibilityNodeInfo field) {
        if (field.isShowingHintText()) return true;
        CharSequence text = field.getText();
        if (text == null || text.length() == 0) return true;
        // Some Samsung versions prefix even an empty EditText with the zh-TW field label and a space.
        // The underlying empty editor has neither a selection nor actions for navigating its text.
        int textActions = AccessibilityNodeInfo.ACTION_NEXT_AT_MOVEMENT_GRANULARITY
                | AccessibilityNodeInfo.ACTION_PREVIOUS_AT_MOVEMENT_GRANULARITY | AccessibilityNodeInfo.ACTION_SET_SELECTION;
        return field == formula && "計算機輸入欄位 ".contentEquals(text) && field.isEditable()
                && field.getTextSelectionStart() == -1 && field.getTextSelectionEnd() == -1
                && field.getMovementGranularities() == 0 && (field.getActions() & textActions) == 0;
    }

    private String value(AccessibilityNodeInfo field) {
        if (empty(field)) return "";
        CharSequence text = field.getText();
        if (text.length() > 256) throw new IllegalStateException("計算機欄位超過工具可讀取的長度。");
        return text.toString();
    }

    private static IllegalStateException unavailable() {
        return new IllegalStateException("無法確認這個回合的普通計算機鍵盤或安全欄位。");
    }
}
