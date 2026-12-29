package tw.k.harness;

import android.content.res.ColorStateList;
import android.graphics.PixelFormat;
import android.graphics.Rect;
import android.graphics.drawable.GradientDrawable;
import android.os.Handler;
import android.os.SystemClock;
import android.view.Gravity;
import android.view.View;
import android.view.WindowManager;
import android.view.accessibility.AccessibilityWindowInfo;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import org.json.JSONObject;

/** One non-focusing strip for the current screen owner. Only fixed labels reach this window. */
final class PhoneProgress {
    private static volatile PhoneProgress current;
    private final String id;
    private final PhoneAccessibilityService service;
    private final Handler main;
    private final WindowManager windows;
    private final WindowManager.LayoutParams layout;
    private final LinearLayout bar;
    private final TextView title, detail, stop;
    private final ProgressBar spinner;
    private final Runnable tick=this::render, hide=this::dismiss;
    private long since;
    private String action, receipt;
    private boolean warning, command, closing;

    // Called only for an authenticated screen request on the main thread.
    static void begin(String id,PhoneBackend backend,String tool) {
        PhoneAccessibilityService service=PhoneAccessibilityService.forProgress();
        if (service==null) return;
        try {
            if (current!=null && !current.id.equals(id)) current.dismiss();
            if (current==null) current=new PhoneProgress(service,id,backend);
            current.start(tool);
        } catch (RuntimeException unavailable) { if (current!=null) current.dismiss(); }
    }

    private static void update(String id,java.util.function.Consumer<PhoneProgress> change) {
        PhoneProgress p=current;
        if (p!=null && p.id.equals(id)) p.main.post(()->{
            if (current==p) change.accept(p);
        });
    }

    static void otherTool(String id,String tool) {
        update(id,p->p.start(tool));
    }
    static void step(String id,int number,int total) {
        PhoneProgress p=current;
        if (p==null || !p.id.equals(id) || p.closing) return;
        p.action="導覽第 "+number+"／"+total+" 步";
        p.since=SystemClock.elapsedRealtime();
        p.render();
    }
    static void reply(String id,JSONObject result) {
        JSONObject data=result.optJSONObject("data");
        String status=data==null?"":data.optString("status");
        boolean failed=data==null || "stopped".equals(status);
        String message;
        boolean approved=!failed && data.has("approved");
        if (failed) message="未完成或未確認";
        else if ("verified".equals(status)) message="已核對畫面";
        else if (approved) message="指令已核准";
        else if (data.has("jpeg")) message="已擷取視窗";
        else message=switch (data.optString("screen")) {
            case "launching" -> "畫面切換中";
            case "phone" -> "已讀取 K 畫面";
            case "quick_settings" -> "已讀取快捷面板";
            case "app" -> "已讀取 App 畫面";
            default -> "已取得結果";
        };
        update(id,p->{
            if (p.closing) return;
            p.receipt="submitted".equals(status)?p.action+"已送出":message;
            p.command=approved;
            p.warning=failed;
            p.since=SystemClock.elapsedRealtime();
            p.render();
        });
    }
    static void end(String id,String status) {
        update(id,p->p.finish(status));
    }
    static void disconnect() {
        PhoneProgress p=current;
        if (p!=null) p.main.post(p::dismiss);
    }

    private PhoneProgress(PhoneAccessibilityService service,String id,PhoneBackend backend) {
        this.id=id;
        this.service=service;
        main=new Handler(service.getMainLooper());
        windows=service.getSystemService(WindowManager.class);
        layout=new WindowManager.LayoutParams(dp(310),-2,WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE | WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
                PixelFormat.TRANSLUCENT);
        layout.gravity=Gravity.TOP|Gravity.CENTER_HORIZONTAL;
        if (android.os.Build.VERSION.SDK_INT>=30) layout.setFitInsetsTypes(0);
        inset(true);
        layout.setTitle("K 手機操作");
        bar=new LinearLayout(service);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setBackground(round(0xff282721,28));
        bar.setPadding(dp(16),dp(5),dp(6),dp(5));
        bar.setElevation(dp(6));
        spinner=new ProgressBar(service,null,android.R.attr.progressBarStyleSmall);
        spinner.setIndeterminateTintList(ColorStateList.valueOf(0xffa1e2bf));
        bar.addView(spinner,dp(20),dp(20));
        LinearLayout lines=new LinearLayout(service);
        lines.setOrientation(LinearLayout.VERTICAL);
        lines.setPadding(dp(11),0,dp(4),0);
        title=label(16,0xfffffaf2);
        title.setTypeface(android.graphics.Typeface.DEFAULT_BOLD);
        detail=label(13,0xffbde2ce);
        lines.addView(title);
        lines.addView(detail);
        bar.addView(lines,new LinearLayout.LayoutParams(0,-2,1));
        bar.setOnClickListener(v->move());
        stop=label(16,0xff822d23);
        stop.setGravity(Gravity.CENTER);
        stop.setText("停止");
        stop.setContentDescription("停止這次手機工作");
        stop.setBackground(round(0xffffe1d9,24));
        stop.setMinHeight(dp(48));
        stop.setOnClickListener(v->{
            if (current!=this || closing || !service.readyForProgress()) return;
            stop.setEnabled(false);
            backend.stopScreenRun(id);
        });
        bar.addView(stop,dp(64),-2);
        windows.addView(bar,layout);
    }

