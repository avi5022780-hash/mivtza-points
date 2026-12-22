package il.mivtza.station;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/** The server connection, the station's key, and the reports waiting to be sent. Call it off the main thread. */
class Api {
    /** The server answered and refused. */
    static class Refused extends Exception {
        final int status;
        Refused(int status, String message) { super(message); this.status = status; }
    }

    private final SharedPreferences prefs;

    Api(Context c) { prefs = c.getSharedPreferences("station", Context.MODE_PRIVATE); }

    boolean paired() { return !prefs.getString("token", "").isEmpty(); }
    String get(String key) { return prefs.getString(key, ""); }

    void pair(String address, String code, String pin) throws IOException, Refused, JSONException {
        String base = address.trim().replaceAll("^http://", "https://");
        if (!base.startsWith("https://")) base = "https://" + base;
        base = base.replaceAll("^(https://[^/#?]+).*$", "$1");
        JSONObject r = call(base, null, "POST", "/station/api/pair", new JSONObject().put("code", code));
        prefs.edit().putString("base", base).putString("token", r.getString("token")).putString("name", r.getString("name"))
            .putString("pin", pin).commit();
    }

    void unpair() { prefs.edit().remove("token").remove("logo").commit(); }

    JSONObject state(boolean withLogo) throws IOException, Refused, JSONException {
        JSONObject r = call(get("base"), get("token"), "GET", "/station/api/state" + (withLogo ? "?logo=1" : ""), null);
        if (withLogo) prefs.edit().putString("logo", r.optString("logo")).apply();
        return r;
    }

    JSONObject scan(JSONObject report) throws IOException, Refused, JSONException {
        return call(get("base"), get("token"), "POST", "/station/api/scan", report);
    }

    // ----- reports kept while there is no connection -----

    synchronized JSONArray waiting() {
        try { return new JSONArray(prefs.getString("queue", "[]")); } catch (JSONException e) { return new JSONArray(); }
    }

    synchronized void keep(JSONObject report) {
        prefs.edit().putString("queue", waiting().put(report).toString()).commit();
    }

    private synchronized void dropFirst() {
        JSONArray q = waiting();
        q.remove(0);
        prefs.edit().putString("queue", q.toString()).commit();
    }

    /** Sends what is waiting, oldest first. Each report has its own id, so sending it twice does no harm. */
    void sendWaiting() throws IOException, Refused, JSONException {
        for (JSONArray q = waiting(); q.length() > 0; q = waiting()) {
            try {
                scan(q.getJSONObject(0));
            } catch (Refused e) {
                if (e.status != 400) throw e; // a report the server can never accept must not block the rest
            }
            dropFirst();
        }
    }

    private static JSONObject call(String base, String token, String method, String path, JSONObject body)
            throws IOException, Refused, JSONException {
        HttpURLConnection c = (HttpURLConnection) new URL(base + path).openConnection();
        try {
            c.setRequestMethod(method);
            c.setConnectTimeout(5000);
            c.setReadTimeout(7000);
            c.setInstanceFollowRedirects(false);
            if (token != null) c.setRequestProperty("Authorization", "Bearer " + token);
            if (body != null) {
                c.setDoOutput(true);
                c.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                c.getOutputStream().write(body.toString().getBytes(StandardCharsets.UTF_8));
            }
            int status = c.getResponseCode();
            String text = read(status < 400 ? c.getInputStream() : c.getErrorStream());
            // Anything that is not an answer of our server (a gateway page, a filter, a restart) counts as no connection.
            JSONObject json;
            try { json = new JSONObject(text); } catch (JSONException e) { throw new IOException("no answer from the server: " + status); }
            if (status >= 500 || status == 429 && token != null) throw new IOException("server error " + status);
            if (status != 200) throw new Refused(status, json.optString("error", "הבקשה נדחתה"));
            return json;
        } finally {
            c.disconnect();
        }
    }

    private static String read(InputStream in) throws IOException {
        if (in == null) return "";
        try (InputStream s = in) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            for (int n; (n = s.read(buf)) > 0; ) out.write(buf, 0, n);
            return out.toString("UTF-8");
        }
    }
}
