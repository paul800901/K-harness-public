package tw.k.harness;

import android.accessibilityservice.AccessibilityService;
import android.graphics.Bitmap;
import android.hardware.HardwareBuffer;
import android.util.Base64;
import org.json.JSONObject;
import java.io.ByteArrayOutputStream;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.function.BooleanSupplier;

/** API 34+. Never fall back to a display capture (keyboard, notifications, other apps). */
final class PhoneWindowCapture {
    static final class Rejected extends IllegalStateException {
        Rejected() { super("[capture_rejected] Android 未提供視窗截圖，請勿繞過安全保護。"); }
    }

    static CompletableFuture<JSONObject> start(AccessibilityService service,PhoneSurface page,BooleanSupplier unchanged) {
        CompletableFuture<JSONObject> result=new CompletableFuture<>();
        service.takeScreenshotOfWindow(page.window,service.getMainExecutor(),new AccessibilityService.TakeScreenshotCallback() {
            @Override public void onFailure(int error) {
                result.completeExceptionally(new Rejected());
            }
            @Override public void onSuccess(AccessibilityService.ScreenshotResult shot) {
                try (HardwareBuffer buffer=shot.getHardwareBuffer()) {
                    if (result.isDone()) return;
                    if (!unchanged.getAsBoolean()) {
                        result.completeExceptionally(PhoneSurface.changed());
                        return;
                    }
                    Bitmap hardware=Bitmap.wrapHardwareBuffer(buffer,shot.getColorSpace());
                    if (hardware==null) throw PhoneSurface.blocked();
                    CompletableFuture.supplyAsync(()->encode(hardware,page.area.flattenToString())).whenCompleteAsync((data,error)->{
                        if (result.isDone()) return;
                        try {
                            if (error!=null) result.completeExceptionally(PhoneSurface.blocked());
                            else if (!unchanged.getAsBoolean()) result.completeExceptionally(PhoneSurface.changed());
                            else result.complete(data);
                        } catch (Exception denied) { result.completeExceptionally(PhoneSurface.blocked()); }
                    },service.getMainExecutor());
                } catch (Exception denied) { result.completeExceptionally(PhoneSurface.blocked()); }
            }
        });
        return result.orTimeout(10,TimeUnit.SECONDS);
    }

    private static JSONObject encode(Bitmap hardware,String bounds) {
        Bitmap pixels=null;
        try {
            pixels=hardware.copy(Bitmap.Config.ARGB_8888,false);
            for (int limit:new int[]{1600,1200,900,640}) {
                float scale=Math.min(1f,(float)limit/Math.max(pixels.getWidth(),pixels.getHeight()));
                int w=Math.max(1,Math.round(pixels.getWidth()*scale)), h=Math.max(1,Math.round(pixels.getHeight()*scale));
                Bitmap small=Bitmap.createScaledBitmap(pixels,w,h,true);
                ByteArrayOutputStream bytes=new ByteArrayOutputStream();
                try {
                    if (small.compress(Bitmap.CompressFormat.JPEG,82,bytes) && bytes.size()<=165000)
                        return PhoneCodex.obj("jpeg",Base64.encodeToString(bytes.toByteArray(),Base64.NO_WRAP),
                                "width",w,"height",h,"windowBounds",bounds,"detail","視窗截圖可能縮小，操作前請重新讀取畫面座標。");
                } finally { if (small!=pixels) small.recycle(); }
            }
        } catch (Exception ignored) {
            // Never forward exception details or partial pixels.
        } finally {
            if (pixels!=null) pixels.recycle();
            hardware.recycle();
        }
        throw PhoneSurface.blocked();
    }
}
