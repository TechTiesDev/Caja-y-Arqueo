const { uuidv7 } = require('../utils/uuidv7');
const { getDb, getDefaultEmpresaId } = require('../db/database');
const { registrarAuditoria } = require('./audit.service');
const { broadcastEvent } = require('./sse.service');

/**
 * Apertura de Caja aislada por `empresa_id` con UUIDv7 RFC 9562.
 * E1: Protegido con transacción única e idempotencia para evitar duplicados y reducir round-trips.
 */
async function abrirTurnoCaja(
  db = getDb(),
  {
    puesto_caja = 'CAJA-01',
    nombre_turno = null,
    fondo_inicial = 0,
    abierto_en_dispositivo = null,
    idempotency_key = null,
  },
  actor
) {
  if (Number(fondo_inicial) < 0) {
    throw new Error('El fondo inicial no puede ser negativo.');
  }

  const empresaId = (actor && actor.empresa_id) || getDefaultEmpresaId(db);
  const idemKey = idempotency_key ? String(idempotency_key).trim() : null;

  const { nuevoTurno, abiertoEn, id, esIdempotente } = await db.transaction(async (tx) => {
    if (idemKey) {
      const yaExistente = await tx.get(
        'SELECT * FROM turnos_caja WHERE empresa_id = ? AND idempotency_key = ?',
        [empresaId, idemKey]
      );
      if (yaExistente) {
        return {
          nuevoTurno: { ...yaExistente, idempotente: true },
          abiertoEn: yaExistente.abierto_en,
          id: yaExistente.id,
          esIdempotente: true,
        };
      }
    }

    const turnoAbierto = await tx.get(
      "SELECT id, abierto_en FROM turnos_caja WHERE empresa_id = ? AND puesto_caja = ? AND estado = 'ABIERTO'",
      [empresaId, puesto_caja]
    );

    if (turnoAbierto) {
      throw new Error(
        'Ya hay una caja abierta actualmente. Debe cerrarla antes de iniciar una nueva apertura.'
      );
    }

    const turnoId = uuidv7();
    const fechaApertura = abierto_en_dispositivo || new Date().toISOString();

    let turnoInterno = nombre_turno;
    if (!turnoInterno || !['MANANA', 'TARDE', 'NOCHE', 'UNICO'].includes(turnoInterno)) {
      const horaLocal = new Date(fechaApertura).getHours();
      turnoInterno = horaLocal < 14 ? 'MANANA' : horaLocal < 21 ? 'TARDE' : 'NOCHE';
    }

    try {
      await tx.run(
        `INSERT INTO turnos_caja (id, empresa_id, puesto_caja, nombre_turno, cajero_apertura_id, fondo_inicial, estado, abierto_en, idempotency_key)
         VALUES (?, ?, ?, ?, ?, ?, 'ABIERTO', ?, ?)`,
        [turnoId, empresaId, puesto_caja, turnoInterno, actor.id, Number(fondo_inicial), fechaApertura, idemKey]
      );
    } catch (err) {
      if (err && (err.code === '23505' || String(err.message).includes('UNIQUE constraint'))) {
        if (idemKey) {
          const existente = await tx.get(
            'SELECT * FROM turnos_caja WHERE empresa_id = ? AND idempotency_key = ?',
            [empresaId, idemKey]
          );
          if (existente) {
            return {
              nuevoTurno: { ...existente, idempotente: true },
              abiertoEn: existente.abierto_en,
              id: existente.id,
              esIdempotente: true,
            };
          }
        }
        throw new Error(
          'Ya hay una caja abierta actualmente. Debe cerrarla antes de iniciar una nueva apertura.'
        );
      }
      throw err;
    }

    await registrarAuditoria({
      db: tx,
      empresaId,
      usuarioId: actor.id,
      rolUsuario: actor.rol,
      terminal: puesto_caja,
      accion: 'APERTURA_CAJA',
      entidadAfectada: 'turnos_caja',
      entidadId: turnoId,
      detalle: { puesto_caja, abierto_en: fechaApertura, fondo_inicial: Number(fondo_inicial) },
    });

    const creado = await tx.get('SELECT * FROM turnos_caja WHERE id = ?', [turnoId]);
    return { nuevoTurno: creado, abiertoEn: fechaApertura, id: turnoId, esIdempotente: false };
  });

  if (!esIdempotente) {
    broadcastEvent('TURNO_ABIERTO', { empresaId, turnoId: id, puesto_caja, abierto_en: abiertoEn });
  }
  return nuevoTurno;
}

