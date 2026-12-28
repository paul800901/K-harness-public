package tw.k.harness;

import android.content.res.AssetManager;
import android.net.Uri;
import android.webkit.WebMessage;
import android.webkit.WebMessagePort;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.Collections;

/** Layout for the remote K home document. The native return bar is the default. */
final class RemoteLayout {
    private static final String HOME = Shell.ORIGIN + "/";
    private static final String CSS_URL = HOME + "__k_android/remote-layout-v1.css";
    static final String BACK_URL = HOME + "__k_android/back-to-phone";

    private final WebView web;
    private final AssetManager assets;
    private final Runnable updateBar;
    private final String script;
    private long document;
    private boolean attempted;
    private boolean compact;
    private WebMessagePort port;

    RemoteLayout(WebView web, Runnable updateBar) {
        this.web = web;
        assets = web.getContext().getAssets();
        this.updateBar = updateBar;
        String source = null;
        try (InputStream input = assets.open("remote/layout.js")) {
            ByteArrayOutputStream bytes = new ByteArrayOutputStream();
            byte[] buffer = new byte[4096];
            int count;
            while ((count = input.read(buffer)) != -1) bytes.write(buffer, 0, count);
            // Check again in the document that actually executes the asynchronously queued script.
            source = "if (location.origin === " + JSONObject.quote(Shell.ORIGIN)
                    + " && location.pathname === '/' && document.readyState === 'complete') {\n"
                    + bytes.toString(StandardCharsets.UTF_8.name()) + "\n}";
        } catch (IOException ignored) {
            // The packaged script is optional for navigating with the native return bar.
        }
        script = source;
    }

    private static boolean isHome(String url) {
        return HOME.equals(url) || (url != null && (url.startsWith(HOME + "?") || url.startsWith(HOME + "#")));
    }

    WebResourceResponse stylesheet(WebResourceRequest request) {
        if (request.isForMainFrame() || !"GET".equals(request.getMethod())
                || !CSS_URL.equals(request.getUrl().toString())) return null;
        try {
            return new WebResourceResponse("text/css", "UTF-8", 200, "OK",
                    Collections.singletonMap("Cache-Control", "no-store"),
                    assets.open("remote/layout.css"));
        } catch (IOException missing) {
            return new WebResourceResponse("text/css", "UTF-8", 404, "Not Found", null, null);
        }
    }

    void reset(boolean error) {
        document++;
        attempted = error;
        if (port != null) {
            port.close();
            port = null;
        }
        compact = false;
        updateBar.run();
    }

    void historyChanged(String url) {
        if (attempted && !isHome(url)) reset(true);
    }

    void finished(String url) {
        if (attempted || script == null || !isHome(url) || !isHome(web.getUrl())) return;
        attempted = true;
        long pending = document;
        web.evaluateJavascript(script, result -> {
            if (!"true".equals(result) || document != pending || !isHome(web.getUrl())) return;
            WebMessagePort[] channel = web.createWebMessageChannel();
            port = channel[0];
            port.setWebMessageCallback(new WebMessagePort.WebMessageCallback() {
                @Override public void onMessage(WebMessagePort sender, WebMessage message) {
                    if (document != pending || !isHome(web.getUrl())) return;
                    String value = message.getData();
                    if (!"regular".equals(value) && !"compact".equals(value)) return;
                    compact = "compact".equals(value);
                    updateBar.run();
                }
            });
            web.postWebMessage(new WebMessage("k-remote-layout-v1", new WebMessagePort[] {channel[1]}),
                    Uri.parse(Shell.ORIGIN));
        });
    }

    boolean activeHome() {
        return port != null && isHome(web.getUrl());
    }

    boolean isCompact() {
        return compact && activeHome();
    }
}
