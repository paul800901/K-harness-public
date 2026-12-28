package tw.k.harness;

import android.view.accessibility.AccessibilityNodeInfo;
import org.json.JSONObject;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.nio.file.FileAlreadyExistsException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.FutureTask;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

/** Real loopback and production storage. Only the actual system UI action and its main queue are replaced. */
final class PhoneScreenProtocolTest {
    private static int checks;
    private static void check(boolean value, String note) {
        if (!value) throw new AssertionError(note);
        checks++;
    }

    private static final class Peer implements AutoCloseable {
        final Socket tcp;
        final BufferedReader input;
        Peer(JSONObject address, String id, boolean authorized) throws Exception {
            tcp = new Socket("127.0.0.1",address.getInt("port"));
            tcp.setSoTimeout(4000);
            input = new BufferedReader(new InputStreamReader(tcp.getInputStream(),StandardCharsets.UTF_8));
            String challenge = read().getString("challenge");
            byte[] key = Base64.getDecoder().decode(address.getString("nonce"));
            if (!authorized) key[0] ^= 1;
            String client = Base64.getEncoder().encodeToString(new byte[32]);
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(key,"HmacSHA256"));
            String suffix = "\n"+id+"\n"+challenge+"\n"+client;
            send(PhoneCodex.obj("client",client,"proof",Base64.getEncoder().encodeToString(mac.doFinal(("driver"+suffix).getBytes(StandardCharsets.UTF_8)))));
            if (authorized) check(Base64.getEncoder().encodeToString(mac.doFinal(("app"+suffix).getBytes(StandardCharsets.UTF_8))).equals(read().getString("proof")),"App proof");
            else check(input.readLine() == null,"foreign client refused");
        }
        JSONObject read() throws Exception { return new JSONObject(input.readLine()); }
        void send(JSONObject json) throws Exception { tcp.getOutputStream().write((json.toString()+"\n").getBytes(StandardCharsets.UTF_8)); }
        void request(int seq) throws Exception { request(seq,"read_ui",new JSONObject()); }
        void request(int seq, String tool, JSONObject args) throws Exception {
            send(PhoneCodex.obj("seq",seq,"tool",tool,"args",args));
        }
        public void close() throws java.io.IOException { tcp.close(); }
    }

    private static Runnable next(BlockingQueue<Runnable> ui) throws Exception {
        Runnable task = ui.poll(4,TimeUnit.SECONDS);
        if (task == null) throw new AssertionError("missing UI request");
        return task;
    }

    private static void displayScrollChecks() {
        String settings = "com.android.settings";
        String recycler = settings + ":id/recycler_view";
        List<AccessibilityNodeInfo> named = new ArrayList<>();
        AccessibilityNodeInfo list = AccessibilityNodeInfo.obtain();
        AccessibilityNodeInfo outer = new AccessibilityNodeInfo() {
            @Override public List<AccessibilityNodeInfo> findAccessibilityNodeInfosByViewId(String id) {
                return recycler.equals(id) ? named : Collections.emptyList();
            }
        };
        for (AccessibilityNodeInfo n : new AccessibilityNodeInfo[]{outer, list}) {
            n.setPackageName(settings);
            n.setEnabled(true);
            n.setVisibleToUser(true);
            n.setScrollable(true);
        }
        outer.setViewIdResourceName(settings + ":id/coordinator");
        outer.setClassName("android.widget.ScrollView");
        outer.addAction(AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD);
        list.setViewIdResourceName(recycler);
        list.setClassName("androidx.recyclerview.widget.RecyclerView");
        list.addAction(AccessibilityNodeInfo.ACTION_SCROLL_FORWARD);
        named.add(list);
        AccessibilityNodeInfo selected = PhoneAccessibilityService.scrollList(outer,true);
        check(selected == list && selected.getActions() == AccessibilityNodeInfo.ACTION_SCROLL_FORWARD,
                "Display uses the content list's direction, not the outer app bar's backward action");
        list.setScrollable(false);
        check(PhoneAccessibilityService.scrollList(outer,true) == null,"an immobile named list cannot borrow the app bar's actions");
        list.setScrollable(true);
        list.setPassword(true);
        check(PhoneAccessibilityService.scrollList(outer,true) == null,"a protected named list is unavailable");
        list.setPassword(false);
        named.add(list);
        check(PhoneAccessibilityService.scrollList(outer,true) == null,"ambiguous named lists do not grant scrolling");
        named.clear();
        check(PhoneAccessibilityService.scrollList(outer,true) == null,"an app bar alone cannot scroll the Display list");
        outer.setViewIdResourceName("android:id/list");
        outer.setClassName("android.widget.ListView");
        check(PhoneAccessibilityService.scrollList(outer,true) == outer,"other Settings layouts retain ordinary list discovery");
    }

    // Real service policy and dispatch helpers operate on these synthetic accessibility node handles.
    private static final class CalcNode extends AccessibilityNodeInfo {
        final List<CalcNode> children = new ArrayList<>();
        CalcNode parent;
        int window = 91, clicks;
        boolean forbidText, failQuery;
        CalcNode(CalcNode parent, String id, String role) {
            this.parent = parent;
            if (parent != null) parent.children.add(this);
            setPackageName(PhoneCalculatorScreen.PACKAGE);
            setViewIdResourceName(PhoneCalculatorScreen.PACKAGE + ":id/" + id);
            setClassName(role);
            setVisibleToUser(true);
            setEnabled(true);
            setBoundsInScreen(new android.graphics.Rect(5,50,100,140));
        }
        @Override public int getWindowId() { return window; }
        @Override public AccessibilityNodeInfo getParent() { return parent; }
        @Override public int getChildCount() { return children.size(); }
        @Override public AccessibilityNodeInfo getChild(int index) { return children.get(index); }
        @Override public boolean refresh() { return true; }
        @Override public boolean equals(Object o) { return this == o; }
        @Override public int hashCode() { return System.identityHashCode(this); }
        @Override public CharSequence getText() {
            if (forbidText) throw new AssertionError("protected node content was read");
            return super.getText();
        }
        @Override public boolean performAction(int action) {
            if (action != ACTION_CLICK) throw new AssertionError("unexpected action");
            clicks++;
            return true;
        }
        @Override public List<AccessibilityNodeInfo> findAccessibilityNodeInfosByViewId(String id) {
            if (failQuery) throw new IllegalStateException("private exception fixture");
            List<AccessibilityNodeInfo> matches = new ArrayList<>();
            if (id.equals(getViewIdResourceName())) matches.add(this);
            for (CalcNode node : children) matches.addAll(node.findAccessibilityNodeInfosByViewId(id));
            return matches;
        }
    }

    private static CalcNode digit(CalcNode keyboard) {
        CalcNode node = new CalcNode(keyboard,"calc_keypad_btn_01","android.widget.Button");
        node.setText("1");
        node.setClickable(true);
        node.addAction(AccessibilityNodeInfo.ACTION_CLICK);
        return node;
    }

    private static void denied(Runnable task, String reason) {
        try { task.run(); } catch (IllegalArgumentException | IllegalStateException expected) { checks++; return; }
        throw new AssertionError(reason);
    }

    private static JSONObject initialCalculatorRead(PhoneAccessibilityService.Page page) throws Exception {
        PhoneAccessibilityService.Session session = new PhoneAccessibilityService.Session();
        session.openedCalculator = true;
        return PhoneAccessibilityService.readPage(session,page);
    }

    private static void collapsedPreviewChecks() throws Exception {
        CalcNode root = new CalcNode(null,"decor","android.widget.FrameLayout");
        CalcNode main = new CalcNode(root,"calc_layout_main_group","android.widget.LinearLayout");
        CalcNode keypad = new CalcNode(main,"calc_keypad","android.widget.RelativeLayout");
        CalcNode editor = new CalcNode(main,"relative_of_formula","android.widget.RelativeLayout");
        CalcNode formula = new CalcNode(editor,"calc_edt_formula","android.widget.EditText");
        CalcNode result = new CalcNode(main,"calc_tv_result","android.widget.TextView");
        CalcNode one = digit(keypad);
        main.setBoundsInScreen(new android.graphics.Rect(0,100,1080,2210));
        keypad.setBoundsInScreen(new android.graphics.Rect(0,1034,1080,2205));
        formula.setBoundsInScreen(new android.graphics.Rect(909,480,1037,605));
        android.graphics.Rect collapsed = new android.graphics.Rect(1003,762,1003,916);
        result.setBoundsInScreen(collapsed);
        result.setVisibleToUser(false);
        formula.setEditable(true);
        formula.setText("計算機輸入欄位 0");
        formula.setTextSelection(1,1);
        formula.setMovementGranularities(31);
        PhoneAccessibilityService.Session session = new PhoneAccessibilityService.Session();
        session.openedCalculator = true;
        List<android.graphics.Rect> overlays = new ArrayList<>();
        PhoneAccessibilityService.Page hidden = PhoneCalculatorScreen.page(session,root,overlays);
        JSONObject existing = PhoneAccessibilityService.readPage(session,hidden);
        check("existing".equals(existing.getString("calculatorState")) && !existing.has("result") && !existing.has("formula")
                && existing.getJSONArray("tapTargets").length()==0,"12.6 zero with collapsed preview stays private");

        formula.setText("計算機輸入欄位 ");
        formula.setTextSelection(-1,-1);
        formula.setMovementGranularities(0);
        check("existing".equals(PhoneAccessibilityService.readPage(session,hidden).getString("calculatorState")),"original zero stays protected after field changes");
        PhoneAccessibilityService.Session clean = new PhoneAccessibilityService.Session();
        clean.openedCalculator = true;
        JSONObject blank = PhoneAccessibilityService.readPage(clean,hidden);
        check("ready".equals(blank.getString("calculatorState")) && blank.getString("result").isEmpty()
                && blank.getString("formula").isEmpty() && blank.getJSONArray("tapTargets").length()==1,"empty editor with collapsed preview offers the ordinary keyboard");
        result.setVisibleToUser(true);
        result.setBoundsInScreen(new android.graphics.Rect(950,762,1003,916));
        result.setText("19");
        PhoneAccessibilityService.Page visible = PhoneCalculatorScreen.page(clean,root,overlays);
        denied(()->PhoneAccessibilityService.tap(clean,visible,"1"),"new visible result with an unchanged empty formula invalidates the old action");
        check(one.clicks==0,"new result preserved");
        formula.setText("12 + 7");
        check("19".equals(PhoneAccessibilityService.readPage(clean,visible).getString("result")),"value comes from the visible result node");
        result.setVisibleToUser(false);
        result.setBoundsInScreen(collapsed);
        PhoneAccessibilityService.Page privateText = PhoneCalculatorScreen.page(clean,root,overlays);
        JSONObject locked = PhoneAccessibilityService.readPage(clean,privateText);
        check("unavailable".equals(locked.getString("calculatorState")) && !locked.has("result") && !locked.has("formula")
                && locked.getJSONArray("tapTargets").length()==0,"collapsed nonempty text stays private and blocks the keyboard");
        result.setText(null);
        result.forbidText = true;
        for (android.graphics.Rect bad : Arrays.asList(new android.graphics.Rect(950,762,1003,916),new android.graphics.Rect(1003,762,1003,762),
                new android.graphics.Rect(1003,916,1003,762),new android.graphics.Rect(1100,762,1100,916),new android.graphics.Rect(1003,590,1003,916),
                new android.graphics.Rect(1003,762,1003,1100))) {
            result.setBoundsInScreen(bad);
            check(PhoneCalculatorScreen.page(clean,root,overlays).calculator==null,"malformed collapsed preview bounds refused before inspecting text");
        }
        result.setBoundsInScreen(collapsed);
        overlays.add(new android.graphics.Rect(400,790,600,810));
        check(PhoneCalculatorScreen.page(clean,root,overlays).calculator==null,"overlay anywhere across the collapsed preview row blocks access");
        overlays.clear();
        result.setPassword(true);
        check(PhoneCalculatorScreen.page(clean,root,overlays).calculator==null,"hidden password field untouched");
        result.setPassword(false);
        result.setEditable(true);
        check(PhoneCalculatorScreen.page(clean,root,overlays).calculator==null,"hidden editable field untouched");
        result.setEditable(false);
        result.setClickable(true);
        check(PhoneCalculatorScreen.page(clean,root,overlays).calculator==null,"hidden clickable field untouched");
        result.setClickable(false);
        result.addAction(AccessibilityNodeInfo.ACTION_CLICK);
        check(PhoneCalculatorScreen.page(clean,root,overlays).calculator==null,"hidden click action denied independently of click flag");
        result.removeAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_CLICK);
        if (android.os.Build.VERSION.SDK_INT >= 34) {
            result.setAccessibilityDataSensitive(true);
            check(PhoneCalculatorScreen.page(clean,root,overlays).calculator==null,"hidden sensitive field untouched");
        }
    }

    public static void main(String[] args) throws Exception {
        calculatorChecks();
        System.out.println("phone calculator: "+checks+" checks passed");
    }

    private static void calculatorChecks() throws Exception {
        collapsedPreviewChecks();
        CalcNode root = new CalcNode(null,"decor","android.widget.FrameLayout");
        CalcNode main = new CalcNode(root,"calc_layout_main_group","android.widget.LinearLayout");
        CalcNode keypad = new CalcNode(main,"calc_keypad","android.widget.RelativeLayout");
        CalcNode parent = new CalcNode(main,"relative_of_formula","android.widget.RelativeLayout");
        CalcNode formula = new CalcNode(parent,"calc_edt_formula","android.widget.EditText");
        formula.setEditable(true);
        CalcNode result = new CalcNode(main,"calc_tv_result","android.widget.TextView");
        result.setContentDescription("a label, not the result");
        CalcNode one = digit(keypad);
        CalcNode history = new CalcNode(main,"calc_history_list_view","android.widget.ListView");
        history.forbidText = true; history.setVisibleToUser(false);
        CalcNode forbidden = new CalcNode(keypad,"calc_handle_btn_history","android.widget.Button");
        forbidden.setClickable(true); forbidden.addAction(AccessibilityNodeInfo.ACTION_CLICK); forbidden.forbidText = true;

        PhoneAccessibilityService.Session session = new PhoneAccessibilityService.Session();
        List<android.graphics.Rect> overlays = new ArrayList<>();
        denied(()->PhoneCalculatorScreen.page(session,root,overlays),"unopened app");
        session.openedCalculator = true;
        root.setPackageName("unrelated");
        denied(()->PhoneCalculatorScreen.page(session,root,overlays),"wrong package");
        root.setPackageName(PhoneCalculatorScreen.PACKAGE);
        history.setVisibleToUser(true);
        formula.forbidText = true; result.forbidText = true;
        PhoneAccessibilityService.Page panel = PhoneCalculatorScreen.page(session,root,overlays);
        JSONObject onlyBack = PhoneAccessibilityService.readPage(session,panel);
        check("unavailable".equals(onlyBack.getString("calculatorState")) && !onlyBack.has("formula") && !onlyBack.has("result")
                && "目前有可見的計算歷史面板。".equals(onlyBack.getString("reason")) && onlyBack.getJSONArray("tapTargets").length()==0
                && !session.calculatorChecked,"initial history reveals only its fixed reason and does not admit a keyboard");
        JSONObject panelArgs = PhoneCodex.obj("snapshot",onlyBack.getString("snapshot"),"target","1");
        denied(()->PhoneAccessibilityService.consumeSnapshot(session,panel,"tap",panelArgs),"history only permits Back");
        onlyBack = PhoneAccessibilityService.readPage(session,panel);
        PhoneAccessibilityService.consumeSnapshot(session,panel,"back",PhoneCodex.obj("snapshot",onlyBack.getString("snapshot")));
        check(panel.returnsDirectlyToPhone(),"history returns straight to K");
        formula.forbidText = false; result.forbidText = false;
        history.setVisibleToUser(false);
        overlays.add(new android.graphics.Rect(10,70,30,90));
        check("普通鍵盤的螢幕範圍與較高層視窗相交。".equals(PhoneCalculatorScreen.page(session,root,overlays).unavailableReason),"covering window blocks content");
        overlays.clear();
        result.setBoundsInScreen(new android.graphics.Rect());
        check("結果欄的螢幕範圍是空的。".equals(PhoneCalculatorScreen.page(session,root,overlays).unavailableReason),"empty result bounds differ from intersection");
        result.setBoundsInScreen(new android.graphics.Rect(5,50,100,140));
        formula.setPassword(true); formula.forbidText = true;
        check("算式欄設有密碼保護。".equals(PhoneCalculatorScreen.page(session,root,overlays).unavailableReason),"password formula blocks content");
        formula.setPassword(false); formula.forbidText = false;
        if (android.os.Build.VERSION.SDK_INT >= 34) {
            result.setAccessibilityDataSensitive(true); result.forbidText = true;
            check("結果欄設有無障礙敏感標記。".equals(PhoneCalculatorScreen.page(session,root,overlays).unavailableReason),"sensitive result blocks content");
            result.setAccessibilityDataSensitive(false); result.forbidText = false;
        }
        JSONObject noWindow = PhoneAccessibilityService.readPage(session,PhoneCalculatorScreen.backOnly(session,root));
        check("無障礙服務的視窗清單未列出目前計算機視窗。".equals(noWindow.getString("reason")),"missing window has a distinct reason");
        root.failQuery = true;
        JSONObject failure = PhoneAccessibilityService.readPage(session,PhoneCalculatorScreen.page(session,root,overlays));
        check("Android 未能完成計算機節點查詢。".equals(failure.getString("reason")) && !failure.toString().contains("private exception fixture")
                && !failure.has("formula") && !failure.has("result") && failure.getJSONArray("tapTargets").length()==0,"Android exception detail stays private");
        root.failQuery = false;

        formula.setText("0");
        PhoneAccessibilityService.Page page = PhoneCalculatorScreen.page(session,root,overlays);
        JSONObject existing = PhoneAccessibilityService.readPage(session,page);
        check("existing".equals(existing.getString("calculatorState")) && !existing.has("reason") && !existing.has("formula") && !existing.has("result")
                && existing.getJSONArray("tapTargets").length()==0,"existing content is not disclosed, including zero");
        formula.setText("");
        check("existing".equals(PhoneAccessibilityService.readPage(session,page).getString("calculatorState")),"existing stays blocked");
        final PhoneAccessibilityService.Page blocked = page;
        denied(()->PhoneAccessibilityService.tap(session,blocked,"1"),"cannot edit existing calculation");

        String emptyLabel = "計算機輸入欄位 ";
        formula.setText(emptyLabel);
        formula.setTextSelection(-1,-1);
        PhoneAccessibilityService.Session cleared = new PhoneAccessibilityService.Session();
        cleared.openedCalculator = true;
        JSONObject emptyEditor = PhoneAccessibilityService.readPage(cleared,blocked);
        check("ready".equals(emptyEditor.getString("calculatorState")) && emptyEditor.getString("formula").isEmpty()
                && emptyEditor.getJSONArray("tapTargets").length()==1,"cleared Samsung editor admits its first read");
        check(PhoneAccessibilityService.readPage(cleared,blocked).getString("formula").isEmpty()
                && PhoneAccessibilityService.tap(cleared,blocked,"1"),"empty Samsung snapshot matches the refreshed editor");
        formula.setText(emptyLabel+"0");
        formula.setTextSelection(1,1);
        formula.setMovementGranularities(31);
        formula.addAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_SET_SELECTION);
        JSONObject typedZero = initialCalculatorRead(blocked);
        check("existing".equals(typedZero.getString("calculatorState")) && !typedZero.has("formula")
                && !typedZero.has("result") && typedZero.getJSONArray("tapTargets").length()==0,"typed Samsung zero stays private");
        denied(()->PhoneAccessibilityService.tap(cleared,blocked,"1"),"zero replacing an empty Samsung snapshot prevents click");
        check(one.clicks==1,"replacement with zero did not press a key");
        one.clicks = 0;
        formula.setText(emptyLabel);
        formula.setTextSelection(0,0);
        formula.setMovementGranularities(0);
        formula.removeAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_SET_SELECTION);
        check("existing".equals(initialCalculatorRead(blocked).getString("calculatorState")),"cursor at start differs from absent selection");
        formula.setTextSelection(-1,-1);
        formula.addAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_NEXT_AT_MOVEMENT_GRANULARITY);
        check("existing".equals(initialCalculatorRead(blocked).getString("calculatorState")),"available text navigation contradicts empty label");
        formula.removeAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_NEXT_AT_MOVEMENT_GRANULARITY);
        formula.setMovementGranularities(1);
        check("existing".equals(initialCalculatorRead(blocked).getString("calculatorState")),"movement granularity contradicts empty label");
        formula.setMovementGranularities(0);
        formula.setText(emptyLabel+" ");
        check("existing".equals(initialCalculatorRead(blocked).getString("calculatorState")),"extra whitespace is content");
        formula.setText(emptyLabel);
        result.setText(emptyLabel);
        check("existing".equals(initialCalculatorRead(blocked).getString("calculatorState")),"the result field cannot use the formula label exception");
        result.setText(null);

        PhoneAccessibilityService.Session clean = new PhoneAccessibilityService.Session();
        clean.openedCalculator = true;
        formula.setText("hint"); formula.setShowingHintText(true);
        page = PhoneCalculatorScreen.page(clean,root,overlays);
        JSONObject ready = PhoneAccessibilityService.readPage(clean,page);
        check("ready".equals(ready.getString("calculatorState")) && !ready.has("reason") && ready.getString("formula").isEmpty()
                && ready.getString("result").isEmpty() && "[\"1\"]".equals(ready.getJSONArray("tapTargets").toString()),
                "hint is empty; the result description and non-key buttons are omitted");
        JSONObject action = PhoneCodex.obj("snapshot",ready.getString("snapshot"),"target","1");
        PhoneAccessibilityService.consumeSnapshot(clean,page,"tap",action);
        check(PhoneAccessibilityService.tap(clean,page,"1") && one.clicks==1,"click goes to one original semantic node");
        final PhoneAccessibilityService.Page snapshotPage = page;
        denied(()->PhoneAccessibilityService.consumeSnapshot(clean,snapshotPage,"tap",action),"snapshot cannot replay");

        main.children.remove(keypad);
        PhoneAccessibilityService.Page missingKeys = PhoneCalculatorScreen.page(clean,root,overlays);
        JSONObject missing = PhoneAccessibilityService.readPage(clean,missingKeys);
        check("unavailable".equals(missing.getString("calculatorState")) && "無障礙服務找不到普通鍵盤。".equals(missing.getString("reason")) && !missing.has("formula")
                && missing.getJSONArray("tapTargets").length()==0 && missingKeys.returnsDirectlyToPhone(),
                "missing keyboard in the bound window only offers a direct return");
        main.children.add(keypad);

        formula.setShowingHintText(false); formula.setText("1+2"); result.setText("3");
        JSONObject current = PhoneAccessibilityService.readPage(clean,page);
        check(current.getString("formula").equals("1+2") && current.getString("result").equals("3"),"values come from the app");
        final PhoneAccessibilityService.Page live = page;
        formula.setText("1+4");
        denied(()->PhoneAccessibilityService.tap(clean,live,"1"),"same-window formula changed");
        check(one.clicks==1,"changed formula did not click");
        formula.setText("1+2");
        keypad.children.remove(one);
        CalcNode replacement = digit(keypad);
        denied(()->PhoneAccessibilityService.tap(clean,live,"1"),"an identical label on a replacement node is refused");
        check(replacement.clicks==0,"replacement node untouched");
        CalcNode duplicate = digit(keypad);
        check(PhoneAccessibilityService.readPage(clean,page).getJSONArray("tapTargets").length()==0,"duplicate visible keys excluded");
        duplicate.setVisibleToUser(false);
        replacement.setClickable(false);
        check(PhoneAccessibilityService.readPage(clean,page).getJSONArray("tapTargets").length()==0,"invisible and disabled actions excluded");
        replacement.setClickable(true);
        replacement.removeAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_CLICK);
        check(PhoneAccessibilityService.readPage(clean,page).getJSONArray("tapTargets").length()==0,"clickable flag alone cannot authorize a key");
        root.window++;
        denied(()->PhoneCalculatorScreen.page(clean,root,overlays),"changed window");
        JSONObject badApp = PhoneCodex.obj("snapshot","snapshot","app","other");
        denied(()->PhoneAccessibilityService.validateArgs("open_app",badApp),"raw app key outside fixed choice");
        badApp.put("app","calculator").put("uri","not accepted");
        denied(()->PhoneAccessibilityService.validateArgs("open_app",badApp),"raw extra argument");
        badApp.remove("uri");
        PhoneAccessibilityService.validateArgs("open_app",badApp); checks++;
    }

    static void files(PhoneBackend backend, String[] projects, String[] runs, JSONObject[] addresses) throws Exception {
        check(!addresses[0].getBoolean("screenEnabled") && !addresses[1].getBoolean("screenEnabled"),"file-only production grants");
        check(addresses[0].getBoolean("filesEnabled") && addresses[1].getBoolean("filesEnabled"),"file grants require the current message's choice");
        String name = "成果 筆記.md", text = "繁體中文\n\uD83C\uDF0F";
        try (Peer a = new Peer(addresses[0],runs[0],true); Peer b = new Peer(addresses[1],runs[1],true)) {
            a.request(1,"read_ui",new JSONObject());
            check(a.read().getString("error").contains("未啟用"),"no accessibility grants through file-only socket");
            a.request(2,"create_file",PhoneCodex.obj("name",name,"text",text,"projectId",projects[1]));
            check(a.read().has("error"),"model cannot choose the destination project");
            a.request(3,"create_file",PhoneCodex.obj("name",name,"text",text));
            check(a.read().getJSONObject("data").getInt("bytes")==text.getBytes(StandardCharsets.UTF_8).length,"native UTF-8 create");
            b.request(1,"list_files",new JSONObject());
            check(b.read().getJSONObject("data").getJSONArray("files").length()==0,"separate project listing");
            b.request(2,"read_file",PhoneCodex.obj("name",name));
            check(b.read().has("error"),"second project cannot read first project by name");
            a.request(4,"create_file",PhoneCodex.obj("name",name,"text","other"));
            check(a.read().getString("error").contains("已存在"),"duplicate cannot overwrite");
            a.request(5,"read_file",PhoneCodex.obj("name",name));
            check(text.equals(a.read().getJSONObject("data").getString("text")),"native readback preserved original");
            String local = backend.call(PhoneCodex.obj("method","readProjectFile","params",PhoneCodex.obj("projectId",projects[0],"name",name)).toString());
            check(new JSONObject(local).getJSONObject("data").getString("text").equals(text),"local UI reads the same app file");
            backend.importProjectFile(projects[1],name,"另一個專案");
            b.request(3,"read_file",PhoneCodex.obj("name",name));
            check(b.read().getJSONObject("data").getString("text").equals("另一個專案"),"native tool sees document picker import by project");
            String listing = backend.call(PhoneCodex.obj("method","listProjectFiles","params",PhoneCodex.obj("projectId",projects[1])).toString());
            check(new JSONObject(listing).getJSONObject("data").getJSONArray("files").length()==1,"WebView list envelope");
            String escaped = new String(new char[32768]).replace('\0','\u0001');
            a.request(6,"create_file",PhoneCodex.obj("name","escaped.txt","text",escaped));
            check(a.read().getJSONObject("data").getInt("bytes")==32768,"large JSON-escaped UTF-8 create");
            a.request(7,"read_file",PhoneCodex.obj("name","escaped.txt"));
            check(escaped.equals(a.read().getJSONObject("data").getString("text")),"large JSON-escaped UTF-8 reply");
            FutureTask<Boolean> importer = new FutureTask<>(() -> {
                try { backend.importProjectFile(projects[0],"once.txt","import"); return true; }
                catch (FileAlreadyExistsException duplicate) { return false; }
            });
            a.request(8,"create_file",PhoneCodex.obj("name","once.txt","text","core"));
            new Thread(importer).start();
            boolean coreWon = a.read().has("data"), importWon = importer.get(4,TimeUnit.SECONDS);
            check(coreWon != importWon && backend.readProjectFile(projects[0],"once.txt").getString("text").equals(coreWon ? "core" : "import"),
                    "concurrent document import and core create publish exactly one intact result");
        } finally { PhoneScreenConnection.revokeAll(); }
    }

    static void endTurn(JSONObject request, Runnable terminal) throws Exception {
        try (Peer peer = new Peer(request.getJSONObject("screen"),request.getString("id"),true)) {
            peer.request(1,"list_files",new JSONObject());
            check(peer.read().has("data"),"authenticated files before terminal callback");
            terminal.run();
            check(peer.input.readLine()==null,"terminal callback closes file access even for unknown result");
        }
    }

    static void run(PhoneBackend backend, String room, String first, String second) throws Exception {
        calculatorChecks();
        displayScrollChecks();
        PhoneAccessibilityService.Session display = new PhoneAccessibilityService.Session();
        display.openedDisplay = true;
        check(!display.sameDisplayWindow(7),"a hidden title cannot establish the initial Display window");
        display.displayWindow = 7;
        check(display.sameDisplayWindow(7) && !display.sameDisplayWindow(8),"require the previously titled Display window");
        Map<String,String> rows = new HashMap<>();
        rows.put("字體大小與樣式","fontRow"); rows.put("螢幕縮放","zoomRow");
        check(PhoneAccessibilityService.hasCollapsedDisplayEvidence(rows,true),"observed One UI navigation rows and collapsed bar");
        check(!PhoneAccessibilityService.hasCollapsedDisplayEvidence(rows,false),"named or absent toolbar cannot stand in for a collapsed toolbar");
        check(!PhoneAccessibilityService.hasCollapsedDisplayEvidence(Collections.singletonMap("字體大小與樣式","fontRow"),true)
                && !PhoneAccessibilityService.hasCollapsedDisplayEvidence(Collections.singletonMap("螢幕縮放","zoomRow"),true),"both navigation rows required");
        rows.put("螢幕縮放","fontRow");
        check(!PhoneAccessibilityService.hasCollapsedDisplayEvidence(rows,true),"two labels on one clickable control do not establish the Display page");
        display.openedChild = "字體大小與樣式";
        check(!display.sameDisplayWindow(7),"opening a child suspends collapsed Display identification");
        display.screen = "display_detail";
        display.openedChild = "";
        check(display.sameDisplayWindow(7),"after Back the prior Display window can be read while the last snapshot still names the detail");
        display.openedDisplay = false;
        check(!display.sameDisplayWindow(7),"closed Display grant does not survive return to K");
        BlockingQueue<Runnable> ui = new LinkedBlockingQueue<>();
        int[] actions = {0};
        PhoneScreenConnection.Action fixture = (session,tool,args) -> PhoneCodex.obj("actions", ++actions[0]);
        boolean emptyDenied = false;
        try { PhoneScreenConnection.open(backend,first,false,false,ui::add,fixture); }
        catch (IllegalStateException expected) { emptyDenied = true; }
        check(emptyDenied,"no tool grant cannot create an empty connection");
        if (!PhoneAccessibilityService.available()) {
            boolean lostScreenDenied = false;
            try { PhoneScreenConnection.open(backend,first,false,true); }
            catch (IllegalStateException expected) { lostScreenDenied = true; }
            check(lostScreenDenied,"a screen-only grant cannot open after accessibility disconnects");
        }
        JSONObject a = PhoneScreenConnection.open(backend,first,false,true,ui::add,fixture);
        JSONObject b = PhoneScreenConnection.open(backend,second,true,true,ui::add,fixture);
        try (Peer wrong = new Peer(a,first,false); Peer owner = new Peer(a,first,true); Peer other = new Peer(b,second,true)) {
            owner.request(1,"list_files",new JSONObject());
            check(owner.read().getString("error").contains("未允許") && ui.isEmpty(),"screen-only grant refuses project files");
            owner.request(2);
            next(ui).run();
            check(owner.read().getJSONObject("data").getInt("actions")==1,"first screen acquisition");
            other.request(1,"list_files",new JSONObject());
            check(other.read().has("data") && ui.isEmpty(),"files work off the UI queue while another room owns the screen");
            other.request(2);
            next(ui).run();
            check(other.read().getString("error").contains("另一個手機對話") && actions[0]==1,"concurrent room cannot use screen");
            owner.request(3,"tap",PhoneCodex.obj("snapshot","fixture","target","1"));
            Runnable waiting = next(ui);
            JSONObject stop = new JSONObject(backend.call(PhoneCodex.obj("method","stopRun","params",PhoneCodex.obj("roomId",room,"runId",first)).toString()));
            check(stop.getBoolean("ok") && owner.input.readLine()==null,"stop closes connection before any Termux confirmation");
            waiting.run();
            check(actions[0]==1,"already queued action denied after stop");
            other.request(3);
            next(ui).run();
            check(other.read().getJSONObject("data").getInt("actions")==2,"live second room can acquire freed screen");
            other.request(4,"read_ui",new JSONObject());
            Runnable beforeLoss = next(ui);
            PhoneScreenConnection.disableScreens();
            beforeLoss.run();
            check(other.read().getString("error").contains("未啟用") && actions[0]==2,"accessibility loss revokes queued screen action");
            other.request(5,"list_files",new JSONObject());
            check(other.read().has("data"),"accessibility loss preserves authenticated project files");
            other.request(5,"create_file",PhoneCodex.obj("name","replay.txt","text","denied"));
            check(other.input.readLine()==null && actions[0]==2,"replayed wire sequence denied");
            String state = backend.call("{\"method\":\"snapshot\"}");
            check(!state.contains(a.getString("nonce")) && !state.contains(b.getString("nonce")),"snapshot contains no capability");
        } finally {PhoneScreenConnection.revokeAll();}
        System.out.println("phone screen IPC: "+checks+" checks passed");
    }
}
