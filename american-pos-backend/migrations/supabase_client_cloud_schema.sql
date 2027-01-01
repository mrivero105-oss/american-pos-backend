-- ============================================================================
-- ISAAC POS - Esquema Oficial de Nube Independiente por Cliente (Supabase v2)
-- Soporta operación autónoma 24/7 con PC apagada:
--   - Autenticación Cloud segura vía Edge Function `pos-cloud-auth` (bcrypt + JWT)
--   - RLS estricto `TO authenticated` basado en `app_metadata.pos_active`
--   - Catálogo completo (916+ productos con bultos/precios/impuestos), clientes,
--     ventas, cierres Z y cola de ventas móviles hechas fuera del local.
-- Script 100% idempotente (seguro de re-ejecutar).
-- ============================================================================

-- 1. Configuración y tasa de cambio en tiempo real (24/7)
CREATE TABLE IF NOT EXISTS public.cloud_configuracion (
    id TEXT PRIMARY KEY DEFAULT 'general',
    tasa_cambio NUMERIC(14, 4) NOT NULL DEFAULT 1.0,
    tasa_euro NUMERIC(14, 4),
    tasa_binance NUMERIC(14, 4),
    ultima_actualizacion_tasa TIMESTAMPTZ,
    nombre_negocio TEXT NOT NULL DEFAULT 'Comercio POS',
    rif_cedula TEXT DEFAULT '',
    direccion TEXT DEFAULT '',
    modo_moneda TEXT NOT NULL DEFAULT 'BOTH',
    iva_porcentaje NUMERIC(6, 2) NOT NULL DEFAULT 16.0,
    igtf_porcentaje NUMERIC(6, 2) NOT NULL DEFAULT 3.0,
    actualizado_el TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.cloud_configuracion ADD COLUMN IF NOT EXISTS tasa_euro NUMERIC(14, 4);
ALTER TABLE public.cloud_configuracion ADD COLUMN IF NOT EXISTS tasa_binance NUMERIC(14, 4);

-- 2. Catálogo de productos sincronizados (extendido para venta offline/cloud completa)
CREATE TABLE IF NOT EXISTS public.cloud_productos (
    id TEXT PRIMARY KEY,
    sucursal_id TEXT NOT NULL DEFAULT 'principal',
    codigo_barra TEXT DEFAULT '',
    nombre TEXT NOT NULL DEFAULT '',
    categoria TEXT DEFAULT 'General',
    precio_venta NUMERIC(14, 2) NOT NULL DEFAULT 0,
    stock_actual NUMERIC(14, 4) NOT NULL DEFAULT 0,
    actualizado_el TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.cloud_productos ADD COLUMN IF NOT EXISTS company_id TEXT NOT NULL DEFAULT '2';
ALTER TABLE public.cloud_productos ADD COLUMN IF NOT EXISTS precio_bs NUMERIC(14, 2) NOT NULL DEFAULT 0;
ALTER TABLE public.cloud_productos ADD COLUMN IF NOT EXISTS stock_minimo NUMERIC(14, 4) NOT NULL DEFAULT 0;
ALTER TABLE public.cloud_productos ADD COLUMN IF NOT EXISTS unidades_bulto NUMERIC(14, 4) NOT NULL DEFAULT 1;
ALTER TABLE public.cloud_productos ADD COLUMN IF NOT EXISTS precio_bulto NUMERIC(14, 2) NOT NULL DEFAULT 0;
ALTER TABLE public.cloud_productos ADD COLUMN IF NOT EXISTS precio_bulto_bs NUMERIC(14, 2) NOT NULL DEFAULT 0;
ALTER TABLE public.cloud_productos ADD COLUMN IF NOT EXISTS unidades_empaque NUMERIC(14, 4) NOT NULL DEFAULT 0;
ALTER TABLE public.cloud_productos ADD COLUMN IF NOT EXISTS precio_empaque NUMERIC(14, 2) NOT NULL DEFAULT 0;
ALTER TABLE public.cloud_productos ADD COLUMN IF NOT EXISTS precio_empaque_bs NUMERIC(14, 2) NOT NULL DEFAULT 0;
ALTER TABLE public.cloud_productos ADD COLUMN IF NOT EXISTS impuesto_tipo TEXT NOT NULL DEFAULT 'gravable';
ALTER TABLE public.cloud_productos ADD COLUMN IF NOT EXISTS es_servicio BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE public.cloud_productos ADD COLUMN IF NOT EXISTS venta_por_peso BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE public.cloud_productos ADD COLUMN IF NOT EXISTS es_fraccionable BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE public.cloud_productos ADD COLUMN IF NOT EXISTS permite_negativo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE public.cloud_productos ADD COLUMN IF NOT EXISTS unidad_stock TEXT NOT NULL DEFAULT 'un';
ALTER TABLE public.cloud_productos ADD COLUMN IF NOT EXISTS imagen_url TEXT DEFAULT '';
ALTER TABLE public.cloud_productos ADD COLUMN IF NOT EXISTS estado TEXT NOT NULL DEFAULT 'active';
ALTER TABLE public.cloud_productos ADD COLUMN IF NOT EXISTS sku TEXT DEFAULT '';
ALTER TABLE public.cloud_productos ADD COLUMN IF NOT EXISTS marca TEXT DEFAULT '';
ALTER TABLE public.cloud_productos ADD COLUMN IF NOT EXISTS ubicacion TEXT DEFAULT '';
ALTER TABLE public.cloud_productos ADD COLUMN IF NOT EXISTS especificaciones TEXT DEFAULT '';

CREATE INDEX IF NOT EXISTS idx_cloud_productos_sucursal ON public.cloud_productos (sucursal_id);
CREATE INDEX IF NOT EXISTS idx_cloud_productos_estado_nombre ON public.cloud_productos (estado, nombre);

-- 3. Clientes y cuentas por cobrar
CREATE TABLE IF NOT EXISTS public.cloud_clientes (
    id TEXT PRIMARY KEY,
    sucursal_id TEXT NOT NULL DEFAULT 'principal',
    nombre TEXT NOT NULL DEFAULT '',
    identificacion TEXT DEFAULT '',
    telefono TEXT DEFAULT '',
    direccion TEXT DEFAULT '',
    limite_credito NUMERIC(14, 2) NOT NULL DEFAULT 0,
    saldo_pendiente NUMERIC(14, 2) NOT NULL DEFAULT 0,
    actualizado_el TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE public.cloud_clientes ADD COLUMN IF NOT EXISTS company_id TEXT NOT NULL DEFAULT '2';
ALTER TABLE public.cloud_clientes ADD COLUMN IF NOT EXISTS sucursal_id TEXT NOT NULL DEFAULT 'principal';
CREATE INDEX IF NOT EXISTS idx_cloud_clientes_nombre ON public.cloud_clientes (nombre);

-- 4. Ventas / Facturas respaldadas en la nube
CREATE TABLE IF NOT EXISTS public.cloud_ventas (
    id TEXT PRIMARY KEY,
    sucursal_id TEXT NOT NULL DEFAULT 'principal',
    numero_factura TEXT DEFAULT '',
    cliente_nombre TEXT DEFAULT 'Consumidor Final',
    subtotal NUMERIC(14, 2) NOT NULL DEFAULT 0,
    impuesto NUMERIC(14, 2) NOT NULL DEFAULT 0,
    total NUMERIC(14, 2) NOT NULL DEFAULT 0,
    metodo_pago TEXT DEFAULT 'EFECTIVO',
    items_detalle JSONB NOT NULL DEFAULT '[]'::jsonb,
    fecha_hora TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE public.cloud_ventas ADD COLUMN IF NOT EXISTS company_id TEXT NOT NULL DEFAULT '2';
ALTER TABLE public.cloud_ventas ADD COLUMN IF NOT EXISTS sucursal_id TEXT NOT NULL DEFAULT 'principal';
ALTER TABLE public.cloud_ventas ADD COLUMN IF NOT EXISTS total_bs NUMERIC(14, 2) NOT NULL DEFAULT 0;
ALTER TABLE public.cloud_ventas ADD COLUMN IF NOT EXISTS tasa_cambio NUMERIC(14, 4) NOT NULL DEFAULT 1;
ALTER TABLE public.cloud_ventas ADD COLUMN IF NOT EXISTS cajero_nombre TEXT DEFAULT '';
ALTER TABLE public.cloud_ventas ADD COLUMN IF NOT EXISTS cashier_id TEXT DEFAULT '';
ALTER TABLE public.cloud_ventas ADD COLUMN IF NOT EXISTS estado TEXT NOT NULL DEFAULT 'completed';
CREATE INDEX IF NOT EXISTS idx_cloud_ventas_fecha ON public.cloud_ventas (fecha_hora DESC);

-- 5. Cierres de caja (Cierre Z)
CREATE TABLE IF NOT EXISTS public.cloud_cierres_caja (
    id TEXT PRIMARY KEY,
    sucursal_id TEXT NOT NULL DEFAULT 'principal',
    cajero_nombre TEXT DEFAULT 'Cajero',
    monto_apertura NUMERIC(14, 2) NOT NULL DEFAULT 0,
    total_ventas NUMERIC(14, 2) NOT NULL DEFAULT 0,
    total_efectivo NUMERIC(14, 2) NOT NULL DEFAULT 0,
    total_electronico NUMERIC(14, 2) NOT NULL DEFAULT 0,
    diferencia NUMERIC(14, 2) NOT NULL DEFAULT 0,
    fecha_apertura TIMESTAMPTZ,
    fecha_cierre TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE public.cloud_cierres_caja ADD COLUMN IF NOT EXISTS company_id TEXT NOT NULL DEFAULT '2';
ALTER TABLE public.cloud_cierres_caja ADD COLUMN IF NOT EXISTS sucursal_id TEXT NOT NULL DEFAULT 'principal';
ALTER TABLE public.cloud_cierres_caja ADD COLUMN IF NOT EXISTS cashier_id TEXT DEFAULT '';
CREATE INDEX IF NOT EXISTS idx_cloud_cierres_fecha ON public.cloud_cierres_caja (fecha_cierre DESC);

-- 6. Directorio PRIVADO de usuarios sincronizados para autenticación Cloud 24/7
--    Solo almacena hashes bcrypt (jamás contraseñas en texto plano).
--    Acceso 100% bloqueado a anon y authenticated (solo service_role / Edge Function).
CREATE TABLE IF NOT EXISTS public.cloud_usuarios (
    id TEXT PRIMARY KEY,
    company_id TEXT NOT NULL DEFAULT '2',
    sucursal_id TEXT NOT NULL DEFAULT 'principal',
    active_branch_id TEXT,
    username TEXT NOT NULL,
    email TEXT DEFAULT '',
    name TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL DEFAULT 'cashier',
    status TEXT NOT NULL DEFAULT 'active',
    permissions JSONB NOT NULL DEFAULT '{}'::jsonb,
    password_hash TEXT,
    supervisor_pin_hash TEXT,
    auth_user_id UUID,
    actualizado_el TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_cloud_usuarios_username_lower
    ON public.cloud_usuarios (LOWER(username));
CREATE INDEX IF NOT EXISTS idx_cloud_usuarios_email_lower
    ON public.cloud_usuarios (LOWER(email))
    WHERE email IS NOT NULL AND email <> '';

-- 7. Respaldo en nube de ventas móviles creadas fuera del local cuando la PC está apagada
CREATE TABLE IF NOT EXISTS public.cloud_ventas_moviles (
    id TEXT PRIMARY KEY,
    company_id TEXT NOT NULL DEFAULT '2',
    sucursal_id TEXT NOT NULL DEFAULT 'principal',
    terminal_id TEXT DEFAULT '',
    cashier_id TEXT NOT NULL DEFAULT '',
    cashier_name TEXT DEFAULT '',
    total_usd NUMERIC(14, 2) NOT NULL DEFAULT 0,
    total_bs NUMERIC(14, 2) NOT NULL DEFAULT 0,
    exchange_rate NUMERIC(14, 4) NOT NULL DEFAULT 1,
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    sync_status TEXT NOT NULL DEFAULT 'PENDING_PC',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    synced_to_pc_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_cloud_ventas_moviles_status_created
    ON public.cloud_ventas_moviles (sync_status, created_at DESC);

-- 7B. Rate-limit persistente en PostgreSQL para Edge Function `pos-cloud-auth`
--     (inmune a reinicios fríos y múltiples instancias Edge; solo accesible vía service_role)
CREATE TABLE IF NOT EXISTS public.cloud_auth_rate_limits (
    rate_key TEXT PRIMARY KEY,
    attempts INTEGER NOT NULL DEFAULT 0,
    lock_until TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 7C. Telemetría propia 24/7 de crashes/errores móviles Android (respaldo 4G sin terceros)
CREATE TABLE IF NOT EXISTS public.cloud_telemetria_movil (
    id TEXT PRIMARY KEY,
    company_id TEXT NOT NULL DEFAULT '2',
    terminal_id TEXT DEFAULT '',
    user_id TEXT DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'error',
    severity TEXT NOT NULL DEFAULT 'error',
    app_version TEXT DEFAULT '',
    apk_version_code INTEGER DEFAULT 0,
    distribution TEXT DEFAULT '',
    device_model TEXT DEFAULT '',
    sdk_int INTEGER DEFAULT 0,
    message TEXT NOT NULL DEFAULT '',
    stack TEXT DEFAULT '',
    meta JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_cloud_telemetria_movil_company_created
    ON public.cloud_telemetria_movil (company_id, created_at DESC);

-- 8. Seguridad RLS (Row Level Security) + Grants explícitos multi-tenant:
--    - cloud_configuracion: lectura anónima/autenticada solo fila 'general' (tasa 24/7).
--    - cloud_productos, cloud_clientes, cloud_ventas, cloud_cierres_caja:
--      lectura exclusiva para usuarios autenticados con `app_metadata.pos_active = true`
--      y coincidencia de tenant `company_id = app_metadata.pos_company_id`.
--    - cloud_ventas_moviles: inserción/lectura multi-tenant atada a `pos_company_id` y
--      (para lectura) propio cajero o rol supervisor/admin.
--    - cloud_telemetria_movil: inserción autenticada multi-tenant; lectura solo service_role/admin.
--    - cloud_usuarios y cloud_auth_rate_limits: ZERO acceso desde Data API (`anon` y `authenticated`).
ALTER TABLE public.cloud_configuracion ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cloud_productos ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cloud_clientes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cloud_ventas ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cloud_cierres_caja ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cloud_usuarios ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cloud_ventas_moviles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cloud_auth_rate_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cloud_telemetria_movil ENABLE ROW LEVEL SECURITY;

-- Limpiar cualquier política RLS legacy (v1) en las tablas cloud_* para eliminar exposición `anon` y avisos multiple_permissive_policies
DO $$
DECLARE
    pol RECORD;
BEGIN
    FOR pol IN
        SELECT tablename, policyname
        FROM pg_policies
        WHERE schemaname = 'public'
          AND tablename IN (
              'cloud_configuracion',
              'cloud_productos',
              'cloud_clientes',
              'cloud_ventas',
              'cloud_cierres_caja',
              'cloud_usuarios',
              'cloud_ventas_moviles',
              'cloud_auth_rate_limits',
              'cloud_telemetria_movil'
          )
    LOOP
        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', pol.policyname, pol.tablename);
    END LOOP;
END $$;

REVOKE ALL ON public.cloud_configuracion FROM anon, authenticated;
REVOKE ALL ON public.cloud_productos FROM anon, authenticated;
REVOKE ALL ON public.cloud_clientes FROM anon, authenticated;
REVOKE ALL ON public.cloud_ventas FROM anon, authenticated;
REVOKE ALL ON public.cloud_cierres_caja FROM anon, authenticated;
REVOKE ALL ON public.cloud_usuarios FROM anon, authenticated;
REVOKE ALL ON public.cloud_ventas_moviles FROM anon, authenticated;
REVOKE ALL ON public.cloud_auth_rate_limits FROM anon, authenticated;
REVOKE ALL ON public.cloud_telemetria_movil FROM anon, authenticated;

GRANT SELECT ON public.cloud_configuracion TO anon, authenticated;
GRANT SELECT ON public.cloud_productos TO authenticated;
GRANT SELECT ON public.cloud_clientes TO authenticated;
GRANT SELECT ON public.cloud_ventas TO authenticated;
GRANT SELECT ON public.cloud_cierres_caja TO authenticated;
GRANT SELECT, INSERT ON public.cloud_ventas_moviles TO authenticated;
GRANT INSERT ON public.cloud_telemetria_movil TO authenticated;

DROP POLICY IF EXISTS "allow_anon_read_cloud_config" ON public.cloud_configuracion;
CREATE POLICY "allow_anon_read_cloud_config"
    ON public.cloud_configuracion
    FOR SELECT
    TO anon, authenticated
    USING (id = 'general');

DROP POLICY IF EXISTS "pos_auth_read_cloud_productos" ON public.cloud_productos;
CREATE POLICY "pos_auth_read_cloud_productos"
    ON public.cloud_productos
    FOR SELECT
    TO authenticated
    USING (
        COALESCE(((select auth.jwt()) -> 'app_metadata' ->> 'pos_active')::boolean, false) = true
        AND company_id = COALESCE(((select auth.jwt()) -> 'app_metadata' ->> 'pos_company_id'), '')
    );

DROP POLICY IF EXISTS "pos_auth_read_cloud_clientes" ON public.cloud_clientes;
CREATE POLICY "pos_auth_read_cloud_clientes"
    ON public.cloud_clientes
    FOR SELECT
    TO authenticated
    USING (
        COALESCE(((select auth.jwt()) -> 'app_metadata' ->> 'pos_active')::boolean, false) = true
        AND company_id = COALESCE(((select auth.jwt()) -> 'app_metadata' ->> 'pos_company_id'), '')
    );

DROP POLICY IF EXISTS "pos_auth_read_cloud_ventas" ON public.cloud_ventas;
CREATE POLICY "pos_auth_read_cloud_ventas"
    ON public.cloud_ventas
    FOR SELECT
    TO authenticated
    USING (
        COALESCE(((select auth.jwt()) -> 'app_metadata' ->> 'pos_active')::boolean, false) = true
        AND company_id = COALESCE(((select auth.jwt()) -> 'app_metadata' ->> 'pos_company_id'), '')
        AND (
            LOWER(COALESCE(((select auth.jwt()) -> 'app_metadata' ->> 'pos_role'), '')) IN ('admin', 'owner', 'superadmin', 'manager', 'supervisor', 'gerente', 'administrador')
            OR (
                COALESCE(cashier_id, '') <> ''
                AND cashier_id = COALESCE(((select auth.jwt()) -> 'app_metadata' ->> 'pos_user_id'), '')
            )
            OR (
                COALESCE(cashier_id, '') = ''
                AND COALESCE(cajero_nombre, '') <> ''
                AND LOWER(cajero_nombre) = LOWER(COALESCE(((select auth.jwt()) -> 'app_metadata' ->> 'pos_name'), ''))
            )
        )
    );

DROP POLICY IF EXISTS "pos_auth_read_cloud_cierres" ON public.cloud_cierres_caja;
CREATE POLICY "pos_auth_read_cloud_cierres"
    ON public.cloud_cierres_caja
    FOR SELECT
    TO authenticated
    USING (
        COALESCE(((select auth.jwt()) -> 'app_metadata' ->> 'pos_active')::boolean, false) = true
        AND company_id = COALESCE(((select auth.jwt()) -> 'app_metadata' ->> 'pos_company_id'), '')
        AND (
            LOWER(COALESCE(((select auth.jwt()) -> 'app_metadata' ->> 'pos_role'), '')) IN ('admin', 'owner', 'superadmin', 'manager', 'supervisor', 'gerente', 'administrador')
            OR (
                COALESCE(cashier_id, '') <> ''
                AND cashier_id = COALESCE(((select auth.jwt()) -> 'app_metadata' ->> 'pos_user_id'), '')
            )
            OR (
                COALESCE(cashier_id, '') = ''
                AND COALESCE(cajero_nombre, '') <> ''
                AND LOWER(cajero_nombre) = LOWER(COALESCE(((select auth.jwt()) -> 'app_metadata' ->> 'pos_name'), ''))
            )
        )
    );

DROP POLICY IF EXISTS "pos_auth_read_cloud_ventas_moviles" ON public.cloud_ventas_moviles;
CREATE POLICY "pos_auth_read_cloud_ventas_moviles"
    ON public.cloud_ventas_moviles
    FOR SELECT
    TO authenticated
    USING (
        COALESCE(((select auth.jwt()) -> 'app_metadata' ->> 'pos_active')::boolean, false) = true
        AND company_id = COALESCE(((select auth.jwt()) -> 'app_metadata' ->> 'pos_company_id'), '')
        AND (
            cashier_id = COALESCE(((select auth.jwt()) -> 'app_metadata' ->> 'pos_user_id'), '')
            OR LOWER(COALESCE(((select auth.jwt()) -> 'app_metadata' ->> 'pos_role'), '')) IN ('admin', 'owner', 'superadmin', 'manager', 'supervisor', 'gerente', 'administrador')
        )
    );

DROP POLICY IF EXISTS "pos_auth_insert_cloud_ventas_moviles" ON public.cloud_ventas_moviles;
CREATE POLICY "pos_auth_insert_cloud_ventas_moviles"
    ON public.cloud_ventas_moviles
    FOR INSERT
    TO authenticated
    WITH CHECK (
        COALESCE(((select auth.jwt()) -> 'app_metadata' ->> 'pos_active')::boolean, false) = true
        AND company_id = COALESCE(((select auth.jwt()) -> 'app_metadata' ->> 'pos_company_id'), '')
        AND cashier_id = COALESCE(((select auth.jwt()) -> 'app_metadata' ->> 'pos_user_id'), '')
    );

DROP POLICY IF EXISTS "pos_auth_insert_cloud_telemetria_movil" ON public.cloud_telemetria_movil;
CREATE POLICY "pos_auth_insert_cloud_telemetria_movil"
    ON public.cloud_telemetria_movil
    FOR INSERT
    TO authenticated
    WITH CHECK (
        COALESCE(((select auth.jwt()) -> 'app_metadata' ->> 'pos_active')::boolean, false) = true
        AND company_id = COALESCE(((select auth.jwt()) -> 'app_metadata' ->> 'pos_company_id'), '')
    );

-- 9. Habilitar Realtime en cloud_configuracion para actualización instantánea de tasa en móviles
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_publication_tables
        WHERE pubname = 'supabase_realtime'
          AND schemaname = 'public'
          AND tablename = 'cloud_configuracion'
    ) THEN
        ALTER PUBLICATION supabase_realtime ADD TABLE public.cloud_configuracion;
    END IF;
END $$;

-- 10. Bucket público de imágenes de productos del comercio (solo lectura pública, escritura vía service_role)
INSERT INTO storage.buckets (id, name, public)
VALUES ('product-images', 'product-images', true)
ON CONFLICT (id) DO UPDATE SET public = true;

-- 11. RPC atómica anti-carreras para rate limit distribuido en pos-cloud-auth (solo service_role)
CREATE OR REPLACE FUNCTION public.increment_cloud_auth_rate_limit(
    p_rate_key TEXT,
    p_max_attempts INTEGER DEFAULT 8,
    p_lock_ms BIGINT DEFAULT 600000
)
RETURNS TABLE(attempts INTEGER, lock_until TIMESTAMPTZ, locked BOOLEAN)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_now TIMESTAMPTZ := NOW();
    v_attempts INTEGER;
    v_lock_until TIMESTAMPTZ;
BEGIN
    INSERT INTO public.cloud_auth_rate_limits AS rl (rate_key, attempts, lock_until, updated_at)
    VALUES (
        p_rate_key,
        1,
        CASE WHEN p_max_attempts <= 1 THEN v_now + (p_lock_ms || ' milliseconds')::INTERVAL ELSE NULL END,
        v_now
    )
    ON CONFLICT (rate_key) DO UPDATE SET
        attempts = CASE
            WHEN rl.lock_until IS NOT NULL AND rl.lock_until <= v_now THEN 1
            ELSE rl.attempts + 1
        END,
        lock_until = CASE
            WHEN (CASE WHEN rl.lock_until IS NOT NULL AND rl.lock_until <= v_now THEN 1 ELSE rl.attempts + 1 END) >= p_max_attempts
                THEN v_now + (p_lock_ms || ' milliseconds')::INTERVAL
            ELSE NULL
        END,
        updated_at = v_now
    RETURNING rl.attempts, rl.lock_until INTO v_attempts, v_lock_until;

    RETURN QUERY SELECT v_attempts, v_lock_until, (v_lock_until IS NOT NULL AND v_lock_until > v_now);
END;
$$;

REVOKE ALL ON FUNCTION public.increment_cloud_auth_rate_limit(TEXT, INTEGER, BIGINT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_cloud_auth_rate_limit(TEXT, INTEGER, BIGINT) TO service_role;
