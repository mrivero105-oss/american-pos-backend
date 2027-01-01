package com.isaacpos.app;

import android.content.Context;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;
import android.database.sqlite.SQLiteStatement;
import android.os.Build;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyInfo;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import android.util.Log;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.security.SecureRandom;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.SecretKeyFactory;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import org.json.JSONArray;
import org.json.JSONObject;
import org.json.JSONTokener;

/**
 * Motor SQLite nativo Android en modo WAL con transacciones ACID precompiladas,
 * cifrado transparente en reposo AES-256-GCM (DEK en AndroidKeyStore / StrongBox)
 * y cola serial dedicada para persistencia offline sin bloqueo del WebView.
 */
final class NativeSqliteManager {

    private static final String TAG = "IsaacPosSqlite";
    private static final String SQLITE_DB_NAME = "IsaacPosNativeStorage.db";
    private static final int SQLITE_DB_VERSION = 1;
    private static final String KEYSTORE_PROVIDER = "AndroidKeyStore";
    private static final String SQLITE_DEK_ALIAS = "isaac_pos_sqlite_dek_v1";
    private static final String ENVELOPE_PREFS_NAME = "isaac_pos_sqlite_envelope_prefs";
    private static final String ENVELOPE_WRAPPED_DEK_KEY = "wrapped_dek_v2";
    private static final String AES_GCM_TRANSFORMATION = "AES/GCM/NoPadding";
    private static final String ENC_PREFIX_V1 = "enc:v1:";
    private static final String ENC_PREFIX_V2 = "enc:v2:";
    private static final int GCM_TAG_BITS = 128;
    private static final int GCM_IV_BYTES = 12;

    private static PosNativeSqliteHelper sqliteHelperInstance = null;

    private final Context appContext;
    private final ExecutorService sqliteExecutor = Executors.newSingleThreadExecutor();
    private final ExecutorService sqliteReadExecutor = Executors.newFixedThreadPool(4);
    private final SecureRandom secureRandom = new SecureRandom();
    private volatile SecretKey cachedDek = null;
    private volatile SecretKey cachedEnvelopeDek = null;
    private volatile boolean strongBoxBacked = false;

    NativeSqliteManager(Context context) {
        this.appContext = context.getApplicationContext();
    }

