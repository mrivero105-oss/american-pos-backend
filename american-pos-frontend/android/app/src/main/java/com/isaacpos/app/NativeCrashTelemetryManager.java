package com.isaacpos.app;

import android.app.ActivityManager;
import android.app.ApplicationExitInfo;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.os.Build;
import androidx.core.content.pm.PackageInfoCompat;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;
import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.PrintWriter;
import java.io.StringWriter;
import java.nio.charset.StandardCharsets;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Capturador ligero de crashes nativos Android y eventos ANR/LMK (ApplicationExitInfo API 30+).
 * Persiste los reportes de forma privada en filesDir para envío sanitizado en el siguiente arranque
 * y desofuscación con mapping.txt R8.
 */
final class NativeCrashTelemetryManager {

    private static final String CRASH_FILE_NAME = "isaac_native_crash_reports.json";
    private static final String PREFS_NAME = "isaac_crash_telemetry_prefs";
    private static final String KEY_LAST_EXIT_TS = "last_exit_info_ts";
    private static final int MAX_STORED_REPORTS = 10;
    private static final int MAX_STACK_CHARS = 3500;

    private static final Object FILE_LOCK = new Object();
    private static volatile boolean handlerInstalled = false;

    private final Context appContext;
    private final ExecutorService ioExecutor;

    NativeCrashTelemetryManager(Context context, ExecutorService ioExecutor) {
        this.appContext = context.getApplicationContext();
        this.ioExecutor = ioExecutor;
        installUncaughtHandlerOnce(this.appContext);
    }

    static synchronized void installUncaughtHandlerOnce(final Context context) {
        if (handlerInstalled || context == null) return;
        final Context appCtx = context.getApplicationContext();
        final Thread.UncaughtExceptionHandler previous = Thread.getDefaultUncaughtExceptionHandler();
        Thread.setDefaultUncaughtExceptionHandler((thread, throwable) -> {
            try {
                persistCrashSync(appCtx, thread != null ? thread.getName() : "unknown", throwable);
            } catch (Exception ignored) {
                // Nunca bloquear la propagación del crash al handler del sistema
            }
            if (previous != null) {
                previous.uncaughtException(thread, throwable);
            }
        });
        handlerInstalled = true;
    }

    private static void persistCrashSync(Context ctx, String threadName, Throwable throwable) {
        synchronized (FILE_LOCK) {
            try {
                JSONArray reports = readReportsArray(ctx);
                JSONObject entry = new JSONObject();
                entry.put("id", UUID.randomUUID().toString());
                entry.put("type", "CRASH");
                entry.put("thread", threadName != null ? threadName : "unknown");
                entry.put("message", throwable != null && throwable.getMessage() != null
                    ? truncate(throwable.getMessage(), 400)
                    : (throwable != null ? throwable.getClass().getName() : "Unknown Throwable"));
                entry.put("stack", formatStackTrace(throwable));
                entry.put("model", Build.MANUFACTURER + " " + Build.MODEL);
                entry.put("sdkInt", Build.VERSION.SDK_INT);
                entry.put("apkVersionCode", readVersionCode(ctx));
                entry.put("distribution", BuildConfig.DISTRIBUTION_CHANNEL);
                entry.put("timestamp", System.currentTimeMillis());

                reports.put(entry);
                writeReportsArray(ctx, trimReports(reports));
            } catch (Exception ignored) {}
        }
    }

    static void recordNonFatalEventSync(Context ctx, String type, String message, String stack) {
        if (ctx == null) return;
        synchronized (FILE_LOCK) {
            try {
                Context appCtx = ctx.getApplicationContext();
                JSONArray reports = readReportsArray(appCtx);
                JSONObject entry = new JSONObject();
                entry.put("id", UUID.randomUUID().toString());
                entry.put("type", type != null && !type.isEmpty() ? type : "NON_FATAL");
                entry.put("thread", Thread.currentThread().getName());
                entry.put("message", truncate(message != null ? message : "Non-fatal native event", 400));
                entry.put("stack", truncate(stack != null ? stack : "", MAX_STACK_CHARS));
                entry.put("model", Build.MANUFACTURER + " " + Build.MODEL);
                entry.put("sdkInt", Build.VERSION.SDK_INT);
                entry.put("apkVersionCode", readVersionCode(appCtx));
                entry.put("distribution", BuildConfig.DISTRIBUTION_CHANNEL);
                entry.put("timestamp", System.currentTimeMillis());

                reports.put(entry);
                writeReportsArray(appCtx, trimReports(reports));
            } catch (Exception ignored) {}
        }
    }

