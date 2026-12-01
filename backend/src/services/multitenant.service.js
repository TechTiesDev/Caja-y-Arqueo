const { uuidv7 } = require('../utils/uuidv7');
const { hashPin, verifyPin, issueSessionTokens } = require('../utils/crypto');
const { getDb, seedCompanyCatalogs } = require('../db/database');

/**
 * 4.1. Creación de Empresa y su Primer Dueño en una única transacción atómica (PostgreSQL / SQLite).
 */
async function registerEmpresa(
  db = getDb(),
  {
    nombre_empresa,
    nombre,
    identificador_fiscal = null,
    telefono = null,
    email_empresa = null,
    direccion = null,
    nombre_dueno,
    email_dueno,
    username_dueno = null,
    telefono_dueno = null,
    password_dueno,
  }
) {
  const empName = String(nombre_empresa || nombre || '').trim();
  const duenoName = String(nombre_dueno || '').trim();
  const emailNorm = String(email_dueno || '').trim().toLowerCase();
  const usernameNorm = String(username_dueno || emailNorm).trim().toLowerCase();
  const pass = String(password_dueno || '');

  if (!empName || !duenoName || !emailNorm || !pass) {
    const err = new Error('Nombre de empresa, nombre del dueño, email y contraseña/PIN son obligatorios.');
    err.statusCode = 400;
    throw err;
  }

  const existente = await db.get(
    `SELECT id FROM usuarios
     WHERE proyecto IN ('caja_arqueo', 'global')
       AND (LOWER(email) = ? OR LOWER(username) = ?)`,
    [emailNorm, usernameNorm]
  );
  if (existente) {
    const err = new Error('Email o usuario ya registrado');
    err.statusCode = 409;
    throw err;
  }

  const empresaId = uuidv7();
  const duenoId = uuidv7();
  const now = new Date().toISOString();
  const hashed = hashPin(pass);
  const slug = `${empName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '')}-${empresaId.slice(-6)}`;

  await db.transaction(async (tx) => {
    await tx.run(
      `INSERT INTO empresas (id, proyecto, nombre, slug, identificador_fiscal, telefono, email, direccion, activo, creado_en, actualizado_en)
       VALUES (?, 'caja_arqueo', ?, ?, ?, ?, ?, ?, TRUE, ?, ?)`,
      [empresaId, empName, slug, identificador_fiscal, telefono, email_empresa || emailNorm, direccion, now, now]
    );

    await tx.run(
      `INSERT INTO usuarios (id, proyecto, empresa_id, nombre, username, email, telefono, password_hash, rol, activo, creado_en, actualizado_en)
       VALUES (?, 'caja_arqueo', ?, ?, ?, ?, ?, ?, 'DUENO', TRUE, ?, ?)`,
      [duenoId, empresaId, duenoName, usernameNorm, emailNorm, telefono_dueno, hashed, now, now]
    );

    await seedCompanyCatalogs(tx, empresaId, false);
  });

  const dueno = await db.get('SELECT * FROM usuarios WHERE id = ?', [duenoId]);
  const empresa = await db.get('SELECT * FROM empresas WHERE id = ?', [empresaId]);
  const tokens = issueSessionTokens(dueno, empresa.nombre);

  return {
    ...tokens,
    empresa,
    usuario: {
      id: dueno.id,
      empresa_id: dueno.empresa_id,
      empresa_nombre: empresa.nombre,
      nombre: dueno.nombre,
      username: dueno.username,
      email: dueno.email,
      rol: dueno.rol,
    },
  };
}

function normalizarRolInterno(rolInput) {
  if (!rolInput) return 'CAJERO';
  const r = String(rolInput).trim().toUpperCase();
  if (r === 'SOPORTE') {
    const err = new Error('PROHIBIDO: No puede asignar el rol SOPORTE desde la gestión de empresa.');
    err.statusCode = 403;
    throw err;
  }
  if (r === 'EMPLEADO') return 'CAJERO';
  if (!['DUENO', 'SUPERVISOR', 'CAJERO'].includes(r)) {
    const err = new Error('Rol inválido. Use DUENO, SUPERVISOR o CAJERO.');
    err.statusCode = 400;
    throw err;
  }
  return r;
}

async function listarUsuariosEmpresa(db = getDb(), actor) {
  return db.all(
    `SELECT id, empresa_id, nombre, username, email, telefono, rol, activo, creado_en, actualizado_en
     FROM usuarios
     WHERE empresa_id = ? AND rol IN ('DUENO', 'SUPERVISOR', 'CAJERO')
     ORDER BY nombre ASC`,
    [actor.empresa_id]
  );
}

