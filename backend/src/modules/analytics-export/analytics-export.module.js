const crypto = require('node:crypto');
const { config } = require('../../core/config');
const { createZipBuffer } = require('../../core/zip');
const { ValidationError } = require('../../core/errors');
const { recordAudit } = require('../audit/audit.module');
const { buildCorsHeaders } = require('../../utils/cors');

const DETAIL_COLUMNS = [
  'proyecto',
  'empresa_hash',
  'empresa_rubro',
  'empresa_provincia',
  'empresa_localidad',
  'empresa_cp',
  'cliente_hash',
  'cliente_localidad',
  'cliente_cp',
  'cliente_rango_etario',
  'zona_lat',
  'zona_lng',
  'fecha_utc',
  'dia_semana',
  'hora_local',
  'categoria_principal',
  'cantidad_items',
  'monto_total',
  'moneda',
  'medio_pago',
  'estado_operacion',
  'canal_origen',
];

const SUMMARY_COLUMNS = [
  'proyecto',
  'empresa_hash',
  'empresa_rubro',
  'empresa_localidad',
  'anio_mes',
  'categoria_principal',
  'medio_pago',
  'total_operaciones',
  'clientes_unicos_estimados',
  'unidades_totales',
  'monto_sumado',
  'ticket_promedio',
  'ticket_mediana',
];

function pseudonymize(rawId, fallback = 'ANONIMO') {
  if (!rawId) return fallback;
  return crypto
    .createHmac('sha256', config.analyticsAnonSalt)
    .update(String(rawId))
    .digest('hex')
    .slice(0, 12);
}

