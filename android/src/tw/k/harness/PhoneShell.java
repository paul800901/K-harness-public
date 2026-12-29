package tw.k.harness;

import android.app.Activity;
import android.content.Intent;
import android.content.ActivityNotFoundException;
import android.net.Uri;
import android.os.Bundle;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.HashMap;
import java.util.Map;

/** The privileged bridge exists only in this packaged, network-isolated document. */
final class PhoneShell {
    static final String ORIGIN = "https://phone.k.invalid";
    private final Activity activity;
    private final PhoneBackend backend;
    private final WebView web;
    private final Runnable changed;
    private final PhoneDocuments documents;
    private boolean destroyed;
    private boolean paused = true;
    private volatile long visibilityGeneration;
    private PhoneDictation voice;
    private boolean microphoneRequested;

    PhoneShell(Activity activity, Bundle savedState, Runnable showComputer) {
        this.activity = activity;
        backend = PhoneBackend.get(activity.getApplicationContext());
        web = new WebView(activity);
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setSupportMultipleWindows(false);
        // Local assets only. A dictation retry resumes Web Audio after the native callback,
        // without opening the microphone again or retaining the original tap gesture.
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setTextZoom(100);
        web.setWebChromeClient(new WebChromeClient() {
            @Override public void onPermissionRequest(PermissionRequest request) {
                String[] resources=request.getResources();
                if (voice!=null && microphoneRequested && isActivePhonePage()
                        && ORIGIN.equals(request.getOrigin().toString().replaceFirst("/$",""))
                        && resources.length==1 && PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(resources[0])
                        && activity.checkSelfPermission(android.Manifest.permission.RECORD_AUDIO)==android.content.pm.PackageManager.PERMISSION_GRANTED) {
                    microphoneRequested=false;
                    request.grant(resources);
                } else request.deny();
            }
        });
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                // This WebView never navigates to remote content or other local documents.
                return true;
            }

            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return resource(request.getUrl(), request.getMethod());
            }
        });
        changed = () -> activity.runOnUiThread(() -> {
            if (!destroyed && !paused) web.evaluateJavascript("window.dispatchEvent(new Event('k-phone-changed'))", null);
        });
        documents = new PhoneDocuments(activity, backend, changed, this::isActivePhonePage, savedState);
        web.addJavascriptInterface(new Object() {
            @JavascriptInterface
            public String call(String request) { return backend.call(request); }

            @JavascriptInterface
            public void beginVoice(String token,boolean gpt,boolean retry) {
                if (token==null || !token.matches("[a-f0-9-]{36}")) return;
                fromPhoneButton(()->{
                    endRecording();
                    if (!retry && activity.checkSelfPermission(android.Manifest.permission.RECORD_AUDIO)
                            !=android.content.pm.PackageManager.PERMISSION_GRANTED) {
                        PhoneDictation.event(web,token,"error","請允許 K 使用麥克風後再點聽寫。");
                        activity.requestPermissions(new String[]{android.Manifest.permission.RECORD_AUDIO},4);
                        return;
                    }
                    voice=new PhoneDictation(activity,web,token,gpt);
                    microphoneRequested=!retry;
                    voice.prepare();
                });
            }

            @JavascriptInterface
            public void recognize(String token,String data) {
                activity.runOnUiThread(()->{
                    if (voice==null || !voice.matches(token)) return;
                    if (isActivePhonePage()) voice.process(data);
                    else {
                        voice.deliver("error","請回到手機 K 再試。");
                        endRecording();
                    }
                });
            }

            @JavascriptInterface
            public void endVoice(String token) {
                activity.runOnUiThread(()->{
                    if (voice!=null && voice.matches(token)) endRecording();
                });
            }

            @JavascriptInterface
            public void openComputer() {
                fromPhoneButton(showComputer);
            }

            @JavascriptInterface
            public void importProjectFile(String projectId) {
                fromPhoneButton(() -> documents.start(projectId, null));
            }

            @JavascriptInterface
            public void exportProjectFile(String projectId, String name) {
                fromPhoneButton(() -> documents.start(projectId, name == null ? "" : name));
            }

            @JavascriptInterface
            public void openAccessibility() {
                activity.runOnUiThread(() -> {
                    if (destroyed || paused) return;
                    try { activity.startActivity(new Intent(android.provider.Settings.ACTION_ACCESSIBILITY_SETTINGS)); }
                    catch (ActivityNotFoundException ignored) {
                        android.widget.Toast.makeText(activity,"請在 Android 無障礙設定開啟 K 手機畫面工具。",android.widget.Toast.LENGTH_LONG).show();
                    }
                });
            }

            @JavascriptInterface
            public void openPermissions() {
                activity.runOnUiThread(() -> {
                    if (destroyed || paused) return;
                    try { activity.startActivity(new Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                            Uri.fromParts("package",activity.getPackageName(),null))); }
                    catch (ActivityNotFoundException ignored) {
                        android.widget.Toast.makeText(activity,"請在 Android 設定開啟 App 權限。",android.widget.Toast.LENGTH_LONG).show();
                    }
                });
            }
        }, "KPhone");
        backend.setListener(changed);
        web.loadUrl(ORIGIN + "/index.html");
        web.onPause();
    }

    private WebResourceResponse resource(Uri uri, String method) {
        String name = uri.getPath();
        String type = null;
        if ("https".equals(uri.getScheme()) && "phone.k.invalid".equals(uri.getHost())
                && uri.getPort() == -1 && uri.getUserInfo() == null && "GET".equals(method)) {
            if ("/index.html".equals(name)) type = "text/html";
            else if ("/phone.js".equals(name)) type = "application/javascript";
            else if ("/phone.css".equals(name)) type = "text/css";
        }
        InputStream stream = null;
        if (type != null) {
            try { stream = activity.getAssets().open("phone" + name); }
            catch (IOException ignored) { }
        }
        boolean found = stream != null;
        if (!found) stream = new ByteArrayInputStream(new byte[0]);
        Map<String, String> headers = new HashMap<>();
        headers.put("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'");
        headers.put("X-Content-Type-Options", "nosniff");
        headers.put("Cache-Control", "no-store");
        return new WebResourceResponse(found ? type : "text/plain", "UTF-8", found ? 200 : 404,
                found ? "OK" : "Not Found", headers, stream);
    }

    WebView view() { return web; }

    private boolean isActivePhonePage() {
        return !destroyed && !paused && !activity.isFinishing() && web.isShown() && activity.hasWindowFocus()
                && (ORIGIN + "/index.html").equals(web.getUrl());
    }

    private void fromPhoneButton(Runnable action) {
        long generation = visibilityGeneration;
        activity.runOnUiThread(() -> {
            if (generation != visibilityGeneration || !isActivePhonePage()) return;
            web.evaluateJavascript("Boolean(navigator.userActivation && navigator.userActivation.isActive)", value -> {
                if (generation == visibilityGeneration && isActivePhonePage() && "true".equals(value)) action.run();
            });
        });
    }

    void saveDocumentState(Bundle state) { documents.save(state); }

    boolean documentResult(int code, int result, Intent data) {
        return documents.result(code, result, data);
    }

    void resume() {
        visibilityGeneration++;
        paused = false;
        web.onResume();
        documents.resumed();
        changed.run();
    }

    void pause() {
        paused = true;
        visibilityGeneration++;
        endRecording();
        web.evaluateJavascript("window.dispatchEvent(new Event('k-phone-pause'))",null);
        web.onPause();
    }

    private void endRecording() {
        microphoneRequested=false;
        if (voice!=null) voice.close();
        voice=null;
    }

    void back(Runnable leave) {
        web.evaluateJavascript("Boolean(window.KPhoneUI && window.KPhoneUI.back())", value -> {
            if (!destroyed && !"true".equals(value)) leave.run();
        });
    }

    void destroy() {
        destroyed = true;
        endRecording();
        documents.destroy();
        backend.removeListener(changed);
        web.removeJavascriptInterface("KPhone");
        web.destroy();
    }
}