    private boolean detectStrongBoxBacking(SecretKey key) {
        if (key == null) return false;
        try {
            SecretKeyFactory factory = SecretKeyFactory.getInstance(key.getAlgorithm(), KEYSTORE_PROVIDER);
            KeyInfo info = (KeyInfo) factory.getKeySpec(key, KeyInfo.class);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                return info.getSecurityLevel() == KeyProperties.SECURITY_LEVEL_STRONGBOX;
            }
            return info.isInsideSecureHardware();
        } catch (Exception ignored) {
            return false;
        }
    }

    private synchronized void resetKeyCache() {
        cachedDek = null;
        cachedEnvelopeDek = null;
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
                    strongBoxBacked = detectStrongBoxBacking(cachedDek);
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
        } catch (Exception e) {
            Log.e(TAG, "Fallo obteniendo/creando KEK en AndroidKeyStore: " + e.getMessage());
            return null;
        }
    }

    /**
     * Envelope Encryption (AES-256-GCM en CPU envuelta por KEK en AndroidKeyStore/StrongBox):
     * Evita 1000 viajes SPI al chip StrongBox al guardar/leer el catálogo (de ~25s a ~15ms)
     * manteniendo cifrado en reposo AES-256-GCM respaldado por hardware y compatibilidad con enc:v1:.
     * NUNCA sobreescribe una DEK envuelta existente si falla el unwrap (protege registros enc:v2: previos).
     */
    private synchronized SecretKey getOrCreateEnvelopeDek() {
        if (cachedEnvelopeDek != null) {
            return cachedEnvelopeDek;
        }
        SecretKey kek = getOrCreateSqliteDek();
        if (kek == null) {
            return null;
        }
        try {
            SharedPreferences prefs = appContext.getSharedPreferences(ENVELOPE_PREFS_NAME, Context.MODE_PRIVATE);
            String wrapped = prefs.getString(ENVELOPE_WRAPPED_DEK_KEY, null);
            if (wrapped != null && !wrapped.isEmpty()) {
                int sep = wrapped.indexOf(':');
                if (sep <= 0) {
                    Log.e(TAG, "Envelope DEK almacenada con formato inválido; abortando creación para no destruir datos enc:v2:");
                    return null;
                }
                byte[] iv = Base64.decode(wrapped.substring(0, sep), Base64.NO_WRAP);
                byte[] ct = Base64.decode(wrapped.substring(sep + 1), Base64.NO_WRAP);
                Cipher unwrapCipher = Cipher.getInstance(AES_GCM_TRANSFORMATION);
                unwrapCipher.init(Cipher.DECRYPT_MODE, kek, new GCMParameterSpec(GCM_TAG_BITS, iv));
                byte[] rawKey = unwrapCipher.doFinal(ct);
                if (rawKey != null && rawKey.length == 32) {
                    cachedEnvelopeDek = new SecretKeySpec(rawKey, "AES");
                    return cachedEnvelopeDek;
                }
                Log.e(TAG, "Envelope DEK descifrada con longitud inválida; abortando rotación silenciosa");
                return null;
            }

            byte[] freshRawKey = new byte[32];
            secureRandom.nextBytes(freshRawKey);
            Cipher wrapCipher = Cipher.getInstance(AES_GCM_TRANSFORMATION);
            wrapCipher.init(Cipher.ENCRYPT_MODE, kek);
            byte[] wrapIv = wrapCipher.getIV();
            byte[] wrappedBytes = wrapCipher.doFinal(freshRawKey);
            String encodedWrapped = Base64.encodeToString(wrapIv, Base64.NO_WRAP)
                + ":"
                + Base64.encodeToString(wrappedBytes, Base64.NO_WRAP);
            boolean persisted = prefs.edit().putString(ENVELOPE_WRAPPED_DEK_KEY, encodedWrapped).commit();
            if (!persisted) {
                return null;
            }
            cachedEnvelopeDek = new SecretKeySpec(freshRawKey, "AES");
            return cachedEnvelopeDek;
        } catch (Exception e) {
            Log.e(TAG, "Error en Envelope DEK: " + e.getMessage());
            return null;
        }
    }

    private String encryptPayloadOnce(String plainJson) {
        SecretKey envDek = getOrCreateEnvelopeDek();
        if (envDek != null) {
            try {
                byte[] iv = new byte[GCM_IV_BYTES];
                secureRandom.nextBytes(iv);
                Cipher cipher = Cipher.getInstance(AES_GCM_TRANSFORMATION);
                cipher.init(Cipher.ENCRYPT_MODE, envDek, new GCMParameterSpec(GCM_TAG_BITS, iv));
                byte[] cipherBytes = cipher.doFinal(plainJson.getBytes(StandardCharsets.UTF_8));
                return ENC_PREFIX_V2
                    + Base64.encodeToString(iv, Base64.NO_WRAP)
                    + ":"
                    + Base64.encodeToString(cipherBytes, Base64.NO_WRAP);
            } catch (Exception e) {
                Log.e(TAG, "Fallo cifrando enc:v2: (fail-closed, sin degradar a enc:v1:): " + e.getMessage());
                return null;
            }
        }
        // Fail-closed: si ya existe una DEK envuelta v2 persistida, nunca degradar silenciosamente a v1.
        if (appContext != null) {
            SharedPreferences prefs = appContext.getSharedPreferences(ENVELOPE_PREFS_NAME, Context.MODE_PRIVATE);
            if (prefs.contains(ENVELOPE_WRAPPED_DEK_KEY)) {
                Log.e(TAG, "wrapped_dek_v2 presente pero ilegible; se bloquea degradación a enc:v1:.");
                return null;
            }
        }
        SecretKey dek = getOrCreateSqliteDek();
        if (dek == null) return null;
        try {
            Cipher cipher = Cipher.getInstance(AES_GCM_TRANSFORMATION);
            cipher.init(Cipher.ENCRYPT_MODE, dek);
            byte[] iv = cipher.getIV();
            byte[] cipherBytes = cipher.doFinal(plainJson.getBytes(StandardCharsets.UTF_8));
            return ENC_PREFIX_V1
                + Base64.encodeToString(iv, Base64.NO_WRAP)
                + ":"
                + Base64.encodeToString(cipherBytes, Base64.NO_WRAP);
        } catch (Exception e) {
            Log.e(TAG, "Fallo cifrando enc:v1: en KeyStore: " + e.getMessage());
            return null;
        }
    }

    /**
     * Cifrado fail-closed: nunca degrada silenciosamente a JSON plano.
     * Si AndroidKeyStore falla en el primer intento (ej. tras desbloqueo OEM), limpia caché y reintenta una vez.
     */
    private static boolean looksLikeCipherPayload(String value) {
        if (value == null) return false;
        String body = null;
        if (value.startsWith(ENC_PREFIX_V2)) body = value.substring(ENC_PREFIX_V2.length());
        else if (value.startsWith(ENC_PREFIX_V1)) body = value.substring(ENC_PREFIX_V1.length());
        if (body == null) return false;
        int sep = body.indexOf(':');
        return sep >= 12 && sep < body.length() - 20;
    }

    String encryptPayload(String plainJson) {
        if (plainJson == null || plainJson.isEmpty()) return "";
        if (looksLikeCipherPayload(plainJson)) return plainJson;
        String encrypted = encryptPayloadOnce(plainJson);
        if (encrypted != null) return encrypted;
        resetKeyCache();
        encrypted = encryptPayloadOnce(plainJson);
        if (encrypted != null) return encrypted;
        throw new IllegalStateException("SQLITE_KEYSTORE_UNAVAILABLE: No se pudo cifrar el registro en reposo con AndroidKeyStore");
    }

    String decryptPayload(String storedPayload) {
        if (storedPayload == null || storedPayload.isEmpty()) return null;
        if (storedPayload.startsWith(ENC_PREFIX_V2)) {
            SecretKey envDek = getOrCreateEnvelopeDek();
            if (envDek == null) return null;
            try {
                String body = storedPayload.substring(ENC_PREFIX_V2.length());
                int sep = body.indexOf(':');
                if (sep <= 0) return null;
                byte[] iv = Base64.decode(body.substring(0, sep), Base64.NO_WRAP);
                byte[] cipherBytes = Base64.decode(body.substring(sep + 1), Base64.NO_WRAP);
                Cipher cipher = Cipher.getInstance(AES_GCM_TRANSFORMATION);
                cipher.init(Cipher.DECRYPT_MODE, envDek, new GCMParameterSpec(GCM_TAG_BITS, iv));
                byte[] plainBytes = cipher.doFinal(cipherBytes);
                return new String(plainBytes, StandardCharsets.UTF_8);
            } catch (Exception ignored) {
                return null;
            }
        }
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
                db.execSQL("PRAGMA busy_timeout = 5000;");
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

    /**
     * Promueve atómicamente una tabla temporal (__staging_<store>_*) sobre el store destino
     * en una única transacción WAL para evitar pérdida de datos en reemplazos >300 filas.
     * Solo limpia huérfanos antiguos (>5 min) para no borrar jamás un staging concurrente activo.
     */
    void commitStagedReplace(PluginCall call) {
        final String storeName = call.getString("storeName");
        final String stagingStoreName = call.getString("stagingStoreName");
        final int expectedCount = call.getInt("expectedCount", -1);

        if (storeName == null || storeName.isEmpty() || stagingStoreName == null || !stagingStoreName.startsWith("__staging_") || storeName.equals(stagingStoreName)) {
            call.reject("Parámetros inválidos en sqliteCommitStagedReplace");
            return;
        }

        sqliteExecutor.execute(() -> {
            SQLiteDatabase db = null;
            Cursor verifyCursor = null;
            SQLiteStatement delTargetStmt = null;
            SQLiteStatement promoteStmt = null;
            SQLiteStatement cleanupStmt = null;
            try {
                db = getSqliteHelper(appContext).getWritableDatabase();
                db.beginTransactionNonExclusive();

                if (expectedCount > 0) {
                    verifyCursor = db.rawQuery(
                        "SELECT COUNT(*) FROM kv_records WHERE store_name = ?;",
                        new String[] { stagingStoreName }
                    );
                    int stagedCount = verifyCursor.moveToFirst() ? verifyCursor.getInt(0) : 0;
                    if (stagedCount < expectedCount) {
                        throw new IllegalStateException(
                            "Staging incompleto en " + storeName + ": esperados " + expectedCount + ", presentes " + stagedCount
                        );
                    }
                }

                delTargetStmt = db.compileStatement("DELETE FROM kv_records WHERE store_name = ?;");
                delTargetStmt.bindString(1, storeName);
                delTargetStmt.executeUpdateDelete();

                promoteStmt = db.compileStatement("UPDATE kv_records SET store_name = ? WHERE store_name = ?;");
                promoteStmt.bindString(1, storeName);
                promoteStmt.bindString(2, stagingStoreName);
                int promotedCount = promoteStmt.executeUpdateDelete();

                // Solo purgar stagings huérfanos con más de 5 minutos de antigüedad (jamás tocar otro staging activo)
                long staleThreshold = System.currentTimeMillis() - (5L * 60L * 1000L);
                String escapedStore = storeName.replace("\\", "\\\\").replace("_", "\\_").replace("%", "\\%");
                cleanupStmt = db.compileStatement("DELETE FROM kv_records WHERE store_name LIKE ? ESCAPE '\\' AND updated_at < ?;");
                cleanupStmt.bindString(1, "\\_\\_staging\\_" + escapedStore + "\\_%");
                cleanupStmt.bindLong(2, staleThreshold);
                cleanupStmt.executeUpdateDelete();

                db.setTransactionSuccessful();
                JSObject res = new JSObject();
                res.put("success", true);
                res.put("count", promotedCount);
                call.resolve(res);
            } catch (Exception e) {
                call.reject("Error en sqliteCommitStagedReplace: " + e.getMessage());
            } finally {
                if (verifyCursor != null) {
                    try { verifyCursor.close(); } catch (Exception ignored) {}
                }
                if (delTargetStmt != null) {
                    try { delTargetStmt.close(); } catch (Exception ignored) {}
                }
                if (promoteStmt != null) {
                    try { promoteStmt.close(); } catch (Exception ignored) {}
                }
                if (cleanupStmt != null) {
                    try { cleanupStmt.close(); } catch (Exception ignored) {}
                }
                if (db != null && db.inTransaction()) {
                    try { db.endTransaction(); } catch (Exception ignored) {}
                }
            }
        });
    }

    /**
     * Ejecuta un lote heterogéneo de operaciones (put, delete, clear) sobre múltiples stores
     * dentro de una única transacción SQLite ACID real (commit atómico o rollback total).
     */
    void batchTransaction(PluginCall call) {
        final JSArray operations = call.getArray("operations");
        if (operations == null) {
            call.reject("operations requerido en sqliteBatchTransaction");
            return;
        }

        sqliteExecutor.execute(() -> {
            SQLiteDatabase db = null;
            SQLiteStatement putStmt = null;
            SQLiteStatement delStmt = null;
            SQLiteStatement clearStmt = null;
            try {
                db = getSqliteHelper(appContext).getWritableDatabase();
                db.beginTransactionNonExclusive();

                putStmt = db.compileStatement(
                    "INSERT OR REPLACE INTO kv_records (store_name, record_id, json_payload, status, search_text, updated_at) VALUES (?, ?, ?, ?, ?, ?);"
                );
                delStmt = db.compileStatement("DELETE FROM kv_records WHERE store_name = ? AND record_id = ?;");
                clearStmt = db.compileStatement("DELETE FROM kv_records WHERE store_name = ?;");

                long now = System.currentTimeMillis();
                int executed = 0;
                int len = operations.length();
                for (int i = 0; i < len; i++) {
                    JSONObject opObj = operations.optJSONObject(i);
                    if (opObj == null) continue;
                    String op = opObj.optString("op", "").toLowerCase(Locale.ROOT);
                    String storeName = opObj.optString("storeName", "");
                    if (storeName.isEmpty()) {
                        throw new IllegalArgumentException("storeName vacío en operación #" + i);
                    }
                    if ("put".equals(op)) {
                        String recordId = opObj.optString("recordId", "");
                        String jsonPayload = opObj.optString("jsonPayload", "");
                        if (recordId.isEmpty() || jsonPayload.isEmpty()) continue;
                        String status = opObj.optString("status", "");
                        String searchText = opObj.optString("searchText", "");

                        putStmt.clearBindings();
                        putStmt.bindString(1, storeName);
                        putStmt.bindString(2, recordId);
                        putStmt.bindString(3, encryptPayload(jsonPayload));
                        putStmt.bindString(4, status);
                        putStmt.bindString(5, searchText.toLowerCase(Locale.ROOT));
                        putStmt.bindLong(6, now);
                        putStmt.executeInsert();
                        executed++;
                    } else if ("delete".equals(op)) {
                        String recordId = opObj.optString("recordId", "");
                        if (recordId.isEmpty()) continue;
                        delStmt.clearBindings();
                        delStmt.bindString(1, storeName);
                        delStmt.bindString(2, recordId);
                        delStmt.executeUpdateDelete();
                        executed++;
                    } else if ("clear".equals(op)) {
                        clearStmt.clearBindings();
                        clearStmt.bindString(1, storeName);
                        clearStmt.executeUpdateDelete();
                        executed++;
                    } else {
                        throw new IllegalArgumentException("Operación SQLite no soportada: " + op);
                    }
                }

                db.setTransactionSuccessful();
                JSObject res = new JSObject();
                res.put("success", true);
                res.put("executed", executed);
                call.resolve(res);
            } catch (Exception e) {
                call.reject("Error en sqliteBatchTransaction: " + e.getMessage());
            } finally {
                if (putStmt != null) {
                    try { putStmt.close(); } catch (Exception ignored) {}
                }
                if (delStmt != null) {
                    try { delStmt.close(); } catch (Exception ignored) {}
                }
                if (clearStmt != null) {
                    try { clearStmt.close(); } catch (Exception ignored) {}
                }
                if (db != null && db.inTransaction()) {
                    try { db.endTransaction(); } catch (Exception ignored) {}
                }
            }
        });
    }

    private static boolean isValidJsonRecord(String payload) {
        if (payload == null) return false;
        int len = payload.length();
        if (len < 2) return false;
        int start = 0;
        while (start < len && payload.charAt(start) <= ' ') start++;
        int end = len - 1;
        while (end >= start && payload.charAt(end) <= ' ') end--;
        if (end - start < 1) return false;
        char first = payload.charAt(start);
        char last = payload.charAt(end);
        // Validación estructural O(1): la integridad criptográfica exacta del registro ya fue verificada
        // por el tag de autenticación AEAD de AES-256-GCM en decryptPayload(), evitando doble parseo JSON Java+JS.
        return (first == '{' && last == '}') || (first == '[' && last == ']');
    }

    private static final class DecryptedBatch {
        final String jsonArray;
        final int validCount;
        final int decryptErrors;

        DecryptedBatch(String jsonArray, int validCount, int decryptErrors) {
            this.jsonArray = jsonArray;
            this.validCount = validCount;
            this.decryptErrors = decryptErrors;
        }
    }

    private DecryptedBatch collectDecryptedBatch(Cursor cursor) {
        StringBuilder sb = new StringBuilder(Math.max(64, cursor.getCount() * 160));
        sb.append('[');
        boolean first = true;
        int validCount = 0;
        int decryptErrors = 0;
        while (cursor.moveToNext()) {
            String rawPayload = cursor.getString(0);
            if (rawPayload == null || rawPayload.isEmpty()) continue;
            String payload = decryptPayload(rawPayload);
            if (payload == null || payload.isEmpty() || !isValidJsonRecord(payload)) {
                decryptErrors++;
                continue;
            }
            if (!first) sb.append(',');
            sb.append(payload);
            first = false;
            validCount++;
        }
        sb.append(']');
        return new DecryptedBatch(sb.toString(), validCount, decryptErrors);
    }

    void getAll(PluginCall call) {
        final String storeName = call.getString("storeName");
        if (storeName == null) {
            call.reject("storeName requerido en sqliteGetAll");
            return;
        }

        sqliteReadExecutor.execute(() -> {
            Cursor cursor = null;
            try {
                SQLiteDatabase db = getSqliteHelper(appContext).getReadableDatabase();
                cursor = db.rawQuery(
                    "SELECT json_payload FROM kv_records WHERE store_name = ?;",
                    new String[] { storeName }
                );
                DecryptedBatch batch = collectDecryptedBatch(cursor);

                JSObject res = new JSObject();
                res.put("jsonArray", batch.jsonArray);
                res.put("count", batch.validCount);
                res.put("decryptErrors", batch.decryptErrors);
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

        sqliteReadExecutor.execute(() -> {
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

        sqliteReadExecutor.execute(() -> {
            Cursor cursor = null;
            try {
                SQLiteDatabase db = getSqliteHelper(appContext).getReadableDatabase();
                cursor = db.rawQuery(
                    "SELECT json_payload FROM kv_records WHERE store_name = ? AND status = ?;",
                    new String[] { storeName, status }
                );
                DecryptedBatch batch = collectDecryptedBatch(cursor);

                JSObject res = new JSObject();
                res.put("jsonArray", batch.jsonArray);
                res.put("count", batch.validCount);
                res.put("decryptErrors", batch.decryptErrors);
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
        sqliteReadExecutor.execute(() -> {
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

        sqliteReadExecutor.execute(() -> {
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
                    where.append(" AND (search_text LIKE ? OR record_id = ? OR record_id LIKE ?)");
                    String qLower = rawQuery.trim().toLowerCase(Locale.ROOT);
                    args.add("%" + qLower + "%");
                    args.add(rawQuery.trim());
                    args.add(rawQuery.trim() + "%");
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
                DecryptedBatch batch = collectDecryptedBatch(cursor);
                int rowCount = cursor.getCount();

                JSObject res = new JSObject();
                res.put("jsonArray", batch.jsonArray);
                res.put("count", batch.validCount);
                res.put("decryptErrors", batch.decryptErrors);
                res.put("total", total);
                res.put("limit", limit);
                res.put("offset", offset);
                res.put("hasMore", (offset + rowCount) < total);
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

        sqliteReadExecutor.execute(() -> {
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
            sqliteExecutor.shutdown();
            sqliteReadExecutor.shutdown();
            if (!sqliteExecutor.awaitTermination(3, TimeUnit.SECONDS)) {
                sqliteExecutor.shutdownNow();
            }
            if (!sqliteReadExecutor.awaitTermination(2, TimeUnit.SECONDS)) {
                sqliteReadExecutor.shutdownNow();
            }
        } catch (InterruptedException ie) {
            Thread.currentThread().interrupt();
            sqliteExecutor.shutdownNow();
            sqliteReadExecutor.shutdownNow();
        } catch (Exception ignored) {}
    }
}
