package il.mivtza.station;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import android.app.Activity;
import android.content.Context;
import android.content.SharedPreferences;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.nfc.Tag;
import android.os.Bundle;
import android.os.Looper;
import android.view.View;
import android.view.ViewGroup;
import android.widget.TextView;

import org.junit.Assume;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.Shadows;
import org.robolectric.annotation.Config;
import org.robolectric.annotation.GraphicsMode;

import java.io.FileOutputStream;
import java.lang.reflect.Method;

/** Drives the real screen against a trial server. Needs STATION_URL and STATION_TOKEN; sticker 04A1B2C3D4E580 is assigned there. */
@RunWith(RobolectricTestRunner.class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = 34, qualifiers = "w411dp-h800dp-xhdpi")
public class StationTest {
    private static final byte[] KNOWN = { 0x04, (byte) 0xA1, (byte) 0xB2, (byte) 0xC3, (byte) 0xD4, (byte) 0xE5, (byte) 0x80 };
    private static final byte[] UNKNOWN = { 0x04, 1, 2, 3, 4, 5, 6 };
    private SharedPreferences prefs;

    @Before public void setUp() {
        Assume.assumeNotNull(System.getenv("STATION_URL"));
        prefs = RuntimeEnvironment.getApplication().getSharedPreferences("station", Context.MODE_PRIVATE);
    }

    private static Tag tag(byte[] id) throws Exception {
        for (Method m : Tag.class.getMethods()) if (m.getName().equals("createMockTag"))
            return (Tag) (m.getParameterCount() == 4 ? m.invoke(null, id, new int[0], new Bundle[0], 0L) : m.invoke(null, id, new int[0], new Bundle[0]));
        throw new IllegalStateException();
    }

    private static String words(View v) {
        if (v.getVisibility() != View.VISIBLE) return "";
        if (v instanceof TextView) return ((TextView) v).getText() + "|";
        StringBuilder s = new StringBuilder();
        if (v instanceof ViewGroup) for (int i = 0; i < ((ViewGroup) v).getChildCount(); i++) s.append(words(((ViewGroup) v).getChildAt(i)));
        return s.toString();
    }

    private static String waitFor(Activity a, String text) throws Exception {
        String seen = "";
        for (int i = 0; i < 100; i++) {
            Shadows.shadowOf(Looper.getMainLooper()).idle();
            seen = words(a.getWindow().getDecorView());
            if (seen.contains(text)) return seen;
            Thread.sleep(50);
        }
        throw new AssertionError("expected '" + text + "', saw: " + seen);
    }

    private static void picture(Activity a, String name) throws Exception {
        View v = a.getWindow().getDecorView();
        Bitmap b = Bitmap.createBitmap(v.getWidth(), v.getHeight(), Bitmap.Config.ARGB_8888);
        v.draw(new Canvas(b));
        try (FileOutputStream f = new FileOutputStream(System.getenv("STATION_SHOTS") + "/" + name + ".png")) { b.compress(Bitmap.CompressFormat.PNG, 100, f); }
    }

    @Test public void setupScreen() throws Exception {
        MainActivity a = Robolectric.setupActivity(MainActivity.class);
        waitFor(a, "חיבור העמדה");
        picture(a, "setup");
    }

    @Test public void reportsAndSurvivesALostConnection() throws Exception {
        String url = System.getenv("STATION_URL");
        prefs.edit().putString("base", url).putString("token", System.getenv("STATION_TOKEN")).putString("pin", "1234").commit();
        MainActivity a = Robolectric.setupActivity(MainActivity.class);
        waitFor(a, "מחובר");
        picture(a, "idle");
        a.onTagDiscovered(tag(KNOWN));
        assertTrue(waitFor(a, "הדיווח נקלט").contains("תלמיד ניסיון 1"));
        picture(a, "ok");
        a.onTagDiscovered(tag(UNKNOWN));
        waitFor(a, "המדבקה לא מוכרת");
        picture(a, "unknown");
        a.onTagDiscovered(tag(KNOWN));
        waitFor(a, "כבר דיווחת");
        picture(a, "again");

        prefs.edit().putString("base", "http://127.0.0.1:9").commit(); // nothing listens there
        a.onTagDiscovered(tag(UNKNOWN));
        waitFor(a, "הדיווח נשמר");
        picture(a, "kept");
        assertEquals(1, new Api(a).waiting().length());
        prefs.edit().putString("base", url).commit();
        new Api(a).sendWaiting();
        assertEquals(0, new Api(a).waiting().length());
    }
}
