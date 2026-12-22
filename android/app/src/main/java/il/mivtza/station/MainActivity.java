package il.mivtza.station;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.media.AudioManager;
import android.media.ToneGenerator;
import android.nfc.NfcAdapter;
import android.nfc.Tag;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.Settings;
import android.text.InputType;
import android.util.Base64;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.EditText;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.text.SimpleDateFormat;
import java.time.Instant;
import java.util.Date;
import java.util.Locale;
import java.util.TimeZone;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** The attendance station: reads the sticker's number, sends it, and shows the server's answer. */
public class MainActivity extends Activity implements NfcAdapter.ReaderCallback {
    private static final int BLUE = 0xFF2F4BD8, PURPLE = 0xFF5B3FD1, GREEN = 0xFF14804F, ORANGE = 0xFFB35C00, RED = 0xFFC0322F, WAIT_BLUE = 0xFF1565C0;
    private static final long STATE_EVERY = 20000, SAME_STICKER_PAUSE = 3000;

    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService scans = Executors.newSingleThreadExecutor();
    private final ExecutorService background = Executors.newSingleThreadExecutor();
    private Api api;
    private NfcAdapter nfc;
    private ToneGenerator tone;
    private boolean onStation, resumed;
    private String lastUid = "";
    private long lastUidAt;

    private LinearLayout root;
    private ImageView logo;
    private TextView program, activity, clock, prompt, detail, status;

    @Override protected void onCreate(Bundle b) {
        super.onCreate(b);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        setVolumeControlStream(AudioManager.STREAM_MUSIC);
        api = new Api(this);
        nfc = NfcAdapter.getDefaultAdapter(this);
        try { tone = new ToneGenerator(AudioManager.STREAM_MUSIC, 100); } catch (RuntimeException e) { tone = null; }
        if (api.paired()) showStation(); else showSetup();
    }

    @Override protected void onResume() {
        super.onResume();
        resumed = true;
        if (nfc != null) nfc.enableReaderMode(this, this, NfcAdapter.FLAG_READER_NFC_A | NfcAdapter.FLAG_READER_SKIP_NDEF_CHECK
            | NfcAdapter.FLAG_READER_NO_PLATFORM_SOUNDS, null);
        if (onStation) idle();
        main.post(tick);
        main.post(refresh);
    }

    @Override protected void onPause() {
        resumed = false;
        main.removeCallbacks(tick);
        main.removeCallbacks(refresh);
        if (nfc != null) nfc.disableReaderMode(this);
        super.onPause();
    }

    @Override protected void onDestroy() {
        scans.shutdown();
        background.shutdown();
        if (tone != null) tone.release();
        super.onDestroy();
    }

    @Override public void onWindowFocusChanged(boolean focus) {
        super.onWindowFocusChanged(focus);
        if (focus && onStation) fullScreen();
    }