    /**
     * Patrón PEEK (sin pérdida): lee crashes pendientes + ApplicationExitInfo nuevos,
     * garantiza un id único por reporte y los mantiene persistidos en disco hasta recibir ACK explícito.
     */
    void peekNativeCrashReports(PluginCall call) {
        ioExecutor.execute(() -> {
            try {
                JSArray jsReports = new JSArray();
                synchronized (FILE_LOCK) {
                    JSONArray combined = readReportsArray(appContext);
                    int beforeExitAppend = combined.length();
                    appendHistoricalExitReasons(combined);
                    boolean mutated = combined.length() != beforeExitAppend;
                    for (int i = 0; i < combined.length(); i++) {
                        JSONObject item = combined.optJSONObject(i);
                        if (item != null) {
                            if (item.optString("id", "").isEmpty()) {
                                item.put("id", UUID.randomUUID().toString());
                                mutated = true;
                            }
                            jsReports.put(item);
                        }
                    }
                    if (mutated) {
                        writeReportsArray(appContext, trimReports(combined));
                    }
                }
                JSObject res = new JSObject();
                res.put("reports", jsReports);
                res.put("count", jsReports.length());
                call.resolve(res);
            } catch (Exception e) {
                call.reject("Error leyendo reportes de crash nativo (peek): " + e.getMessage());
            }
        });
    }

    /**
     * Patrón ACK: elimina únicamente los reportes cuyos IDs fueron entregados y confirmados
     * por el servidor PC o por Supabase cloud_telemetria_movil.
     */
    void ackNativeCrashReports(PluginCall call) {
        ioExecutor.execute(() -> {
            try {
                JSArray idsArr = call.getArray("ids");
                Set<String> ackIds = new HashSet<>();
                if (idsArr != null) {
                    for (int i = 0; i < idsArr.length(); i++) {
                        String id = idsArr.optString(i, "").trim();
                        if (!id.isEmpty()) {
                            ackIds.add(id);
                        }
                    }
                }
                int acknowledged = 0;
                int remaining = 0;
                synchronized (FILE_LOCK) {
                    JSONArray existing = readReportsArray(appContext);
                    JSONArray kept = new JSONArray();
                    for (int i = 0; i < existing.length(); i++) {
                        JSONObject item = existing.optJSONObject(i);
                        if (item == null) continue;
                        String id = item.optString("id", "").trim();
                        if (!id.isEmpty() && ackIds.contains(id)) {
                            acknowledged++;
                        } else {
                            kept.put(item);
                        }
                    }
                    remaining = kept.length();
                    if (acknowledged > 0) {
                        writeReportsArray(appContext, trimReports(kept));
                    }
                }
                JSObject res = new JSObject();
                res.put("acknowledged", acknowledged);
                res.put("remaining", remaining);
                call.resolve(res);
            } catch (Exception e) {
                call.reject("Error confirmando reportes de crash nativo (ack): " + e.getMessage());
            }
        });
    }

    void consumeNativeCrashReports(PluginCall call) {
        ioExecutor.execute(() -> {
            try {
                JSArray jsReports = new JSArray();
                synchronized (FILE_LOCK) {
                    JSONArray combined = readReportsArray(appContext);
                    appendHistoricalExitReasons(combined);
                    writeReportsArray(appContext, new JSONArray());

                    for (int i = 0; i < combined.length(); i++) {
                        JSONObject item = combined.optJSONObject(i);
                        if (item != null) {
                            if (item.optString("id", "").isEmpty()) {
                                item.put("id", UUID.randomUUID().toString());
                            }
                            jsReports.put(item);
                        }
                    }
                }
                JSObject res = new JSObject();
                res.put("reports", jsReports);
                res.put("count", jsReports.length());
                call.resolve(res);
            } catch (Exception e) {
                call.reject("Error consumiendo reportes de crash nativo: " + e.getMessage());
            }
        });
    }

