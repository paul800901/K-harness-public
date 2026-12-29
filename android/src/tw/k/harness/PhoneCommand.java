package tw.k.harness;

import android.app.AlertDialog;
import android.app.KeyguardManager;
import android.view.WindowManager;
import org.json.JSONArray;
import org.json.JSONObject;
import java.util.concurrent.CompletableFuture;

/** Advanced commands require a foreground decision for each invocation. */
final class PhoneCommand {
    static MainActivity foreground;
    private static AlertDialog showing;
    static void leave(MainActivity activity) {
        if (foreground!=activity) return;
        foreground=null;
        if (showing!=null) showing.cancel();
    }

    static boolean diagnostic(JSONArray argv) {
        if (argv.length()==1) return argv.optString(0).matches("id|pwd|uptime|date|uname|df|whoami");
        if (argv.length()!=2) return false;
        String arg=argv.optString(1);
        switch (argv.optString(0)) {
            case "wm": return arg.equals("size") || arg.equals("density");
            case "uname": return arg.matches("-[armso]");
            case "getprop": return arg.matches("ro\\.(product\\.(model|manufacturer|cpu\\.abi)|build\\.version\\.(sdk|release|oneui))");
            default: return false;
        }
    }

    static CompletableFuture<JSONObject> request(JSONObject args,String room) throws Exception {
        if (room==null) throw new IllegalStateException("無法確認原對話，指令未執行。");
        JSONArray argv=args.optJSONArray("argv");
        if (argv==null || args.length()!=1 || argv.length()<1 || argv.length()>32 || !argv.optString(0).matches("[a-zA-Z0-9_][a-zA-Z0-9_.+-]{0,63}")
                || argv.toString().length()>2048) throw new IllegalArgumentException("指令參數無效。");
        StringBuilder display=new StringBuilder();
        for (int i=0;i<argv.length();i++) {
            if (!(argv.opt(i) instanceof String) || java.util.regex.Pattern.compile("[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}]").matcher(argv.getString(i)).find())
                throw new IllegalArgumentException("指令不可包含隱藏控制字元。");
            String value=argv.getString(i);
            if (value.toLowerCase(java.util.Locale.ROOT).matches(".*\\.(codex|gemini|k-harness-phone|ssh|gnupg|agents).*"))
                throw new IllegalArgumentException("指令不可指向登入或 K 私有資料。");
            display.append(i==0?"程式":"參數 "+i).append("「").append(value).append("」\n");
        }
        JSONObject grant=PhoneCodex.obj("approved",argv);
        if (diagnostic(argv)) return CompletableFuture.completedFuture(grant.put("system",true));
        MainActivity activity=foreground;
        if (showing!=null || activity==null || !activity.hasWindowFocus() || activity.isFinishing() ||
                activity.getSystemService(KeyguardManager.class).isKeyguardLocked())
            throw new IllegalStateException("這項指令需要本人在 K 手機前景核對，未執行。");
        CompletableFuture<JSONObject> result=new CompletableFuture<>();
        AlertDialog dialog=new AlertDialog.Builder(activity).setTitle("允許執行這一次 Termux 指令？")
                .setMessage("這項操作可能讀寫 Termux 可存取的檔案或連網。輸出會交給本次模型。請勿核准不熟悉、涉及銀行或登入資料的指令。\n\n"
                        +"對話「"+room.replaceAll("[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}]"," ")+"」\n"+display)
                .setNegativeButton("拒絕",null).setPositiveButton("執行一次",(d,w)->{
                    if (foreground==activity && !activity.isFinishing() && !activity.getSystemService(KeyguardManager.class).isKeyguardLocked())
                        result.complete(grant);
                }).create();
        dialog.getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        dialog.setOnDismissListener(d->{
            if (showing==dialog) showing=null;
            result.completeExceptionally(new IllegalStateException("本人未核准這項指令，未執行。"));
        });
        dialog.show();
        showing=dialog;
        dialog.getButton(AlertDialog.BUTTON_POSITIVE).setFilterTouchesWhenObscured(true);
        result.whenComplete((v,e)->activity.runOnUiThread(dialog::dismiss));
        return result;
    }
}