    @SuppressWarnings("deprecation")
    private void fullScreen() {
        getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY | View.SYSTEM_UI_FLAG_FULLSCREEN
            | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_LAYOUT_STABLE);
    }

    @Override public void onBackPressed() { if (!onStation) super.onBackPressed(); }

    // ---------- connecting the station ----------

    private void showSetup() {
        onStation = false;
        LinearLayout box = column(Color.WHITE, 24);
        box.addView(text("חיבור העמדה", 30, 0xFF1C2340, true));
        box.addView(text("בעמוד \"מדבקות NFC\" באתר בוחרים \"עמדות\" ומוסיפים עמדה. מקלידים כאן את מה שמופיע שם.", 18, 0xFF4A5170, false));
        EditText address = field("כתובת האתר", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        address.setText(api.get("base"));
        EditText code = field("קוד החיבור (8 ספרות)", InputType.TYPE_CLASS_NUMBER);
        EditText pin = field("קוד ניהול לעמדה, לבחירתך (4 ספרות לפחות)", InputType.TYPE_CLASS_NUMBER);
        TextView error = text("", 18, RED, false);
        Button go = new Button(this);
        go.setText("חיבור");
        go.setTextSize(20);
        for (View v : new View[] { address, code, pin, go, error }) box.addView(v, new LinearLayout.LayoutParams(-1, -2));
        go.setOnClickListener(v -> {
            String a = address.getText().toString().trim(), c = code.getText().toString(), p = pin.getText().toString();
            if (a.isEmpty() || c.length() != 8) { error.setText("יש למלא כתובת וקוד חיבור בן 8 ספרות"); return; }
            if (p.length() < 4) { error.setText("יש לבחור קוד ניהול בן 4 ספרות לפחות"); return; }
            go.setEnabled(false);
            error.setText("מתחבר...");
            background.execute(() -> {
                String problem = null;
                try { api.pair(a, c, p); }
                catch (Api.Refused e) { problem = e.getMessage(); }
                catch (IOException | JSONException | RuntimeException e) { problem = "אין חיבור לאתר. יש לבדוק את הכתובת ואת האינטרנט"; }
                String result = problem;
                main.post(() -> {
                    go.setEnabled(true);
                    if (result == null) showStation(); else error.setText(result);
                });
            });
        });
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.addView(box);
        setContentView(scroll);
    }

    // ---------- the station screen ----------

    private void showStation() {
        onStation = true;
        root = column(BLUE, 24);
        root.setGravity(Gravity.CENTER);
        logo = new ImageView(this);
        logo.setAdjustViewBounds(true);
        logo.setPadding(dp(8), dp(8), dp(8), dp(8));
        GradientDrawable plate = new GradientDrawable();
        plate.setColor(Color.WHITE);
        plate.setCornerRadius(dp(16));
        logo.setBackground(plate);
        program = text("", 28, Color.WHITE, true);
        activity = text("", 24, Color.WHITE, false);
        clock = text("", 64, Color.WHITE, true);
        prompt = text("", 40, Color.WHITE, true);
        detail = text("", 26, Color.WHITE, false);
        status = text("", 18, Color.WHITE, false);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-2, dp(110));
        lp.gravity = Gravity.CENTER_HORIZONTAL;
        root.addView(logo, lp);
        for (TextView v : new TextView[] { program, activity, clock, prompt, detail, status }) {
            v.setGravity(Gravity.CENTER);
            root.addView(v, new LinearLayout.LayoutParams(-1, -2));
        }
        root.setOnLongClickListener(v -> { askPin(); return true; });
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.addView(root);
        setContentView(scroll);
        fullScreen();
        showLogo();
        idle();
        background.execute(() -> {
            try { api.state(true); main.post(this::showLogo); } catch (IOException | JSONException | Api.Refused | RuntimeException e) { /* the next refresh shows it */ }
        });
        if (resumed) { main.removeCallbacks(refresh); main.post(refresh); }
    }

    private void showLogo() {
        String data = api.get("logo");
        Bitmap bmp = null;
        int comma = data.indexOf(',');
        if (comma > 0) try {
            byte[] raw = Base64.decode(data.substring(comma + 1), Base64.DEFAULT);
            bmp = BitmapFactory.decodeByteArray(raw, 0, raw.length);
        } catch (IllegalArgumentException e) { /* no logo */ }
        logo.setImageBitmap(bmp);
        logo.setVisibility(bmp == null ? View.GONE : View.VISIBLE);
    }

    private final Runnable idleLater = this::idle;

    private void idle() {
        main.removeCallbacks(idleLater);
        paint(BLUE, PURPLE);
        program.setVisibility(View.VISIBLE);
        activity.setVisibility(View.VISIBLE);
        clock.setVisibility(View.VISIBLE);
        detail.setText("");
        boolean off = nfc == null || !nfc.isEnabled();
        prompt.setText(nfc == null ? "אין במכשיר הזה קורא NFC" : off ? "ה-NFC כבוי. יש להפעיל אותו בהגדרות" : "הצמד את המדבקה");
    }

    private void answer(int color, String title, String more, int beep, long ms) {
        if (!onStation || isDestroyed()) return;
        paint(color, color);
        program.setVisibility(View.GONE);
        activity.setVisibility(View.GONE);
        clock.setVisibility(View.GONE);
        prompt.setText(title);
        detail.setText(more);
        beep(beep);
        main.removeCallbacks(idleLater);
        main.postDelayed(idleLater, ms);
    }

    private static final int OK = 0, AGAIN = 1, BAD = 2, KEPT = 3;

    private void beep(int kind) {
        if (tone == null) return;
        switch (kind) {
            case OK: tone.startTone(ToneGenerator.TONE_DTMF_9, 160); break;
            case AGAIN:
                tone.startTone(ToneGenerator.TONE_DTMF_5, 140);
                main.postDelayed(() -> { if (!isDestroyed()) tone.startTone(ToneGenerator.TONE_DTMF_5, 140); }, 280);
                break;
            case BAD: tone.startTone(ToneGenerator.TONE_DTMF_1, 900); break;
            default: tone.startTone(ToneGenerator.TONE_PROP_ACK, 300);
        }
    }

    private final Runnable tick = new Runnable() {
        @Override public void run() {
            if (onStation) {
                SimpleDateFormat f = new SimpleDateFormat("HH:mm", Locale.ROOT);
                f.setTimeZone(TimeZone.getTimeZone("Asia/Jerusalem"));
                clock.setText(f.format(new Date()));
            }
            main.postDelayed(this, 1000);
        }
    };

    // Every 20 seconds: send what is waiting, and ask which activity is open.
    private final Runnable refresh = new Runnable() {
        @Override public void run() {
            main.removeCallbacks(this);
            if (onStation) background.execute(() -> {
                String line;
                JSONObject s = null;
                try {
                    api.sendWaiting();
                    s = api.state(false);
                    line = "מחובר · " + s.optString("station") + (s.optBoolean("demo") ? " · עותק ניסיון" : "");
                } catch (Api.Refused e) { line = e.getMessage(); }
                catch (IOException | JSONException | RuntimeException e) { line = "אין חיבור. הדיווחים נשמרים בעמדה"; }
                int n = api.waiting().length();
                String shown = n > 0 ? line + " · ממתינים לשליחה: " + n : line;
                JSONObject st = s;
                main.post(() -> {
                    if (!onStation) return;
                    status.setText(shown);
                    if (st == null) return;
                    program.setText(st.optString("program_name"));
                    activity.setText(st.optBoolean("assigning") ? "ממתין למדבקה חדשה לשיוך"
                        : st.isNull("activity") ? "אין כרגע פעילות פתוחה" : "עכשיו: " + st.optString("activity"));
                });
            });
            main.postDelayed(this, STATE_EVERY);
        }
    };

    // ---------- a sticker ----------

    @Override public void onTagDiscovered(Tag tag) {
        StringBuilder hex = new StringBuilder();
        for (byte x : tag.getId()) hex.append(String.format(Locale.ROOT, "%02X", x));
        String uid = hex.toString();
        main.post(() -> {
            if (!onStation) return;
            long now = SystemClock.elapsedRealtime();
            boolean same = uid.equals(lastUid) && now - lastUidAt < SAME_STICKER_PAUSE;
            lastUid = uid;
            lastUidAt = now;
            if (!same) scans.execute(() -> report(uid));
        });
    }

    private void report(String uid) {
        JSONObject r = new JSONObject();
        String at = Instant.ofEpochMilli(System.currentTimeMillis()).toString();
        try {
            r.put("uid", uid).put("scan_id", UUID.randomUUID().toString());
            JSONObject a = api.scan(r);
            main.post(() -> show(a));
        } catch (Api.Refused e) {
            main.post(() -> answer(RED, "הדיווח נדחה", e.getMessage(), BAD, 3500));
        } catch (IOException | JSONException e) {
            // The same id goes with the kept report: if the server did receive it, it will not count twice.
            try { r.put("at", at).put("queued", true); } catch (JSONException impossible) { return; }
            api.keep(r);
            main.post(() -> answer(WAIT_BLUE, "הדיווח נשמר", "אין חיבור כרגע. הדיווח יישלח כשהחיבור יחזור, ואז ייבדק", KEPT, 3000));
        }
    }

    private void show(JSONObject a) {
        String name = a.optString("name"), message = a.optString("message"), item = a.optString("item");
        switch (a.optString("result")) {
            case "present":
            case "late":
                String points = a.optBoolean("trial") ? "הרצה, בלי נקודות"
                    : "נוספו " + a.optInt("points") + " נקודות\nסך הכול " + a.optInt("total");
                answer(GREEN, name, message + " · " + item + "\n" + points, OK, 2200);
                break;
            case "already": answer(ORANGE, name, message + " · " + item, AGAIN, 2200); break;
            case "assign": answer(WAIT_BLUE, "המדבקה נקראה", "יש לאשר את השיוך במסך הניהול", KEPT, 3000); break;
            default: answer(RED, name.isEmpty() ? "הדיווח נדחה" : name, message, BAD, 3000);
        }
    }

    // ---------- station management, behind the code chosen when connecting ----------

    private void askPin() {
        EditText pin = field("קוד ניהול", InputType.TYPE_CLASS_NUMBER | InputType.TYPE_NUMBER_VARIATION_PASSWORD);
        new AlertDialog.Builder(this).setTitle("ניהול העמדה").setView(pin).setNegativeButton("ביטול", null)
            .setPositiveButton("כניסה", (d, w) -> { if (pin.getText().toString().equals(api.get("pin"))) manage(); }).show();
    }

    private void manage() {
        String[] options = { "נעילת המסך על העמדה", "ביטול הנעילה", "הגדרות NFC", "חיבור מחדש" };
        new AlertDialog.Builder(this).setTitle("ניהול העמדה").setItems(options, (d, i) -> {
            if (i == 0) startLockTask();
            else if (i == 1) { try { stopLockTask(); } catch (RuntimeException e) { /* was not locked */ } }
            else if (i == 2) startActivity(new Intent(Settings.ACTION_NFC_SETTINGS));
            else { api.unpair(); showSetup(); }
        }).show();
    }

    // ---------- small view helpers ----------

    private int dp(int n) { return Math.round(n * getResources().getDisplayMetrics().density); }

    private void paint(int from, int to) {
        root.setBackground(new GradientDrawable(GradientDrawable.Orientation.TL_BR, new int[] { from, to }));
    }

    private LinearLayout column(int color, int pad) {
        LinearLayout l = new LinearLayout(this);
        l.setOrientation(LinearLayout.VERTICAL);
        l.setLayoutDirection(View.LAYOUT_DIRECTION_RTL);
        l.setBackgroundColor(color);
        l.setPadding(dp(pad), dp(pad), dp(pad), dp(pad));
        l.setLayoutParams(new ViewGroup.LayoutParams(-1, -1));
        return l;
    }

    private TextView text(String s, int sp, int color, boolean bold) {
        TextView t = new TextView(this);
        t.setText(s);
        t.setTextSize(sp);
        t.setTextColor(color);
        t.setPadding(0, dp(6), 0, dp(6));
        if (bold) t.setTypeface(Typeface.DEFAULT_BOLD);
        return t;
    }

    private EditText field(String hint, int type) {
        EditText e = new EditText(this);
        e.setHint(hint);
        e.setInputType(type);
        e.setTextSize(20);
        return e;
    }
}
