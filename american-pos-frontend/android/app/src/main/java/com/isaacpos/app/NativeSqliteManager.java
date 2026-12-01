package com.isaacpos.app;

import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;
import android.database.sqlite.SQLiteStatement;
import android.os.Build;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import org.json.JSONObject;

/**
 * Motor SQLite nativo Android en modo WAL con transacciones ACID precompiladas,
 * cifrado transparente en reposo AES-256-GCM (DEK en AndroidKeyStore / StrongBox)
 * y cola serial dedicada para persistencia offline sin bloqueo del WebView.
 */
final class NativeSqliteManager {

    private static final String SQLITE_DB_NAME = "IsaacPosNativeStorage.db";
    private static final int SQLITE_DB_VERSION = 1;
    private static final String KEYSTORE_PROVIDER = "AndroidKeyStore";
    private static final String SQLITE_DEK_ALIAS = "isaac_pos_sqlite_dek_v1";
    private static final String AES_GCM_TRANSFORMATION = "AES/GCM/NoPadding";
    private static final String ENC_PREFIX_V1 = "enc:v1:";
    private static final int GCM_TAG_BITS = 128;

    private static PosNativeSqliteHelper sqliteHelperInstance = null;

    private final Context appContext;
    private final ExecutorService sqliteExecutor = Executors.newSingleThreadExecutor();
    private volatile SecretKey cachedDek = null;
    private volatile boolean strongBoxBacked = false;

    NativeSqliteManager(Context context) {
        this.appContext = context.getApplicationContext();
    }

