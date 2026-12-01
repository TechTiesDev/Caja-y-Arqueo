const { verifyToken } = require('../utils/crypto');
const { getDb } = require('../db/database');

/**
 * Matriz de Permisos por Rol (RBAC Multi-Tenant + Rol Global SOPORTE):
 * - SOPORTE (Dentro de empresa): Adopta la vista y permisos operativos completos del DUENO de esa empresa.
 * - DUENO: Acceso total a su empresa.
 * - SUPERVISOR: Total de caja del turno activo, entradas/salidas, apertura de cajón.
 * - CAJERO: Cobro, salidas menores y arqueo ciego en su empresa.
 */
const PERMISSIONS = {
  REGISTRAR_VENTA: ['CAJERO', 'SUPERVISOR', 'DUENO', 'SOPORTE'],
  ABRIR_CAJA: ['CAJERO', 'SUPERVISOR', 'DUENO', 'SOPORTE'],
  REGISTRAR_MOVIMIENTO_CAJA: ['CAJERO', 'SUPERVISOR', 'DUENO', 'SOPORTE'],
  AUTORIZAR_MOVIMIENTO_CAJA: ['SUPERVISOR', 'DUENO', 'SOPORTE'],
  ARQUEO_CIEGO_CIERRE: ['CAJERO', 'SUPERVISOR', 'DUENO', 'SOPORTE'],
  ABRIR_CAJON_SIN_VENTA: ['SUPERVISOR', 'DUENO', 'SOPORTE'],
  VER_TOTAL_CAJA_TURNO_ACTIVO: ['SUPERVISOR', 'DUENO', 'SOPORTE'],

  // Permisos de Dueño (y Soporte en Modo Mantenimiento dentro de una empresa)
  VER_SALDO_ESPERADO_Y_FALTANTES: ['DUENO', 'SOPORTE'],
  VER_REPORTES_Y_DASHBOARD_VIVO: ['DUENO', 'SOPORTE'],
  EXPORTAR_EXCEL_PDF: ['DUENO', 'SOPORTE'],
  ANULAR_VENTA_O_RUBRO: ['DUENO', 'SOPORTE'],
  ADMINISTRAR_CATALOGOS: ['DUENO', 'SOPORTE'],
  VER_AUDIT_LOGS: ['DUENO', 'SOPORTE'],

  // Exclusivo de Soporte a nivel plataforma
  SOPORTE_PLATAFORMA: ['SOPORTE'],
};

function hasPermission(rol, permissionKey) {
  const allowedRoles = PERMISSIONS[permissionKey];
  if (!allowedRoles) return false;
  return allowedRoles.includes(rol);
}

function extractUserFromRequest(req) {
  const authHeader = req.headers['authorization'] || '';
  if (!authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7).trim();
  return verifyToken(token);
}

/**
 * Sección 6.1: Middleware / Dependencia Global de Autenticación y Aislamiento Multi-Tenant.
 * En PostgreSQL (Supabase) jamás recrea empresas ni usuarios falsos: valida estrictamente contra la BD persistente.
 */
async function getCurrentUser(req, { db = getDb(), allowWithoutCompany = false } = {}) {
  const payload = extractUserFromRequest(req);
  if (!payload) {
    const err = new Error('No autenticado. Inicie sesión.');
    err.statusCode = 401;
    throw err;
  }

  const userId = payload.sub || payload.id;
  let user = await db.get('SELECT * FROM usuarios WHERE id = ?', [userId]);

  // Solo si corre sobre SQLite efímero en /tmp (Vercel sin PostgreSQL) rehidrata sesión temporal
  const isEphemeralTmpSqlite =
    !db.isPostgres && process.env.DB_PATH && process.env.DB_PATH.includes('tmp');

  if (!user && isEphemeralTmpSqlite && payload.rol && (payload.username || payload.email)) {
    if (payload.empresa_id) {
      const empExists = await db.get('SELECT id FROM empresas WHERE id = ?', [payload.empresa_id]);
      if (!empExists) {
        const { seedCompanyCatalogs } = require('../db/database');
        await db.run(
          `INSERT INTO empresas (id, proyecto, nombre, activo) VALUES (?, 'caja_arqueo', ?, TRUE)`,
          [payload.empresa_id, payload.empresa_nombre || 'Comercio Activo']
        );
        await seedCompanyCatalogs(db, payload.empresa_id, false);
      }
    }
    const { hashPin } = require('../utils/crypto');
    const hashed = hashPin('9999');
    await db.run(
      `INSERT INTO usuarios (id, proyecto, empresa_id, nombre, username, email, password_hash, rol, activo)
       VALUES (?, 'caja_arqueo', ?, ?, ?, ?, ?, ?, TRUE)
       ON CONFLICT (id) DO NOTHING`,
      [
        userId,
        payload.empresa_id || null,
        payload.nombre || 'Usuario',
        payload.username || payload.email,
        payload.email || null,
        hashed,
        payload.rol,
      ]
    );
    user = await db.get('SELECT * FROM usuarios WHERE id = ?', [userId]);
  }

  if (!user || !user.activo) {
    const err = new Error('Usuario inexistente o deshabilitado.');
    err.statusCode = 401;
    throw err;
  }

  if (['DUENO', 'SUPERVISOR', 'CAJERO', 'OPERADOR'].includes(user.rol)) {
    if (!user.empresa_id) {
      const err = new Error('Sin acceso activo a una empresa');
      err.statusCode = 403;
      throw err;
    }
    const empresa = await db.get('SELECT * FROM empresas WHERE id = ?', [user.empresa_id]);
    if (!empresa || !empresa.activo) {
      const err = new Error('Sin acceso activo a una empresa');
      err.statusCode = 403;
      throw err;
    }
    if (payload.empresa_id && payload.empresa_id !== user.empresa_id) {
      const err = new Error('Inconsistencia de empresa en sesión');
      err.statusCode = 403;
      throw err;
    }
    user.empresa = empresa;
    user.empresa_nombre = empresa.nombre;
  } else if (user.rol === 'SOPORTE') {
    if (payload.empresa_id !== null && payload.empresa_id !== undefined) {
      const empresa = await db.get('SELECT * FROM empresas WHERE id = ?', [payload.empresa_id]);
      if (!empresa) {
        const err = new Error('Empresa no encontrada');
        err.statusCode = 404;
        throw err;
      }
      user.empresa_id = empresa.id;
      user.empresa = empresa;
      user.empresa_nombre = empresa.nombre;
    } else {
      user.empresa_id = null;
      user.empresa = null;
      user.empresa_nombre = null;
    }
  }

  if (!allowWithoutCompany && !user.empresa_id) {
    const err = new Error('Debe ingresar a una empresa para acceder a este módulo');
    err.statusCode = 403;
    throw err;
  }

  return user;
}

async function requirePermission(req, permissionKey, { db = getDb(), allowWithoutCompany = false } = {}) {
  const user = await getCurrentUser(req, { db, allowWithoutCompany });
  if (!hasPermission(user.rol, permissionKey)) {
    const err = new Error(
      `ACCESO_DENEGADO_RNF03: El rol '${user.rol}' no tiene permiso para '${permissionKey}'.`
    );
    err.statusCode = 403;
    throw err;
  }
  return user;
}

module.exports = {
  PERMISSIONS,
  hasPermission,
  extractUserFromRequest,
  getCurrentUser,
  requirePermission,
};
