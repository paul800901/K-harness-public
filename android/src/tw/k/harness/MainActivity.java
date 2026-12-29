package tw.k.harness;

import android.Manifest;
import android.app.Activity;
import android.app.DownloadManager;
import android.app.NotificationManager;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.Rect;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.PowerManager;
import android.provider.MediaStore;
import android.provider.Settings;
import android.view.ActionMode;
import android.view.Menu;
import android.view.MenuItem;
import android.view.View;
import android.view.inputmethod.InputMethodManager;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;
import android.widget.FrameLayout;
import android.widget.LinearLayout;

import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.atomic.AtomicReference;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Shows the PC's K page (the same page as the browser version) and switches the notification on. */
public class MainActivity extends Activity {
    private static final int REQUEST_FILE = 1;
    private static final int REQUEST_NOTIFICATIONS = 2;
    private static final int REQUEST_MICROPHONE = 3;

    private WebView web;
    private PhoneShell phone;
    private PhonePage phonePage;
    private PhoneModeSwitch modeSwitch;
    private RemoteLayout remoteLayout;
    private long backGeneration;
    private boolean computer;
    private boolean remoteLoaded;
    private boolean resumed;
    private boolean selectionInitialized;
    private ActionMode remoteSelection;
    private ValueCallback<Uri[]> fileCallback;
    /** Where the camera app writes the current 相機／錄影 capture (CameraFiles). */
    private Uri cameraTarget;
    private PermissionRequest pendingMicrophone;
    /** The room a notification asked for, until the K page takes it (it may still be loading or logging in). */
    private final AtomicReference<String> pendingThread = new AtomicReference<>();

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        web = new WebView(this) {
            @Override
            public ActionMode startActionMode(ActionMode.Callback callback, int type) {
                return super.startActionMode(
                        type == ActionMode.TYPE_FLOATING ? new QuoteMenu(callback) : callback, type);
            }
        };
        CookieManager.getInstance().setAcceptCookie(true);

        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setTextZoom(100); // the same text size as the K page in Chrome