    private void appendHistoricalExitReasons(JSONArray target) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            return;
        }
        try {
            ActivityManager am = (ActivityManager) appContext.getSystemService(Context.ACTIVITY_SERVICE);
            if (am == null) return;
            SharedPreferences prefs = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            long lastSeenTs = prefs.getLong(KEY_LAST_EXIT_TS, 0L);
            long maxTs = lastSeenTs;

            List<ApplicationExitInfo> exits = am.getHistoricalProcessExitReasons(appContext.getPackageName(), 0, 5);
            if (exits == null) return;

            for (ApplicationExitInfo info : exits) {
                if (info == null) continue;
                long ts = info.getTimestamp();
                if (ts <= lastSeenTs) continue;
                if (ts > maxTs) maxTs = ts;

                int reason = info.getReason();
                String mappedType = null;
                if (reason == ApplicationExitInfo.REASON_ANR) {
                    mappedType = "ANR";
                } else if (reason == ApplicationExitInfo.REASON_LOW_MEMORY || reason == ApplicationExitInfo.REASON_EXCESSIVE_RESOURCE_USAGE) {
                    mappedType = "LOW_MEMORY";
                } else if (reason == ApplicationExitInfo.REASON_CRASH_NATIVE) {
                    mappedType = "CRASH_NATIVE";
                }
                if (mappedType == null) continue;

                JSONObject entry = new JSONObject();
                entry.put("id", "exit-" + mappedType.toLowerCase(java.util.Locale.US) + "-" + ts);
                entry.put("type", mappedType);
                entry.put("message", truncate(info.getDescription() != null ? info.getDescription() : mappedType, 400));
                entry.put("stack", readBoundedTraceStream(info));
                entry.put("model", Build.MANUFACTURER + " " + Build.MODEL);
                entry.put("sdkInt", Build.VERSION.SDK_INT);
                entry.put("apkVersionCode", readVersionCode(appContext));
                entry.put("distribution", BuildConfig.DISTRIBUTION_CHANNEL);
                entry.put("timestamp", ts);
                target.put(entry);
            }

            if (maxTs > lastSeenTs) {
                prefs.edit().putLong(KEY_LAST_EXIT_TS, maxTs).apply();
            }
        } catch (Exception ignored) {}
    }

    private static String readBoundedTraceStream(ApplicationExitInfo info) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return "";
        try (InputStream is = info.getTraceInputStream()) {
            if (is == null) return "";
            BufferedReader reader = new BufferedReader(new InputStreamReader(is, StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder();
            String line;
            while ((line = reader.readLine()) != null && sb.length() < MAX_STACK_CHARS) {
                sb.append(line).append('\n');
            }
            return truncate(sb.toString(), MAX_STACK_CHARS);
        } catch (Exception ignored) {
            return "";
        }
    }

    private static long readVersionCode(Context ctx) {
        try {
            PackageInfo pi = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0);
            return PackageInfoCompat.getLongVersionCode(pi);
        } catch (Exception ignored) {
            return 0L;
        }
    }

    private static String formatStackTrace(Throwable t) {
        if (t == null) return "";
        StringWriter sw = new StringWriter();
        t.printStackTrace(new PrintWriter(sw));
        return truncate(sw.toString(), MAX_STACK_CHARS);
    }

    static String truncate(String s, int maxLen) {
        if (s == null || maxLen <= 0) return "";
        return s.length() <= maxLen ? s : s.substring(0, maxLen);
    }

    static List<String> retainUnackedIds(List<String> existingIds, Set<String> ackIds) {
        java.util.ArrayList<String> remaining = new java.util.ArrayList<>();
        if (existingIds == null) return remaining;
        for (String id : existingIds) {
            if (id == null || id.trim().isEmpty()) continue;
            if (ackIds == null || !ackIds.contains(id.trim())) {
                remaining.add(id.trim());
            }
        }
        return remaining;
    }

    static List<String> trimIdWindow(List<String> ids, int maxItems) {
        if (ids == null || maxItems <= 0) return new java.util.ArrayList<>();
        if (ids.size() <= maxItems) return new java.util.ArrayList<>(ids);
        return new java.util.ArrayList<>(ids.subList(ids.size() - maxItems, ids.size()));
    }

    private static JSONArray readReportsArray(Context ctx) {
        File file = new File(ctx.getFilesDir(), CRASH_FILE_NAME);
        if (!file.exists()) return new JSONArray();
        try (FileInputStream fis = new FileInputStream(file)) {
            byte[] buf = new byte[(int) Math.min(file.length(), 131072L)];
            int read = fis.read(buf);
            if (read <= 0) return new JSONArray();
            return new JSONArray(new String(buf, 0, read, StandardCharsets.UTF_8));
        } catch (Exception ignored) {
            return new JSONArray();
        }
    }

    private static JSONArray trimReports(JSONArray src) {
        if (src.length() <= MAX_STORED_REPORTS) return src;
        JSONArray trimmed = new JSONArray();
        for (int i = src.length() - MAX_STORED_REPORTS; i < src.length(); i++) {
            trimmed.put(src.opt(i));
        }
        return trimmed;
    }

    private static void writeReportsArray(Context ctx, JSONArray arr) {
        File file = new File(ctx.getFilesDir(), CRASH_FILE_NAME);
        try (FileOutputStream fos = new FileOutputStream(file, false)) {
            fos.write(arr.toString().getBytes(StandardCharsets.UTF_8));
            fos.flush();
        } catch (Exception ignored) {}
    }
}
