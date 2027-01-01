import { createClient } from '@supabase/supabase-js';
import bcrypt from 'bcryptjs';

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Content-Type': 'application/json'
};

// Hash dummy bcrypt para mantener tiempo de respuesta constante ante usuarios inexistentes
const DUMMY_BCRYPT_HASH = '$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy';

// Rate limit distribuido respaldado en tabla SQL `cloud_auth_rate_limits` (con respaldo en RAM)
const MAX_ATTEMPTS = 8;
const LOCK_MS = 10 * 60 * 1000;
const attemptStore = new Map<string, { count: number; lockUntil: number; lastAt: number }>();

type AdminClient = ReturnType<typeof createClient>;

async function checkRateLimitPersistent(supabaseAdmin: AdminClient, key: string): Promise<{ blocked: boolean; minutesLeft: number }> {
  const mem = checkRateLimit(key);
  if (mem.blocked) return mem;
  try {
    const { data, error } = await supabaseAdmin
      .from('cloud_auth_rate_limits')
      .select('attempts, lock_until, updated_at')
      .eq('rate_key', key)
      .maybeSingle();
    if (!error && data?.lock_until) {
      const lockMs = Date.parse(String(data.lock_until));
      const now = Date.now();
      if (Number.isFinite(lockMs) && lockMs > now) {
        return { blocked: true, minutesLeft: Math.max(1, Math.ceil((lockMs - now) / 60000)) };
      }
    }
  } catch {
    // Fallback limpio a memoria si la tabla aún no fue migrada
  }
  return { blocked: false, minutesLeft: 0 };
}

async function recordFailedAttemptPersistent(supabaseAdmin: AdminClient, key: string): Promise<{ locked: boolean; minutesLeft: number }> {
  const memState = recordFailedAttempt(key);
  try {
    // 1. Ruta principal atómica (sin carreras concurrentes) vía RPC PostgreSQL
    const rpcRes = await supabaseAdmin.rpc('increment_cloud_auth_rate_limit', {
      p_rate_key: key,
      p_max_attempts: MAX_ATTEMPTS,
      p_lock_ms: LOCK_MS
    });
    if (!rpcRes.error && Array.isArray(rpcRes.data) && rpcRes.data[0]) {
      const row = rpcRes.data[0] as { locked?: boolean; lock_until?: string | null };
      const lockMs = row.lock_until ? Date.parse(String(row.lock_until)) : 0;
      const minutesLeft = lockMs > Date.now()
        ? Math.max(1, Math.ceil((lockMs - Date.now()) / 60000))
        : Math.ceil(LOCK_MS / 60000);
      return { locked: Boolean(row.locked), minutesLeft };
    }

    // 2. Fallback compatible mientras no se aplique la migración SQL de la RPC
    const now = Date.now();
    const { data } = await supabaseAdmin
      .from('cloud_auth_rate_limits')
      .select('attempts, lock_until')
      .eq('rate_key', key)
      .maybeSingle();
    const prevLockMs = data?.lock_until ? Date.parse(String(data.lock_until)) : 0;
    const prevAttempts = Number(data?.attempts || 0);
    const nextAttempts = (prevLockMs > 0 && prevLockMs <= now ? 0 : prevAttempts) + 1;
    const lockUntilIso = nextAttempts >= MAX_ATTEMPTS ? new Date(now + LOCK_MS).toISOString() : null;
    await supabaseAdmin
      .from('cloud_auth_rate_limits')
      .upsert(
        {
          rate_key: key,
          attempts: nextAttempts,
          lock_until: lockUntilIso,
          updated_at: new Date(now).toISOString()
        },
        { onConflict: 'rate_key' }
      );
    return { locked: Boolean(lockUntilIso), minutesLeft: Math.ceil(LOCK_MS / 60000) };
  } catch {
    return memState;
  }
}

async function clearRateLimitPersistent(supabaseAdmin: AdminClient, key: string): Promise<void> {
  attemptStore.delete(key);
  try {
    await supabaseAdmin.from('cloud_auth_rate_limits').delete().eq('rate_key', key);
  } catch {
    // Best-effort
  }
}

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: CORS_HEADERS });
}

async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function getTrustedClientIp(req: Request): string {
  const cfIp = (req.headers.get('cf-connecting-ip') || '').trim();
  if (cfIp) return cfIp;
  const realIp = (req.headers.get('x-real-ip') || '').trim();
  if (realIp) return realIp;
  const xffParts = (req.headers.get('x-forwarded-for') || '')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  // Usar el último hop agregado por el reverse proxy (evita spoofing del primer elemento XFF)
  return xffParts.length > 0 ? xffParts[xffParts.length - 1] : 'unknown';
}

