import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const isolatedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'isaac-pos-owner-lock-'));
process.env.ISAAC_TEST_ISOLATED = '1';
process.env.NODE_ENV = 'test';
process.env.DB_NAME_FORCE = 'americanpos_test';
process.env.USER_DATA_PATH = isolatedDir;
process.env.DISABLE_BACKGROUND_WORKERS = 'true';
process.env.CLOUD_OWNER_FINGERPRINT = 'store_a_fingerprint_1111';

const axios = require('axios');
const SupabaseSyncService = require('../services/SupabaseSyncService');

test.after(() => {
    try { fs.rmSync(isolatedDir, { recursive: true, force: true }); } catch (_) {}
});

test('Candado de propiedad Supabase (owner_lock): reclama proyecto virgen, bloquea otro comercio y permite transferencia explícita', async () => {
    const origGet = axios.get;
    const origPost = axios.post;
    let storedLockRow = null;

    axios.get = async (url) => {
        if (String(url).includes('cloud_configuracion?id=eq.owner_lock')) {
            return {
                status: 200,
                data: storedLockRow ? [storedLockRow] : []
            };
        }
        return { status: 200, data: [] };
    };

    axios.post = async (url, body) => {
        if (String(url).includes('/rest/v1/cloud_configuracion') && Array.isArray(body) && body[0]?.id === 'owner_lock') {
            storedLockRow = { ...body[0] };
            return { status: 201, data: [storedLockRow] };
        }
        return { status: 201, data: [] };
    };

    try {
        const fakeUrl = 'https://cliente-aislado-demo.supabase.co';
        const fakeKey = 'sb_secret_test_key_only';

        // 1. Proyecto virgen: PC A lo reclama automáticamente
        process.env.CLOUD_OWNER_FINGERPRINT = 'store_a_fingerprint_1111';
        SupabaseSyncService._verifiedOwnershipCache = null;
        SupabaseSyncService._ownershipConflict = null;
        const claimRes = await SupabaseSyncService.verifyProjectOwnership({
            supabaseUrl: fakeUrl,
            serviceKey: fakeKey,
            claimIfMissing: true
        });
        assert.equal(claimRes.ok, true);
        assert.equal(claimRes.conflict, false);
        assert.equal(claimRes.status, 'claimed');
        assert.equal(storedLockRow?.id, 'owner_lock');
        assert.equal(storedLockRow?.rif_cedula, 'store_a_fingerprint_1111');
        assert.equal(storedLockRow?.modo_moneda, 'OWNER_LOCK_V1');

        // 2. Misma PC A vuelve a verificar: permitido
        const samePcRes = await SupabaseSyncService.verifyProjectOwnership({
            supabaseUrl: fakeUrl,
            serviceKey: fakeKey,
            claimIfMissing: false
        });
        assert.equal(samePcRes.ok, true);
        assert.equal(samePcRes.status, 'owned_by_this_pc');

        // 3. Otra PC B (otro cliente) intenta conectarse al MISMO proyecto Supabase: BLOQUEADO
        process.env.CLOUD_OWNER_FINGERPRINT = 'store_b_fingerprint_2222';
        SupabaseSyncService.supabaseUrl = fakeUrl;
        SupabaseSyncService.serviceKey = fakeKey;
        SupabaseSyncService._verifiedOwnershipCache = null;
        SupabaseSyncService._ownershipConflict = null;

        const conflictRes = await SupabaseSyncService.verifyProjectOwnership({
            supabaseUrl: fakeUrl,
            serviceKey: fakeKey,
            claimIfMissing: true,
            forceClaim: false
        });
        assert.equal(conflictRes.ok, false);
        assert.equal(conflictRes.conflict, true);
        assert.equal(conflictRes.code, 'CLOUD_PROJECT_OWNED_BY_ANOTHER_STORE');
        assert.equal(storedLockRow?.rif_cedula, 'store_a_fingerprint_1111', 'No debe sobrescribir el lock del dueño original');

        // _ensureOwnershipForSync también debe bloquear cualquier intento de sync en segundo plano
        const allowSync = await SupabaseSyncService._ensureOwnershipForSync();
        assert.equal(allowSync, false);
        assert.equal(SupabaseSyncService._ownershipConflict?.code, 'CLOUD_PROJECT_OWNED_BY_ANOTHER_STORE');

        // 4. Transferencia explícita (cambio de PC física del mismo negocio) con forceClaim: true
        const transferRes = await SupabaseSyncService.verifyProjectOwnership({
            supabaseUrl: fakeUrl,
            serviceKey: fakeKey,
            claimIfMissing: true,
            forceClaim: true
        });
        assert.equal(transferRes.ok, true);
        assert.equal(transferRes.conflict, false);
        assert.equal(transferRes.status, 'ownership_transferred');
        assert.equal(storedLockRow?.rif_cedula, 'store_b_fingerprint_2222');
    } finally {
        axios.get = origGet;
        axios.post = origPost;
        SupabaseSyncService.supabaseUrl = '';
        SupabaseSyncService.serviceKey = '';
        SupabaseSyncService._verifiedOwnershipCache = null;
        SupabaseSyncService._ownershipConflict = null;
        delete process.env.CLOUD_OWNER_FINGERPRINT;
    }
});