    private synchronized SecretKey getOrCreateSqliteDek() {
        if (cachedDek != null) {
            return cachedDek;
        }
        try {
            KeyStore ks = KeyStore.getInstance(KEYSTORE_PROVIDER);
            ks.load(null);
            if (ks.containsAlias(SQLITE_DEK_ALIAS)) {
                KeyStore.Entry entry = ks.getEntry(SQLITE_DEK_ALIAS, null);
                if (entry instanceof KeyStore.SecretKeyEntry) {
                    cachedDek = ((KeyStore.SecretKeyEntry) entry).getSecretKey();
                    return cachedDek;
                }
            }
            KeyGenerator keyGenerator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE_PROVIDER);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                try {
                    KeyGenParameterSpec strongBoxSpec = new KeyGenParameterSpec.Builder(
                        SQLITE_DEK_ALIAS,
                        KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT
                    )
                        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                        .setKeySize(256)
                        .setRandomizedEncryptionRequired(true)
                        .setIsStrongBoxBacked(true)
                        .build();
                    keyGenerator.init(strongBoxSpec);
                    cachedDek = keyGenerator.generateKey();
                    strongBoxBacked = true;
                    return cachedDek;
                } catch (Exception ignored) {
                    // Fallback transparente a TEE estándar cuando el dispositivo no dispone de chip StrongBox
                }
            }
            KeyGenParameterSpec teeSpec = new KeyGenParameterSpec.Builder(
                SQLITE_DEK_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .setRandomizedEncryptionRequired(true)
                .build();
            keyGenerator.init(teeSpec);
            cachedDek = keyGenerator.generateKey();
            strongBoxBacked = false;
            return cachedDek;
        } catch (Exception ignored) {
            return null;
        }
    }

    private String encryptPayload(String plainJson) {
        if (plainJson == null || plainJson.isEmpty()) return "";
        if (plainJson.startsWith(ENC_PREFIX_V1)) return plainJson;
        SecretKey dek = getOrCreateSqliteDek();
        if (dek == null) return plainJson;
        try {
            Cipher cipher = Cipher.getInstance(AES_GCM_TRANSFORMATION);
            cipher.init(Cipher.ENCRYPT_MODE, dek);
            byte[] iv = cipher.getIV();
            byte[] cipherBytes = cipher.doFinal(plainJson.getBytes(StandardCharsets.UTF_8));
            return ENC_PREFIX_V1
                + Base64.encodeToString(iv, Base64.NO_WRAP)
                + ":"
                + Base64.encodeToString(cipherBytes, Base64.NO_WRAP);
        } catch (Exception ignored) {
            return plainJson;
        }
    }

    private String decryptPayload(String storedPayload) {
        if (storedPayload == null || storedPayload.isEmpty()) return null;
        if (!storedPayload.startsWith(ENC_PREFIX_V1)) {
            // Compatibilidad transparente con registros legados en JSON plano
            return storedPayload;
        }
        SecretKey dek = getOrCreateSqliteDek();
        if (dek == null) return null;
        try {
            String body = storedPayload.substring(ENC_PREFIX_V1.length());
            int sep = body.indexOf(':');
            if (sep <= 0) return null;
            byte[] iv = Base64.decode(body.substring(0, sep), Base64.NO_WRAP);
            byte[] cipherBytes = Base64.decode(body.substring(sep + 1), Base64.NO_WRAP);
            Cipher cipher = Cipher.getInstance(AES_GCM_TRANSFORMATION);
            cipher.init(Cipher.DECRYPT_MODE, dek, new GCMParameterSpec(GCM_TAG_BITS, iv));
            byte[] plainBytes = cipher.doFinal(cipherBytes);
            return new String(plainBytes, StandardCharsets.UTF_8);
        } catch (Exception ignored) {
            return null;
        }
    }

    private static synchronized PosNativeSqliteHelper getSqliteHelper(Context context) {
        if (sqliteHelperInstance == null) {
            sqliteHelperInstance = new PosNativeSqliteHelper(context.getApplicationContext());
        }
        return sqliteHelperInstance;
    }

    private static final class PosNativeSqliteHelper extends SQLiteOpenHelper {
        PosNativeSqliteHelper(Context context) {
            super(context, SQLITE_DB_NAME, null, SQLITE_DB_VERSION);
            setWriteAheadLoggingEnabled(true);
        }

        @Override
        public void onConfigure(SQLiteDatabase db) {
            super.onConfigure(db);
            try {
                db.enableWriteAheadLogging();
            } catch (Exception ignored) {}
            try {
                db.execSQL("PRAGMA synchronous = FULL;");
                db.execSQL("PRAGMA temp_store = MEMORY;");
            } catch (Exception ignored) {}
        }

        @Override
        public void onCreate(SQLiteDatabase db) {
            db.execSQL(
                "CREATE TABLE IF NOT EXISTS kv_records (" +
                "store_name TEXT NOT NULL, " +
                "record_id TEXT NOT NULL, " +
                "json_payload TEXT NOT NULL, " +
                "status TEXT, " +
                "search_text TEXT, " +
                "updated_at INTEGER NOT NULL, " +
                "PRIMARY KEY (store_name, record_id)" +
                ");"
            );
            db.execSQL("CREATE INDEX IF NOT EXISTS idx_kv_store_status ON kv_records(store_name, status);");
            db.execSQL("CREATE INDEX IF NOT EXISTS idx_kv_store_search ON kv_records(store_name, search_text);");
        }

        @Override
        public void onUpgrade(SQLiteDatabase db, int oldVersion, int newVersion) {
            onCreate(db);
        }
    }

    void put(PluginCall call) {
        final String storeName = call.getString("storeName");
        final String recordId = call.getString("recordId");
        final String jsonPayload = call.getString("jsonPayload");
        final String status = call.getString("status", "");
        final String searchText = call.getString("searchText", "");

        if (storeName == null || recordId == null || jsonPayload == null) {
            call.reject("Parámetros incompletos para sqlitePut");
            return;
        }

        sqliteExecutor.execute(() -> {
            SQLiteDatabase db = null;
            SQLiteStatement stmt = null;
            try {
                db = getSqliteHelper(appContext).getWritableDatabase();
                db.beginTransactionNonExclusive();
                stmt = db.compileStatement(
                    "INSERT OR REPLACE INTO kv_records (store_name, record_id, json_payload, status, search_text, updated_at) VALUES (?, ?, ?, ?, ?, ?);"
                );
                stmt.bindString(1, storeName);
                stmt.bindString(2, recordId);
                stmt.bindString(3, encryptPayload(jsonPayload));
                stmt.bindString(4, status != null ? status : "");
                stmt.bindString(5, searchText != null ? searchText.toLowerCase(Locale.ROOT) : "");
                stmt.bindLong(6, System.currentTimeMillis());
                stmt.executeInsert();
                db.setTransactionSuccessful();

                JSObject res = new JSObject();
                res.put("success", true);
                res.put("recordId", recordId);
                call.resolve(res);
            } catch (Exception e) {
                call.reject("Error en sqlitePut: " + e.getMessage());
            } finally {
                if (stmt != null) {
                    try { stmt.close(); } catch (Exception ignored) {}
                }
                if (db != null && db.inTransaction()) {
                    try { db.endTransaction(); } catch (Exception ignored) {}
                }
            }
        });
    }

    void putBatch(PluginCall call) {
        final String storeName = call.getString("storeName");
        final JSArray records = call.getArray("records");

        if (storeName == null || records == null) {
            call.reject("Parámetros incompletos para sqlitePutBatch");
            return;
        }

        sqliteExecutor.execute(() -> {
            SQLiteDatabase db = null;
            SQLiteStatement stmt = null;
            try {
                db = getSqliteHelper(appContext).getWritableDatabase();
                db.beginTransactionNonExclusive();
                stmt = db.compileStatement(
                    "INSERT OR REPLACE INTO kv_records (store_name, record_id, json_payload, status, search_text, updated_at) VALUES (?, ?, ?, ?, ?, ?);"
                );
                long now = System.currentTimeMillis();
                int count = records.length();
                for (int i = 0; i < count; i++) {
                    JSONObject item = records.optJSONObject(i);
                    if (item == null) continue;
                    String id = item.optString("k", "");
                    String payload = item.optString("v", "");
                    if (id.isEmpty() || payload.isEmpty()) continue;
                    String status = item.optString("s", "");
                    String search = item.optString("q", "");

                    stmt.clearBindings();
                    stmt.bindString(1, storeName);
                    stmt.bindString(2, id);
                    stmt.bindString(3, encryptPayload(payload));
                    stmt.bindString(4, status);
                    stmt.bindString(5, search.toLowerCase(Locale.ROOT));
                    stmt.bindLong(6, now);
                    stmt.executeInsert();
                }
                db.setTransactionSuccessful();
                JSObject res = new JSObject();
                res.put("success", true);
                res.put("count", count);
                call.resolve(res);
            } catch (Exception e) {
                call.reject("Error en sqlitePutBatch: " + e.getMessage());
            } finally {
                if (stmt != null) {
                    try { stmt.close(); } catch (Exception ignored) {}
                }
                if (db != null && db.inTransaction()) {
                    try { db.endTransaction(); } catch (Exception ignored) {}
                }
            }
        });
    }

    void replaceAllAtomic(PluginCall call) {
        final String storeName = call.getString("storeName");
        final JSArray records = call.getArray("records");

        if (storeName == null || records == null) {
            call.reject("Parámetros incompletos para sqliteReplaceAllAtomic");
            return;
        }

        sqliteExecutor.execute(() -> {
            SQLiteDatabase db = null;
            SQLiteStatement delStmt = null;
            SQLiteStatement insStmt = null;
            try {
                db = getSqliteHelper(appContext).getWritableDatabase();
                db.beginTransactionNonExclusive();

                delStmt = db.compileStatement("DELETE FROM kv_records WHERE store_name = ?;");
                delStmt.bindString(1, storeName);
                delStmt.executeUpdateDelete();

                insStmt = db.compileStatement(
                    "INSERT OR REPLACE INTO kv_records (store_name, record_id, json_payload, status, search_text, updated_at) VALUES (?, ?, ?, ?, ?, ?);"
                );
                long now = System.currentTimeMillis();
                int count = records.length();
                for (int i = 0; i < count; i++) {
                    JSONObject item = records.optJSONObject(i);
                    if (item == null) continue;
                    String id = item.optString("k", "");
                    String payload = item.optString("v", "");
                    if (id.isEmpty() || payload.isEmpty()) continue;
                    String status = item.optString("s", "");
                    String search = item.optString("q", "");

                    insStmt.clearBindings();
                    insStmt.bindString(1, storeName);
                    insStmt.bindString(2, id);
                    insStmt.bindString(3, encryptPayload(payload));
                    insStmt.bindString(4, status);
                    insStmt.bindString(5, search.toLowerCase(Locale.ROOT));
                    insStmt.bindLong(6, now);
                    insStmt.executeInsert();
                }

                db.setTransactionSuccessful();
                JSObject res = new JSObject();
                res.put("success", true);
                res.put("count", count);
                call.resolve(res);
            } catch (Exception e) {
                call.reject("Error en sqliteReplaceAllAtomic: " + e.getMessage());
            } finally {
                if (delStmt != null) {
                    try { delStmt.close(); } catch (Exception ignored) {}
                }
                if (insStmt != null) {
                    try { insStmt.close(); } catch (Exception ignored) {}
                }
                if (db != null && db.inTransaction()) {
                    try { db.endTransaction(); } catch (Exception ignored) {}
                }
            }
        });
    }

    void getAll(PluginCall call) {
        final String storeName = call.getString("storeName");
        if (storeName == null) {
            call.reject("storeName requerido en sqliteGetAll");
            return;
        }

        sqliteExecutor.execute(() -> {
            Cursor cursor = null;
            try {
                SQLiteDatabase db = getSqliteHelper(appContext).getReadableDatabase();
                cursor = db.rawQuery(
                    "SELECT json_payload FROM kv_records WHERE store_name = ?;",
                    new String[] { storeName }
                );
                StringBuilder sb = new StringBuilder(Math.max(64, cursor.getCount() * 160));
                sb.append('[');
                boolean first = true;
                while (cursor.moveToNext()) {
                    String payload = decryptPayload(cursor.getString(0));
                    if (payload == null || payload.isEmpty()) continue;
                    if (!first) sb.append(',');
                    sb.append(payload);
                    first = false;
                }
                sb.append(']');

                JSObject res = new JSObject();
                res.put("jsonArray", sb.toString());
                res.put("count", cursor.getCount());
                call.resolve(res);
            } catch (Exception e) {
                call.reject("Error en sqliteGetAll: " + e.getMessage());
            } finally {
                if (cursor != null) {
                    try { cursor.close(); } catch (Exception ignored) {}
                }
            }
        });
    }

    void getById(PluginCall call) {
        final String storeName = call.getString("storeName");
        final String recordId = call.getString("recordId");
        if (storeName == null || recordId == null) {
            call.reject("Parámetros incompletos en sqliteGetById");
            return;
        }

        sqliteExecutor.execute(() -> {
            Cursor cursor = null;
            try {
                SQLiteDatabase db = getSqliteHelper(appContext).getReadableDatabase();
                cursor = db.rawQuery(
                    "SELECT json_payload FROM kv_records WHERE store_name = ? AND record_id = ? LIMIT 1;",
                    new String[] { storeName, recordId }
                );
                String jsonPayload = null;
                if (cursor.moveToFirst()) {
                    jsonPayload = decryptPayload(cursor.getString(0));
                }
                JSObject res = new JSObject();
                res.put("jsonPayload", jsonPayload);
                call.resolve(res);
            } catch (Exception e) {
                call.reject("Error en sqliteGetById: " + e.getMessage());
            } finally {
                if (cursor != null) {
                    try { cursor.close(); } catch (Exception ignored) {}
                }
            }
        });
    }

    void getByStatus(PluginCall call) {
        final String storeName = call.getString("storeName");
        final String status = call.getString("status");
        if (storeName == null || status == null) {
            call.reject("Parámetros incompletos en sqliteGetByStatus");
            return;
        }

        sqliteExecutor.execute(() -> {
            Cursor cursor = null;
            try {
                SQLiteDatabase db = getSqliteHelper(appContext).getReadableDatabase();
                cursor = db.rawQuery(
                    "SELECT json_payload FROM kv_records WHERE store_name = ? AND status = ?;",
                    new String[] { storeName, status }
                );
                StringBuilder sb = new StringBuilder(Math.max(64, cursor.getCount() * 160));
                sb.append('[');
                boolean first = true;
                while (cursor.moveToNext()) {
                    String payload = decryptPayload(cursor.getString(0));
                    if (payload == null || payload.isEmpty()) continue;
                    if (!first) sb.append(',');
                    sb.append(payload);
                    first = false;
                }
                sb.append(']');

                JSObject res = new JSObject();
                res.put("jsonArray", sb.toString());
                res.put("count", cursor.getCount());
                call.resolve(res);
            } catch (Exception e) {
                call.reject("Error en sqliteGetByStatus: " + e.getMessage());
            } finally {
                if (cursor != null) {
                    try { cursor.close(); } catch (Exception ignored) {}
                }
            }
        });
    }

    void delete(PluginCall call) {
        final String storeName = call.getString("storeName");
        final String recordId = call.getString("recordId");
        if (storeName == null || recordId == null) {
            call.reject("Parámetros incompletos en sqliteDelete");
            return;
        }

        sqliteExecutor.execute(() -> {
            SQLiteStatement stmt = null;
            try {
                SQLiteDatabase db = getSqliteHelper(appContext).getWritableDatabase();
                stmt = db.compileStatement(
                    "DELETE FROM kv_records WHERE store_name = ? AND record_id = ?;"
                );
                stmt.bindString(1, storeName);
                stmt.bindString(2, recordId);
                int deleted = stmt.executeUpdateDelete();

                JSObject res = new JSObject();
                res.put("success", true);
                res.put("deleted", deleted);
                call.resolve(res);
            } catch (Exception e) {
                call.reject("Error en sqliteDelete: " + e.getMessage());
            } finally {
                if (stmt != null) {
                    try { stmt.close(); } catch (Exception ignored) {}
                }
            }
        });
    }

    void clear(PluginCall call) {
        final String storeName = call.getString("storeName");
        if (storeName == null) {
            call.reject("storeName requerido en sqliteClear");
            return;
        }

        sqliteExecutor.execute(() -> {
            SQLiteStatement stmt = null;
            try {
                SQLiteDatabase db = getSqliteHelper(appContext).getWritableDatabase();
                stmt = db.compileStatement("DELETE FROM kv_records WHERE store_name = ?;");
                stmt.bindString(1, storeName);
                int deleted = stmt.executeUpdateDelete();

                JSObject res = new JSObject();
                res.put("success", true);
                res.put("deleted", deleted);
                call.resolve(res);
            } catch (Exception e) {
                call.reject("Error en sqliteClear: " + e.getMessage());
            } finally {
                if (stmt != null) {
                    try { stmt.close(); } catch (Exception ignored) {}
                }
            }
        });
    }

    void getStats(PluginCall call) {
        sqliteExecutor.execute(() -> {
            Cursor cursor = null;
            try {
                SQLiteDatabase db = getSqliteHelper(appContext).getReadableDatabase();
                cursor = db.rawQuery(
                    "SELECT store_name, COUNT(*) FROM kv_records GROUP BY store_name;",
                    null
                );
                JSObject counts = new JSObject();
                int total = 0;
                while (cursor.moveToNext()) {
                    String sName = cursor.getString(0);
                    int cnt = cursor.getInt(1);
                    counts.put(sName, cnt);
                    total += cnt;
                }
                JSObject res = new JSObject();
                res.put("engine", "ANDROID_NATIVE_SQLITE_WAL");
                res.put("walEnabled", db.isWriteAheadLoggingEnabled());
                res.put("encryptedAtRest", getOrCreateSqliteDek() != null);
                res.put("cipher", "AES-256-GCM/AndroidKeyStore");
                res.put("strongBoxBacked", strongBoxBacked);
                res.put("totalRecords", total);
                res.put("stores", counts);
                call.resolve(res);
            } catch (Exception e) {
                call.reject("Error en sqliteGetStats: " + e.getMessage());
            } finally {
                if (cursor != null) {
                    try { cursor.close(); } catch (Exception ignored) {}
                }
            }
        });
    }

    void queryPage(PluginCall call) {
        final String storeName = call.getString("storeName");
        if (storeName == null) {
            call.reject("storeName requerido en sqliteQueryPage");
            return;
        }
        final String rawQuery = call.getString("query", "");
        final String rawStatus = call.getString("status", "");
        final int rawLimit = call.getInt("limit", 100);
        final int rawOffset = call.getInt("offset", 0);
        final int limit = Math.max(1, Math.min(500, rawLimit));
        final int offset = Math.max(0, rawOffset);

        sqliteExecutor.execute(() -> {
            Cursor cursor = null;
            Cursor countCursor = null;
            try {
                SQLiteDatabase db = getSqliteHelper(appContext).getReadableDatabase();
                StringBuilder where = new StringBuilder("store_name = ?");
                java.util.ArrayList<String> args = new java.util.ArrayList<>();
                args.add(storeName);

                if (rawStatus != null && !rawStatus.trim().isEmpty()) {
                    where.append(" AND status = ?");
                    args.add(rawStatus.trim());
                }
                if (rawQuery != null && !rawQuery.trim().isEmpty()) {
                    where.append(" AND (search_text LIKE ? OR record_id = ?)");
                    String qLower = rawQuery.trim().toLowerCase(Locale.ROOT);
                    args.add("%" + qLower + "%");
                    args.add(rawQuery.trim());
                }

                String[] baseArgs = args.toArray(new String[0]);
                countCursor = db.rawQuery("SELECT COUNT(*) FROM kv_records WHERE " + where + ";", baseArgs);
                int total = countCursor.moveToFirst() ? countCursor.getInt(0) : 0;

                String[] pageArgs = new String[baseArgs.length + 2];
                System.arraycopy(baseArgs, 0, pageArgs, 0, baseArgs.length);
                pageArgs[baseArgs.length] = String.valueOf(limit);
                pageArgs[baseArgs.length + 1] = String.valueOf(offset);

                cursor = db.rawQuery(
                    "SELECT json_payload FROM kv_records WHERE " + where + " ORDER BY updated_at DESC LIMIT ? OFFSET ?;",
                    pageArgs
                );
                StringBuilder sb = new StringBuilder(Math.max(64, cursor.getCount() * 160));
                sb.append('[');
                boolean first = true;
                int returned = 0;
                while (cursor.moveToNext()) {
                    String payload = decryptPayload(cursor.getString(0));
                    if (payload == null || payload.isEmpty()) continue;
                    if (!first) sb.append(',');
                    sb.append(payload);
                    first = false;
                    returned++;
                }
                sb.append(']');

                JSObject res = new JSObject();
                res.put("jsonArray", sb.toString());
                res.put("count", returned);
                res.put("total", total);
                res.put("limit", limit);
                res.put("offset", offset);
                res.put("hasMore", (offset + returned) < total);
                call.resolve(res);
            } catch (Exception e) {
                call.reject("Error en sqliteQueryPage: " + e.getMessage());
            } finally {
                if (countCursor != null) {
                    try { countCursor.close(); } catch (Exception ignored) {}
                }
                if (cursor != null) {
                    try { cursor.close(); } catch (Exception ignored) {}
                }
            }
        });
    }

    void count(PluginCall call) {
        final String storeName = call.getString("storeName");
        if (storeName == null) {
            call.reject("storeName requerido en sqliteCount");
            return;
        }
        final String rawStatus = call.getString("status", "");

        sqliteExecutor.execute(() -> {
            Cursor cursor = null;
            try {
                SQLiteDatabase db = getSqliteHelper(appContext).getReadableDatabase();
                if (rawStatus != null && !rawStatus.trim().isEmpty()) {
                    cursor = db.rawQuery(
                        "SELECT COUNT(*) FROM kv_records WHERE store_name = ? AND status = ?;",
                        new String[] { storeName, rawStatus.trim() }
                    );
                } else {
                    cursor = db.rawQuery(
                        "SELECT COUNT(*) FROM kv_records WHERE store_name = ?;",
                        new String[] { storeName }
                    );
                }
                int total = cursor.moveToFirst() ? cursor.getInt(0) : 0;
                JSObject res = new JSObject();
                res.put("count", total);
                call.resolve(res);
            } catch (Exception e) {
                call.reject("Error en sqliteCount: " + e.getMessage());
            } finally {
                if (cursor != null) {
                    try { cursor.close(); } catch (Exception ignored) {}
                }
            }
        });
    }

    void shutdown() {
        try {
            sqliteExecutor.shutdownNow();
        } catch (Exception ignored) {}
    }
}
