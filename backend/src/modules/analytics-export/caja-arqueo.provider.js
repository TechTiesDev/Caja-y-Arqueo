function parseEmpresaConfig(rawConfig) {
  if (!rawConfig) return {};
  if (typeof rawConfig === 'object') return rawConfig;
  try {
    return JSON.parse(rawConfig);
  } catch {
    return {};
  }
}

function extractFechaArgentina(isoOrDate) {
  const dt = isoOrDate instanceof Date ? isoOrDate : new Date(isoOrDate);
  if (Number.isNaN(dt.getTime())) {
    return { fechaUtc: '', diaSemana: 0, horaLocal: '00' };
  }
  const fechaUtc = dt.toISOString().slice(0, 10);
  // Zona America/Argentina/Buenos_Aires (UTC-3 fijo sin horario de verano)
  const argMs = dt.getTime() - 3 * 3600 * 1000;
  const argDate = new Date(argMs);
  return {
    fechaUtc,
    diaSemana: argDate.getUTCDay(),
    horaLocal: String(argDate.getUTCHours()).padStart(2, '0'),
  };
}

/**
 * Provider de Analítica Demográfica para Caja y Arqueo (PostgreSQL y SQLite).
 * Traduce `ventas`, `lineas_venta_rubro`, `rubros`, `pagos_venta`, `medios_pago` y `empresas`
 * al contrato universal sin exponer jamás datos personales (PII).
 */
async function fetchCajaArqueoRawTransactions(db, { desde = null, hasta = null, empresaId = null } = {}) {
  const clauses = ["e.proyecto = 'caja_arqueo'"];
  const params = [];

  if (empresaId) {
    clauses.push('v.empresa_id = ?');
    params.push(empresaId);
  }

  const dayExpr = db.isPostgres
    ? "to_char(v.fecha_venta AT TIME ZONE 'UTC', 'YYYY-MM-DD')"
    : 'substr(v.fecha_venta, 1, 10)';

  if (desde) {
    clauses.push(`${dayExpr} >= ?`);
    params.push(desde);
  }
  if (hasta) {
    clauses.push(`${dayExpr} <= ?`);
    params.push(hasta);
  }

  const ventas = await db.all(
    `SELECT
       v.id,
       v.empresa_id,
       e.config_json AS empresa_config_json,
       v.cliente_fiado_id,
       v.cantidad_total_articulos,
       v.monto_total,
       v.es_pago_combinado,
       v.estado,
       v.creado_offline,
       v.fecha_venta
     FROM ventas v
     JOIN empresas e ON e.id = v.empresa_id
     WHERE ${clauses.join(' AND ')}
     ORDER BY v.fecha_venta DESC`,
    params
  );

  if (!ventas.length) return [];

  const ventaIds = ventas.map((v) => v.id);
  const placeholders = ventaIds.map(() => '?').join(', ');

  const lineas = await db.all(
    `SELECT lvr.venta_id, r.nombre AS rubro_nombre, lvr.subtotal
     FROM lineas_venta_rubro lvr
     JOIN rubros r ON r.id = lvr.rubro_id
     WHERE lvr.venta_id IN (${placeholders})
     ORDER BY lvr.subtotal DESC`,
    ventaIds
  );

  const pagos = await db.all(
    `SELECT pv.venta_id, mp.codigo AS medio_codigo
     FROM pagos_venta pv
     JOIN medios_pago mp ON mp.id = pv.medio_pago_id
     WHERE pv.venta_id IN (${placeholders})`,
    ventaIds
  );

  const rubroPrincipalPorVenta = new Map();
  for (const l of lineas) {
    if (!rubroPrincipalPorVenta.has(l.venta_id)) {
      rubroPrincipalPorVenta.set(l.venta_id, l.rubro_nombre);
    }
  }

  const medioPorVenta = new Map();
  for (const p of pagos) {
    const prev = medioPorVenta.get(p.venta_id);
    if (!prev) {
      medioPorVenta.set(p.venta_id, p.medio_codigo);
    } else if (prev !== p.medio_codigo) {
      medioPorVenta.set(p.venta_id, 'COMBINADO');
    }
  }

  return ventas.map((v) => {
    const cfg = parseEmpresaConfig(v.empresa_config_json);
    const { fechaUtc, diaSemana, horaLocal } = extractFechaArgentina(v.fecha_venta);
    const esCombinado = Boolean(v.es_pago_combinado);
    const medioPago = esCombinado ? 'COMBINADO' : medioPorVenta.get(v.id) || 'EFECTIVO';

    return {
      empresa_id: v.empresa_id,
      empresa_rubro: cfg.rubro_comercial || 'ALMACEN',
      empresa_provincia: cfg.provincia || 'S/D',
      empresa_localidad: cfg.localidad || 'S/D',
      empresa_cp: cfg.codigo_postal || 'S/D',
      cliente_id: v.cliente_fiado_id || null,
      cliente_hash_fallback: 'MOSTRADOR',
      cliente_localidad: cfg.localidad || 'S/D',
      cliente_cp: cfg.codigo_postal || 'S/D',
      cliente_rango_etario: 'S/D',
      zona_lat: cfg.zona_lat ?? null,
      zona_lng: cfg.zona_lng ?? null,
      fecha_utc: fechaUtc,
      dia_semana: diaSemana,
      hora_local: horaLocal,
      categoria_principal: rubroPrincipalPorVenta.get(v.id) || 'GENERAL',
      cantidad_items: Number(v.cantidad_total_articulos || 0),
      monto_total: Number(v.monto_total || 0),
      moneda: 'ARS',
      medio_pago: medioPago,
      estado_operacion: v.estado || 'COMPLETADA',
      canal_origen: v.creado_offline ? 'POS_OFFLINE' : 'POS_LOCAL',
    };
  });
}

module.exports = { fetchCajaArqueoRawTransactions };