async function crearUsuarioEmpresa(db = getDb(), payload, actor) {
  const rol = normalizarRolInterno(payload.rol);
  const nombre = String(payload.nombre || '').trim();
  const email = payload.email ? String(payload.email).trim().toLowerCase() : null;
  const username = String(payload.username || email || '').trim().toLowerCase();
  const pass = String(payload.password || payload.pin || '');

  if (!nombre || !username || !pass) {
    const err = new Error('Nombre, usuario/email y contraseña/PIN son obligatorios.');
    err.statusCode = 400;
    throw err;
  }

  const dup = await db.get(
    `SELECT id FROM usuarios
     WHERE proyecto IN ('caja_arqueo', 'global')
       AND (LOWER(username) = ? OR (email IS NOT NULL AND LOWER(email) = ?))`,
    [username, email || '']
  );
  if (dup) {
    const err = new Error('El usuario o email ya existe.');
    err.statusCode = 409;
    throw err;
  }

  const id = uuidv7();
  const now = new Date().toISOString();
  const hashed = hashPin(pass);

  await db.run(
    `INSERT INTO usuarios (id, proyecto, empresa_id, nombre, username, email, telefono, password_hash, rol, activo, creado_en, actualizado_en)
     VALUES (?, 'caja_arqueo', ?, ?, ?, ?, ?, ?, ?, TRUE, ?, ?)`,
    [id, actor.empresa_id, nombre, username, email, payload.telefono || null, hashed, rol, now, now]
  );

  return db.get(
    'SELECT id, empresa_id, nombre, username, email, telefono, rol, activo, creado_en FROM usuarios WHERE id = ?',
    [id]
  );
}

async function editarUsuarioEmpresa(db = getDb(), targetId, payload, actor) {
  if (payload.rol !== undefined) {
    normalizarRolInterno(payload.rol);
  }

  const target = await db.get(
    "SELECT * FROM usuarios WHERE id = ? AND empresa_id = ? AND rol IN ('DUENO', 'SUPERVISOR', 'CAJERO')",
    [targetId, actor.empresa_id]
  );

  if (!target) {
    const err = new Error('Usuario no encontrado en esta empresa.');
    err.statusCode = 404;
    throw err;
  }

  const nuevoNombre = payload.nombre !== undefined ? String(payload.nombre).trim() : target.nombre;
  const nuevoEmail = payload.email !== undefined ? String(payload.email).trim().toLowerCase() : target.email;
  const nuevoTel = payload.telefono !== undefined ? payload.telefono : target.telefono;
  const nuevoRol = payload.rol !== undefined ? normalizarRolInterno(payload.rol) : target.rol;
  const nuevoActivo = payload.activo !== undefined ? Boolean(payload.activo) : Boolean(target.activo);
  const nuevoHash =
    payload.password || payload.pin
      ? hashPin(payload.password || payload.pin)
      : target.password_hash || target.pin_hash;

  await db.run(
    `UPDATE usuarios
     SET nombre = ?, email = ?, telefono = ?, rol = ?, activo = ?, password_hash = ?, actualizado_en = ?
     WHERE id = ? AND empresa_id = ?`,
    [
      nuevoNombre,
      nuevoEmail,
      nuevoTel,
      nuevoRol,
      nuevoActivo,
      nuevoHash,
      new Date().toISOString(),
      targetId,
      actor.empresa_id,
    ]
  );

  return db.get(
    'SELECT id, empresa_id, nombre, username, email, telefono, rol, activo, actualizado_en FROM usuarios WHERE id = ?',
    [targetId]
  );
}

function exigirSoporteFueraDeEmpresa(actor) {
  if (!actor || actor.rol !== 'SOPORTE') {
    const err = new Error('Acceso exclusivo para el rol SOPORTE.');
    err.statusCode = 403;
    throw err;
  }
  if (actor.empresa_id) {
    const err = new Error('Debe salir de la empresa en mantenimiento antes de gestionar la plataforma.');
    err.statusCode = 403;
    throw err;
  }
}

async function listarUsuariosSoporte(db = getDb(), actor) {
  exigirSoporteFueraDeEmpresa(actor);
  return db.all(
    `SELECT id, nombre, username, email, telefono, rol, activo, creado_en, actualizado_en
     FROM usuarios
     WHERE rol = 'SOPORTE' AND proyecto IN ('caja_arqueo', 'global')
     ORDER BY creado_en ASC`
  );
}