function escapeCsvCell(val) {
  if (val === null || val === undefined) return '';
  const str = String(val);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function toCsvWithBom(columns, rows) {
  const header = columns.join(',');
  const lines = rows.map((row) => columns.map((col) => escapeCsvCell(row[col])).join(','));
  return '\uFEFF' + [header, ...lines].join('\r\n');
}

function sanitizeCoord(val) {
  if (val === null || val === undefined || val === '') return '';
  const num = Number(val);
  return Number.isFinite(num) ? num.toFixed(2) : '';
}

function computeMedian(numbers) {
  if (!numbers.length) return '0.00';
  const sorted = [...numbers].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const med = sorted.length % 2 !== 0 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return med.toFixed(2);
}

function sanitizeDetailRow(proyecto, raw) {
  const empresaHash = pseudonymize(raw.empresa_id, 'SIN_EMPRESA');
  const clienteHash = raw.cliente_id ? pseudonymize(raw.cliente_id, 'MOSTRADOR') : raw.cliente_hash_fallback || 'ANONIMO';
  const montoNum = Number(raw.monto_total || 0);

  return {
    proyecto,
    empresa_hash: empresaHash,
    empresa_rubro: raw.empresa_rubro || 'S/D',
    empresa_provincia: raw.empresa_provincia || 'S/D',
    empresa_localidad: raw.empresa_localidad || 'S/D',
    empresa_cp: raw.empresa_cp || 'S/D',
    cliente_hash: clienteHash,
    cliente_localidad: raw.cliente_localidad || 'S/D',
    cliente_cp: raw.cliente_cp || 'S/D',
    cliente_rango_etario: raw.cliente_rango_etario || 'S/D',
    zona_lat: sanitizeCoord(raw.zona_lat),
    zona_lng: sanitizeCoord(raw.zona_lng),
    fecha_utc: raw.fecha_utc || '',
    dia_semana: raw.dia_semana !== undefined && raw.dia_semana !== null ? String(raw.dia_semana) : '',
    hora_local: raw.hora_local !== undefined && raw.hora_local !== null ? String(raw.hora_local).padStart(2, '0') : '',
    categoria_principal: raw.categoria_principal || 'SIN_CATEGORIA',
    cantidad_items: Number(raw.cantidad_items || 0),
    monto_total: Number.isFinite(montoNum) ? montoNum.toFixed(2) : '0.00',
    moneda: raw.moneda || 'ARS',
    medio_pago: raw.medio_pago || 'OTRO',
    estado_operacion: raw.estado_operacion || 'COMPLETADA',
    canal_origen: raw.canal_origen || 'POS_LOCAL',
  };
}

function buildSummaryFromSanitized(proyecto, sanitizedRows) {
  const groups = new Map();
  for (const r of sanitizedRows) {
    const anioMes = (r.fecha_utc || '').slice(0, 7) || 'S/D';
    const key = [
      r.empresa_hash,
      r.empresa_rubro,
      r.empresa_localidad,
      anioMes,
      r.categoria_principal,
      r.medio_pago,
    ].join('||');

    let grp = groups.get(key);
    if (!grp) {
      grp = {
        proyecto,
        empresa_hash: r.empresa_hash,
        empresa_rubro: r.empresa_rubro,
        empresa_localidad: r.empresa_localidad,
        anio_mes: anioMes,
        categoria_principal: r.categoria_principal,
        medio_pago: r.medio_pago,
        total_operaciones: 0,
        clientesSet: new Set(),
        unidades_totales: 0,
        monto_sumado_num: 0,
        montos: [],
      };
      groups.set(key, grp);
    }
    const m = Number(r.monto_total);
    grp.total_operaciones += 1;
    grp.clientesSet.add(r.cliente_hash);
    grp.unidades_totales += Number(r.cantidad_items || 0);
    grp.monto_sumado_num += m;
    grp.montos.push(m);
  }

  return Array.from(groups.values())
    .map((g) => ({
      proyecto: g.proyecto,
      empresa_hash: g.empresa_hash,
      empresa_rubro: g.empresa_rubro,
      empresa_localidad: g.empresa_localidad,
      anio_mes: g.anio_mes,
      categoria_principal: g.categoria_principal,
      medio_pago: g.medio_pago,
      total_operaciones: g.total_operaciones,
      clientes_unicos_estimados: g.clientesSet.size,
      unidades_totales: g.unidades_totales,
      monto_sumado: (Math.round(g.monto_sumado_num * 100) / 100).toFixed(2),
      ticket_promedio: (
        Math.round((g.monto_sumado_num / Math.max(1, g.total_operaciones)) * 100) / 100
      ).toFixed(2),
      ticket_mediana: computeMedian(g.montos),
    }))
    .sort((a, b) => (a.anio_mes < b.anio_mes ? 1 : -1));
}

function createAnalyticsExportModule({
  proyecto,
  fetchRawTransactions,
  fetchAggregatedSummary = null,
}) {
  if (!proyecto || typeof fetchRawTransactions !== 'function') {
    throw new Error('createAnalyticsExportModule requiere `proyecto` y `fetchRawTransactions`.');
  }

  function parseFilters(query) {
    const desde = (query.get('desde') || '').trim() || null;
    const hasta = (query.get('hasta') || '').trim() || null;
    const empresaId = (query.get('empresa_id') || '').trim() || null;
    if (desde && !/^\d{4}-\d{2}-\d{2}$/.test(desde)) {
      throw new ValidationError('Formato de fecha `desde` inválido. Use YYYY-MM-DD.');
    }
    if (hasta && !/^\d{4}-\d{2}-\d{2}$/.test(hasta)) {
      throw new ValidationError('Formato de fecha `hasta` inválido. Use YYYY-MM-DD.');
    }
    return { desde, hasta, empresaId };
  }

  return {
    name: 'analytics-export',
    prefix: '/api/v1/sistema/analytics',
    permissions: {
      SOPORTE_PLATAFORMA: ['SOPORTE'],
    },
    routes: [
      {
        method: 'GET',
        path: '/preview',
        permission: 'SOPORTE_PLATAFORMA',
        allowWithoutCompany: true,
        handler: async ({ db, query }) => {
          const { desde, hasta, empresaId } = parseFilters(query);
          const rawRows = await fetchRawTransactions(db, { desde, hasta, empresaId });
          const sanitized = rawRows.map((r) => sanitizeDetailRow(proyecto, r));
          const empresasDistintas = new Set(sanitized.map((r) => r.empresa_hash)).size;
          const conLocalidad = sanitized.filter(
            (r) => r.empresa_localidad && r.empresa_localidad !== 'S/D'
          ).length;
          const coberturaLocalidad =
            sanitized.length > 0
              ? Number(((conLocalidad / sanitized.length) * 100).toFixed(1))
              : 0;
          const montoTotal = sanitized.reduce((acc, r) => acc + Number(r.monto_total), 0);

          return {
            status: 200,
            data: {
              proyecto,
              desde,
              hasta,
              empresa_id: empresaId,
              total_empresas: empresasDistintas,
              total_filas: sanitized.length,
              monto_total: Number(montoTotal.toFixed(2)),
              cobertura_localidad_pct: coberturaLocalidad,
            },
          };
        },
      },
      {
        method: 'GET',
        path: '/export',
        permission: 'SOPORTE_PLATAFORMA',
        allowWithoutCompany: true,
        handler: async ({ res, db, actor, query }) => {
          const { desde, hasta, empresaId } = parseFilters(query);
          const tipoRaw = (query.get('tipo') || query.get('formato') || 'zip').trim().toLowerCase();
          const tipo = ['resumen', 'detalle', 'zip'].includes(tipoRaw) ? tipoRaw : 'zip';

          const rawRows = await fetchRawTransactions(db, { desde, hasta, empresaId });
          const sanitizedDetail = rawRows.map((r) => sanitizeDetailRow(proyecto, r));

          let summaryRows;
          if (typeof fetchAggregatedSummary === 'function') {
            const rawSum = await fetchAggregatedSummary(db, { desde, hasta, empresaId });
            summaryRows = rawSum.map((s) => ({
              proyecto,
              empresa_hash: pseudonymize(s.empresa_id, 'SIN_EMPRESA'),
              empresa_rubro: s.empresa_rubro || 'S/D',
              empresa_localidad: s.empresa_localidad || 'S/D',
              anio_mes: s.anio_mes || 'S/D',
              categoria_principal: s.categoria_principal || 'SIN_CATEGORIA',
              medio_pago: s.medio_pago || 'OTRO',
              total_operaciones: Number(s.total_operaciones || 0),
              clientes_unicos_estimados: Number(s.clientes_unicos_estimados || 0),
              unidades_totales: Number(s.unidades_totales || 0),
              monto_sumado: Number(s.monto_sumado || 0).toFixed(2),
              ticket_promedio: Number(s.ticket_promedio || 0).toFixed(2),
              ticket_mediana: Number(s.ticket_mediana || 0).toFixed(2),
            }));
          } else {
            summaryRows = buildSummaryFromSanitized(proyecto, sanitizedDetail);
          }

          const csvResumen = toCsvWithBom(SUMMARY_COLUMNS, summaryRows);
          const csvDetalle = toCsvWithBom(DETAIL_COLUMNS, sanitizedDetail);

          await recordAudit(db, {
            empresaId: empresaId || null,
            usuarioId: actor.id,
            rolUsuario: 'SOPORTE',
            modulo: 'ANALYTICS',
            accion: 'EXPORT_ANALYTICS_CSV',
            entidadAfectada: 'ventas',
            detalle: {
              desde,
              hasta,
              empresa_id_filtrada: empresaId || null,
              tipo,
              filas_exportadas: sanitizedDetail.length,
            },
          });

          const stamp = new Date().toISOString().slice(0, 10);
          const corsHdrs = buildCorsHeaders(res.__req);
          if (tipo === 'resumen') {
            res.writeHead(200, {
              'Content-Type': 'text/csv; charset=utf-8',
              'Content-Disposition': `attachment; filename="01_resumen_metricas_${stamp}.csv"`,
              ...corsHdrs,
            });
            res.end(csvResumen);
            return { __rawSent: true };
          }

          if (tipo === 'detalle') {
            res.writeHead(200, {
              'Content-Type': 'text/csv; charset=utf-8',
              'Content-Disposition': `attachment; filename="02_transacciones_anonimizadas_${stamp}.csv"`,
              ...corsHdrs,
            });
            res.end(csvDetalle);
            return { __rawSent: true };
          }

          const zipBuf = createZipBuffer([
            { name: '01_resumen_metricas.csv', content: csvResumen },
            { name: '02_transacciones_anonimizadas.csv', content: csvDetalle },
          ]);

          res.writeHead(200, {
            'Content-Type': 'application/zip',
            'Content-Disposition': `attachment; filename="analitica_demografica_${proyecto}_${stamp}.zip"`,
            ...corsHdrs,
          });
          res.end(zipBuf);
          return { __rawSent: true };
        },
      },
    ],
  };
}

module.exports = {
  createAnalyticsExportModule,
  DETAIL_COLUMNS,
  SUMMARY_COLUMNS,
  pseudonymize,
};
