const { uuidv7 } = require('../utils/uuidv7');
const { hashPin } = require('../utils/crypto');
const { getDb, getDefaultEmpresaId } = require('../db/database');
const { registrarAuditoria } = require('./audit.service');

/**
 * Obtiene el snapshot de catálogos administrables aislado por `empresa_id`.
 */
async function obtenerSnapshotCatalogos(db = getDb(), empresaId = undefined) {
  const effectiveEmpresaId = empresaId || getDefaultEmpresaId(db);

  // E1: Agrupar las lecturas en una sola transacción para reutilizar conexión/contexto RLS en PostgreSQL
  return db.transaction(async (tx) => {
    const empleados = await tx.all(
      `SELECT id, empresa_id, nombre, username, email, rol, activo
       FROM usuarios
       WHERE empresa_id = ? AND activo = TRUE AND rol IN ('CAJERO', 'SUPERVISOR', 'DUENO')
       ORDER BY CASE rol WHEN 'CAJERO' THEN 1 WHEN 'SUPERVISOR' THEN 2 ELSE 3 END, nombre ASC`,
      [effectiveEmpresaId]
    );

    const rubros = await tx.all(
      `SELECT id, empresa_id, nombre, color_hex, icono, orden, activo
       FROM rubros
       WHERE empresa_id = ? AND activo = TRUE
       ORDER BY orden ASC, nombre ASC`,
      [effectiveEmpresaId]
    );

    const mediosPago = await tx.all(
      `SELECT id, empresa_id, codigo, nombre, requiere_vuelto, requiere_cliente, es_efectivo_fisico, orden, activo
       FROM medios_pago
       WHERE empresa_id = ? AND activo = TRUE
       ORDER BY orden ASC`,
      [effectiveEmpresaId]
    );

    const clientesFiado = await tx.all(
      `SELECT id, empresa_id, nombre, documento_telefono, limite_credito, saldo_deudor,
              (limite_credito - saldo_deudor) AS disponible, activo
       FROM clientes_fiado
       WHERE empresa_id = ? AND activo = TRUE
       ORDER BY nombre ASC`,
      [effectiveEmpresaId]
    );

    const proveedores = await tx.all(
      `SELECT id, empresa_id, nombre, telefono, activo, creado_en
       FROM proveedores
       WHERE empresa_id = ? AND activo = TRUE
       ORDER BY nombre ASC`,
      [effectiveEmpresaId]
    );

    return {
      version: new Date().toISOString(),
      empresa_id: effectiveEmpresaId,
      empleados,
      rubros,
      mediosPago,
      clientesFiado,
      proveedores,
    };
  });
}

async function crearRubro(
  db = getDb(),
  { nombre, color_hex = '#2563EB', icono = 'shopping-basket', orden = 99 },
  actor
) {
  if (!nombre || !String(nombre).trim()) {
    throw new Error('El nombre del rubro es obligatorio.');
  }
  const empresaId = (actor && actor.empresa_id) || getDefaultEmpresaId(db);
  const id = uuidv7();

  await db.run(
    `INSERT INTO rubros (id, empresa_id, nombre, color_hex, icono, orden, activo)
     VALUES (?, ?, ?, ?, ?, ?, TRUE)`,
    [id, empresaId, String(nombre).trim(), color_hex, icono, Number(orden)]
  );

  if (actor) {
    await registrarAuditoria({
      db,
      empresaId,
      usuarioId: actor.id,
      rolUsuario: actor.rol,
      accion: 'MODIFICACION_CATALOGO',
      entidadAfectada: 'rubros',
      entidadId: id,
      detalle: { operacion: 'CREAR_RUBRO', nombre: String(nombre).trim() },
    });
  }

  return db.get('SELECT * FROM rubros WHERE id = ? AND empresa_id = ?', [id, empresaId]);
}

async function editarRubro(db = getDb(), rubroId, payload, actor) {
  const empresaId = (actor && actor.empresa_id) || getDefaultEmpresaId(db);
  const rubro = await db.get('SELECT * FROM rubros WHERE id = ? AND empresa_id = ?', [
    rubroId,
    empresaId,
  ]);
  if (!rubro) {
    const err = new Error('Rubro no encontrado en esta empresa.');
    err.statusCode = 404;
    throw err;
  }

  const nuevoNombre = payload.nombre !== undefined ? String(payload.nombre).trim() : rubro.nombre;
  const nuevoColor = payload.color_hex !== undefined ? payload.color_hex : rubro.color_hex;
  const nuevoActivo = payload.activo !== undefined ? Boolean(payload.activo) : Boolean(rubro.activo);

  await db.run(
    'UPDATE rubros SET nombre = ?, color_hex = ?, activo = ? WHERE id = ? AND empresa_id = ?',
    [nuevoNombre, nuevoColor, nuevoActivo, rubroId, empresaId]
  );

  return db.get('SELECT * FROM rubros WHERE id = ? AND empresa_id = ?', [rubroId, empresaId]);
}

async function eliminarRubro(db = getDb(), rubroId, actor) {
  const empresaId = (actor && actor.empresa_id) || getDefaultEmpresaId(db);
  const rubro = await db.get('SELECT * FROM rubros WHERE id = ? AND empresa_id = ?', [
    rubroId,
    empresaId,
  ]);
  if (!rubro) {
    const err = new Error('Rubro no encontrado en esta empresa.');
    err.statusCode = 404;
    throw err;
  }
  await db.run('DELETE FROM rubros WHERE id = ? AND empresa_id = ?', [rubroId, empresaId]);
  return { eliminado: true, id: rubroId };
}

