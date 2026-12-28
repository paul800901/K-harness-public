package tw.k.harness;

import android.app.Activity;
import android.app.PendingIntent;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.Locale;

/** The only Termux entry. The request and reply identity are fixed before handing the token to Termux. */
class PhoneTermux {
    static final String PERMISSION = "com.termux.permission.RUN_COMMAND";
    static final String RESULT_ACTION = "tw.k.harness.PHONE_TERMUX_RESULT";
    private static final ComponentName SERVICE = new ComponentName("com.termux","com.termux.app.RunCommandService");
    private final Context context;
    private String driver;

    PhoneTermux(Context context) { this.context = context; }

    String unavailable() {
        try {
            ServiceInfo service = context.getPackageManager().getServiceInfo(SERVICE, 0);
            if (!service.enabled || !service.applicationInfo.enabled || !service.exported || !PERMISSION.equals(service.permission))
                return "Termux 的 RUN_COMMAND 服務尚未啟用。";
        } catch (PackageManager.NameNotFoundException e) {
            return "找不到 Termux 的 RUN_COMMAND 服務。";
        }
        if (context.checkSelfPermission(PERMISSION) != PackageManager.PERMISSION_GRANTED)
            return "請在 Android 設定允許這個 App 在 Termux 執行指令。";
        return null;
    }

    private String source(String path) {
            try (BufferedReader in = new BufferedReader(new InputStreamReader(
                    context.getAssets().open(path), StandardCharsets.UTF_8))) {
                StringBuilder body = new StringBuilder();
                String line;
                while ((line = in.readLine()) != null) body.append(line).append('\n');
                return body.toString();
            } catch (IOException e) { throw new IllegalStateException("無法讀取 App 內的手機核心驅動。"); }
    }

    private String driver() {
        if (driver == null) driver = source("termux/phone-screen.cjs") + source("termux/phone-core.cjs");
        return driver;
    }

    void dispatch(JSONObject payload) throws Exception {
        String unavailable = unavailable();
        if (unavailable != null) throw new IllegalStateException(unavailable);
        String input = payload.toString(), source = driver();
        if (input.length() + source.length() > 180000) throw new IllegalArgumentException("訊息超出 Termux 傳送大小限制。");
        Uri identity = new Uri.Builder().scheme("k-phone-result").authority(context.getPackageName())
                .appendPath(payload.getString("op")).appendPath(payload.getString("provider")).appendPath(payload.getString("id")).build();
        Intent address = new Intent(context, TermuxResultReceiver.class).setAction(RESULT_ACTION).setData(identity);
        int flags = PendingIntent.FLAG_ONE_SHOT;
        if (Build.VERSION.SDK_INT >= 31) flags |= PendingIntent.FLAG_MUTABLE;
        PendingIntent reply = PendingIntent.getBroadcast(context, 0, address, flags);
        Intent command = new Intent("com.termux.RUN_COMMAND").setComponent(SERVICE)
                .putExtra("com.termux.RUN_COMMAND_PATH", "/data/data/com.termux/files/usr/bin/node")
                .putExtra("com.termux.RUN_COMMAND_ARGUMENTS", new String[]{"-e",source,"--","k-phone-core"})
                .putExtra("com.termux.RUN_COMMAND_STDIN", input)
                .putExtra("com.termux.RUN_COMMAND_WORKDIR", "/data/data/com.termux/files/home")
                .putExtra("com.termux.RUN_COMMAND_BACKGROUND", true)
                .putExtra("com.termux.RUN_COMMAND_BACKGROUND_CUSTOM_LOG_LEVEL", "0")
                .putExtra("com.termux.RUN_COMMAND_PENDING_INTENT", reply);
        try {
            if (context.startForegroundService(command) == null) throw new IllegalStateException("找不到可啟動的 Termux 服務。");
        } catch (SecurityException | IllegalStateException denied) {
            reply.cancel();
            throw new IllegalStateException("Android 未允許啟動 Termux，請回到手機頁確認 RUN_COMMAND 權限。");
        }
    }

    static JSONObject receipt(String op,String provider,String id,Bundle bundle) throws Exception {
        if (bundle == null || !bundle.containsKey("err")) throw new IllegalArgumentException("沒有收到完整的 Termux 結果。");
        int err = bundle.getInt("err", Integer.MIN_VALUE);
        if (err != Activity.RESULT_OK) {
            String message = String.valueOf(bundle.getString("errmsg","")).toLowerCase(Locale.ROOT);
            // v0.118.3 rejects this setting and nonexistent paths before passing a command to TermuxService.
            if (message.contains("allow-external-apps"))
                return PhoneCodex.obj("status","failed","error","Termux 尚未允許外部 App。請啟用 allow-external-apps 並重新載入設定。");
            if (message.contains("executable") && (message.contains("not exist") || message.contains("no such file")))
                return PhoneCodex.obj("status","failed","error","Termux 找不到可執行的 Node。");
            throw new IllegalArgumentException("Termux 回報內部錯誤 " + err + "，原工作結果未確認。");
        }
        String stdout = bundle.getString("stdout", ""), stderr = bundle.getString("stderr", "");
        if (!String.valueOf(stdout.length()).equals(bundle.getString("stdout_original_length"))
                || !String.valueOf(stderr.length()).equals(bundle.getString("stderr_original_length")))
            throw new IllegalArgumentException("Termux 回傳已截短或缺少長度，無法確認完整結果。");
        if (!bundle.containsKey("exitCode") || bundle.getInt("exitCode", Integer.MIN_VALUE) != 0)
            throw new IllegalArgumentException("Termux 驅動沒有正常退出，原工作結果未確認。");
        JSONObject data = new JSONObject(stdout);
        if (!op.equals(data.optString("op")) || !provider.equals(data.optString("provider")) || !id.equals(data.optString("id")))
            throw new IllegalArgumentException("Termux 回傳與原請求不符。");
        return data;
    }
}