async function crearUsuarioSoporte(db = getDb(), payload, actor) {
  exigirSoporteFueraDeEmpresa(actor);
  const nombre = String(payload.nombre || '').trim();
  const email = String(payload.email || payload.username || '').trim().toLowerCase();
  const username = String(payload.username || email).trim().toLowerCase();
  const pass = String(payload.password || payload.pin || '');

  if (!nombre || !email || !pass) {
    const err = new Error('Nombre, email y contraseña/PIN son obligatorios.');
    err.statusCode = 400;
    throw err;
  }

  const dup = await db.get(
    `SELECT id FROM usuarios
     WHERE proyecto IN ('caja_arqueo', 'global')
       AND (LOWER(email) = ? OR LOWER(username) = ?)`,
    [email, username]
  );
  if (dup) {
    const err = new Error('El email o usuario ya está registrado.');
    err.statusCode = 409;
    throw err;
  }

  const id = uuidv7();
  const now = new Date().toISOString();
  const hashed = hashPin(pass);

  await db.run(
    `INSERT INTO usuarios (id, proyecto, empresa_id, nombre, username, email, telefono, password_hash, rol, activo, creado_en, actualizado_en)
     VALUES (?, 'global', NULL, ?, ?, ?, ?, ?, 'SOPORTE', TRUE, ?, ?)`,
    [id, nombre, username, email, payload.telefono || null, hashed, now, now]
  );

  return db.get(
    'SELECT id, empresa_id, nombre, username, email, telefono, rol, activo, creado_en FROM usuarios WHERE id = ?',
    [id]
  );
}

async function editarUsuarioSoporte(db = getDb(), targetId, payload, actor) {
  exigirSoporteFueraDeEmpresa(actor);
  const target = await db.get("SELECT * FROM usuarios WHERE id = ? AND rol = 'SOPORTE'", [targetId]);
  if (!target) {
    const err = new Error('Usuario de Soporte no encontrado.');
    err.statusCode = 404;
    throw err;
  }

  const nuevoNombre = payload.nombre !== undefined ? String(payload.nombre).trim() : target.nombre;
  const nuevoEmail = payload.email !== undefined ? String(payload.email).trim().toLowerCase() : target.email;
  const nuevoTel = payload.telefono !== undefined ? payload.telefono : target.telefono;
  const nuevoActivo = payload.activo !== undefined ? Boolean(payload.activo) : Boolean(target.activo);
  const nuevoHash =
    payload.password || payload.pin
      ? hashPin(payload.password || payload.pin)
      : target.password_hash || target.pin_hash;

  await db.run(
    `UPDATE usuarios
     SET nombre = ?, email = ?, telefono = ?, activo = ?, password_hash = ?, actualizado_en = ?
     WHERE id = ? AND rol = 'SOPORTE'`,
    [nuevoNombre, nuevoEmail, nuevoTel, nuevoActivo, nuevoHash, new Date().toISOString(), targetId]
  );

  return db.get(
    'SELECT id, empresa_id, nombre, username, email, telefono, rol, activo, actualizado_en FROM usuarios WHERE id = ?',
    [targetId]
  );
}

async function eliminarUsuarioSoporte(db = getDb(), targetId, actor) {
  exigirSoporteFueraDeEmpresa(actor);
  if (targetId === actor.id) {
    const err = new Error('No puedes eliminar tu propio usuario en sesión');
    err.statusCode = 400;
    throw err;
  }
  const target = await db.get("SELECT id FROM usuarios WHERE id = ? AND rol = 'SOPORTE'", [targetId]);
  if (!target) {
    const err = new Error('Usuario de Soporte no encontrado.');
    err.statusCode = 404;
    throw err;
  }
  await db.run("DELETE FROM usuarios WHERE id = ? AND rol = 'SOPORTE'", [targetId]);
  return { eliminado: true, id: targetId };
}

async function listarEmpresasParaSoporte(db = getDb(), actor, search = '') {
  exigirSoporteFueraDeEmpresa(actor);
  const q = `%${String(search || '').trim().toLowerCase()}%`;
  return db.all(
    `SELECT
       e.*,
       (SELECT COUNT(*) FROM usuarios u WHERE u.empresa_id = e.id AND u.rol != 'SOPORTE') AS total_usuarios,
       (SELECT COUNT(*) FROM ventas v WHERE v.empresa_id = e.id AND v.estado = 'COMPLETADA') AS total_ventas
     FROM empresas e
     WHERE e.proyecto = 'caja_arqueo'
       AND (
         LOWER(e.nombre) LIKE ?
         OR LOWER(COALESCE(e.identificador_fiscal, '')) LIKE ?
         OR LOWER(COALESCE(e.direccion, '')) LIKE ?
       )
     ORDER BY e.creado_en DESC`,
    [q, q, q]
  );
}