async function obtenerTurnoActivo(db = getDb(), puesto_caja = 'CAJA-01', empresaId = undefined) {
  const effectiveEmpresaId = empresaId || getDefaultEmpresaId(db);
  return db.get(
    `SELECT t.id, t.empresa_id, t.puesto_caja, t.nombre_turno, t.cajero_apertura_id, u.nombre as cajero_nombre,
            t.fondo_inicial, t.estado, t.abierto_en
     FROM turnos_caja t
     JOIN usuarios u ON u.id = t.cajero_apertura_id
     WHERE t.empresa_id = ? AND t.puesto_caja = ? AND t.estado = 'ABIERTO'`,
    [effectiveEmpresaId, puesto_caja]
  );
}

async function obtenerTurnosEnArqueo(db = getDb(), puesto_caja = 'CAJA-01', empresaId = undefined) {
  const effectiveEmpresaId = empresaId || getDefaultEmpresaId(db);
  return db.all(
    `SELECT t.id, t.empresa_id, t.puesto_caja, t.nombre_turno, t.cajero_apertura_id, u.nombre as cajero_nombre,
            t.fondo_inicial, t.estado, t.abierto_en
     FROM turnos_caja t
     JOIN usuarios u ON u.id = t.cajero_apertura_id
     WHERE t.empresa_id = ? AND t.puesto_caja = ? AND t.estado = 'EN_ARQUEO'
     ORDER BY t.abierto_en ASC`,
    [effectiveEmpresaId, puesto_caja]
  );
}

async function ensureTurnoInDb(db, turno_id, empresaId, actor = null, fallbackFondo = 0) {
  if (!turno_id) return null;
  const turno = await db.get('SELECT * FROM turnos_caja WHERE id = ? AND empresa_id = ?', [
    turno_id,
    empresaId,
  ]);
  if (turno) return turno;

  // En PostgreSQL (Supabase persistente) jamás se recrean turnos inexistentes
  const isEphemeralTmpSqlite =
    !db.isPostgres && process.env.DB_PATH && process.env.DB_PATH.includes('tmp');
  if (!isEphemeralTmpSqlite) return null;

  const otherEmpresaTurno = await db.get('SELECT id, empresa_id FROM turnos_caja WHERE id = ?', [
    turno_id,
  ]);
  if (otherEmpresaTurno) return null;

  const cajeroId = (actor && actor.id) || 'usr-caj-01';
  const ahora = new Date().toISOString();
  await db.run(
    `INSERT INTO turnos_caja (id, empresa_id, puesto_caja, nombre_turno, cajero_apertura_id, fondo_inicial, estado, abierto_en)
     VALUES (?, ?, 'CAJA-01', 'MANANA', ?, ?, 'ABIERTO', ?)
     ON CONFLICT (id) DO NOTHING`,
    [turno_id, empresaId, cajeroId, Number(fallbackFondo || 0), ahora]
  );

  return db.get('SELECT * FROM turnos_caja WHERE id = ? AND empresa_id = ?', [turno_id, empresaId]);
}

async function iniciarCierreTurno(db = getDb(), { turno_id, fondo_inicial = 0 }, actor) {
  const empresaId = (actor && actor.empresa_id) || getDefaultEmpresaId(db);
  const turno = await ensureTurnoInDb(db, turno_id, empresaId, actor, fondo_inicial);
  if (!turno) {
    const err = new Error('Turno no encontrado.');
    err.statusCode = 404;
    throw err;
  }
  if (turno.estado !== 'ABIERTO') {
    throw new Error('El turno ya está en proceso de arqueo o cerrado.');
  }

  await db.run("UPDATE turnos_caja SET estado = 'EN_ARQUEO' WHERE id = ? AND empresa_id = ?", [
    turno_id,
    empresaId,
  ]);
  broadcastEvent('TURNO_EN_ARQUEO', { empresaId, turnoId: turno_id, actorId: actor?.id });
  return db.get('SELECT * FROM turnos_caja WHERE id = ?', [turno_id]);
}