        remoteLayout = new RemoteLayout(web, this::updateModeSwitch);
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                if (RemoteLayout.BACK_URL.equals(request.getUrl().toString())) {
                    if (request.isForMainFrame() && request.hasGesture() && !request.isRedirect()
                            && "GET".equals(request.getMethod()) && resumed && computer && view.isShown()
                            && remoteLayout.activeHome()) selectComputer(false);
                    return true;
                }
                if (Shell.isK(request.getUrl())) return false;
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, request.getUrl()));
                } catch (ActivityNotFoundException ignored) {
                }
                return true;
            }

            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return remoteLayout.stylesheet(request);
            }

            @Override
            public void onPageStarted(WebView view, String url, Bitmap favicon) {
                backGeneration++;
                remoteLayout.reset(false);
            }

            @Override
            public void doUpdateVisitedHistory(WebView view, String url, boolean isReload) {
                backGeneration++;
                remoteLayout.historyChanged(url);
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                CookieManager.getInstance().flush(); // the notification connection reads the same login
                KService.wakeIfRunning(); // e.g. just logged in; never switches it back on after 結束
                remoteLayout.finished(url);
            }

            @Override
            public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse response) {
                if (request.isForMainFrame()) {
                    backGeneration++;
                    remoteLayout.reset(true);
                }
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) {
                    backGeneration++;
                    remoteLayout.reset(true);
                    showOffline();
                }
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = callback;
                cameraTarget = null;
                boolean multiple = params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE;
                String accept = String.join(",", params.getAcceptTypes());
                Intent intent;
                // The K page's 相機／錄影 entries ask for capture: open the camera app straight away.
                if (params.isCaptureEnabled() && (accept.equals("image/*") || accept.equals("video/*"))) {
                    boolean video = accept.equals("video/*");
                    cameraTarget = CameraFiles.create(MainActivity.this, video);
                    intent = new Intent(video ? MediaStore.ACTION_VIDEO_CAPTURE : MediaStore.ACTION_IMAGE_CAPTURE)
                            .putExtra(MediaStore.EXTRA_OUTPUT, cameraTarget)
                            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
                } else if (Build.VERSION.SDK_INT >= 33 && accept.matches("(image/\\*|video/\\*)(,(image/\\*|video/\\*))*")) {
                    // 照片: the system photo picker instead of a file list.
                    intent = new Intent(MediaStore.ACTION_PICK_IMAGES);
                    if (!accept.contains("video")) intent.setType("image/*");
                    else if (!accept.contains("image")) intent.setType("video/*");
                    if (multiple) intent.putExtra(MediaStore.EXTRA_PICK_IMAGES_MAX, MediaStore.getPickImagesMaxLimit());
                } else {
                    intent = Intent.createChooser(params.createIntent().putExtra(Intent.EXTRA_ALLOW_MULTIPLE, multiple), null);
                }
                try {
                    startActivityForResult(intent, REQUEST_FILE);
                } catch (ActivityNotFoundException e) {
                    fileCallback = null;
                    cameraTarget = null;
                    return false;
                }
                return true;
            }

            @Override
            public void onPermissionRequest(PermissionRequest request) {
                boolean microphoneOnly = Shell.isK(request.getOrigin()) && request.getResources().length == 1
                        && PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(request.getResources()[0]);
                if (!microphoneOnly) {
                    request.deny();
                    return;
                }
                if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                    request.grant(request.getResources());
                    return;
                }
                if (pendingMicrophone != null) pendingMicrophone.deny();
                pendingMicrophone = request;
                requestPermissions(new String[] {Manifest.permission.RECORD_AUDIO}, REQUEST_MICROPHONE);
            }
        });
        web.setDownloadListener((url, userAgent, disposition, mimeType, length) -> download(url, disposition, mimeType));
        // The K page asks for the room when it is ready and can ask for an update check (frontend/main.jsx).
        web.addJavascriptInterface(new Object() {
            @JavascriptInterface
            public String takeThread() {
                return pendingThread.getAndSet(null);
            }

            @JavascriptInterface
            public void checkUpdate() {
                runOnUiThread(() -> ShellUpdater.check(MainActivity.this, true));
            }

            /** 「加入聊天」 lives in the native selection menu, so the page hides its own toolbar. */
            @JavascriptInterface
            public boolean nativeQuoteMenu() {
                return true;
            }

            @JavascriptInterface
            public boolean selectionCommandHook() {
                return true;
            }
        }, "KApp");

        phone = new PhoneShell(this, savedInstanceState, () -> selectComputer(true));
        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        modeSwitch = new PhoneModeSwitch(this, () -> selectComputer(false));
        int barHeight = Math.round(48 * getResources().getDisplayMetrics().density);
        layout.addView(modeSwitch, new LinearLayout.LayoutParams(-1, barHeight));
        FrameLayout pages = new FrameLayout(this);
        pages.addView(web, new FrameLayout.LayoutParams(-1, -1));
        phonePage = new PhonePage(this);
        phonePage.addView(phone.view(), new FrameLayout.LayoutParams(-1, -1));
        pages.addView(phonePage, new FrameLayout.LayoutParams(-1, -1));
        layout.addView(pages, new LinearLayout.LayoutParams(-1, 0, 1));
        setContentView(layout);
        boolean fromHistory = savedInstanceState != null
                || (getIntent().getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0;
        pendingThread.set(fromHistory ? null : getIntent().getStringExtra(KService.EXTRA_THREAD));
        boolean fromStatus = !fromHistory && KService.ACTION_STATUS.equals(getIntent().getAction());
        boolean previous = getSharedPreferences("k", MODE_PRIVATE).getBoolean("computerSide", false);
        selectComputer(pendingThread.get() != null || fromStatus || previous);
        askNotifications();
        ShellUpdater.check(this, false);
    }

    /** Native marker for the screen tool. Its WebView children stay individually accessible. */
    static final class PhonePage extends FrameLayout {
        PhonePage(Activity activity) {
            super(activity);
            setId(R.id.phone_local_page);
            setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_YES);
        }

        @Override public CharSequence getAccessibilityClassName() { return PhonePage.class.getName(); }
    }

    private void selectComputer(boolean selected) {
        if (selectionInitialized && computer == selected) return;
        backGeneration++;
        selectionInitialized = true;
        if (resumed) {
            if (computer) web.onPause(); else phone.pause();
        }
        View focused = getCurrentFocus();
        getSystemService(InputMethodManager.class).hideSoftInputFromWindow(
                focused != null ? focused.getWindowToken() : getWindow().getDecorView().getWindowToken(), 0);
        if (focused != null) {
            focused.clearFocus();
        }
        if (!selected && remoteSelection != null) remoteSelection.finish();
        web.clearFocus();
        phone.view().clearFocus();
        if (selected) PhoneCommand.leave(this);
        computer = selected;
        updateModeSwitch();
        web.setVisibility(selected ? View.VISIBLE : View.GONE);
        phonePage.setVisibility(selected ? View.GONE : View.VISIBLE);
        if (selected && !remoteLoaded) {
            remoteLoaded = true;
            web.loadUrl(Shell.ORIGIN + "/");
        }
        getSharedPreferences("k", MODE_PRIVATE).edit().putBoolean("computerSide", selected).apply();
        if (resumed) resumeSelected();
    }

    private void updateModeSwitch() {
        boolean visible = computer && !remoteLayout.isCompact();
        modeSwitch.setVisibility(visible ? View.VISIBLE : View.GONE);
    }

    private void resumeSelected() {
        if (computer) {
            web.onResume();
            web.requestFocus();
        } else {
            PhoneCommand.foreground = this;
            phone.resume();
            phone.view().requestFocus();
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if ((intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) return;
        String thread = intent.getStringExtra(KService.EXTRA_THREAD);
        if (thread == null) {
            if (KService.ACTION_STATUS.equals(intent.getAction())) selectComputer(true);
            return;
        }
        pendingThread.set(thread);
        selectComputer(true);
        web.evaluateJavascript("window.dispatchEvent(new Event('k-open-thread'))", null);
    }

    @Override
    protected void onResume() {
        super.onResume();
        resumed = true;
        resumeSelected();
        // Monitor the PC even when the local phone page is selected.
        startNotificationsIfAllowed();
        ShellUpdater.resumed(this);
    }

    @Override
    protected void onPause() {
        PhoneCommand.leave(this);
        backGeneration++;
        web.onPause();
        phone.pause();
        resumed = false;
        CookieManager.getInstance().flush();
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        backGeneration++;
        remoteLayout.reset(true);
        ShellUpdater.destroyed(this);
        phone.destroy();
        web.destroy();
        super.onDestroy();
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        // The K page uses browser history for its panels; leave K only from the chat itself.
        if (!computer) {
            phone.back(() -> { if (!computer) moveTaskToBack(true); });
        } else if (remoteLayout.isCompact()) {
            long pending = ++backGeneration;
            web.evaluateJavascript("typeof window.__kRemoteClose === 'function' && window.__kRemoteClose() === true", closed -> {
                if (pending == backGeneration && resumed && computer && !"true".equals(closed))
                    backFromComputer();
            });
        } else {
            backFromComputer();
        }
    }

    private void backFromComputer() {
        if (web.canGoBack()) web.goBack();
        else selectComputer(false);
    }

    /**
     * Wraps the WebView's floating text selection menu (this app only): 「加入聊天」 first, then
     * only copy / select all / share (plus cut / paste in text fields). The owner does not want
     * Gemini, translate or app-management entries inside K. The page reads the selection itself
     * (frontend/main.jsx, k-add-selection). WebView rebuilds the menu when the selection
     * changes, so the menu is trimmed on create and on prepare.
     */
    private final class QuoteMenu extends ActionMode.Callback2 {
        private static final int ID = 0x4b51; // "KQ"
        private final ActionMode.Callback inner;
        private boolean finished;

        QuoteMenu(ActionMode.Callback inner) {
            this.inner = inner;
        }

        private String resourceName(MenuItem item) {
            try {
                return getResources().getResourceEntryName(item.getItemId());
            } catch (android.content.res.Resources.NotFoundException e) {
                return "";
            }
        }

        private boolean keep(MenuItem item) {
            int id = item.getItemId();
            if (id == ID || id == android.R.id.copy || id == android.R.id.selectAll || id == android.R.id.cut
                    || id == android.R.id.paste || id == android.R.id.pasteAsPlainText || id == android.R.id.shareText)
                return true;
            // Chromium's own entries use WebView resource ids whose numbers differ per WebView build,
            // so match them by resource name.
            if (id == 0) return false;
            switch (resourceName(item)) {
                case "select_action_menu_copy":
                case "select_action_menu_select_all":
                case "select_action_menu_cut":
                case "select_action_menu_paste":
                case "select_action_menu_paste_as_plain_text":
                case "select_action_menu_share":
                    return true;
                default:
                    return false;
            }
        }

        /** Returns whether the menu changed. */
        private boolean trim(Menu menu) {
            // removeItem(id) drops the first item with that id, so never remove an id that a kept
            // item also uses (e.g. several entries with id 0).
            java.util.Set<Integer> kept = new java.util.HashSet<>();
            for (int i = 0; i < menu.size(); i++)
                if (keep(menu.getItem(i))) kept.add(menu.getItem(i).getItemId());
            boolean changed = false;
            for (int i = menu.size() - 1; i >= 0; i--) {
                int id = menu.getItem(i).getItemId();
                if (!kept.contains(id)) {
                    menu.removeItem(id);
                    changed = true;
                }
            }
            if (menu.findItem(ID) == null) {
                menu.add(Menu.NONE, ID, 0, "加入聊天").setShowAsAction(MenuItem.SHOW_AS_ACTION_ALWAYS);
                changed = true;
            }
            return changed;
        }

        @Override
        public boolean onCreateActionMode(ActionMode mode, Menu menu) {
            boolean show = inner.onCreateActionMode(mode, menu);
            if (show) remoteSelection = mode;
            trim(menu);
            return show;
        }

        @Override
        public boolean onPrepareActionMode(ActionMode mode, Menu menu) {
            boolean changed = inner.onPrepareActionMode(mode, menu);
            return trim(menu) || changed;
        }

        @Override
        public boolean onActionItemClicked(ActionMode mode, MenuItem item) {
            int id = item.getItemId();
            String name = resourceName(item);
            boolean copy = id == android.R.id.copy || name.equals("select_action_menu_copy");
            boolean share = id == android.R.id.shareText || name.equals("select_action_menu_share");
            if (id == android.R.id.selectAll || name.equals("select_action_menu_select_all")) {
                web.evaluateJavascript("window.dispatchEvent(new Event('k-select-all'))", ignored -> {
                    if (!finished) inner.onActionItemClicked(mode, item);
                });
                return true;
            }
            if (copy || share) {
                web.evaluateJavascript("(()=>{const detail={};window.dispatchEvent(new CustomEvent('k-read-selection',{detail}));return detail.text??null})()", value -> {
                    if (finished) return;
                    if (value == null || value.equals("null")) {
                        inner.onActionItemClicked(mode, item);
                        return;
                    }
                    try {
                        String text = (String)new org.json.JSONTokener(value).nextValue();
                        if (text.isEmpty()) {
                            mode.finish();
                            return;
                        }
                        if (copy) {
                            getSystemService(android.content.ClipboardManager.class).setPrimaryClip(ClipData.newPlainText("", text));
                        } else {
                            startActivity(Intent.createChooser(new Intent(Intent.ACTION_SEND).setType("text/plain")
                                    .putExtra(Intent.EXTRA_TEXT, text), null));
                        }
                        mode.finish();
                    } catch (org.json.JSONException | ActivityNotFoundException e) {
                        Toast.makeText(MainActivity.this, "無法完成選取操作", Toast.LENGTH_SHORT).show();
                    }
                });
                return true;
            }
            if (item.getItemId() != ID) return inner.onActionItemClicked(mode, item);
            // Finish only after the page has read the selection.
            web.evaluateJavascript("window.dispatchEvent(new Event('k-add-selection'))", ignored -> mode.finish());
            return true;
        }

        @Override
        public void onDestroyActionMode(ActionMode mode) {
            finished = true;
            if (remoteSelection == mode) remoteSelection = null;
            inner.onDestroyActionMode(mode);
        }

        @Override
        public void onGetContentRect(ActionMode mode, View view, Rect outRect) {
            if (inner instanceof ActionMode.Callback2) ((ActionMode.Callback2) inner).onGetContentRect(mode, view, outRect);
            else super.onGetContentRect(mode, view, outRect);
        }
    }

    private void showOffline() {
        String html = "<!doctype html><html lang='zh-Hant-TW'><meta name='viewport' content='width=device-width,initial-scale=1'>"
                + "<body style='margin:0;min-height:100vh;display:grid;place-items:center;background:#fbf7f0;color:#2b241d;font:16px system-ui'>"
                + "<main style='padding:24px;max-width:360px'><h2>連不到電腦上的 K</h2>"
                + "<p style='color:#71665a;line-height:1.7'>請確認手機的 Tailscale 已連線，而且電腦的 K 開著。</p>"
                + "<p>也可以按「回手機」，使用手機上的專案與對話。</p>"
                + "<button onclick=\"location.href='" + Shell.ORIGIN + "/'\" style='font:inherit;min-height:48px;width:100%;"
                + "border-radius:14px;border:1px solid #2b241d;background:#2b241d;color:#fffdf9'>重新連線</button></main></body></html>";
        web.loadDataWithBaseURL(null, html, "text/html", "utf-8", null);
    }

    private void download(String url, String disposition, String mimeType) {
        Uri uri = Uri.parse(url);
        if (!Shell.isK(uri)) {
            startActivity(new Intent(Intent.ACTION_VIEW, uri));
            return;
        }
        String name = fileName(url, disposition, mimeType);
        DownloadManager.Request request = new DownloadManager.Request(uri)
                .setTitle(name)
                .setMimeType(mimeType)
                .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name);
        String cookie = Shell.cookie();
        if (cookie != null) request.addRequestHeader("Cookie", cookie);
        getSystemService(DownloadManager.class).enqueue(request);
        Toast.makeText(this, "開始下載：" + name, Toast.LENGTH_SHORT).show();
    }

    /** K sends names as filename*=UTF-8''…, which Android's own guess does not decode. */
    private static String fileName(String url, String disposition, String mimeType) {
        if (disposition != null) {
            Matcher m = Pattern.compile("filename\\*=UTF-8''([^;]+)", Pattern.CASE_INSENSITIVE).matcher(disposition);
            if (m.find()) {
                try {
                    String name = URLDecoder.decode(m.group(1).trim(), StandardCharsets.UTF_8.name())
                            .replaceAll("[\\\\/:*?\"<>|]", "_");
                    if (!name.isEmpty()) return name;
                } catch (Exception ignored) {
                }
            }
        }
        return URLUtil.guessFileName(url, disposition, mimeType);
    }

    @Override
    protected void onSaveInstanceState(Bundle state) {
        super.onSaveInstanceState(state);
        phone.saveDocumentState(state);
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (phone.documentResult(requestCode, resultCode, data)) return;
        if (requestCode != REQUEST_FILE) {
            super.onActivityResult(requestCode, resultCode, data);
            return;
        }
        Uri[] result = null;
        if (cameraTarget != null) {
            // The camera writes into cameraTarget; cancelled or empty captures are dropped.
            java.io.File shot = CameraFiles.file(this, cameraTarget);
            if (resultCode == RESULT_OK && shot != null && shot.length() > 0) result = new Uri[] {cameraTarget};
            else if (shot != null) shot.delete();
            cameraTarget = null;
        } else if (resultCode == RESULT_OK && data != null) {
            ClipData clip = data.getClipData();
            if (clip != null) {
                result = new Uri[clip.getItemCount()];
                for (int i = 0; i < result.length; i++) result[i] = clip.getItemAt(i).getUri();
            } else if (data.getData() != null) result = new Uri[] {data.getData()};
        }
        if (fileCallback != null) fileCallback.onReceiveValue(result);
        fileCallback = null;
    }

    // ---- first-run permissions ------------------------------------------------------

    private void askNotifications() {
        if (Build.VERSION.SDK_INT >= 33
                && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED)
            requestPermissions(new String[] {Manifest.permission.POST_NOTIFICATIONS}, REQUEST_NOTIFICATIONS);
    }

    private void startNotificationsIfAllowed() {
        if (!getSystemService(NotificationManager.class).areNotificationsEnabled()) {
            stopService(new Intent(this, KService.class));
            return;
        }
        KService.start(this);
        askBatteryOnce();
    }

    /** Samsung stops background apps to save power; without this the notification would go stale. */
    private void askBatteryOnce() {
        PowerManager power = getSystemService(PowerManager.class);
        SharedPreferences prefs = getSharedPreferences("k", MODE_PRIVATE);
        if (power.isIgnoringBatteryOptimizations(getPackageName()) || prefs.getBoolean("askedBattery", false)) return;
        prefs.edit().putBoolean("askedBattery", true).apply();
        try {
            startActivity(new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                    Uri.parse("package:" + getPackageName())));
        } catch (ActivityNotFoundException ignored) {
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        boolean granted = results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED;
        if (requestCode == REQUEST_NOTIFICATIONS && granted && resumed) startNotificationsIfAllowed();
        if (requestCode == REQUEST_MICROPHONE && pendingMicrophone != null) {
            if (granted) pendingMicrophone.grant(pendingMicrophone.getResources());
            else pendingMicrophone.deny();
            pendingMicrophone = null;
        }
    }
}
