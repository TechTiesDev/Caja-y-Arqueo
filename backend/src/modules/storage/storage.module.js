const { config } = require('../../core/config');
const { runHotBackup } = require('../../core/database');
const { uuidv7 } = require('../../core/uuidv7');
const { ValidationError } = require('../../core/errors');
const { recordAudit } = require('../audit/audit.module');

const storageModule = {
  name: 'storage',
  prefix: '/api/v1/sistema',
  permissions: {
    SOPORTE_PLATAFORMA: ['SOPORTE'],
    GESTIONAR_BACKUPS_STORAGE: ['DUENO', 'SOPORTE'],
  },
  routes: [
    {
      method: 'GET',
      path: '/storage/status',
      permission: 'GESTIONAR_BACKUPS_STORAGE',
      allowWithoutCompany: true,
      handler: async ({ db, actor }) => {
        const stats = actor.empresa_id
          ? await db.get(
              `SELECT COUNT(*) AS total_files, COALESCE(SUM(tamano_bytes), 0) AS used_bytes
               FROM archivos_storage
               WHERE proyecto = 'caja_arqueo' AND empresa_id = ?`,
              [actor.empresa_id]
            )
          : await db.get(
              `SELECT COUNT(*) AS total_files, COALESCE(SUM(tamano_bytes), 0) AS used_bytes
               FROM archivos_storage
               WHERE proyecto = 'caja_arqueo'`
            );

        const quotaBytes = config.storageQuotaMb * 1024 * 1024;
        const usedBytes = Number(stats?.used_bytes || 0);
        const percentUsed =
          quotaBytes > 0 ? Number(((usedBytes / quotaBytes) * 100).toFixed(2)) : 0;

        return {
          status: 200,
          data: {
            storage_provider: db.isPostgres ? 'supabase' : 'local',
            bucket: 'uploads',
            empresa_id: actor.empresa_id || null,
            total_archivos: Number(stats?.total_files || 0),
            used_mb: Number((usedBytes / (1024 * 1024)).toFixed(2)),
            quota_mb: config.storageQuotaMb,
            percent_used: percentUsed,
            alert_near_limit: percentUsed >= 80,
            alert_critical: percentUsed >= 90,
          },
        };
      },
    },
    {
      method: 'GET',
      path: '/storage/backup',
      permission: 'SOPORTE_PLATAFORMA',
      allowWithoutCompany: true,
      handler: async ({ db, actor }) => {
        const files = actor.empresa_id
          ? await db.all(
              "SELECT * FROM archivos_storage WHERE proyecto = 'caja_arqueo' AND empresa_id = ? ORDER BY creado_en ASC",
              [actor.empresa_id]
            )
          : await db.all(
              "SELECT * FROM archivos_storage WHERE proyecto = 'caja_arqueo' ORDER BY creado_en ASC"
            );

        return {
          status: 200,
          data: {
            manifest: {
              exported_at: new Date().toISOString(),
              total_archivos: files.length,
              archivos: files,
            },
          },
        };
      },
    },
    {
      method: 'POST',
      path: '/storage/restore',
      permission: 'SOPORTE_PLATAFORMA',
      allowWithoutCompany: true,
      handler: async ({ db, actor, body }) => {
        const archivos = Array.isArray(body?.manifest?.archivos)
          ? body.manifest.archivos
          : Array.isArray(body?.archivos)
            ? body.archivos
            : null;
        if (!archivos) {
          throw new ValidationError(
            'Se requiere una lista `archivos` o `manifest.archivos` para restaurar.'
          );
        }

        let restoredCount = 0;
        await db.transaction(async (tx) => {
          for (const item of archivos) {
            await tx.run(
              `INSERT INTO archivos_storage
                 (id, proyecto, empresa_id, subido_por_id, modulo, entidad_id, proveedor, bucket, ruta_objeto, url_publica, mime_type, tamano_bytes, creado_en)
               VALUES (?, 'caja_arqueo', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT (id) DO UPDATE SET
                 ruta_objeto = EXCLUDED.ruta_objeto,
                 url_publica = EXCLUDED.url_publica,
                 tamano_bytes = EXCLUDED.tamano_bytes`,
              [
                item.id || uuidv7(),
                item.empresa_id,
                item.subido_por_id || actor.id,
                item.modulo || 'RESTORED',
                item.entidad_id || 'N/A',
                item.proveedor || 'local',
                item.bucket || 'uploads',
                item.ruta_objeto || '',
                item.url_publica || '',
                item.mime_type || 'application/octet-stream',
                Number(item.tamano_bytes || 0),
                item.creado_en || new Date().toISOString(),
              ]
            );
            restoredCount += 1;
          }
        });

        await recordAudit(db, {
          empresaId: actor.empresa_id || null,
          usuarioId: actor.id,
          rolUsuario: actor.rol,
          modulo: 'STORAGE',
          accion: 'RESTAURAR_STORAGE_BACKUP',
          entidadAfectada: 'archivos_storage',
          detalle: { restored_files: restoredCount },
        });

        return { status: 200, data: { restored_files: restoredCount } };
      },
    },
    {
      method: 'DELETE',
      path: '/storage/clear',
      permission: 'SOPORTE_PLATAFORMA',
      allowWithoutCompany: true,
      handler: async ({ db, actor }) => {
        const res = actor.empresa_id
          ? await db.run(
              "DELETE FROM archivos_storage WHERE proyecto = 'caja_arqueo' AND empresa_id = ?",
              [actor.empresa_id]
            )
          : await db.run("DELETE FROM archivos_storage WHERE proyecto = 'caja_arqueo'");

        await recordAudit(db, {
          empresaId: actor.empresa_id || null,
          usuarioId: actor.id,
          rolUsuario: actor.rol,
          modulo: 'STORAGE',
          accion: 'VACIAR_STORAGE',
          entidadAfectada: 'archivos_storage',
          detalle: { deleted_files: res.changes },
        });

        return { status: 200, data: { deleted_files: res.changes } };
      },
    },
    {
      method: 'POST',
      path: '/backups/ejecutar',
      permission: 'GESTIONAR_BACKUPS_STORAGE',
      allowWithoutCompany: true,
      handler: async ({ db, actor }) => {
        const backup = await runHotBackup(db, undefined, actor.id, actor.empresa_id || null);

        await recordAudit(db, {
          empresaId: actor.empresa_id || null,
          usuarioId: actor.id,
          rolUsuario: actor.rol,
          modulo: 'STORAGE',
          accion: 'EJECUCION_HOT_BACKUP',
          entidadAfectada: 'respaldos_sistema',
          entidadId: backup.id,
          detalle: {
            archivo: backup.archivo,
            tamano_bytes: backup.tamano_bytes,
            checksum_sha256: backup.checksum_sha256,
          },
        });

        return { status: 201, data: { backup } };
      },
    },
    {
      method: 'GET',
      path: '/backups',
      permission: 'GESTIONAR_BACKUPS_STORAGE',
      allowWithoutCompany: true,
      handler: async ({ db, actor }) => {
        const rows = actor.empresa_id
          ? await db.all(
              `SELECT * FROM respaldos_sistema
               WHERE proyecto IN ('caja_arqueo', 'all')
                 AND (empresa_id = ? OR empresa_id IS NULL)
               ORDER BY creado_en DESC LIMIT 50`,
              [actor.empresa_id]
            )
          : await db.all(
              `SELECT * FROM respaldos_sistema
               WHERE proyecto IN ('caja_arqueo', 'all')
               ORDER BY creado_en DESC LIMIT 50`
            );

        return { status: 200, data: { items: rows, total: rows.length } };
      },
    },
  ],
};

module.exports = { storageModule };
