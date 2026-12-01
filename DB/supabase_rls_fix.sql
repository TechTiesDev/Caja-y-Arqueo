-- ============================================================================
-- AJUSTE IDEMPOTENTE DE PERMISOS Y POLÍTICAS RLS EN SUPABASE PARA CAJA Y ARQUEO
-- Ejecutar una única vez en el SQL Editor de Supabase antes o después de activar Render.
-- ============================================================================

-- 1. Asegurar que `app_caja_arqueo` tenga search_path y propiedad sobre las 8 tablas de `caja_arqueo`
GRANT app_caja_arqueo TO CURRENT_USER;
ALTER ROLE app_caja_arqueo SET search_path TO caja_arqueo, core, public;

ALTER TABLE caja_arqueo.rubros             OWNER TO app_caja_arqueo;
ALTER TABLE caja_arqueo.medios_pago        OWNER TO app_caja_arqueo;
ALTER TABLE caja_arqueo.clientes_fiado     OWNER TO app_caja_arqueo;
ALTER TABLE caja_arqueo.turnos_caja        OWNER TO app_caja_arqueo;
ALTER TABLE caja_arqueo.movimientos_caja   OWNER TO app_caja_arqueo;
ALTER TABLE caja_arqueo.ventas             OWNER TO app_caja_arqueo;
ALTER TABLE caja_arqueo.lineas_venta_rubro OWNER TO app_caja_arqueo;
ALTER TABLE caja_arqueo.pagos_venta        OWNER TO app_caja_arqueo;

-- 2. Completar políticas RLS en las tablas auxiliares de `core` que tenían RLS activo sin policy
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'core' AND tablename = 'soporte_accesos_log' AND policyname = 'pol_core_soporte_log_aislamiento'
  ) THEN
    CREATE POLICY pol_core_soporte_log_aislamiento ON core.soporte_accesos_log
      USING (proyecto = core.current_proyecto() AND core.current_user_role() = 'SOPORTE')
      WITH CHECK (proyecto = core.current_proyecto() AND core.current_user_role() = 'SOPORTE');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'core' AND tablename = 'archivos_storage' AND policyname = 'pol_core_archivos_aislamiento'
  ) THEN
    CREATE POLICY pol_core_archivos_aislamiento ON core.archivos_storage
      USING (
        proyecto = core.current_proyecto()
        AND (core.current_user_role() = 'SOPORTE' OR empresa_id = core.current_empresa_id())
      )
      WITH CHECK (
        proyecto = core.current_proyecto()
        AND (core.current_user_role() = 'SOPORTE' OR empresa_id = core.current_empresa_id())
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'core' AND tablename = 'respaldos_sistema' AND policyname = 'pol_core_respaldos_aislamiento'
  ) THEN
    CREATE POLICY pol_core_respaldos_aislamiento ON core.respaldos_sistema
      USING (
        proyecto IN (core.current_proyecto(), 'all')
        AND (core.current_user_role() = 'SOPORTE' OR empresa_id = core.current_empresa_id())
      )
      WITH CHECK (
        proyecto IN (core.current_proyecto(), 'all')
        AND (core.current_user_role() = 'SOPORTE' OR empresa_id = core.current_empresa_id())
      );
  END IF;
END $$;