async function ingresarEmpresaSoporte(db = getDb(), empresaId, actor, ipOrigen = '127.0.0.1') {
  if (!actor || actor.rol !== 'SOPORTE') {
    const err = new Error('Solo el rol SOPORTE puede ingresar en modo mantenimiento.');
    err.statusCode = 403;
    throw err;
  }
  const empresa = await db.get("SELECT * FROM empresas WHERE id = ? AND proyecto = 'caja_arqueo'", [
    empresaId,
  ]);
  if (!empresa) {
    const err = new Error('Empresa no encontrada.');
    err.statusCode = 404;
    throw err;
  }

  const now = new Date().toISOString();
  await db.run('UPDATE usuarios SET empresa_id = ?, actualizado_en = ? WHERE id = ?', [
    empresa.id,
    now,
    actor.id,
  ]);

  await db.run(
    `INSERT INTO soporte_accesos_log (id, proyecto, soporte_user_id, empresa_id, accion, ip_origen, creado_en)
     VALUES (?, 'caja_arqueo', ?, ?, 'INGRESO', ?, ?)`,
    [uuidv7(), actor.id, empresa.id, ipOrigen, now]
  );

  const userActualizado = await db.get('SELECT * FROM usuarios WHERE id = ?', [actor.id]);
  const tokens = issueSessionTokens({ ...userActualizado, empresa_id: empresa.id }, empresa.nombre);

  return {
    ...tokens,
    empresa_id: empresa.id,
    empresa_nombre: empresa.nombre,
    usuario: {
      id: userActualizado.id,
      nombre: userActualizado.nombre,
      username: userActualizado.username,
      email: userActualizado.email,
      rol: userActualizado.rol,
      empresa_id: empresa.id,
      empresa_nombre: empresa.nombre,
    },
  };
}

async function salirEmpresaSoporte(db = getDb(), actor, ipOrigen = '127.0.0.1') {
  if (!actor || actor.rol !== 'SOPORTE') {
    const err = new Error('Solo el rol SOPORTE puede salir del modo mantenimiento.');
    err.statusCode = 403;
    throw err;
  }

  const now = new Date().toISOString();
  const dbRow = await db.get('SELECT empresa_id FROM usuarios WHERE id = ?', [actor.id]);
  const prevEmpresaId = actor.empresa_id || dbRow?.empresa_id;

  if (prevEmpresaId) {
    await db.run(
      `INSERT INTO soporte_accesos_log (id, proyecto, soporte_user_id, empresa_id, accion, ip_origen, creado_en)
       VALUES (?, 'caja_arqueo', ?, ?, 'SALIDA', ?, ?)`,
      [uuidv7(), actor.id, prevEmpresaId, ipOrigen, now]
    );
  }

  await db.run('UPDATE usuarios SET empresa_id = NULL, actualizado_en = ? WHERE id = ?', [
    now,
    actor.id,
  ]);

  const userActualizado = await db.get('SELECT * FROM usuarios WHERE id = ?', [actor.id]);
  userActualizado.empresa_id = null;
  const tokens = issueSessionTokens(userActualizado, null);

  return {
    ...tokens,
    empresa_id: null,
    empresa_nombre: null,
    usuario: {
      id: userActualizado.id,
      nombre: userActualizado.nombre,
      username: userActualizado.username,
      email: userActualizado.email,
      rol: userActualizado.rol,
      empresa_id: null,
      empresa_nombre: null,
    },
  };
}

async function cambiarPasswordPropia(db = getDb(), { password_actual, password_nueva }, actor) {
  if (!password_actual || !password_nueva) {
    const err = new Error('Debe indicar la contraseña actual y la nueva contraseña.');
    err.statusCode = 400;
    throw err;
  }
  const user = await db.get('SELECT * FROM usuarios WHERE id = ?', [actor.id]);
  if (!user || !verifyPin(password_actual, user.password_hash || user.pin_hash)) {
    const err = new Error('La contraseña/PIN actual es incorrecta.');
    err.statusCode = 400;
    throw err;
  }
  const hashed = hashPin(password_nueva);
  await db.run('UPDATE usuarios SET password_hash = ?, actualizado_en = ? WHERE id = ?', [
    hashed,
    new Date().toISOString(),
    actor.id,
  ]);
  return { actualizado: true };
}

module.exports = {
  registerEmpresa,
  listarUsuariosEmpresa,
  crearUsuarioEmpresa,
  editarUsuarioEmpresa,
  listarUsuariosSoporte,
  crearUsuarioSoporte,
  editarUsuarioSoporte,
  eliminarUsuarioSoporte,
  listarEmpresasParaSoporte,
  ingresarEmpresaSoporte,
  salirEmpresaSoporte,
  cambiarPasswordPropia,
};