async function registrarMovimientoCaja(
  db = getDb(),
  {
    turno_id,
    usuario_id = null,
    tipo,
    categoria = 'OTRO',
    contraparte_tipo = null,
    contraparte_id = null,
    contraparte_nombre = null,
    monto,
    motivo,
    autorizado_por_id = null,
    fondo_inicial = 0,
    idempotency_key = null,
  },
  actor
) {
  if (!turno_id || !['ENTRADA', 'SALIDA'].includes(tipo)) {
    throw new Error('Debe indicar turno_id y tipo válido (ENTRADA o SALIDA).');
  }
  if (!monto || Number(monto) <= 0) {
    throw new Error('El monto del movimiento debe ser mayor a 0.');
  }

  // C2: Validar contraparte obligatoria acotada según tipo de movimiento
  const tipoContraparteNorm = contraparte_tipo ? String(contraparte_tipo).trim().toUpperCase() : '';
  const permitidosSalida = ['DUENO', 'PROVEEDOR'];
  const permitidosEntrada = ['DUENO', 'SUPERVISOR'];

  if (!tipoContraparteNorm) {
    throw new Error('Debe seleccionar una contraparte obligatoria para el movimiento.');
  }
  if (tipo === 'SALIDA' && !permitidosSalida.includes(tipoContraparteNorm)) {
    throw new Error('Para una Salida de dinero, la contraparte debe ser Dueño o Proveedor.');
  }
  if (tipo === 'ENTRADA' && !permitidosEntrada.includes(tipoContraparteNorm)) {
    throw new Error('Para una Entrada de dinero, la contraparte debe ser Dueño o Supervisor.');
  }
  if (!contraparte_id) {
    throw new Error('Debe indicar el identificador de la contraparte seleccionada.');
  }

  const empresaId = (actor && actor.empresa_id) || getDefaultEmpresaId(db);
  const idemKey = idempotency_key ? String(idempotency_key).trim() : null;
  const ROLE_LEVEL = { CAJERO: 1, OPERADOR: 1, SUPERVISOR: 2, DUENO: 3, SOPORTE: 4 };
  const targetUserId = usuario_id || actor.id;

  const { movimiento, esIdempotente } = await db.transaction(async (tx) => {
    if (idemKey) {
      const yaExistente = await tx.get(
        'SELECT * FROM movimientos_caja WHERE empresa_id = ? AND idempotency_key = ?',
        [empresaId, idemKey]
      );
      if (yaExistente) {
        return { movimiento: { ...yaExistente, idempotente: true }, esIdempotente: true };
      }
    }

    const turno = await ensureTurnoInDb(tx, turno_id, empresaId, actor, fondo_inicial);
    if (!turno) {
      const err = new Error('Turno no encontrado en esta empresa.');
      err.statusCode = 404;
      throw err;
    }
    if (turno.estado !== 'ABIERTO') {
      throw new Error('El turno indicado ya no admite movimientos.');
    }

    if (actor && targetUserId !== actor.id) {
      if (actor.rol === 'CAJERO' || actor.rol === 'OPERADOR') {
        throw new Error('Un Cajero solo puede registrar movimientos a su propio nombre.');
      }
      const targetUser = await tx.get(
        'SELECT id, rol, empresa_id FROM usuarios WHERE id = ? AND empresa_id = ?',
        [targetUserId, empresaId]
      );
      if (!targetUser) {
        const err = new Error('El empleado seleccionado no pertenece a esta empresa.');
        err.statusCode = 404;
        throw err;
      }
      if ((ROLE_LEVEL[targetUser.rol] || 0) > (ROLE_LEVEL[actor.rol] || 0)) {
        throw new Error('Solo puede operar en nombre de personal de rol igual o inferior al suyo.');
      }
    }

    // Validar contraparte real en BD (usuarios o proveedores de la empresa)
    let resolvedContraparteNombre = contraparte_nombre ? String(contraparte_nombre).trim() : '';
    if (tipoContraparteNorm === 'PROVEEDOR') {
      const prov = await tx.get(
        'SELECT id, nombre FROM proveedores WHERE id = ? AND empresa_id = ?',
        [contraparte_id, empresaId]
      );
      if (!prov) {
        const err = new Error('El proveedor seleccionado no existe en esta empresa.');
        err.statusCode = 404;
        throw err;
      }
      resolvedContraparteNombre = prov.nombre;
    } else {
      const userCp = await tx.get(
        'SELECT id, nombre, rol FROM usuarios WHERE id = ? AND empresa_id = ? AND rol = ?',
        [contraparte_id, empresaId, tipoContraparteNorm]
      );
      if (!userCp) {
        const err = new Error(`El usuario contraparte (${tipoContraparteNorm}) no pertenece a esta empresa.`);
        err.statusCode = 404;
        throw err;
      }
      resolvedContraparteNombre = userCp.nombre.split('(')[0].trim();
    }

    const motivoFinal =
      motivo && String(motivo).trim()
        ? String(motivo).trim()
        : `${resolvedContraparteNombre} (${tipoContraparteNorm})`;
    const id = uuidv7();
    const creadoEn = new Date().toISOString();

    await tx.run(
      `INSERT INTO movimientos_caja
         (id, empresa_id, turno_id, usuario_id, autorizado_por_id, tipo, categoria,
          contraparte_tipo, contraparte_id, contraparte_nombre, monto, motivo, idempotency_key, creado_en)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        empresaId,
        turno_id,
        targetUserId,
        autorizado_por_id || actor.id,
        tipo,
        categoria,
        tipoContraparteNorm,
        contraparte_id,
        resolvedContraparteNombre,
        Number(monto),
        motivoFinal,
        idemKey,
        creadoEn,
      ]
    );

    await registrarAuditoria({
      db: tx,
      empresaId,
      usuarioId: actor.id,
      rolUsuario: actor.rol,
      terminal: turno.puesto_caja,
      accion: tipo === 'ENTRADA' ? 'ENTRADA_DINERO' : 'SALIDA_DINERO',
      entidadAfectada: 'movimientos_caja',
      entidadId: id,
      detalle: {
        turno_id,
        tipo,
        categoria,
        contraparte_tipo: tipoContraparteNorm,
        contraparte_id,
        contraparte_nombre: resolvedContraparteNombre,
        monto: Number(monto),
        motivo: motivoFinal,
        autorizado_por_id,
      },
    });

    const creado = await tx.get('SELECT * FROM movimientos_caja WHERE id = ?', [id]);
    return { movimiento: creado, esIdempotente: false };
  });

  if (!esIdempotente) {
    broadcastEvent('MOVIMIENTO_CAJA', { empresaId, turnoId: turno_id, tipo, monto: Number(monto) });
  }
  return movimiento;
}

async function listarMovimientosCaja(db = getDb(), empresaId, { limit = 50, turno_id = null } = {}) {
  const effectiveEmpresaId = empresaId || getDefaultEmpresaId(db);
  const safeLimit = Math.min(200, Math.max(1, Number(limit) || 50));
  const params = [effectiveEmpresaId];
  let whereSql = 'WHERE m.empresa_id = ?';

  if (turno_id) {
    whereSql += ' AND m.turno_id = ?';
    params.push(turno_id);
  }
  params.push(safeLimit);

  const rows = await db.all(
    `SELECT m.id, m.turno_id, m.tipo, m.categoria, m.monto, m.motivo, m.creado_en,
            m.usuario_id, u.nombre as usuario_nombre,
            m.contraparte_tipo, m.contraparte_id, m.contraparte_nombre,
            t.puesto_caja, t.nombre_turno
     FROM movimientos_caja m
     LEFT JOIN usuarios u ON u.id = m.usuario_id
     LEFT JOIN turnos_caja t ON t.id = m.turno_id
     ${whereSql}
     ORDER BY m.creado_en DESC
     LIMIT ?`,
    params
  );

  return rows.map((r) => ({
    ...r,
    usuario_nombre: r.usuario_nombre ? r.usuario_nombre.split('(')[0].trim() : 'Sin dato',
    contraparte_tipo: r.contraparte_tipo || null,
    contraparte_nombre: r.contraparte_nombre || 'Sin dato',
    monto: Number(r.monto || 0),
  }));
}

async function calcularSaldosEsperadosTurno(db = getDb(), turno_id, empresaId = null) {
  const turno = empresaId
    ? await ensureTurnoInDb(db, turno_id, empresaId)
    : await db.get('SELECT * FROM turnos_caja WHERE id = ?', [turno_id]);

  if (!turno) {
    const err = new Error('Turno no encontrado.');
    err.statusCode = 404;
    throw err;
  }

  const empId = turno.empresa_id;

  const pagosPorMedio = await db.all(
    `SELECT mp.codigo,
            COALESCE(SUM(CASE WHEN v.id IS NOT NULL THEN pv.monto ELSE 0 END), 0) as total
     FROM medios_pago mp
     LEFT JOIN pagos_venta pv ON pv.medio_pago_id = mp.id
     LEFT JOIN ventas v ON v.id = pv.venta_id AND v.turno_id = ? AND v.empresa_id = ? AND v.estado = 'COMPLETADA'
     WHERE mp.empresa_id = ?
     GROUP BY mp.codigo`,
    [turno_id, empId, empId]
  );

  const mapaPagos = {
    EFECTIVO: 0,
    DEBITO: 0,
    CREDITO: 0,
    QR_TRANSFERENCIA: 0,
    CUENTA_CORRIENTE: 0,
  };
  for (const row of pagosPorMedio) {
    mapaPagos[row.codigo] = Number(row.total || 0);
  }

  const movimientos = await db.all(
    `SELECT tipo, COALESCE(SUM(monto), 0) as total
     FROM movimientos_caja
     WHERE turno_id = ? AND empresa_id = ?
     GROUP BY tipo`,
    [turno_id, empId]
  );

  let entradasEfectivo = 0;
  let salidasEfectivo = 0;
  for (const m of movimientos) {
    if (m.tipo === 'ENTRADA') entradasEfectivo = Number(m.total || 0);
    if (m.tipo === 'SALIDA') salidasEfectivo = Number(m.total || 0);
  }

  const esperadoEfectivo =
    Number(turno.fondo_inicial) + mapaPagos.EFECTIVO + entradasEfectivo - salidasEfectivo;

  const esperadoDigitalTotal =
    mapaPagos.DEBITO + mapaPagos.CREDITO + mapaPagos.QR_TRANSFERENCIA + mapaPagos.CUENTA_CORRIENTE;

  return {
    turno_id: turno.id,
    empresa_id: empId,
    puesto_caja: turno.puesto_caja,
    nombre_turno: turno.nombre_turno,
    estado: turno.estado,
    fondo_inicial: Number(turno.fondo_inicial),
    entradas_efectivo: entradasEfectivo,
    salidas_efectivo: salidasEfectivo,
    ventas_por_medio: mapaPagos,
    esperado_efectivo: Math.round(esperadoEfectivo * 100) / 100,
    esperado_digital_total: Math.round(esperadoDigitalTotal * 100) / 100,
    total_recaudado_ventas:
      Math.round((mapaPagos.EFECTIVO + esperadoDigitalTotal) * 100) / 100,
  };
}

async function obtenerResumenAcotadoSupervisor(db = getDb(), turno_id, actor = null) {
  const empresaId = (actor && actor.empresa_id) || null;
  const saldos = await calcularSaldosEsperadosTurno(db, turno_id, empresaId);
  return {
    turno_id: saldos.turno_id,
    empresa_id: saldos.empresa_id,
    puesto_caja: saldos.puesto_caja,
    nombre_turno: saldos.nombre_turno,
    estado: saldos.estado,
    total_efectivo_en_cajon_turno: saldos.esperado_efectivo,
  };
}

async function cerrarTurnoArqueoCiego(
  db = getDb(),
  {
    turno_id,
    fondo_inicial = 0,
    declarado_efectivo = 0,
    declarado_debito = 0,
    declarado_credito = 0,
    declarado_qr = undefined,
    declarado_cuenta_corriente = 0,
    observaciones_cierre = '',
    validar_discrepancia = false,
    forzar_cierre = false,
  },
  actor
) {
  const empresaId = (actor && actor.empresa_id) || getDefaultEmpresaId(db);

  const txResult = await db.transaction(async (tx) => {
    const turno = await ensureTurnoInDb(tx, turno_id, empresaId, actor, fondo_inicial);
    if (!turno) {
      const err = new Error('Turno no encontrado en esta empresa.');
      err.statusCode = 404;
      throw err;
    }
    if (turno.estado === 'CERRADO') throw new Error('El turno ya se encuentra cerrado.');

    const saldos = await calcularSaldosEsperadosTurno(tx, turno_id, empresaId);
    const esperadoPorMedio = saldos.ventas_por_medio || {
      EFECTIVO: 0,
      DEBITO: 0,
      CREDITO: 0,
      QR_TRANSFERENCIA: 0,
      CUENTA_CORRIENTE: 0,
    };

    const decEfectivo = Number(declarado_efectivo || 0);
    const decDebito = Number(declarado_debito || 0);
    const decCredito = Number(declarado_credito || 0);
    const decQr =
      declarado_qr !== undefined && declarado_qr !== null
        ? Number(declarado_qr || 0)
        : Number(esperadoPorMedio.QR_TRANSFERENCIA || 0);
    const decFiado = Number(declarado_cuenta_corriente || 0);
    const decDigitalTotal = decDebito + decCredito + decQr + decFiado;

    const difEfectivo = Math.round((decEfectivo - saldos.esperado_efectivo) * 100) / 100;
    const difDebito = Math.round((decDebito - Number(esperadoPorMedio.DEBITO || 0)) * 100) / 100;
    const difCredito = Math.round((decCredito - Number(esperadoPorMedio.CREDITO || 0)) * 100) / 100;
    const difQr = Math.round((decQr - Number(esperadoPorMedio.QR_TRANSFERENCIA || 0)) * 100) / 100;
    const difFiado =
      Math.round((decFiado - Number(esperadoPorMedio.CUENTA_CORRIENTE || 0)) * 100) / 100;

    const camposConDiscrepancia = [];
    if (Math.abs(difEfectivo) > 0.009) camposConDiscrepancia.push('efectivo');
    if (Math.abs(difDebito) > 0.009) camposConDiscrepancia.push('debito');
    if (Math.abs(difCredito) > 0.009) camposConDiscrepancia.push('credito');
    if (declarado_qr !== undefined && declarado_qr !== null && Math.abs(difQr) > 0.009) {
      camposConDiscrepancia.push('qr');
    }
    if (Math.abs(difFiado) > 0.009) camposConDiscrepancia.push('cuenta_corriente');

    const hayDiscrepancia = camposConDiscrepancia.length > 0;

    if (validar_discrepancia && hayDiscrepancia && !forzar_cierre) {
      return {
        earlyReturn: {
          turno_id,
          cerrado: false,
          requiere_confirmacion_discrepancia: true,
          aviso: 'Discrepancia',
          campos_con_discrepancia: camposConDiscrepancia,
        },
      };
    }

    const diferenciaEfectivo = difEfectivo;
    const diferenciaTotal =
      Math.round(
        (decEfectivo + decDigitalTotal - (saldos.esperado_efectivo + saldos.esperado_digital_total)) * 100
      ) / 100;

    let estadoCuadre = 'EXACTO';
    if (diferenciaTotal > 0.009) estadoCuadre = 'SOBRANTE';
    else if (diferenciaTotal < -0.009) estadoCuadre = 'FALTANTE';
    else if (hayDiscrepancia) estadoCuadre = difEfectivo < -0.009 ? 'FALTANTE' : 'SOBRANTE';

    const estadoFinalCierre = hayDiscrepancia ? 'Cerrada con discrepancia' : 'Cerrada balanceada';
    const cerradoEn = new Date().toISOString();

    // E1: Update atómico que impide doble cierre simultáneo
    const updRes = await tx.run(
      `UPDATE turnos_caja
       SET cajero_cierre_id = ?,
           estado = 'CERRADO',
           cerrado_en = ?,
           declarado_efectivo = ?,
           declarado_debito = ?,
           declarado_credito = ?,
           declarado_qr = ?,
           declarado_cuenta_corriente = ?,
           esperado_efectivo = ?,
           esperado_digital_total = ?,
           diferencia_efectivo = ?,
           diferencia_total = ?,
           estado_cuadre = ?,
           observaciones_cierre = ?
       WHERE id = ? AND empresa_id = ? AND estado <> 'CERRADO'`,
      [
        actor.id,
        cerradoEn,
        decEfectivo,
        decDebito,
        decCredito,
        decQr,
        decFiado,
        saldos.esperado_efectivo,
        saldos.esperado_digital_total,
        diferenciaEfectivo,
        diferenciaTotal,
        estadoCuadre,
        observaciones_cierre,
        turno_id,
        empresaId,
      ]
    );

    if (!updRes || Number(updRes.changes || 0) === 0) {
      throw new Error('El turno ya se encuentra cerrado.');
    }

    await registrarAuditoria({
      db: tx,
      empresaId,
      usuarioId: actor.id,
      rolUsuario: actor.rol,
      terminal: turno.puesto_caja,
      accion: 'CIERRE_ARQUEO_CIEGO',
      entidadAfectada: 'turnos_caja',
      entidadId: turno_id,
      detalle: {
        declarado_efectivo: decEfectivo,
        declarado_digital: decDigitalTotal,
        esperado_efectivo: saldos.esperado_efectivo,
        diferencia_efectivo: diferenciaEfectivo,
        diferencia_total: diferenciaTotal,
        estado_cuadre: estadoCuadre,
        campos_con_discrepancia: camposConDiscrepancia,
        cargado_con_error: Boolean(hayDiscrepancia && forzar_cierre),
      },
    });

    const registroCompleto = await tx.get('SELECT * FROM turnos_caja WHERE id = ?', [turno_id]);
    return {
      earlyReturn: null,
      registroCompleto,
      estadoCuadre,
      diferenciaTotal,
      estadoFinalCierre,
      camposConDiscrepancia,
    };
  });

  if (txResult.earlyReturn) {
    return txResult.earlyReturn;
  }

  const {
    registroCompleto,
    estadoCuadre,
    diferenciaTotal,
    estadoFinalCierre,
    camposConDiscrepancia,
  } = txResult;

  broadcastEvent('TURNO_CERRADO', { empresaId, turnoId: turno_id, estadoCuadre, diferenciaTotal });

  if (actor.rol !== 'DUENO' && actor.rol !== 'SOPORTE') {
    return {
      id: registroCompleto.id,
      empresa_id: registroCompleto.empresa_id,
      puesto_caja: registroCompleto.puesto_caja,
      nombre_turno: registroCompleto.nombre_turno,
      estado: registroCompleto.estado,
      cerrado: true,
      requiere_confirmacion_discrepancia: false,
      estado_final_cierre: estadoFinalCierre,
      campos_con_discrepancia: camposConDiscrepancia,
      cerrado_en: registroCompleto.cerrado_en,
      declarado_efectivo: registroCompleto.declarado_efectivo,
      declarado_debito: registroCompleto.declarado_debito,
      declarado_credito: registroCompleto.declarado_credito,
      declarado_qr: registroCompleto.declarado_qr,
      declarado_cuenta_corriente: registroCompleto.declarado_cuenta_corriente,
      arqueo_ciego_registrado: true,
      mensaje: 'Arqueo ciego registrado correctamente.',
    };
  }

  return {
    ...registroCompleto,
    cerrado: true,
    requiere_confirmacion_discrepancia: false,
    estado_final_cierre: estadoFinalCierre,
    campos_con_discrepancia: camposConDiscrepancia,
  };
}

async function listarHistorialArqueos(db = getDb(), empresaId, { limit = 50 } = {}) {
  const effectiveEmpresaId = empresaId || getDefaultEmpresaId(db);
  const safeLimit = Math.min(200, Math.max(1, Number(limit) || 50));
  const rows = await db.all(
    `SELECT
       t.id, t.empresa_id, t.puesto_caja, t.nombre_turno, t.estado, t.abierto_en, t.cerrado_en,
       u.nombre AS cajero_nombre,
       t.fondo_inicial, t.declarado_efectivo, t.esperado_efectivo,
       t.diferencia_efectivo, t.diferencia_total, t.estado_cuadre
     FROM turnos_caja t
     JOIN usuarios u ON u.id = t.cajero_apertura_id
     WHERE t.empresa_id = ?
     ORDER BY t.abierto_en DESC
     LIMIT ?`,
    [effectiveEmpresaId, safeLimit]
  );

  return rows.map((r) => ({
    ...r,
    fondo_inicial: Number(r.fondo_inicial || 0),
    declarado_efectivo: r.declarado_efectivo !== null && r.declarado_efectivo !== undefined ? Number(r.declarado_efectivo) : null,
    esperado_efectivo: r.esperado_efectivo !== null && r.esperado_efectivo !== undefined ? Number(r.esperado_efectivo) : null,
    diferencia_efectivo: r.diferencia_efectivo !== null && r.diferencia_efectivo !== undefined ? Number(r.diferencia_efectivo) : null,
    diferencia_total: r.diferencia_total !== null && r.diferencia_total !== undefined ? Number(r.diferencia_total) : null,
  }));
}

module.exports = {
  ensureTurnoInDb,
  abrirTurnoCaja,
  obtenerTurnoActivo,
  obtenerTurnosEnArqueo,
  iniciarCierreTurno,
  registrarMovimientoCaja,
  listarMovimientosCaja,
  calcularSaldosEsperadosTurno,
  obtenerResumenAcotadoSupervisor,
  cerrarTurnoArqueoCiego,
  listarHistorialArqueos,
};
