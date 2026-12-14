const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

process.env.JWT_SECRET_KEY = 'test-secret-c1-c2-c3-e1';

const { createDatabase, createPostgresAdapter, setDb } = require('../src/db/database');
const { handleRequest } = require('../src/server');
const { obtenerSnapshotCatalogos } = require('../src/services/catalogos.service');
const {
  abrirTurnoCaja,
  registrarMovimientoCaja,
  cerrarTurnoArqueoCiego,
} = require('../src/services/turnos.service');

describe('C1, C2, C3 y E1 — QR en Cierre, Historial Unificado/Titularidad, Cobro Propio e Idempotencia/Latencia', () => {
  let db;
  let server;
  let baseUrl;
  let tokenCajero;
  let tokenSupervisor;
  let tokenDueno;

  async function apiRequest(pathname, { method = 'GET', body = null, headers = {} } = {}) {
    return fetch(`${baseUrl}${pathname}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  before(async () => {
    db = createDatabase(':memory:');
    setDb(db);
    server = http.createServer((req, res) => handleRequest(req, res, db));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;

    const login = async (username, pin) => {
      const res = await apiRequest('/api/auth/login', {
        method: 'POST',
        body: { username, pin },
      });
      assert.equal(res.status, 200);
      return (await res.json()).token;
    };

    tokenCajero = await login('lucas', '1111');
    tokenSupervisor = await login('supervisor', '5555');
    tokenDueno = await login('dueno', '9999');
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (db) await db.close();
    setDb(null);
  });

  it('C1: Renombrado de "Transferencia / QR (MP)" a "QR" en catálogo y validación de declarado_qr en cierre', async () => {
    const snap = await obtenerSnapshotCatalogos(db);
    const medioQr = snap.mediosPago.find((m) => m.codigo === 'QR_TRANSFERENCIA');
    assert.ok(medioQr);
    assert.equal(medioQr.nombre, 'QR');

    const resAbrir = await apiRequest('/api/turnos/abrir', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenCajero}` },
      body: { puesto_caja: 'CAJA-QR', fondo_inicial: 1000, idempotency_key: 'idem-qr-open-1' },
    });
    assert.equal(resAbrir.status, 201);
    const turno = await resAbrir.json();

    const resVentaQr = await apiRequest('/api/ventas', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenCajero}` },
      body: {
        turno_id: turno.id,
        lineas_rubro: [{ rubro_id: 'rub-almacen', cantidad: 1, subtotal: 4500 }],
        pagos: [{ codigo_medio: 'QR_TRANSFERENCIA', monto: 4500 }],
      },
    });
    assert.equal(resVentaQr.status, 201);

    // Declarado QR distinto al esperado (4000 vs 4500) -> Discrepancia en 'qr'
    const resDiscQr = await apiRequest('/api/turnos/cerrar-arqueo', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenCajero}` },
      body: {
        turno_id: turno.id,
        declarado_efectivo: 1000,
        declarado_debito: 0,
        declarado_credito: 0,
        declarado_qr: 4000,
        declarado_cuenta_corriente: 0,
        validar_discrepancia: true,
        forzar_cierre: false,
      },
    });
    assert.equal(resDiscQr.status, 200);
    const discBody = await resDiscQr.json();
    assert.equal(discBody.requiere_confirmacion_discrepancia, true);
    assert.deepEqual(discBody.campos_con_discrepancia, ['qr']);

    // Corregir QR a 4500 -> Cerrada balanceada
    const resOkQr = await apiRequest('/api/turnos/cerrar-arqueo', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenCajero}` },
      body: {
        turno_id: turno.id,
        declarado_efectivo: 1000,
        declarado_debito: 0,
        declarado_credito: 0,
        declarado_qr: 4500,
        declarado_cuenta_corriente: 0,
        validar_discrepancia: true,
        forzar_cierre: false,
      },
    });
    assert.equal(resOkQr.status, 200);
    const okBody = await resOkQr.json();
    assert.equal(okBody.cerrado, true);
    assert.equal(okBody.estado_final_cierre, 'Cerrada balanceada');
    assert.equal(okBody.declarado_qr, 4500);
  });

  it('C3: Supervisor y Dueño pueden elegirse a sí mismos al cobrar', async () => {
    const resAbrir = await apiRequest('/api/turnos/abrir', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenCajero}` },
      body: { puesto_caja: 'CAJA-C3', fondo_inicial: 2000, idempotency_key: 'idem-c3-open' },
    });
    assert.equal(resAbrir.status, 201);
    const turno = await resAbrir.json();

    const resCobroSup = await apiRequest('/api/ventas', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenSupervisor}` },
      body: {
        turno_id: turno.id,
        cajero_id: 'usr-super-01',
        lineas_rubro: [{ rubro_id: 'rub-almacen', cantidad: 1, subtotal: 1200 }],
        pagos: [{ codigo_medio: 'EFECTIVO', monto: 1200 }],
      },
    });
    assert.equal(resCobroSup.status, 201);

    const resCobroDueno = await apiRequest('/api/ventas', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenDueno}` },
      body: {
        turno_id: turno.id,
        cajero_id: 'usr-dueno-01',
        lineas_rubro: [{ rubro_id: 'rub-bebidas', cantidad: 1, subtotal: 800 }],
        pagos: [{ codigo_medio: 'QR_TRANSFERENCIA', monto: 800 }],
      },
    });
    assert.equal(resCobroDueno.status, 201);
  });

  it('C2: Contrapartes acotadas (Salida: Dueño/Proveedor, Entrada: Dueño/Supervisor), proveedores e historial con fallback "Sin dato"', async () => {
    const resAbrir = await apiRequest('/api/turnos/abrir', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenCajero}` },
      body: { puesto_caja: 'CAJA-C2', fondo_inicial: 5000, idempotency_key: 'idem-c2-open' },
    });
    assert.equal(resAbrir.status, 201);
    const turno = await resAbrir.json();

    // Rechazar movimiento sin contraparte
    const resSinCp = await apiRequest('/api/turnos/movimientos', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenCajero}` },
      body: { turno_id: turno.id, tipo: 'SALIDA', monto: 500 },
    });
    assert.equal(resSinCp.status, 400);

    // Rechazar SALIDA con SUPERVISOR
    const resSalidaSup = await apiRequest('/api/turnos/movimientos', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenCajero}` },
      body: {
        turno_id: turno.id,
        tipo: 'SALIDA',
        contraparte_tipo: 'SUPERVISOR',
        contraparte_id: 'usr-super-01',
        monto: 500,
      },
    });
    assert.equal(resSalidaSup.status, 400);

    // Crear proveedor nuevo
    const resProv = await apiRequest('/api/catalogos/proveedores', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenCajero}` },
      body: { nombre: 'Lácteos Del Valle', telefono: '11-7777-8888' },
    });
    assert.equal(resProv.status, 201);
    const prov = await resProv.json();

    // Rechazar ENTRADA con PROVEEDOR
    const resEntradaProv = await apiRequest('/api/turnos/movimientos', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenCajero}` },
      body: {
        turno_id: turno.id,
        tipo: 'ENTRADA',
        contraparte_tipo: 'PROVEEDOR',
        contraparte_id: prov.id,
        monto: 500,
      },
    });
    assert.equal(resEntradaProv.status, 400);

    // Registrar SALIDA válida a Proveedor y ENTRADA válida de Supervisor
    const resSalOk = await apiRequest('/api/turnos/movimientos', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenCajero}` },
      body: {
        turno_id: turno.id,
        tipo: 'SALIDA',
        contraparte_tipo: 'PROVEEDOR',
        contraparte_id: prov.id,
        monto: 1200,
        idempotency_key: 'idem-mov-sal-1',
      },
    });
    assert.equal(resSalOk.status, 201);

    const resEntOk = await apiRequest('/api/turnos/movimientos', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenCajero}` },
      body: {
        turno_id: turno.id,
        tipo: 'ENTRADA',
        contraparte_tipo: 'SUPERVISOR',
        contraparte_id: 'usr-super-01',
        monto: 600,
        idempotency_key: 'idem-mov-ent-1',
      },
    });
    assert.equal(resEntOk.status, 201);

    // Insertar movimiento histórico legado sin contraparte
    await db.run(
      `INSERT INTO movimientos_caja (id, empresa_id, turno_id, usuario_id, tipo, categoria, monto, motivo, creado_en)
       VALUES (?, 'emp-default-01', ?, 'usr-caj-01', 'SALIDA', 'OTRO', 300, 'Movimiento histórico', '2026-01-01T10:00:00.000Z')`,
      ['mov-historico-sin-cp', turno.id]
    );

    const resHist = await apiRequest('/api/turnos/movimientos?limit=50', {
      headers: { Authorization: `Bearer ${tokenDueno}` },
    });
    assert.equal(resHist.status, 200);
    const { movimientos } = await resHist.json();
    const historico = movimientos.find((m) => m.id === 'mov-historico-sin-cp');
    assert.ok(historico);
    assert.equal(historico.contraparte_nombre, 'Sin dato');
    assert.equal(historico.contraparte_tipo, null);

    const actual = movimientos.find((m) => m.contraparte_id === prov.id);
    assert.ok(actual);
    assert.equal(actual.contraparte_tipo, 'PROVEEDOR');
    assert.equal(actual.contraparte_nombre, 'Lácteos Del Valle');
    assert.equal(actual.usuario_nombre, 'Lucas');
  });

  it('E1: Idempotencia ante doble clic en apertura, movimiento y cierre + benchmark de latencia PostgreSQL', async () => {
    const actor = { id: 'usr-caj-01', empresa_id: 'emp-default-01', rol: 'CAJERO' };

    // 1. Doble clic apertura con misma idempotency_key -> devuelve el mismo turno sin duplicar
    const t1 = await abrirTurnoCaja(
      db,
      { puesto_caja: 'CAJA-IDEM', fondo_inicial: 1000, idempotency_key: 'idem-open-double' },
      actor
    );
    const t2 = await abrirTurnoCaja(
      db,
      { puesto_caja: 'CAJA-IDEM', fondo_inicial: 1000, idempotency_key: 'idem-open-double' },
      actor
    );
    assert.equal(t1.id, t2.id);
    assert.equal(t2.idempotente, true);

    // Segundo intento SIN idempotency_key en el mismo puesto -> bloqueado
    await assert.rejects(
      () => abrirTurnoCaja(db, { puesto_caja: 'CAJA-IDEM', fondo_inicial: 1000 }, actor),
      /Ya hay una caja abierta/
    );

    // 2. Doble clic movimiento con misma idempotency_key -> 1 sola fila
    const m1 = await registrarMovimientoCaja(
      db,
      {
        turno_id: t1.id,
        tipo: 'ENTRADA',
        contraparte_tipo: 'DUENO',
        contraparte_id: 'usr-dueno-01',
        monto: 400,
        idempotency_key: 'idem-mov-double',
      },
      actor
    );
    const m2 = await registrarMovimientoCaja(
      db,
      {
        turno_id: t1.id,
        tipo: 'ENTRADA',
        contraparte_tipo: 'DUENO',
        contraparte_id: 'usr-dueno-01',
        monto: 400,
        idempotency_key: 'idem-mov-double',
      },
      actor
    );
    assert.equal(m1.id, m2.id);
    assert.equal(m2.idempotente, true);

    // 3. Doble cierre simultáneo/secuencial -> segundo falla
    const c1 = await cerrarTurnoArqueoCiego(
      db,
      { turno_id: t1.id, declarado_efectivo: 1400, declarado_qr: 0 },
      actor
    );
    assert.equal(c1.cerrado, true);
    await assert.rejects(
      () => cerrarTurnoArqueoCiego(db, { turno_id: t1.id, declarado_efectivo: 1400 }, actor),
      /ya se encuentra cerrado/
    );

    // 4. Benchmark de round-trips PostgreSQL simulando RTT (20ms por query) en mock Pool
    const RTT_MS = 20;
    let queryCount = 0;
    const mockClient = {
      async query(sql) {
        queryCount += 1;
        await new Promise((r) => setTimeout(r, RTT_MS));
        const upper = String(sql).trim().toUpperCase();
        if (upper.startsWith('SELECT') && upper.includes('IDEMPOTENCY_KEY')) return { rows: [], rowCount: 0 };
        if (upper.startsWith('SELECT') && upper.includes("ESTADO = 'ABIERTO'")) return { rows: [], rowCount: 0 };
        if (upper.startsWith('SELECT') && upper.includes('FROM TURNOS_CAJA WHERE ID')) {
          return {
            rows: [{ id: '01900000-0000-7000-8000-000000000999', empresa_id: '01900000-0000-7000-8000-000000000001', estado: 'ABIERTO' }],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 1 };
      },
      release() {},
    };
    const mockPool = { async connect() { return mockClient; }, async end() {} };
    const pgAdapter = createPostgresAdapter('postgres://user:pass@remote-supabase.com:6543/postgres', mockPool);

    const tStart = Date.now();
    await abrirTurnoCaja(
      pgAdapter,
      { puesto_caja: 'CAJA-PG', fondo_inicial: 500, idempotency_key: 'idem-pg-bench' },
      { id: '01900000-0000-7000-8000-000000000013', empresa_id: '01900000-0000-7000-8000-000000000001', rol: 'CAJERO' }
    );
    const elapsedMs = Date.now() - tStart;
    // Antes: 4 queries x 5 roundtrips (BEGIN, SET search_path, SELECT set_config, SQL, COMMIT) = 20 RTT
    // Ahora: 1 BEGIN + 1 set_config unificado + 5 SQL + 1 COMMIT = 8 RTT (60% menos roundtrips)
    assert.ok(queryCount <= 9, `Se esperaban <= 9 roundtrips en abrirTurnoCaja, hubo ${queryCount}`);
    assert.ok(elapsedMs >= RTT_MS * 6, `Benchmark de latencia ejecutado (${elapsedMs}ms, ${queryCount} RTT)`);
  });

  it('C2/C1 (Auditoría): GET /api/turnos/arqueos devuelve historial con FALTANTE != 0 para Dueño y 403 para Supervisor/Cajero', async () => {
    const resAbrir = await apiRequest('/api/turnos/abrir', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenCajero}` },
      body: { puesto_caja: 'CAJA-ARQ-FALT', fondo_inicial: 3000, idempotency_key: 'idem-arq-falt' },
    });
    assert.equal(resAbrir.status, 201);
    const turno = await resAbrir.json();

    const resCierre = await apiRequest('/api/turnos/cerrar-arqueo', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenCajero}` },
      body: {
        turno_id: turno.id,
        declarado_efectivo: 2500,
        declarado_debito: 0,
        declarado_credito: 0,
        declarado_qr: 0,
        declarado_cuenta_corriente: 0,
        validar_discrepancia: true,
        forzar_cierre: true,
      },
    });
    assert.equal(resCierre.status, 200);

    // Supervisor y Cajero -> 403 Forbidden
    const resSup = await apiRequest('/api/turnos/arqueos', {
      headers: { Authorization: `Bearer ${tokenSupervisor}` },
    });
    assert.equal(resSup.status, 403);

    const resCaj = await apiRequest('/api/turnos/arqueos', {
      headers: { Authorization: `Bearer ${tokenCajero}` },
    });
    assert.equal(resCaj.status, 403);

    // Dueño -> 200 OK con el cierre FALTANTE (-500)
    const resDueno = await apiRequest('/api/turnos/arqueos', {
      headers: { Authorization: `Bearer ${tokenDueno}` },
    });
    assert.equal(resDueno.status, 200);
    const { historial_arqueos } = await resDueno.json();
    const cerradoFaltante = historial_arqueos.find((a) => a.id === turno.id);
    assert.ok(cerradoFaltante);
    assert.equal(cerradoFaltante.estado_cuadre, 'FALTANTE');
    assert.equal(cerradoFaltante.diferencia_efectivo, -500);
  });
});
