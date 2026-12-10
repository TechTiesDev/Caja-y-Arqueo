-- ============================================================================
-- MIGRACIÓN C1, E1, C2 PARA SUPABASE (PostgreSQL 17 - Schema caja_arqueo)
-- Ejecutar en Supabase SQL Editor con rol postgres / supabase_admin
-- ============================================================================

-- C1: Renombrar etiqueta visible "Transferencia / QR (MP)" -> "QR"
-- Se conserva codigo = 'QR_TRANSFERENCIA' para preservar integridad con pagos_venta históricos.
UPDATE caja_arqueo.medios_pago
   SET nombre = 'QR'
 WHERE codigo = 'QR_TRANSFERENCIA'
   AND nombre <> 'QR';

-- C2: Catálogo de proveedores por empresa
CREATE TABLE IF NOT EXISTS caja_arqueo.proveedores (
  id UUID PRIMARY KEY,
  empresa_id UUID NOT NULL REFERENCES core.empresas(id) ON DELETE CASCADE,
  nombre TEXT NOT NULL,
  telefono TEXT,
  activo BOOLEAN NOT NULL DEFAULT TRUE,
  creado_en TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (empresa_id, nombre)
);

CREATE INDEX IF NOT EXISTS idx_proveedores_empresa
  ON caja_arqueo.proveedores(empresa_id, activo);

GRANT SELECT, INSERT, UPDATE ON caja_arqueo.proveedores TO app_caja_arqueo;

-- C2 + E1: Columnas de titularidad e idempotencia en turnos_caja y movimientos_caja
ALTER TABLE caja_arqueo.turnos_caja
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT;

ALTER TABLE caja_arqueo.movimientos_caja
  ADD COLUMN IF NOT EXISTS contraparte_tipo TEXT CHECK (contraparte_tipo IN ('DUENO', 'PROVEEDOR', 'SUPERVISOR')),
  ADD COLUMN IF NOT EXISTS contraparte_id UUID,
  ADD COLUMN IF NOT EXISTS contraparte_nombre TEXT,
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT;

CREATE INDEX IF NOT EXISTS idx_movimientos_empresa_fecha
  ON caja_arqueo.movimientos_caja(empresa_id, creado_en DESC);

-- E1: Restricciones únicas contra duplicados por doble clic o reintentos de red
-- Nota: Si ya existieran turnos ABIERTO duplicados en un mismo puesto, limpiarlos antes con el script de saneamiento.
CREATE UNIQUE INDEX IF NOT EXISTS idx_turnos_unico_abierto
  ON caja_arqueo.turnos_caja(empresa_id, puesto_caja)
  WHERE estado = 'ABIERTO';

CREATE UNIQUE INDEX IF NOT EXISTS idx_turnos_idempotency
  ON caja_arqueo.turnos_caja(empresa_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_movimientos_idempotency
  ON caja_arqueo.movimientos_caja(empresa_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