function getClientKey(req: Request, identifier: string): string {
  const ip = getTrustedClientIp(req);
  return `${ip}:${identifier}`;
}

function getIdentifierKey(identifier: string): string {
  return `id:${identifier}`;
}

function checkRateLimit(key: string): { blocked: boolean; minutesLeft: number } {
  const now = Date.now();
  const entry = attemptStore.get(key);
  if (!entry) return { blocked: false, minutesLeft: 0 };
  if (entry.lockUntil > now) {
    return { blocked: true, minutesLeft: Math.max(1, Math.ceil((entry.lockUntil - now) / 60000)) };
  }
  if (now - entry.lastAt > 20 * 60 * 1000) {
    attemptStore.delete(key);
  }
  return { blocked: false, minutesLeft: 0 };
}

function recordFailedAttempt(key: string): { locked: boolean; minutesLeft: number } {
  const now = Date.now();
  const prev = attemptStore.get(key);
  const nextCount = (prev && prev.lockUntil <= now ? prev.count : 0) + 1;
  const lockUntil = nextCount >= MAX_ATTEMPTS ? now + LOCK_MS : 0;
  attemptStore.set(key, { count: nextCount, lockUntil, lastAt: now });
  return { locked: lockUntil > 0, minutesLeft: Math.ceil(LOCK_MS / 60000) };
}

function normalizeEmailForAuth(rawEmail: unknown, userId: string): string {
  const clean = String(rawEmail || '').trim().toLowerCase();
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) {
    return clean;
  }
  const safeId = String(userId || 'user').replace(/[^a-z0-9._-]/gi, '').slice(0, 40) || 'user';
  return `pos.${safeId}@isaacpos.local`;
}

function isBcryptHash(val: unknown): boolean {
  const s = String(val || '');
  return s.startsWith('$2a$') || s.startsWith('$2b$') || s.startsWith('$2y$');
}

