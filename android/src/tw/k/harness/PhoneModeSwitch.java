package tw.k.harness;

import android.content.Context;
import android.content.res.ColorStateList;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.Typeface;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.RippleDrawable;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.Space;
import android.widget.TextView;

/** The computer-side return bar lives outside the remote WebView, including its login and error pages. */
final class PhoneModeSwitch extends LinearLayout {
    PhoneModeSwitch(Context context, Runnable returnToPhone) {
        super(context);
        setOrientation(HORIZONTAL);
        setGravity(Gravity.CENTER_VERTICAL);
        setBackgroundColor(0xFFFBF7F0);
        setPadding(0, 0, dp(14), 0);

        Button back = new Button(context);
        back.setAllCaps(false);
        back.setText("‹ 回手機");
        back.setContentDescription("回手機");
        back.setTextColor(0xFF2B241D);
        back.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        back.setSingleLine();
        back.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        back.setGravity(Gravity.LEFT | Gravity.CENTER_VERTICAL);
        back.setPadding(dp(16), 0, dp(8), 0);
        back.setStateListAnimator(null);
        back.setBackground(new RippleDrawable(ColorStateList.valueOf(0x262B241D), null,
                new ColorDrawable(0xFFFFFFFF)));
        back.setMinWidth(dp(100));
        back.setOnClickListener(v -> returnToPhone.run());
        addView(back, new LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.MATCH_PARENT));

        addView(new Space(context), new LayoutParams(0, 1, 1));
        int modeColor = 0xFF345A7A;
        addView(new MonitorIcon(context, modeColor), new LayoutParams(dp(18), dp(18)));
        TextView mode = new TextView(context);
        mode.setText("電腦模式");
        mode.setSingleLine();
        mode.setTextColor(modeColor);
        mode.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        mode.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        mode.setPadding(dp(6), 0, 0, 0);
        addView(mode, new LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT));
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private static final class MonitorIcon extends View {
        private final Paint stroke = new Paint(Paint.ANTI_ALIAS_FLAG);

        MonitorIcon(Context context, int color) {
            super(context);
            setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
            stroke.setColor(color);
            stroke.setStyle(Paint.Style.STROKE);
            stroke.setStrokeWidth(1.4f);
            stroke.setStrokeCap(Paint.Cap.ROUND);
        }

        @Override protected void onDraw(Canvas canvas) {
            int saved = canvas.save();
            canvas.scale(getWidth() / 18f, getHeight() / 18f);
            canvas.drawRoundRect(1.5f, 2, 16.5f, 12.5f, 1.5f, 1.5f, stroke);
            canvas.drawLine(9, 12.5f, 9, 15.5f, stroke);
            canvas.drawLine(6, 15.5f, 12, 15.5f, stroke);
            canvas.restoreToCount(saved);
        }
    }
}
