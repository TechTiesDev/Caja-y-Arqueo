const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createDatabase, setDb } = require('../src/core/database');
const { createModularApp } = require('../src/app');
const { registrarVenta } = require('../src/services/ventas.service');
const { abrirTurnoCaja } = require('../src/services/turnos.service');
const { crearClienteFiado } = require('../src/services/catalogos.service');

describe('Sección 8: Módulo Transversal analytics-export (Analítica Demográfica Anonimizada)', () => {
  let db;
  let app;
  let tokenSoporte;
  let tokenDueno;
  let tokenSupervisor;
  let tokenCajero;
  let clienteSensibleId;

  async function requestRaw(urlPath, { method = 'GET', token = null, body = null } = {}) {
    const req = new EventEmitter();
    req.method = method;
    req.url = urlPath;
    req.headers = { host: 'localhost' };
    if (token) req.headers['authorization'] = `Bearer ${token}`;

    let statusCode = 200;
    const chunks = [];
    const res = {
      writeHead(code) {
        statusCode = code;
      },
      end(chunk) {
        if (chunk) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
        }
      },
    };

    const promise = app.handleRequest(req, res);
    if (body !== null) {
      req.emit('data', JSON.stringify(body));
    }
    req.emit('end');
    await promise;

    const buffer = Buffer.concat(chunks);
    return {
      status: statusCode,
      buffer,
      text: () => buffer.toString('utf8'),
      json: () => (buffer.length ? JSON.parse(buffer.toString('utf8')) : {}),
    };
  }

  function parseCsvRows(csvText) {
    const clean = csvText.replace(/^\uFEFF/, '');
    const lines = clean.split(/\r?\n/).filter((l) => l.trim().length > 0);
    const headers = lines[0].split(',');
    return lines.slice(1).map((line) => {
      const cols = line.split(',');
      const obj = {};
      headers.forEach((h, idx) => {
        obj[h] = cols[idx] ?? '';
      });
      return obj;
    });
  }

  before(async () => {
    process.env.LOG_SILENT = 'true';
    db = createDatabase(':memory:');
    setDb(db);
    app = createModularApp({ db });

    const login = async (identifier, password) => {
      const res = await requestRaw('/api/v1/auth/login', {
        method: 'POST',
        body: { identifier, password },
      });
      assert.equal(res.status, 200);
      return res.json().data.access_token;
    };

    tokenSoporte = await login('soporte@cajayarqueo.com', '9999');
    tokenDueno = await login('dueno', '9999');
    tokenSupervisor = await login('supervisor', '5555');
    tokenCajero = await login('lucas', '1111');

    // Enriquecer config_json de la empresa demo con datos demográficos
    await db.run(
      `UPDATE empresas SET config_json = ? WHERE id = ?`,
      [
        JSON.stringify({
          rubro_comercial: 'ALMACEN',
          provincia: 'Córdoba',
          localidad: 'Balnearia',
          codigo_postal: '5141',
        }),
        'emp-default-01',
      ]
    );

    const dueno = await db.get("SELECT * FROM usuarios WHERE username = 'dueno'");
    const cajero = await db.get("SELECT * FROM usuarios WHERE username = 'lucas'");

    // Test 2 setup: Cliente con datos PII sensibles
    const cli = await crearClienteFiado(
      db,
      {
        nombre: 'Juan Pérez',
        documento_telefono: '3519999999 DNI 30111222 juan@test.com',
        limite_credito: 100000,
      },
      dueno
    );
    clienteSensibleId = cli.id;

    const turno = await abrirTurnoCaja(
      db,
      { puesto_caja: 'CAJA-01', nombre_turno: 'MANANA', fondo_inicial: 10000 },
      cajero
    );

    // Registrar 2 ventas del mismo cliente (Test 4) + 1 venta de mostrador
    await registrarVenta(
      db,
      {
        turno_id: turno.id,
        cajero_id: cajero.id,
        cliente_fiado_id: clienteSensibleId,
        lineas_rubro: [{ rubro_id: 'rub-almacen', cantidad: 2, subtotal: 4500 }],
        pagos: [{ codigo_medio: 'CUENTA_CORRIENTE', monto: 4500 }],
      },
      cajero
    );

    await registrarVenta(
      db,
      {
        turno_id: turno.id,
        cajero_id: cajero.id,
        cliente_fiado_id: clienteSensibleId,
        lineas_rubro: [{ rubro_id: 'rub-almacen', cantidad: 1, subtotal: 2500 }],
        pagos: [{ codigo_medio: 'CUENTA_CORRIENTE', monto: 2500 }],
      },
      cajero
    );

    await registrarVenta(
      db,
      {
        turno_id: turno.id,
        cajero_id: cajero.id,
        lineas_rubro: [{ rubro_id: 'rub-bebidas', cantidad: 3, subtotal: 3000 }],
        pagos: [{ codigo_medio: 'EFECTIVO', monto: 3000 }],
      },
      cajero
    );
  });

  after(async () => {
    await db.close();
  });

  it('Test 1 (Control de Acceso): DUENO, SUPERVISOR y CAJERO reciben HTTP 403 Forbidden al intentar exportar o previsualizar', async () => {
    for (const tk of [tokenDueno, tokenSupervisor, tokenCajero]) {
      const resExport = await requestRaw('/api/v1/sistema/analytics/export?tipo=zip', { token: tk });
      assert.equal(resExport.status, 403);
      const resPrev = await requestRaw('/api/v1/sistema/analytics/preview', { token: tk });
      assert.equal(resPrev.status, 403);
    }

    const resSopPrev = await requestRaw('/api/v1/sistema/analytics/preview', { token: tokenSoporte });
    assert.equal(resSopPrev.status, 200);
    assert.equal(resSopPrev.json().data.total_filas, 3);
    assert.equal(resSopPrev.json().data.cobertura_localidad_pct, 100);
  });

  it('Test 2 (Cero Fuga de PII): Ningún dato personal (nombre, email, teléfono, DNI, empresa) aparece en los CSVs', async () => {
    const resDetalle = await requestRaw('/api/v1/sistema/analytics/export?tipo=detalle', {
      token: tokenSoporte,
    });
    assert.equal(resDetalle.status, 200);
    const csvDetalle = resDetalle.text();

    const resResumen = await requestRaw('/api/v1/sistema/analytics/export?tipo=resumen', {
      token: tokenSoporte,
    });
    assert.equal(resResumen.status, 200);
    const csvResumen = resResumen.text();

    const combined = csvDetalle + '\n' + csvResumen;
    for (const pii of ['Juan Pérez', 'juan@test.com', '3519999999', '30111222', 'Almacén Central', clienteSensibleId]) {
      assert.ok(!combined.includes(pii), `PII detectado en exportación CSV: ${pii}`);
    }
  });

  it('Test 3 (Consistencia Matemática): SUM(monto_total) de detalle coincide exactamente con SUM(monto_sumado) de resumen (diferencia 0.00)', async () => {
    const csvDetalle = (
      await requestRaw('/api/v1/sistema/analytics/export?tipo=detalle', { token: tokenSoporte })
    ).text();
    const csvResumen = (
      await requestRaw('/api/v1/sistema/analytics/export?tipo=resumen', { token: tokenSoporte })
    ).text();

    const rowsDetalle = parseCsvRows(csvDetalle);
    const rowsResumen = parseCsvRows(csvResumen);

    const sumDetalle = rowsDetalle.reduce((acc, r) => acc + Number(r.monto_total), 0);
    const sumResumen = rowsResumen.reduce((acc, r) => acc + Number(r.monto_sumado), 0);

    assert.equal(Number(sumDetalle.toFixed(2)), 10000);
    assert.equal(Number(Math.abs(sumDetalle - sumResumen).toFixed(2)), 0);
  });

  it('Test 4 (Seudonimización Estable): Dos ventas del mismo cliente producen el mismo cliente_hash de 12 hex caracteres distinto del ID real', async () => {
    const csvDetalle = (
      await requestRaw('/api/v1/sistema/analytics/export?tipo=detalle', { token: tokenSoporte })
    ).text();
    const rows = parseCsvRows(csvDetalle);
    const fiadoRows = rows.filter((r) => r.medio_pago === 'CUENTA_CORRIENTE');

    assert.equal(fiadoRows.length, 2);
    assert.match(fiadoRows[0].cliente_hash, /^[0-9a-f]{12}$/);
    assert.equal(fiadoRows[0].cliente_hash, fiadoRows[1].cliente_hash);
    assert.notEqual(fiadoRows[0].cliente_hash, clienteSensibleId);
  });

  it('Test 5 (Auditoría Inmutable y Paquete ZIP): Descarga .zip válida y registra EXPORT_ANALYTICS_CSV en audit_logs', async () => {
    const resZip = await requestRaw('/api/v1/sistema/analytics/export?tipo=zip', {
      token: tokenSoporte,
    });
    assert.equal(resZip.status, 200);
    // Firma mágica de archivo ZIP estándar (PK\x03\x04)
    assert.equal(resZip.buffer.slice(0, 2).toString('utf8'), 'PK');
    assert.ok(resZip.buffer.toString('utf8').includes('01_resumen_metricas.csv'));
    assert.ok(resZip.buffer.toString('utf8').includes('02_transacciones_anonimizadas.csv'));

    const auditRows = await db.all(
      "SELECT * FROM audit_logs WHERE modulo = 'ANALYTICS' AND accion = 'EXPORT_ANALYTICS_CSV'"
    );
    assert.ok(auditRows.length >= 1, 'Debe haberse registrado EXPORT_ANALYTICS_CSV en audit_logs');
  });
});
