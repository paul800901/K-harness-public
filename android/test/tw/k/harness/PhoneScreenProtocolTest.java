package tw.k.harness;

import android.view.accessibility.AccessibilityNodeInfo;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.nio.file.FileAlreadyExistsException;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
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

    static final class Peer implements AutoCloseable {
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

    // Real service policy and dispatch helpers operate on these synthetic accessibility node handles.
    private static final class Fixture extends AccessibilityNodeInfo {
        final List<Fixture> children = new ArrayList<>();
        Fixture parent;
        int window = 91, clicks;
        boolean forbidText;
        Fixture(Fixture parent, String id, String role) {
            this.parent = parent;
            if (parent != null) parent.children.add(this);
            setPackageName("tw.example.unlisted");
            setViewIdResourceName("tw.example.unlisted" + ":id/" + id);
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
    }

    private static void denied(Runnable task, String reason) {
        try { task.run(); } catch (IllegalArgumentException | IllegalStateException expected) { checks++; return; }
        throw new AssertionError(reason);
    }

    public static void main(String[] args) throws Exception {
        surfaceChecks();
        System.out.println("phone surfaces: "+checks+" checks passed");
    }

    private static void surfaceChecks() throws Exception {
        String pkg="tw.example.unlisted";
        for (String deniedName:new String[]{"銀行","OneBank","行動郵局","Authenticator","行動ATM","行動 ATM","LINE Pay","PXPay","全盈","台灣Pay","jkopay","Samsung Pass","Samsung Pay","Secure Folder","Bitwarden","華南銀行","Taishin","Richart","行銀","Bank\u200bApp"})
            check(PhoneSurface.protectedApp(pkg,deniedName),"protected app");
        check(PhoneSurface.protectedApp("com.termux","Terminal"),"no terminal UI bypass");
        check(!PhoneSurface.protectedApp(pkg,"記事本"),"unknown app");
        Fixture root=new Fixture(null,"root","Layout");
        Fixture first=new Fixture(root,"a","Button"), second=new Fixture(root,"b","Button");
        for (Fixture button:new Fixture[]{first,second}) {
            button.setText("相同標籤");
            button.setClickable(true);
            button.setCheckable(true);
            button.addAction(AccessibilityNodeInfo.ACTION_CLICK);
        }
        PhoneSurface before=new PhoneSurface(root,false);
        JSONObject args=PhoneCodex.obj("target","n3");
        check(before.describe().getJSONArray("nodes").length()==2,"same labels have different targets");
        check(new PhoneSurface(root,false).operate(before,"tap",args) && first.clicks==0 && second.clicks==1,"tap correct switch");
        second.setChecked(true);
        check(!new PhoneSurface(root,false).same(before),"switch changed");
        second.setChecked(false);
        second.setText("不同");
        check(!new PhoneSurface(root,false).same(before),"same window changed");
        second.setText("相同標籤");
        root.children.remove(second);
        Fixture replacement=new Fixture(root,"b","Button");
        replacement.setText("相同標籤");
        replacement.setClickable(true);
        replacement.setCheckable(true);
        replacement.addAction(AccessibilityNodeInfo.ACTION_CLICK);
        try { new PhoneSurface(root,false).operate(before,"tap",args); throw new AssertionError("substitution"); }
        catch (IllegalStateException expected) { check(replacement.clicks==0,"replacement untouched"); }
        first.setPassword(true);
        first.forbidText=true;
        denied(()->new PhoneSurface(root,false),"password disclosure");
        first.setPassword(false);
        for (int input : new int[]{0x12,0x81,0x91,0xe1}) {
            first.setInputType(input);
            denied(()->new PhoneSurface(root,false),"private input type");
        }
        first.setInputType(0);
        first.setEditable(true);
        first.setViewIdResourceName(pkg+":id/otpInput");
        denied(()->new PhoneSurface(root,false),"private field id");
        first.setEditable(false);
        first.setViewIdResourceName(pkg+":id/a");
        if (android.os.Build.VERSION.SDK_INT>=34) {
            first.setAccessibilityDataSensitive(true);
            denied(()->new PhoneSurface(root,false),"sensitive disclosure");
            first.setAccessibilityDataSensitive(false);
        }
        first.forbidText=false;
        for (String secret:new String[]{"驗證碼 123456","輸入密碼","請輸入您的密碼","掃描 QR 登入","網銀","Verification code","OTP","兩步驟驗證","請輸入PIN碼","輸入 PIN 碼","通行密鑰","交易密碼","two-factor authentication"}) {
            first.setText(secret);
            denied(()->new PhoneSurface(root,false),"sensitive screen");
        }
        first.setText("安全");
        first.setPackageName("different");
        denied(()->new PhoneSurface(root,false),"unrelated package");
        first.setPackageName(pkg);
        first.window++;
        denied(()->new PhoneSurface(root,false),"unrelated window");
        first.window--;
        Fixture settings=new Fixture(null,"confirmation","TextView");
        settings.setPackageName("com.android.settings");
        for (String warning:new String[]{"允許完全控制您的裝置","Erase all data","全部刪除","重設為原廠設定","原廠資料重設","Factory data reset","Allow from this source","啟用裝置管理員"}) {
            settings.setText(warning);
            try { new PhoneSurface(settings,false); throw new AssertionError("system confirmation"); }
            catch (PhoneSurface.ProtectedPage e) {
                check(e.getMessage().startsWith("[protected_page]") && !e.getMessage().contains(warning),"generic protected reason");
            }
        }
        settings.setText("無線偵錯 123456");
        PhoneNavigation protect=new PhoneNavigation("wait_ui",PhoneCodex.obj("timeoutMs",8000,"expect",PhoneCodex.obj("screen","app")));
        try {
            protect.advance(new PhoneAccessibilityService.Session(),(s,t,a)->new PhoneSurface(settings,false).describe());
            throw new AssertionError("sensitive wait cannot become a retry");
        } catch (PhoneSurface.ProtectedPage error) {
            JSONObject stopped=protect.result("stopped",error.getMessage(),null);
            check(!stopped.has("page") && !stopped.toString().contains("123456") && !stopped.toString().contains("com.android.settings"),
                    "no protected data or snapshot in navigation");
        }
        Fixture many=new Fixture(null,"list","View");
        for (int i=0;i<225;i++) new Fixture(many,"row","TextView").setText("row "+i);
        check(new PhoneSurface(many,false).describe().getBoolean("truncated"),"bounded result");
        many.children.get(224).setPassword(true);
        denied(()->new PhoneSurface(many,false),"sensitive item beyond visible response limit");
        denied(()->new PhoneSurface(new Fixture(null,"unrelated","Dialog"),true),"unknown system window");
        PhoneAccessibilityService.Session session=new PhoneAccessibilityService.Session();
        session.begin(pkg,false);
        check(session.switching() && session.target.equals(pkg),"pending launch retained");
        check(session.awaitingWindow("k","k") && !session.awaitingWindow(pkg,"k"),"opening app");
        session.begin("",true);
        check(session.awaitingWindow("k","k") && !session.awaitingWindow("com.android.systemui","k"),"opening shade");
        session.begin("com.android.settings",true);
        check(session.awaitingWindow("k","k") && !session.awaitingWindow("com.android.settings","k")
                && !session.awaitingWindow("com.android.systemui","k"),"tile launch retains target");
        session.begin("",false);
        check(session.awaitingWindow(pkg,"k") && !session.awaitingWindow("k","k"),"returning to K");
        session.launchingUntil=0;
        check(!session.switching(),"launch grace ends");
        for (JSONObject invalid : new JSONObject[]{new JSONObject(),PhoneCodex.obj("argv","abc"),
                PhoneCodex.obj("argv",new org.json.JSONArray().put("cat").put(".codex/config.toml"))}) {
            try { PhoneCommand.request(invalid,"fixture"); throw new AssertionError("command accepted"); }
            catch (IllegalArgumentException expected) { checks++; }
        }
        check(PhoneCommand.request(PhoneCodex.obj("argv",new JSONArray().put("uname")) ,"fixture").get().getBoolean("system"),"diagnostics independent of consent");
        try { PhoneCommand.request(PhoneCodex.obj("argv",new JSONArray().put("uname")),null); throw new AssertionError("missing room accepted"); }
        catch (IllegalStateException expected) { check(expected.getMessage().contains("原對話"),"reject command without room"); }
        JSONObject echo=PhoneCodex.obj("argv",new JSONArray().put("echo").put("test"));
        try { PhoneCommand.request(echo,"fixture"); throw new AssertionError("approval not revoked"); }
        catch (IllegalStateException expected) { checks++; }
        PhoneSurface blank=new PhoneSurface(new Fixture(null,"empty","View"),false);
        denied(()->blank.checkPath(10,60,20,80),"opaque screen");
        before.checkPath(10,60,70,130);
        denied(()->before.checkPath(10,40,50,60),"out of bounds");
        before.covered.add(new android.graphics.Rect(18,60,30,80));
        denied(()->before.checkPath(10,60,50,80),"crosses overlay");
        Fixture panel=new Fixture(null,"notification_panel","FrameLayout");
        Fixture alerts=new Fixture(panel,"notification_stack_scroller","List");
        alerts.forbidText=true;
        Fixture row=new Fixture(alerts,"expandableNotificationRow","View");
        row.forbidText=true;
        new Fixture(row,"title","TextView").forbidText=true;
        Fixture qs=new Fixture(panel,"quick_qs_panel","LinearLayout");
        new Fixture(qs,"title","Button").setText("自動旋轉");
        PhoneSurface tiles=new PhoneSurface(panel,true);
        check(tiles.items.length()==1 && tiles.items.toString().contains("自動旋轉"),"only tiles");
        denied(()->tiles.checkPath(10,60,12,62),"no panel coordinates");
        Fixture compose=new Fixture(panel,"sec_quick_panel_compose_root","View");
        new Fixture(compose,"media_player_container","Button").forbidText=true;
        Fixture rotation=new Fixture(new Fixture(compose,"tile_layout_container","View"),"rotation","Button");
        rotation.setContentDescription("直向");
        rotation.addAction(AccessibilityNodeInfo.ACTION_LONG_CLICK);
        rotation.setCheckable(true);
        rotation.addAction(AccessibilityNodeInfo.ACTION_CLICK);
        PhoneSurface shade=new PhoneSurface(panel,true);
        denied(()->shade.tileForHold(shade,shade.items.optJSONObject(1).optString("id")),"notification region blocks a touch");
        row.setVisibleToUser(false);
        PhoneSurface quick=new PhoneSurface(panel,true), refreshed=new PhoneSurface(panel,true);
        JSONObject tile=quick.items.getJSONObject(1);
        String key=tile.getString("id");
        check(refreshed.tileForHold(quick,key).centerX()==52,"hold center comes from the live tile");
        android.graphics.Rect mask=new android.graphics.Rect(6,50,20,80);
        quick.covered.add(mask);
        refreshed.covered.add(mask);
        denied(()->refreshed.tileForHold(quick,key),"overlay blocks targeted hold");
        rotation.setChecked(true);
        denied(()->new PhoneSurface(panel,true).tileForHold(quick,key),"stale tile rejected");
        Fixture detail=new Fixture(panel,"qs_detail_scroll","ScrollView");
        new Fixture(detail,"title","TextView").setText("顯示旋轉按鈕");
        check(new PhoneSurface(panel,true).items.toString().contains("顯示旋轉按鈕"),"detail without media or notifications");
        check(tile.getBoolean("hold") && tile.getString("label").equals("直向"),"compose tiles without media or notifications");
        JSONObject launch=PhoneCodex.obj("snapshot","one","app",pkg);
        PhoneAccessibilityService.validateArgs("open_app",launch);
        launch.put("uri","extra");
        denied(()->PhoneAccessibilityService.validateArgs("open_app",launch),"extra uri");
        for (String bad:new String[]{"","../app","intent://example.app","foo/Activity","missing"}) {
            JSONObject invalid=PhoneCodex.obj("snapshot","one","app",bad);
            denied(()->PhoneAccessibilityService.validateArgs("open_app",invalid),"invalid package");
        }
        JSONObject gesture=PhoneCodex.obj("snapshot","one","x",1,"y",2,"endX",3,"endY",4,"durationMs",800);
        PhoneAccessibilityService.validateArgs("gesture",gesture);
        for (Object bad:new Object[]{-1,"30",3000,0,2.5}) {
            gesture.put("durationMs",bad);
            denied(()->PhoneAccessibilityService.validateArgs("gesture",gesture),"invalid duration");
        }
        check(PhoneCommand.diagnostic(new org.json.JSONArray().put("getprop").put("ro.product.model")),"diagnostic");
        check(!PhoneCommand.diagnostic(new org.json.JSONArray().put("getprop").put("ro.serialno")),"no serial");
        check(!PhoneCommand.diagnostic(new org.json.JSONArray().put("id").put("extra")),"no added arg");
        check(!PhoneCommand.diagnostic(new org.json.JSONArray().put("sh").put("-c").put("id")),"no implicit shell");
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
            b.request(4,"phone_status",new JSONObject());
            JSONObject status=b.read().getJSONObject("data");
            check(status.getString("screenGrant").equals("absent") && !status.has("lastWindowCheck")
                    && !status.toString().contains(text) && !status.toString().contains(projects[1]),"no screen or files in self-check");
            b.request(5,"phone_status",PhoneCodex.obj("roomId","foreign"));
            check(b.read().has("error"),"cannot select another room");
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

    private static final class Navigator implements PhoneScreenConnection.Action {
        String place="phone";
        int reads, pushes, transitions;
        boolean duplicate, blocked;
        public JSONObject use(PhoneAccessibilityService.Session session,String tool,JSONObject args) throws Exception {
            if (tool.equals("read_ui")) {
                reads++;
                session.invalidate();
                if (blocked) throw new PhoneSurface.ProtectedPage();
                if (transitions>0) { transitions--; return PhoneCodex.obj("screen","launching"); }
                JSONObject page=PhoneCodex.obj("screen",place,"snapshot","r"+reads);
                if (place.equals("quick_settings")) {
                    JSONArray nodes=new JSONArray().put(PhoneCodex.obj("label","藍牙","hold",true,"id","n1"));
                    if (duplicate) nodes.put(PhoneCodex.obj("label","藍牙","hold",true,"id","n2"));
                    page.put("nodes",nodes);
                } else if (place.equals("app")) page.put("package","com.android.settings");
                session.snapshot=page.getString("snapshot");
                session.lastPage=page;
                return page;
            }
            check(session.snapshot.equals(args.getString("snapshot")),"action uses this read exactly once");
            session.invalidate();
            if (tool.equals("quick_settings")) { place="quick_settings"; transitions=1; }
            else {
                check("long_press".equals(tool) && "n1".equals(args.optString("target")),"only exact resolved tile is used");
                place="app";
            }
            pushes++;
            return PhoneCodex.obj("status","submitted");
        }
    }

    private static void navigation(PhoneBackend backend,String run,String secondRun) throws Exception {
        BlockingQueue<Runnable> ui=new LinkedBlockingQueue<>();
        Navigator device=new Navigator();
        JSONObject address=PhoneScreenConnection.open(backend,run,false,true,false,false,ui::add,device);
        JSONObject open=PhoneCodex.obj("action","quick_settings","expect",PhoneCodex.obj("screen","quick_settings"));
        JSONObject app=PhoneCodex.obj("screen","app","package","com.android.settings");
        JSONObject hold=PhoneCodex.obj("action","long_press","label","藍牙","expect",app);
        JSONArray steps=new JSONArray().put(open).put(hold);
        navigationTiming(steps);
        try (Peer peer=new Peer(address,run,true)) {
            peer.request(1);
            next(ui).run();
            String first=peer.read().getJSONObject("data").getString("snapshot");
            peer.request(2,"navigate_ui",PhoneCodex.obj("snapshot",first,"steps",steps));
            // submit open, observe the transition, observe tiles, long press, observe settings
            for (int i=0;i<5;i++) next(ui).run();
            JSONObject receipt=peer.read().getJSONObject("data"), page=receipt.getJSONObject("page");
            check("verified".equals(receipt.getString("status")) && receipt.getInt("verifiedSteps")==2 &&
                    receipt.getInt("attemptedSteps")==2 && device.pushes==2 && device.reads==4 &&
                    page.getString("snapshot").equals("r4"),"single request verifies two steps and returns a fresh snapshot");
            peer.request(3,"navigate_ui",PhoneCodex.obj("snapshot",first,"steps",steps));
            next(ui).run();
            check(peer.read().getJSONObject("data").getInt("attemptedSteps")==0 && device.pushes==2,"used snapshot cannot replay");
            peer.request(4,"wait_ui",PhoneCodex.obj("expect",app,"timeoutMs",8000));
            next(ui).run();
            check(peer.read().getJSONObject("data").getJSONObject("page").getString("snapshot").equals("r5") &&
                    ui.isEmpty(),"wait returns at first match");
            device.place="quick_settings"; device.duplicate=true;
            peer.request(5);
            next(ui).run();
            String panel=peer.read().getJSONObject("data").getString("snapshot");
            peer.request(6,"navigate_ui",PhoneCodex.obj("snapshot",panel,"steps",new JSONArray().put(hold)));
            next(ui).run();
            check(peer.read().getJSONObject("data").getInt("attemptedSteps")==0 && device.pushes==2,"ambiguous target stays untouched");
            peer.request(7);
            next(ui).run();
            String beforeSensitive=peer.read().getJSONObject("data").getString("snapshot");
            device.blocked=true;
            peer.request(8,"wait_ui",PhoneCodex.obj("expect",app,"timeoutMs",8000));
            next(ui).run();
            JSONObject denied=peer.read().getJSONObject("data");
            check(denied.getString("reason").startsWith("[protected_page]") && !denied.has("page") && ui.isEmpty(),"sensitive read stops immediately");
            device.blocked=false;
            peer.request(9,"navigate_ui",PhoneCodex.obj("snapshot",beforeSensitive,"steps",new JSONArray().put(hold)));
            next(ui).run();
            check(peer.read().getJSONObject("data").getInt("attemptedSteps")==0 && device.pushes==2,
                    "leaving a sensitive window does not restore the last usable token");
            peer.request(10,"wait_ui",PhoneCodex.obj("expect",app,"timeoutMs",8000));
            next(ui).run();
            Runnable pending=next(ui);
            int reads=device.reads;
            peer.tcp.shutdownOutput();
            check(peer.input.readLine()==null,"disconnect revokes pending wait");
            pending.run();
            check(device.reads==reads && device.pushes==2 && ui.isEmpty(),"no read or write after disconnect");
        } finally { PhoneScreenConnection.revokeAll(); }
        Navigator interrupted=new Navigator();
        JSONObject interruptedAddress=PhoneScreenConnection.open(backend,run,false,true,false,false,ui::add,interrupted);
        try (Peer peer=new Peer(interruptedAddress,run,true)) {
            peer.request(1);
            next(ui).run();
            String snapshot=peer.read().getJSONObject("data").getString("snapshot");
            peer.request(2,"navigate_ui",PhoneCodex.obj("snapshot",snapshot,"steps",steps));
            for (int i=0;i<3;i++) next(ui).run();
            Runnable pending=next(ui);
            peer.tcp.shutdownOutput();
            check(peer.input.readLine()==null,"disconnect ends stream before the second action");
            pending.run();
            check(interrupted.pushes==1 && ui.isEmpty(),"a queued second action cannot run after EOF");
        } finally { PhoneScreenConnection.revokeAll(); }
        Navigator waiting=new Navigator();
        java.util.concurrent.atomic.AtomicInteger posts=new java.util.concurrent.atomic.AtomicInteger();
        JSONObject stalled=PhoneScreenConnection.open(backend,run,false,true,false,false,task->{
            if (posts.incrementAndGet()>1) throw new IllegalStateException("main queue stopped");
            ui.add(task);
        },waiting);
        try (Peer peer=new Peer(stalled,run,true)) {
            peer.request(1,"wait_ui",PhoneCodex.obj("expect",app,"timeoutMs",8000));
            next(ui).run();
            check(peer.input.readLine()==null && posts.get()==2 && waiting.reads==1 && waiting.pushes==0,
                    "rejected continuation closes its stream without another screen operation");
        } finally { PhoneScreenConnection.revokeAll(); }
        device.place="phone";
        JSONObject secondAddress=PhoneScreenConnection.open(backend,secondRun,false,true,false,false,ui::add,device);
        try (Peer peer=new Peer(secondAddress,secondRun,true)) {
            peer.request(1);
            next(ui).run();
            String snapshot=peer.read().getJSONObject("data").getString("snapshot");
            device.duplicate=false;
            peer.request(2,"navigate_ui",PhoneCodex.obj("snapshot",snapshot,"steps",steps));
            next(ui).run();
            next(ui).run();
            next(ui).run();
            Runnable nextAction=next(ui);
            int reads=device.reads, pushes=device.pushes;
            PhoneScreenConnection.disableScreens();
            nextAction.run();
            JSONObject stopped=peer.read().getJSONObject("data");
            check(stopped.getString("status").equals("stopped") && stopped.getInt("verifiedSteps")==1 &&
                    !stopped.has("page") && device.reads==reads && device.pushes==pushes,"revoked accessibility blocks next queued write");
        } finally { PhoneScreenConnection.revokeAll(); }
    }

    private static void navigationTiming(JSONArray steps) throws Exception {
        for (boolean lateRead:new boolean[]{true,false}) {
            long[] now={100};
            Navigator device=new Navigator();
            PhoneAccessibilityService.Session screen=new PhoneAccessibilityService.Session();
            JSONObject start=device.use(screen,"read_ui",new JSONObject());
            PhoneNavigation nav=new PhoneNavigation("navigate_ui",PhoneCodex.obj("steps",steps,"snapshot",start.getString("snapshot")),()->now[0]);
            nav.advance(screen,device);
            device.transitions=0;
            now[0]=5099;
            JSONObject reply=nav.advance(screen,(s,t,a)->{
                JSONObject page=device.use(s,t,a);
                if (lateRead) now[0]=5100;
                return page;
            });
            if (!lateRead) {
                check(reply==null,"in-time observation queues next step");
                now[0]=5100;
                reply=nav.advance(screen,device);
            }
            check("stopped".equals(reply.getString("status")) && device.pushes==1 &&
                    reply.getInt("verifiedSteps")==(lateRead?0:1),"deadline during read or before next dispatch stops further writes");
        }
        for (boolean success:new boolean[]{true,false}) {
            Navigator device=new Navigator();
            device.place="quick_settings";
            PhoneAccessibilityService.Session session=new PhoneAccessibilityService.Session();
            JSONObject page=device.use(session,"read_ui",new JSONObject());
            PhoneNavigation nav=new PhoneNavigation("navigate_ui",PhoneCodex.obj("steps",new JSONArray().put(steps.get(1)),
                    "snapshot",page.getString("snapshot")),()->100L);
            nav.advance(session,(s,t,a)->{
                device.use(s,t,a);
                s.deferred=new java.util.concurrent.CompletableFuture<>();
                return null;
            });
            check(nav.advance(session,device)==null && device.reads==1,"no read during a held touch");
            if (success) {
                session.deferred.complete(PhoneCodex.obj("status","submitted"));
                check(nav.advance(session,device).getString("status").equals("verified"),"held touch verified");
            } else {
                session.deferred.cancel(false);
                try { nav.advance(session,device); throw new AssertionError("cancelled gesture accepted"); }
                catch (IllegalStateException expected) { checks++; }
            }
            check(session.deferred==null && device.pushes==1,"held touch never replayed");
        }
        Fixture rebuilding=new Fixture(null,"rebuilding","View");
        rebuilding.children.add(null);
        PhoneAccessibilityService.Session screen=new PhoneAccessibilityService.Session();
        PhoneNavigation wait=new PhoneNavigation("wait_ui",PhoneCodex.obj("expect",PhoneCodex.obj("screen","phone"),"timeoutMs",500),()->100);
        check(wait.advance(screen,(s,t,a)->new PhoneSurface(rebuilding,false).describe())==null &&
                wait.delay>0,"incomplete accessibility tree discarded and only a read is rescheduled");
        check("verified".equals(wait.advance(screen,new Navigator()).getString("status")),"a complete safe tree can then verify");
        String old=screen.snapshot;
        long[] now={100};
        PhoneNavigation untilTimeout=new PhoneNavigation("wait_ui",PhoneCodex.obj("expect",PhoneCodex.obj("screen","phone"),"timeoutMs",500),()->now[0]);
        PhoneScreenConnection.Action incomplete=(s,t,a)->new PhoneSurface(rebuilding,false).describe();
        check(untilTimeout.advance(screen,incomplete)==null && screen.snapshot.isEmpty() && screen.lastPage==null,
                "incomplete first read invalidates the previous observation");
        now[0]+=500;
        JSONObject expired=untilTimeout.advance(screen,incomplete);
        check("stopped".equals(expired.getString("status")) && !expired.has("page") && !old.equals(screen.snapshot),
                "no old page or token is restored when an incomplete tree times out");
    }

    static void run(PhoneBackend backend, String room, String first, String second) throws Exception {
        surfaceChecks();
        navigation(backend,first,second);
        BlockingQueue<Runnable> ui = new LinkedBlockingQueue<>();
        int[] actions = {0};
        PhoneScreenConnection.Action fixture = (session,tool,args) -> {
            if ("screenshot".equals(tool)) {
                session.deferred=new java.util.concurrent.CompletableFuture<>();
                session.deferred.completeExceptionally(switch (args.getString("snapshot")) {
                    case "changed" -> PhoneSurface.changed();
                    case "rejected" -> new PhoneWindowCapture.Rejected();
                    default -> new IllegalStateException("private fixture");
                });
                return null;
            }
            return PhoneCodex.obj("actions", ++actions[0]);
        };
        boolean emptyDenied = false;
        try { PhoneScreenConnection.open(backend,first,false,false,false,false,ui::add,fixture); }
        catch (IllegalStateException expected) { emptyDenied = true; }
        check(emptyDenied,"no tool grant cannot create an empty connection");
        if (!PhoneAccessibilityService.available()) {
            boolean lostScreenDenied = false;
            try { PhoneScreenConnection.open(backend,first,false,true,false,false); }
            catch (IllegalStateException expected) { lostScreenDenied = true; }
            check(lostScreenDenied,"a screen-only grant cannot open after accessibility disconnects");
        }
        JSONObject a = PhoneScreenConnection.open(backend,first,false,true,true,false,ui::add,fixture);
        JSONObject b = PhoneScreenConnection.open(backend,second,true,true,false,false,ui::add,fixture);
        try (Peer wrong = new Peer(a,first,false); Peer owner = new Peer(a,first,true); Peer other = new Peer(b,second,true)) {
            owner.request(1,"list_files",new JSONObject());
            check(owner.read().getString("error").contains("未允許") && ui.isEmpty(),"screen-only grant refuses project files");
            owner.request(2);
            next(ui).run();
            check(owner.read().getJSONObject("data").getInt("actions")==1,"first screen acquisition");
            other.request(1,"list_files",new JSONObject());
            check(other.read().has("data") && ui.isEmpty(),"files work off the UI queue while another room owns the screen");
            other.request(2,"phone_status",new JSONObject());
            next(ui).run();
            JSONObject busy=other.read().getJSONObject("data");
            check(busy.getBoolean("screenBusy") && actions[0]==1,
                    "a second room can diagnose contention without taking the screen");
            other.request(3);
            next(ui).run();
            check(other.read().getString("error").contains("另一個手機對話") && actions[0]==1,"concurrent room cannot use screen");
            int ownerSeq=2;
            for (String[] sample:new String[][]{{"changed","[stale_target]"},{"rejected","[capture_rejected]"},{"unknown","未取得安全"}}) {
                owner.request(++ownerSeq,"screenshot",PhoneCodex.obj("snapshot",sample[0]));
                next(ui).run();
                JSONObject denied=owner.read();
                check(denied.getString("error").startsWith(sample[1]) && !denied.has("data") &&
                        !denied.toString().contains("private fixture"),"only known capture errors leave the phone");
            }
            owner.request(++ownerSeq,"tap",PhoneCodex.obj("snapshot","fixture","target","1"));
            Runnable waiting = next(ui);
            JSONObject stop = new JSONObject(backend.call(PhoneCodex.obj("method","stopRun","params",PhoneCodex.obj("roomId",room,"runId",first)).toString()));
            check(stop.getBoolean("ok") && owner.input.readLine()==null,"stop closes connection before any Termux confirmation");
            waiting.run();
            check(actions[0]==1,"already queued action denied after stop");
            other.request(4);
            next(ui).run();
            check(other.read().getJSONObject("data").getInt("actions")==2,"live second room can acquire freed screen");
            other.request(5,"read_ui",new JSONObject());
            Runnable beforeLoss = next(ui);
            PhoneScreenConnection.disableScreens();
            beforeLoss.run();
            check(other.read().getString("error").contains("未啟用") && actions[0]==2,"accessibility loss revokes queued screen action");
            other.request(6,"list_files",new JSONObject());
            check(other.read().has("data"),"accessibility loss preserves authenticated project files");
            other.request(7,"phone_status",new JSONObject());
            check(other.read().getJSONObject("data").getString("screenGrant").equals("revoked") && actions[0]==2,
                    "self-check after accessibility loss cannot re-enable access");
            other.request(7,"create_file",PhoneCodex.obj("name","replay.txt","text","denied"));
            check(other.input.readLine()==null && actions[0]==2,"replayed wire sequence denied");
            String state = backend.call("{\"method\":\"snapshot\"}");
            check(!state.contains(a.getString("nonce")) && !state.contains(b.getString("nonce")),"snapshot contains no capability");
        } finally {PhoneScreenConnection.revokeAll();}
        System.out.println("phone screen IPC: "+checks+" checks passed");
    }
}
