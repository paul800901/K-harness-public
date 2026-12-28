package tw.k.harness;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ProviderInfo;
import android.database.Cursor;
import android.net.Uri;
import android.os.Bundle;
import android.os.Process;
import android.provider.OpenableColumns;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.StandardCharsets;
import java.nio.file.FileAlreadyExistsException;
import java.util.Arrays;
import java.util.Locale;
import java.util.function.BooleanSupplier;

/** One user-selected document. The URI and file bytes never enter the WebView or saved state. */
final class PhoneDocuments {
    private static final int MAX_BYTES = PhoneProjectFiles.MAX_BYTES;
    private static final int FIRST_REQUEST = 0x4000;
    private static final String NEXT = "phone.documents.next", UNCONFIRMED = "phone.documents.unconfirmed";
    private final Activity activity;
    private final PhoneBackend backend;
    private final Runnable changed;
    private final BooleanSupplier visible;
    private int nextCode;
    private Request pending;
    private boolean unconfirmed;
    private volatile boolean destroyed;

    private static final class Request {
        final int code;
        final String project, name;
        boolean awaitingPicker;
        byte[] contents;

        Request(int code, String project, String name) {
            this.code = code;
            this.project = project;
            this.name = name;
        }
        boolean exporting() { return name != null; }
    }

    PhoneDocuments(Activity activity, PhoneBackend backend, Runnable changed, BooleanSupplier visible, Bundle state) {
        this.activity = activity;
        this.backend = backend;
        this.changed = changed;
        this.visible = visible;
        nextCode = state == null ? FIRST_REQUEST : state.getInt(NEXT, FIRST_REQUEST);
        unconfirmed = state != null && state.getBoolean(UNCONFIRMED);
    }

    void save(Bundle state) {
        state.putInt(NEXT, nextCode);
        state.putBoolean(UNCONFIRMED, unconfirmed || pending != null);
    }

    void resumed() {
        if (unconfirmed) {
            unconfirmed = false;
            notice("手機頁已重新開啟，請確認上一筆檔案作業的結果。");
        }
    }

    void destroy() {
        destroyed = true;
        pending = null;
    }

    void start(String project, String name) {
        if (pending != null) {
            notice("請先完成目前的檔案作業。");
            return;
        }
        if (project == null || project.isEmpty() || nextCode == Integer.MAX_VALUE) {
            notice("無法開始檔案作業。");
            return;
        }
        Request request = new Request(nextCode++, project, name);
        pending = request;
        if (!request.exporting()) {
            launch(request, new Intent(Intent.ACTION_OPEN_DOCUMENT).setType("*/*"));
            return;
        }
        // Take the selected project's exact bytes before the picker can create a destination.
        new Thread(() -> {
            try {
                String mime = mimeFor(name);
                JSONObject file = backend.readProjectFile(project, name);
                byte[] bytes = file.getString("text").getBytes(StandardCharsets.UTF_8);
                if (!name.equals(file.getString("name")) || bytes.length != file.getInt("bytes")
                        || bytes.length > MAX_BYTES) throw new IOException();
                activity.runOnUiThread(() -> {
                    if (pending != request) return;
                    request.contents = bytes;
                    launch(request, new Intent(Intent.ACTION_CREATE_DOCUMENT).setType(mime)
                            .putExtra(Intent.EXTRA_TITLE, name));
                });
            } catch (Exception error) {
                finish(request, "無法讀取要另存的專案檔案。");
            }
        }, "phone-document-read").start();
    }

    private void launch(Request request, Intent intent) {
        if (!visible.getAsBoolean()) {
            finish(request, "已取消檔案作業。");
            return;
        }
        try {
            request.awaitingPicker = true;
            activity.startActivityForResult(intent.addCategory(Intent.CATEGORY_OPENABLE)
                    .putExtra(Intent.EXTRA_LOCAL_ONLY, true), request.code);
        } catch (RuntimeException unavailable) {
            finish(request, "無法開啟 Android 檔案選擇器。");
        }
    }

    boolean result(int code, int resultCode, Intent data) {
        if (code < FIRST_REQUEST || code >= nextCode) return false;
        Request request = pending;
        if (request == null || request.code != code || !request.awaitingPicker) return true;
        request.awaitingPicker = false;
        if (resultCode == Activity.RESULT_CANCELED) {
            finish(request, request.exporting() ? "已取消另存。" : "已取消匯入。");
            return true;
        }
        int grant = request.exporting() ? Intent.FLAG_GRANT_WRITE_URI_PERMISSION : Intent.FLAG_GRANT_READ_URI_PERMISSION;
        Uri uri = data == null ? null : data.getData();
        if (resultCode != Activity.RESULT_OK || uri == null || (data.getFlags() & grant) == 0) {
            finish(request, "未取得所選檔案的存取權。");
            return true;
        }
        new Thread(() -> transfer(request, uri), "phone-document-transfer").start();
        return true;
    }

