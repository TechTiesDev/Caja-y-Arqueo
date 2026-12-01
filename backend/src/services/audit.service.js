const { uuidv7 } = require('../utils/uuidv7');
const { getDb, getDefaultEmpresaId } = require('../db/database');

/**
 * Servicio de Historial de Auditoría Inalterable con aislamiento Multi-Tenant (`empresa_id` + `proyecto = 'caja_arqueo'`).
 * Alineado con `core.audit_logs` en Supabase (`creado_en` TIMESTAMPTZ, `detalle_json` JSONB).
 */
async function registrarAuditoria({
  db = getDb(),
  empresaId = undefined,
  usuarioId,
  rolUsuario,
  terminal = 'POS-01',
  modulo = 'CAJA_ARQUEO',
  accion,
  entidadAfectada = null,
  entidadId = null,
  detalle = {},
}) {
  const effectiveEmpresaId = empresaId === undefined ? getDefaultEmpresaId(db) : empresaId;
  const id = uuidv7();
  const creadoEn = new Date().toISOString();

  await db.run(
    `INSERT INTO audit_logs
       (id, proyecto, empresa_id, usuario_id, rol_usuario, terminal, modulo, accion, entidad_afectada, entidad_id, detalle_json, creado_en)
     VALUES (?, 'caja_arqueo', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      effectiveEmpresaId,
      usuarioId,
      rolUsuario,
      terminal,
      modulo,
      accion,
      entidadAfectada,
      entidadId ? String(entidadId) : null,
      JSON.stringify(detalle || {}),
      creadoEn,
    ]
  );

  return {
    id,
    empresa_id: effectiveEmpresaId,
    timestamp: creadoEn,
    creado_en: creadoEn,
    accion,
  };
}

async function listarAuditoria({
  db = getDb(),
  empresaId = undefined,
  limit = 100,
  accion = null,
} = {}) {
  const effectiveEmpresaId = empresaId === undefined ? getDefaultEmpresaId(db) : empresaId;

  if (accion) {
    return db.all(
      `SELECT a.*, a.creado_en AS timestamp, u.nombre AS usuario_nombre
       FROM audit_logs a
       JOIN usuarios u ON u.id = a.usuario_id
       WHERE a.proyecto = 'caja_arqueo' AND a.empresa_id = ? AND a.accion = ?
       ORDER BY a.creado_en DESC
       LIMIT ?`,
      [effectiveEmpresaId, accion, Number(limit)]
    );
  }

  return db.all(
    `SELECT a.*, a.creado_en AS timestamp, u.nombre AS usuario_nombre
     FROM audit_logs a
     JOIN usuarios u ON u.id = a.usuario_id
     WHERE a.proyecto = 'caja_arqueo' AND a.empresa_id = ?
     ORDER BY a.creado_en DESC
     LIMIT ?`,
    [effectiveEmpresaId, Number(limit)]
  );
}

module.exports = { registrarAuditoria, listarAuditoria };
