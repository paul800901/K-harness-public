package tw.k.harness;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import java.util.List;

/** Only our explicit, one-shot PendingIntent given to the Termux service can deliver this result. */
public final class TermuxResultReceiver extends BroadcastReceiver {
    @Override public void onReceive(Context context, Intent intent) {
        Uri uri = intent.getData();
        if (!PhoneTermux.RESULT_ACTION.equals(intent.getAction()) || uri == null
                || !"k-phone-result".equals(uri.getScheme()) || !context.getPackageName().equals(uri.getAuthority())) return;
        List<String> path = uri.getPathSegments();
        if (path.size() != 3) return;
        if ("dictate".equals(path.get(0))) {
            // The driver has already exited. A failure before authentication must also release the listener.
            PhoneScreenConnection.revoke(path.get(2));
            return;
        }
        PhoneBackend.get(context).termuxResult(path.get(0), path.get(1), path.get(2), intent.getBundleExtra("result"));
    }
}