    private int dp(int n) { return Math.round(n*service.getResources().getDisplayMetrics().density); }
    private GradientDrawable round(int color,int r) {
        GradientDrawable bg=new GradientDrawable();
        bg.setColor(color);
        bg.setCornerRadius(dp(r));
        return bg;
    }
    private TextView label(int size,int color) {
        TextView text=new TextView(service);
        text.setTextSize(size);
        text.setTextColor(color);
        text.setIncludeFontPadding(false);
        return text;
    }

    private void start(String tool) {
        if (closing) return;
        action=switch (tool) {
            case "read_ui" -> "讀取畫面";
            case "find_apps" -> "尋找 App";
            case "open_app" -> "開啟 App";
            case "open_settings" -> "開啟設定";
            case "quick_settings" -> "展開快捷面板";
            case "return_to_k" -> "返回 K";
            case "screenshot" -> "擷取視窗";
            case "wait_ui" -> "核對畫面";
            case "navigate_ui" -> "操作並核對畫面";
            case "gesture" -> "執行手勢";
            case "long_press" -> "長按";
            case "tap" -> "點按";
            case "scroll" -> "捲動畫面";
            case "set_text" -> "輸入文字";
            case "back" -> "返回上一頁";
            case "run_command" -> "確認指令權限";
            case "list_files","read_file","create_file" -> "處理專案檔案";
            default -> "檢查操作要求";
        };
        receipt=null;
        command=false;
        warning=false;
        since=SystemClock.elapsedRealtime();
        render();
    }

    private void render() {
        main.removeCallbacks(tick);
        boolean visible=service.readyForProgress();
        bar.setVisibility(visible?View.VISIBLE:View.INVISIBLE);
        main.postDelayed(tick,1000);
        if (!visible || closing) return;
        long seconds=(SystemClock.elapsedRealtime()-since)/1000;
        boolean stale=seconds>=15;
        String waiting=receipt==null?"處理中":command?"等指令或 AI":"等 AI 回覆";
        title.setText("K  ·  "+(stale?waiting:receipt==null?action:receipt));
        detail.setText((stale?"沒有新進度":waiting)+"  ·  "+seconds+" 秒");
        detail.setTextColor(warning||stale?0xffffca86:0xffbde2ce);
        spinner.setVisibility(stale?View.GONE:View.VISIBLE);
    }

    private void finish(String state) {
        main.removeCallbacks(tick);
        main.removeCallbacks(hide);
        closing=true;
        stop.setVisibility(View.GONE);
        spinner.setVisibility(View.GONE);
        String message=switch (state) {
            case "completed" -> "AI 已回覆";
            case "stopped" -> "工作已停止";
            case "stopping" -> "已要求停止";
            case "failed" -> "工作未完成";
            case "disconnected" -> "等候工作結果";
            case "interrupted" -> "操作途中連線中斷";
            case "localExit" -> "手機程序已結束";
            default -> "結果待確認";
        };
        title.setText("K  ·  "+message);
        boolean pending="stopping".equals(state)||"disconnected".equals(state)||"interrupted".equals(state);
        detail.setText(switch (state) {
            case "disconnected" -> "畫面操作已結束，等候回報";
            case "interrupted","localExit" -> "先前操作結果待確認";
            case "stopping" -> "等待工作結果";
            default -> "回 K 查看詳情";
        });
        render();
        main.postDelayed(hide,pending?20000:3000);
    }

    private void dismiss() {
        main.removeCallbacksAndMessages(null);
        if (current==this) current=null;
        try { windows.removeViewImmediate(bar); } catch (RuntimeException ignored) {}
    }

    // Never disregard another app's overlay or a notification.
    static boolean owns(AccessibilityWindowInfo window) {
        PhoneProgress p=current;
        if (p==null || window.getType()!=AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY) return false;
        int id=p.bar.createAccessibilityNodeInfo().getWindowId();
        return id>=0 && id==window.getId();
    }
    private void inset(boolean top) {
        if (android.os.Build.VERSION.SDK_INT<30) { layout.y=dp(top?40:56); return; }
        android.graphics.Insets safe=windows.getCurrentWindowMetrics().getWindowInsets().getInsetsIgnoringVisibility(
                android.view.WindowInsets.Type.systemBars() | android.view.WindowInsets.Type.displayCutout());
        layout.y=dp(8)+(top?safe.top:safe.bottom);
    }
    private void move() {
        if (current!=this) return;
        boolean top=(layout.gravity&Gravity.VERTICAL_GRAVITY_MASK)!=Gravity.TOP;
        layout.gravity=Gravity.CENTER_HORIZONTAL|(top?Gravity.TOP:Gravity.BOTTOM);
        try {
            inset(top);
            // Remove the old input target synchronously before a gesture starts.
            windows.removeViewImmediate(bar);
            windows.addView(bar,layout);
        } catch (RuntimeException gone) { dismiss(); }
    }
    static void avoid(Rect target) {
        PhoneProgress p=current;
        if (p==null) return;
        if (p.bar.getWidth()==0 || p.bar.getHeight()==0) throw PhoneSurface.changed();
        int[] pos=new int[2];
        p.bar.getLocationOnScreen(pos);
        if (target.intersects(pos[0],pos[1],pos[0]+p.bar.getWidth(),pos[1]+p.bar.getHeight())) p.move();
    }
}
