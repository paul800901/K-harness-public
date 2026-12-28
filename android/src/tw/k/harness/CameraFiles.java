package tw.k.harness;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;

import java.io.File;
import java.io.FileNotFoundException;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;

/**
 * Hands the camera app a file inside K's own cache to write the photo or video into, and lets
 * the WebView read it back for the upload. Nothing goes to the phone's gallery. (The framework
 * has no FileProvider without androidx, and this app is built without Gradle.)
 */
public class CameraFiles extends ContentProvider {
    private static final long KEEP_MS = 24L * 60 * 60 * 1000;

    private static File dir(Context context) {
        return new File(context.getCacheDir(), "camera");
    }

    /** A new empty capture target; captures older than a day are removed (their upload is long done). */
    static Uri create(Context context, boolean video) {
        File dir = dir(context);
        dir.mkdirs();
        File[] old = dir.listFiles();
        if (old != null)
            for (File f : old)
                if (System.currentTimeMillis() - f.lastModified() > KEEP_MS) f.delete();
        String name = "K-" + new SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US).format(new Date())
                + (video ? ".mp4" : ".jpg");
        return new Uri.Builder().scheme("content").authority(context.getPackageName() + ".camera").appendPath(name).build();
    }

    static File file(Context context, Uri uri) {
        String name = uri.getLastPathSegment();
        if (name == null || !name.matches("K-[0-9-]+\\.(jpg|mp4)")) return null;
        return new File(dir(context), name);
    }

    @Override
    public boolean onCreate() {
        return true;
    }

    @Override
    public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        File f = file(getContext(), uri);
        if (f == null) throw new FileNotFoundException(uri.toString());
        return ParcelFileDescriptor.open(f, ParcelFileDescriptor.parseMode(mode));
    }

    @Override
    public Cursor query(Uri uri, String[] projection, String selection, String[] args, String sort) {
        File f = file(getContext(), uri);
        if (f == null) return null;
        MatrixCursor cursor = new MatrixCursor(new String[] {OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE});
        cursor.addRow(new Object[] {f.getName(), f.length()});
        return cursor;
    }

    @Override
    public String getType(Uri uri) {
        String name = uri.getLastPathSegment();
        return name != null && name.endsWith(".mp4") ? "video/mp4" : "image/jpeg";
    }

    @Override
    public Uri insert(Uri uri, ContentValues values) {
        return null;
    }

    @Override
    public int delete(Uri uri, String selection, String[] args) {
        return 0;
    }

    @Override
    public int update(Uri uri, ContentValues values, String selection, String[] args) {
        return 0;
    }
}