    private void transfer(Request request, Uri uri) {
        try {
            if (destroyed) return;
            String authority = uri.getAuthority();
            if (!ContentResolver.SCHEME_CONTENT.equals(uri.getScheme()) || authority == null || authority.isEmpty()
                    || !authority.equals(uri.getEncodedAuthority()) || authority.contains("@")
                    || "tw.k.harness.camera".equalsIgnoreCase(authority)) throw new IOException();
            int grant = request.exporting() ? Intent.FLAG_GRANT_WRITE_URI_PERMISSION : Intent.FLAG_GRANT_READ_URI_PERMISSION;
            if (activity.checkUriPermission(uri, Process.myPid(), Process.myUid(), grant)
                    != PackageManager.PERMISSION_GRANTED) throw new IOException();
            ProviderInfo provider = activity.getPackageManager().resolveContentProvider(authority, 0);
            if (provider != null && provider.applicationInfo.uid == Process.myUid()) throw new IOException();

            ContentResolver resolver = activity.getContentResolver();
            if (destroyed) return;
            if (request.exporting()) {
                try (OutputStream out = resolver.openOutputStream(uri, "wt")) {
                    if (out == null) throw new IOException();
                    out.write(request.contents);
                }
                try (InputStream in = resolver.openInputStream(uri)) {
                    if (!Arrays.equals(request.contents, readBytes(in))) throw new IOException();
                } catch (DocumentError invalidReadback) {
                    throw new IOException(invalidReadback);
                }
                finish(request, "已另存檔案。");
            } else {
                String name;
                try (Cursor info = resolver.query(uri, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
                    if (info == null || !info.moveToFirst()) throw new IOException();
                    name = info.getString(info.getColumnIndexOrThrow(OpenableColumns.DISPLAY_NAME));
                }
                mimeFor(name);
                if (destroyed) return;
                String text;
                try (InputStream in = resolver.openInputStream(uri)) { text = readText(in); }
                if (destroyed) return;
                try {
                    backend.importProjectFile(request.project, name, text);
                } catch (IllegalArgumentException rejected) {
                    if ("每個手機專案最多可存 100 個檔案。".equals(rejected.getMessage()))
                        throw new DocumentError("專案已達 100 個檔案，無法匯入。");
                    throw rejected;
                }
                finish(request, "已匯入專案。");
            }
        } catch (FileAlreadyExistsException exists) {
            finish(request, request.exporting() ? "無法確認另存成功，請檢查所選檔案。" : "專案已有同名檔案，請先替來源檔改名。");
        } catch (DocumentError invalid) {
            finish(request, invalid.getMessage());
        } catch (Exception error) {
            finish(request, request.exporting() ? "無法確認另存成功，請檢查所選檔案。" : "無法匯入所選檔案。");
        }
    }

    private static byte[] readBytes(InputStream in) throws IOException {
        if (in == null) throw new IOException();
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        byte[] buffer = new byte[4096];
        int count;
        while ((count = in.read(buffer, 0, Math.min(buffer.length, MAX_BYTES + 1 - bytes.size()))) != -1) {
            if (count == 0) throw new IOException();
            if (bytes.size() + count > MAX_BYTES) throw new DocumentError("檔案超過 32 KiB，無法匯入。");
            bytes.write(buffer, 0, count);
        }
        return bytes.toByteArray();
    }

    static String readText(InputStream in) throws IOException {
        try {
            return StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(readBytes(in))).toString();
        } catch (CharacterCodingException invalid) {
            throw new DocumentError("檔案不是有效的 UTF-8 文字。");
        }
    }

    static String mimeFor(String name) throws DocumentError {
        try {
            PhoneProjectFiles.checkName(name);
        } catch (IllegalArgumentException invalidName) {
            throw new DocumentError("請使用單層檔名，副檔名限 .txt、.md、.csv 或 .json。");
        }
        switch (name.substring(name.lastIndexOf('.') + 1).toLowerCase(Locale.ROOT)) {
            case "md": return "text/markdown";
            case "csv": return "text/csv";
            case "json": return "application/json";
            default: return "text/plain";
        }
    }

    private static final class DocumentError extends IOException {
        DocumentError(String message) { super(message); }
    }

    private void finish(Request request, String message) {
        activity.runOnUiThread(() -> {
            if (request != pending) return;
            pending = null;
            notice(message);
        });
    }

    private void notice(String message) {
        Toast.makeText(activity, message, Toast.LENGTH_LONG).show();
        changed.run();
    }
}