async function crearEmpleado(
  db = getDb(),
  { nombre, username, email = null, pin, rol = 'CAJERO' },
  actor
) {
  if (!nombre || !username || !pin) {
    throw new Error('Nombre, username y PIN son obligatorios.');
  }
  if (rol === 'SOPORTE') {
    const err = new Error('No se permite asignar el rol SOPORTE desde una empresa.');
    err.statusCode = 403;
    throw err;
  }
  if (!['CAJERO', 'SUPERVISOR', 'DUENO'].includes(rol)) {
    throw new Error('Rol inválido. Use CAJERO, SUPERVISOR o DUENO.');
  }
  const empresaId = (actor && actor.empresa_id) || getDefaultEmpresaId(db);
  const id = uuidv7();
  const hashed = hashPin(pin);

  await db.run(
    `INSERT INTO usuarios (id, proyecto, empresa_id, nombre, username, email, password_hash, rol, activo)
     VALUES (?, 'caja_arqueo', ?, ?, ?, ?, ?, ?, TRUE)`,
    [
      id,
      empresaId,
      String(nombre).trim(),
      String(username).trim().toLowerCase(),
      email ? String(email).trim().toLowerCase() : null,
      hashed,
      rol,
    ]
  );

  if (actor) {
    await registrarAuditoria({
      db,
      empresaId,
      usuarioId: actor.id,
      rolUsuario: actor.rol,
      accion: 'MODIFICACION_CATALOGO',
      entidadAfectada: 'usuarios',
      entidadId: id,
      detalle: { operacion: 'CREAR_EMPLEADO', username, rol },
    });
  }

  return db.get(
    'SELECT id, empresa_id, nombre, username, email, rol, activo, creado_en FROM usuarios WHERE id = ?',
    [id]
  );
}

async function crearClienteFiado(
  db = getDb(),
  { nombre, documento_telefono = '', limite_credito = 0 },
  actor
) {
  if (!nombre || Number(limite_credito) < 0) {
    throw new Error('Nombre válido y límite de crédito >= 0 son obligatorios.');
  }
  const empresaId = (actor && actor.empresa_id) || getDefaultEmpresaId(db);
  const id = uuidv7();

  await db.run(
    `INSERT INTO clientes_fiado (id, empresa_id, nombre, documento_telefono, limite_credito, saldo_deudor, activo)
     VALUES (?, ?, ?, ?, ?, 0, TRUE)`,
    [id, empresaId, String(nombre).trim(), documento_telefono, Number(limite_credito)]
  );

  if (actor) {
    await registrarAuditoria({
      db,
      empresaId,
      usuarioId: actor.id,
      rolUsuario: actor.rol,
      accion: 'MODIFICACION_CATALOGO',
      entidadAfectada: 'clientes_fiado',
      entidadId: id,
      detalle: { operacion: 'CREAR_CLIENTE_FIADO', nombre, limite_credito },
    });
  }

  return db.get('SELECT * FROM clientes_fiado WHERE id = ? AND empresa_id = ?', [id, empresaId]);
}

async function listarProveedores(db = getDb(), empresaId = undefined) {
  const effectiveEmpresaId = empresaId || getDefaultEmpresaId(db);
  return db.all(
    `SELECT id, empresa_id, nombre, telefono, activo, creado_en
     FROM proveedores
     WHERE empresa_id = ? AND activo = TRUE
     ORDER BY nombre ASC`,
    [effectiveEmpresaId]
  );
}

async function crearProveedor(db = getDb(), { nombre, telefono = '' }, actor) {
  if (!nombre || !String(nombre).trim()) {
    throw new Error('El nombre del proveedor es obligatorio.');
  }
  const empresaId = (actor && actor.empresa_id) || getDefaultEmpresaId(db);
  const nombreLimpio = String(nombre).trim();

  const existente = await db.get(
    'SELECT id, empresa_id, nombre, telefono, activo FROM proveedores WHERE empresa_id = ? AND LOWER(nombre) = LOWER(?)',
    [empresaId, nombreLimpio]
  );
  if (existente) {
    if (!existente.activo) {
      await db.run('UPDATE proveedores SET activo = TRUE, telefono = ? WHERE id = ?', [
        telefono || existente.telefono || '',
        existente.id,
      ]);
      return db.get('SELECT * FROM proveedores WHERE id = ?', [existente.id]);
    }
    return existente;
  }

  const id = uuidv7();
  await db.run(
    `INSERT INTO proveedores (id, empresa_id, nombre, telefono, activo)
     VALUES (?, ?, ?, ?, TRUE)`,
    [id, empresaId, nombreLimpio, telefono ? String(telefono).trim() : null]
  );

  if (actor) {
    await registrarAuditoria({
      db,
      empresaId,
      usuarioId: actor.id,
      rolUsuario: actor.rol,
      accion: 'MODIFICACION_CATALOGO',
      entidadAfectada: 'proveedores',
      entidadId: id,
      detalle: { operacion: 'CREAR_PROVEEDOR', nombre: nombreLimpio },
    });
  }

  return db.get('SELECT * FROM proveedores WHERE id = ? AND empresa_id = ?', [id, empresaId]);
}

module.exports = {
  obtenerSnapshotCatalogos,
  crearRubro,
  editarRubro,
  eliminarRubro,
  crearEmpleado,
  crearClienteFiado,
  listarProveedores,
  crearProveedor,
};