interface CloudUserRow {
  id: string;
  company_id: string | null;
  sucursal_id: string | null;
  active_branch_id: string | null;
  username: string;
  email: string | null;
  name: string | null;
  role: string | null;
  status: string | null;
  permissions: Record<string, unknown> | null;
  password_hash: string | null;
  supervisor_pin_hash: string | null;
  auth_user_id: string | null;
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { status: 200, headers: CORS_HEADERS });
  }

  if (req.method !== 'POST') {
    return jsonResponse({ success: false, error: 'Método no permitido' }, 405);
  }

  const supabaseUrl = (Deno.env.get('SUPABASE_URL') || '').trim().replace(/\/+$/, '');
  const serviceRoleKey = (Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '').trim();
  const anonKey = (Deno.env.get('SUPABASE_ANON_KEY') || req.headers.get('apikey') || '').trim();

  if (!supabaseUrl || !serviceRoleKey || !anonKey) {
    return jsonResponse({ success: false, error: 'Configuración interna de Supabase incompleta.' }, 500);
  }

  let body: { username?: unknown; email?: unknown; password?: unknown } = {};
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ success: false, error: 'Payload JSON inválido.' }, 400);
  }

  const rawIdentifier = String(body.username ?? body.email ?? '').trim().toLowerCase();
  const rawPassword = String(body.password ?? '');

  if (!rawIdentifier || !rawPassword || rawIdentifier.length > 120 || rawPassword.length > 128) {
    return jsonResponse({ success: false, error: 'Introduce usuario y contraseña válidos.' }, 400);
  }

  // Rechazar caracteres de control o separadores sintácticos peligrosos antes de consultar PostgREST
  if (/[\u0000-\u001F\u007F,()]/.test(rawIdentifier)) {
    return jsonResponse({ success: false, error: 'Identificador de usuario inválido.' }, 400);
  }

  const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false }
  });

  const rateKey = await sha256Hex(getClientKey(req, rawIdentifier));
  const idRateKey = await sha256Hex(getIdentifierKey(rawIdentifier));
  const [rateCheck, idRateCheck] = await Promise.all([
    checkRateLimitPersistent(supabaseAdmin, rateKey),
    checkRateLimitPersistent(supabaseAdmin, idRateKey)
  ]);
  if (rateCheck.blocked || idRateCheck.blocked) {
    const minutesLeft = Math.max(rateCheck.minutesLeft || 0, idRateCheck.minutesLeft || 0, 1);
    return jsonResponse(
      {
        success: false,
        locked: true,
        error: `Demasiados intentos fallidos. Intenta de nuevo en ${minutesLeft} minuto(s).`
      },
      429
    );
  }

  try {
    // 1. Buscar usuario en tabla privada cloud_usuarios mediante consultas parametrizadas separadas
    //    (cero interpolación en `.or(...)`, elimina por completo inyección de filtros PostgREST).
    const selectCols = 'id, company_id, sucursal_id, active_branch_id, username, email, name, role, status, permissions, password_hash, supervisor_pin_hash, auth_user_id';
    const [byUsernameRes, byEmailRes] = await Promise.all([
      supabaseAdmin.from('cloud_usuarios').select(selectCols).eq('username', rawIdentifier).limit(2),
      supabaseAdmin.from('cloud_usuarios').select(selectCols).eq('email', rawIdentifier).limit(2)
    ]);

    if (byUsernameRes.error && byEmailRes.error) {
      console.error('[pos-cloud-auth] Error consultando cloud_usuarios:', byUsernameRes.error.message);
      return jsonResponse({ success: false, error: 'Servicio de autenticación nube no inicializado.' }, 503);
    }

    const candidates = [
      ...(Array.isArray(byUsernameRes.data) ? byUsernameRes.data : []),
      ...(Array.isArray(byEmailRes.data) ? byEmailRes.data : [])
    ];

    const userRow = candidates.find(
      (u) =>
        String(u.username || '').trim().toLowerCase() === rawIdentifier ||
        String(u.email || '').trim().toLowerCase() === rawIdentifier
    ) as CloudUserRow | undefined;

    if (!userRow) {
      bcrypt.compareSync(rawPassword, DUMMY_BCRYPT_HASH);
      await recordFailedAttemptPersistent(supabaseAdmin, rateKey);
      return jsonResponse({ success: false, error: 'Credenciales inválidas' }, 401);
    }

    // 2. Verificar únicamente contraseña completa en acceso remoto (nunca permitir PIN corto de supervisor salvo opt-in explícito >= 8 chars)
    let isMatch = false;
    if (isBcryptHash(userRow.password_hash)) {
      isMatch = bcrypt.compareSync(rawPassword, String(userRow.password_hash));
    }

    const allowCloudSupervisorPin = Deno.env.get('ALLOW_CLOUD_SUPERVISOR_PIN_LOGIN') === 'true';
    if (!isMatch && allowCloudSupervisorPin && rawPassword.length >= 8 && isBcryptHash(userRow.supervisor_pin_hash)) {
      isMatch = bcrypt.compareSync(rawPassword, String(userRow.supervisor_pin_hash));
      if (!isMatch) {
        const pinSha256 = await sha256Hex(rawPassword);
        isMatch = bcrypt.compareSync(pinSha256, String(userRow.supervisor_pin_hash));
      }
    }

    if (!isMatch) {
      const [failState] = await Promise.all([
        recordFailedAttemptPersistent(supabaseAdmin, rateKey),
        recordFailedAttemptPersistent(supabaseAdmin, idRateKey)
      ]);
      if (failState.locked) {
        return jsonResponse(
          {
            success: false,
            locked: true,
            error: `Demasiados intentos fallidos. Intenta de nuevo en ${failState.minutesLeft} minuto(s).`
          },
          429
        );
      }
      return jsonResponse({ success: false, error: 'Credenciales inválidas' }, 401);
    }

    // Solo revelar estado inactivo DESPUÉS de verificar credenciales (evita enumeración de cuentas)
    const isActive = String(userRow.status || 'active').trim().toLowerCase() === 'active';
    if (!isActive) {
      if (userRow.auth_user_id) {
        await supabaseAdmin.auth.admin
          .updateUserById(userRow.auth_user_id, {
            ban_duration: '876000h',
            app_metadata: {
              pos_active: false,
              pos_user_id: userRow.id,
              pos_username: userRow.username,
              pos_role: userRow.role || 'cashier',
              pos_company_id: userRow.company_id ? String(userRow.company_id) : ''
            }
          })
          .catch(() => {});
      }
      return jsonResponse(
        { success: false, code: 'ACCOUNT_INACTIVE', error: 'Tu cuenta fue desactivada por el administrador.' },
        401
      );
    }

    // Credenciales válidas -> limpiar rate-limit distribuido
    await Promise.all([
      clearRateLimitPersistent(supabaseAdmin, rateKey),
      clearRateLimitPersistent(supabaseAdmin, idRateKey)
    ]);

    // 3. Provisionar / sincronizar usuario en Supabase Auth con app_metadata autoritativo
    const authEmail = normalizeEmailForAuth(userRow.email, userRow.id);
    const rawCompanyId = userRow.company_id ? String(userRow.company_id).trim() : '';
    if (!rawCompanyId || ['default', 'admin', String(userRow.id)].includes(rawCompanyId)) {
      return jsonResponse(
        { success: false, code: 'INVALID_TENANT', error: 'La cuenta no tiene una empresa válida asignada.' },
        403
      );
    }
    const effectiveCompanyId = rawCompanyId;

    const appMetadata = {
      pos_active: true,
      pos_user_id: String(userRow.id),
      pos_username: String(userRow.username),
      pos_role: String(userRow.role || 'cashier'),
      pos_company_id: effectiveCompanyId,
      pos_branch_id: String(userRow.active_branch_id || userRow.sucursal_id || 'principal')
    };

    let authUserId = userRow.auth_user_id || null;
    if (authUserId) {
      const { error: updErr } = await supabaseAdmin.auth.admin.updateUserById(authUserId, {
        email: authEmail,
        email_confirm: true,
        app_metadata: appMetadata
      });
      if (updErr) {
        authUserId = null;
      }
    }

    if (!authUserId) {
      const { data: createdData, error: createErr } = await supabaseAdmin.auth.admin.createUser({
        email: authEmail,
        email_confirm: true,
        app_metadata: appMetadata,
        user_metadata: {
          name: userRow.name || userRow.username,
          username: userRow.username
        }
      });

      if (!createErr && createdData?.user?.id) {
        authUserId = createdData.user.id;
      } else {
        // Si el correo ya existía en auth.users, localizarlo y actualizar app_metadata
        const { data: listData } = await supabaseAdmin.auth.admin.listUsers({ page: 1, perPage: 200 });
        const existingAuth = (listData?.users || []).find(
          (u) => String(u.email || '').toLowerCase() === authEmail
        );
        if (existingAuth?.id) {
          authUserId = existingAuth.id;
          await supabaseAdmin.auth.admin.updateUserById(authUserId, {
            email_confirm: true,
            app_metadata: appMetadata
          });
        } else {
          console.error('[pos-cloud-auth] No se pudo crear/resolver usuario Auth:', createErr?.message);
          return jsonResponse({ success: false, error: 'No se pudo emitir la sesión en la nube.' }, 500);
        }
      }

      if (authUserId && authUserId !== userRow.auth_user_id) {
        await supabaseAdmin
          .from('cloud_usuarios')
          .update({ auth_user_id: authUserId })
          .eq('id', userRow.id);
      }
    }

    // 4. Emitir JWT oficial de Supabase Auth (compatible con Asymmetric ES256/RS256 y HS256)
    const { data: linkData, error: linkErr } = await supabaseAdmin.auth.admin.generateLink({
      type: 'magiclink',
      email: authEmail
    });

    const hashedToken = linkData?.properties?.hashed_token;
    if (linkErr || !hashedToken) {
      console.error('[pos-cloud-auth] Error generando magiclink token:', linkErr?.message);
      return jsonResponse({ success: false, error: 'Error generando sesión segura en la nube.' }, 500);
    }

    const supabaseAnon = createClient(supabaseUrl, anonKey, {
      auth: { persistSession: false, autoRefreshToken: false }
    });

    const { data: sessionData, error: verifyErr } = await supabaseAnon.auth.verifyOtp({
      token_hash: hashedToken,
      type: 'email'
    });

    if (verifyErr || !sessionData?.session?.access_token) {
      console.error('[pos-cloud-auth] Error intercambiando token OTP:', verifyErr?.message);
      return jsonResponse({ success: false, error: 'Error activando sesión en la nube.' }, 500);
    }

    let parsedPermissions: Record<string, unknown> = {};
    if (userRow.permissions && typeof userRow.permissions === 'object') {
      parsedPermissions = userRow.permissions;
    }

    return jsonResponse({
      success: true,
      mode: 'supabase_cloud',
      access_token: sessionData.session.access_token,
      refresh_token: sessionData.session.refresh_token,
      expires_at: sessionData.session.expires_at,
      user: {
        id: String(userRow.id),
        username: String(userRow.username),
        name: String(userRow.name || userRow.username),
        email: String(userRow.email || ''),
        role: String(userRow.role || 'cashier'),
        companyId: effectiveCompanyId,
        activeBranchId: userRow.active_branch_id || null,
        status: 'active',
        permissions: parsedPermissions,
        isCloudMode: true
      }
    });
  } catch (err) {
    console.error('[pos-cloud-auth] Error inesperado:', err instanceof Error ? err.message : String(err));
    return jsonResponse({ success: false, error: 'Error interno al autenticar en la nube.' }, 500);
  }
});
