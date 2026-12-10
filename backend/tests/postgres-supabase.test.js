const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const {
  createDatabase,
  setDb,
  cleanPgConnectionString,
  sanitizeDatabaseUrl,
  convertPlaceholdersToPg,
  isValidUuid,
} = require('../src/db/database');
const { handleRequest } = require('../src/server');

/**
 * Emulador estricto de `pg.Pool` para certificar en local (sin red):
 * 1. Que toda consulta PostgreSQL use `$1, $2...` (cero `?` sueltos).
 * 2. Que se ejecute `BEGIN` + `SET LOCAL search_path TO caja_arqueo, core, public` + `set_config` RLS + `COMMIT`.
 * 3. Que NO se usen columnas inexistentes en Supabase (`pin_hash`, `audit_logs.timestamp`) ni funciones SQLite (`substr`, `strftime`).
 * 4. Que TODOS los IDs y FKs insertados sean UUIDs RFC 9562 estrictos (prohibido `emp-default-01`, `rub-...`, `usr-...`).
 */
function createStrictPgMockPool() {
  const backing = new DatabaseSync(':memory:');
  backing.exec('PRAGMA foreign_keys = ON;');
  const schemaPath = path.join(__dirname, '..', 'src', 'db', 'schema.sql');
  backing.exec(fs.readFileSync(schemaPath, 'utf8'));

  const stats = {
    txCount: 0,
    searchPathCount: 0,
    rlsConfigCount: 0,
    queriesExecuted: [],
  };

  function translatePgQueryBackToBackingSqlite(pgSql, params) {
    assert.ok(!pgSql.includes('?'), `Query contiene '?' sin convertir a $n: ${pgSql}`);
    assert.ok(
      !/\bpin_hash\b/i.test(pgSql),
      `PROHIBIDO usar columna pin_hash en PostgreSQL (core.usuarios solo tiene password_hash): ${pgSql}`
    );
    assert.ok(
      !/INSERT\s+INTO\s+audit_logs[^)]*\btimestamp\b/i.test(pgSql),
      `PROHIBIDO insertar columna timestamp en core.audit_logs (en Supabase es creado_en): ${pgSql}`
    );
    assert.ok(
      !/\bstrftime\s*\(/i.test(pgSql) && !/\bsubstr\s*\(\s*v\.fecha_venta/i.test(pgSql),
      `PROHIBIDO usar strftime/substr sobre TIMESTAMPTZ en PostgreSQL: ${pgSql}`
    );

    // Validar que el primer parámetro en INSERTs de tablas con PK UUID sea un UUID válido
    if (/^\s*INSERT\s+INTO\s+(empresas|usuarios|soporte_accesos_log|audit_logs|rubros|medios_pago|clientes_fiado|turnos_caja|movimientos_caja|ventas|lineas_venta_rubro|pagos_venta)\b/i.test(pgSql)) {
      if (params.length > 0 && params[0] !== null) {
        assert.ok(
          isValidUuid(params[0]),
          `PK inválida para tipo UUID de PostgreSQL: '${params[0]}' en SQL: ${pgSql}`
        );
      }
    }

    // Traducir expresiones específicas de Postgres (to_char / EXTRACT) únicamente para ejecutar sobre el backing store del mock
    let sql = pgSql
      .replace(/to_char\(v\.fecha_venta AT TIME ZONE 'UTC', 'YYYY-MM-DD'\)/g, 'substr(v.fecha_venta, 1, 10)')
      .replace(/to_char\(v\.fecha_venta AT TIME ZONE 'UTC', 'YYYY-MM'\)/g, 'substr(v.fecha_venta, 1, 7)')
      .replace(/to_char\(v\.fecha_venta AT TIME ZONE 'UTC', 'YYYY'\)/g, 'substr(v.fecha_venta, 1, 4)')
      .replace(/to_char\(v\.fecha_venta AT TIME ZONE 'UTC', 'HH24'\)/g, 'substr(v.fecha_venta, 12, 2)')
      .replace(/EXTRACT\(DOW FROM \(v\.fecha_venta AT TIME ZONE 'UTC'\)\)::int/g, "CAST(strftime('%w', v.fecha_venta) AS INTEGER)")
      .replace(/to_char\(v\.fecha_venta AT TIME ZONE 'UTC', 'IYYY-"S"IW'\)/g, "strftime('%Y-S%W', v.fecha_venta)");

    // Expandir $1, $2... en orden para SQLite cuando un mismo $n se referencia o en orden posicional
    const expandedParams = [];
    sql = sql.replace(/\$(\d+)/g, (_, numStr) => {
      const idx = Number(numStr) - 1;
      const val = params[idx];
      expandedParams.push(typeof val === 'boolean' ? (val ? 1 : 0) : val ?? null);
      return '?';
    });

    return { sql, expandedParams };
  }

  const pool = {
    stats,
    async connect() {
      let inTx = false;
      return {
        async query(pgSql, params = []) {
          const trimmed = pgSql.trim();
          if (trimmed === 'BEGIN') {
            inTx = true;
            stats.txCount += 1;
            return { rows: [], rowCount: 0 };
          }
          if (trimmed === 'COMMIT' || trimmed === 'ROLLBACK') {
            inTx = false;
            return { rows: [], rowCount: 0 };
          }
          if (
            trimmed.startsWith('SET LOCAL search_path TO caja_arqueo, core, public') ||
            trimmed.includes("set_config('search_path'")
          ) {
            assert.ok(inTx, 'SET LOCAL search_path / set_config(search_path) debe ejecutarse dentro de una transacción');
            stats.searchPathCount += 1;
            if (!trimmed.includes("set_config('app.current_proyecto'")) {
              return { rows: [], rowCount: 0 };
            }
          }
          if (trimmed.includes("set_config('app.current_proyecto'")) {
            assert.ok(inTx, 'set_config RLS debe ejecutarse dentro de una transacción');
            assert.equal(params[0], 'caja_arqueo');
            stats.rlsConfigCount += 1;
            return { rows: [{ set_config: params[0] }], rowCount: 1 };
          }

          stats.queriesExecuted.push(trimmed);
          const { sql, expandedParams } = translatePgQueryBackToBackingSqlite(trimmed, params);

          if (/^(SELECT|WITH)\b/i.test(sql)) {
            const rows = backing.prepare(sql).all(...expandedParams).map((r) => {
              const copy = { ...r };
              // Simular que PostgreSQL devuelve TIMESTAMPTZ como Date de JS
              for (const k of ['creado_en', 'actualizado_en', 'abierto_en', 'cerrado_en', 'fecha_venta']) {
                if (typeof copy[k] === 'string') {
                  copy[k] = new Date(copy[k]);
                }
              }
              return copy;
            });
            return { rows, rowCount: rows.length };
          }

          const res = backing.prepare(sql).run(...expandedParams);
          return { rows: [], rowCount: Number(res.changes || 0) };
        },
        release() {},
      };
    },
    async end() {
      backing.close();
    },
  };

  return pool;
}

async function httpReq(urlPath, { method = 'GET', token = null, body = null } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.url = urlPath;
  req.headers = { host: 'localhost' };
  if (token) req.headers['authorization'] = `Bearer ${token}`;

  let status = 200;
  let raw = '';
  const res = {
    writeHead(code) {
      status = code;
    },
    end(chunk) {
      if (chunk) raw += chunk;
    },
  };

  const p = handleRequest(req, res);
  if (body !== null) {
    req.emit('data', JSON.stringify(body));
  }
  req.emit('end');
  await p;

  return { status, data: raw ? JSON.parse(raw) : {} };
}

describe('PostgreSQL 17 / Supabase Multi-Schema & PgBouncer (6543): Certificación E2E', () => {
  let mockPool;
  let pgDb;

  before(() => {
    mockPool = createStrictPgMockPool();
    pgDb = createDatabase({
      connectionString:
        'postgresql://app_caja_arqueo.pzmecrykrrxsbucpxicx:ClaveSegura@aws-1-sa-east-1.pooler.supabase.com:6543/postgres?pgbouncer=true&options=-c%20search_path%3Dcaja_arqueo,core',
      customPool: mockPool,
    });
    setDb(pgDb);
  });

  after(async () => {
    await pgDb.close();
  });

  it('1. Limpia parámetros incompatibles con Supavisor 6543 y convierte placeholders ? a $1..$n', () => {
    const cleaned = cleanPgConnectionString(
      'postgresql://app_caja_arqueo.ref:pass@aws-1-sa-east-1.pooler.supabase.com:6543/postgres?pgbouncer=true&options=-c%20search_path%3Dcaja_arqueo,core'
    );
    assert.ok(!cleaned.includes('pgbouncer='), 'Debe remover pgbouncer=true para pg.Pool');
    assert.ok(!cleaned.includes('options='), 'Debe remover options= para evitar rechazo en puerto 6543');

    const sql = convertPlaceholdersToPg("SELECT * FROM usuarios WHERE username = '?' AND email = ? AND activo = ?");
    assert.equal(sql, "SELECT * FROM usuarios WHERE username = '?' AND email = $1 AND activo = $2");
  });

  it('2. Flujo completo sobre PostgreSQL: Registro de Empresa (UUIDv7), Login, Turno, Venta, Métricas Diarias/Mensuales y Auditoría', async () => {
    // Healthcheck reporta motor postgres y ejecuta seeds iniciales con UUIDv7 válidos
    const health = await httpReq('/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.data.engine, 'postgres');
    assert.ok(mockPool.stats.searchPathCount > 0, 'Debe fijar SET LOCAL search_path en cada transacción');
    assert.ok(mockPool.stats.rlsConfigCount > 0, 'Debe inyectar contexto RLS set_config en cada transacción');

    // Registro de nueva Empresa en PostgreSQL
    const reg = await httpReq('/api/auth/register-empresa', {
      method: 'POST',
      body: {
        nombre_empresa: 'Almacén Don José (Supabase)',
        nombre_dueno: 'José Dueño',
        email_dueno: 'jose@donjose.com',
        password_dueno: 'Clave4567',
      },
    });
    assert.equal(reg.status, 201);
    assert.ok(isValidUuid(reg.data.empresa.id), 'El ID de empresa debe ser UUIDv7 estricto');
    assert.ok(isValidUuid(reg.data.usuario.id), 'El ID de usuario debe ser UUIDv7 estricto');

    // Login del dueño recién registrado
    const login = await httpReq('/api/auth/login', {
      method: 'POST',
      body: { username: 'jose@donjose.com', pin: 'Clave4567' },
    });
    assert.equal(login.status, 200);
    const tokenDueno = login.data.access_token;

    // Creación de cajero y login del cajero
    const cajeroRes = await httpReq('/api/auth/usuarios', {
      method: 'POST',
      token: tokenDueno,
      body: {
        nombre: 'Pedro Cajero',
        username: 'pedro_pg',
        pin: '1234',
        rol: 'CAJERO',
      },
    });
    assert.equal(cajeroRes.status, 201);
    assert.ok(isValidUuid(cajeroRes.data.id));

    const loginCajero = await httpReq('/api/auth/login', {
      method: 'POST',
      body: { username: 'pedro_pg', pin: '1234' },
    });
    assert.equal(loginCajero.status, 200);
    const tokenCajero = loginCajero.data.access_token;

    // Snapshot de catálogos (todos los rubros y medios tienen UUID puro)
    const snap = await httpReq('/api/catalogos/snapshot', { token: tokenCajero });
    assert.equal(snap.status, 200);
    assert.equal(snap.data.mediosPago.length, 5);
    assert.ok(snap.data.rubros.every((r) => isValidUuid(r.id)));

    // Apertura de turno
    const turnoRes = await httpReq('/api/turnos/abrir', {
      method: 'POST',
      token: tokenCajero,
      body: { puesto_caja: 'CAJA-01', fondo_inicial: 20000 },
    });
    assert.equal(turnoRes.status, 201);
    const turnoId = turnoRes.data.id;
    assert.ok(isValidUuid(turnoId));

    // Registro de venta combinada
    const ventaRes = await httpReq('/api/ventas', {
      method: 'POST',
      token: tokenCajero,
      body: {
        turno_id: turnoId,
        lineas_rubro: [{ rubro_id: snap.data.rubros[0].id, cantidad: 3, subtotal: 12500 }],
        pagos: [
          { codigo_medio: 'EFECTIVO', monto: 7500 },
          { codigo_medio: 'DEBITO', monto: 5000 },
        ],
      },
    });
    assert.equal(ventaRes.status, 201);
    assert.equal(ventaRes.data.monto_total, 12500);

    // Métricas diarias y mensuales (usando expresiones to_char / EXTRACT de PostgreSQL)
    const dashDiario = await httpReq('/api/analitica/dashboard?periodo=diario', {
      token: tokenDueno,
    });
    assert.equal(dashDiario.status, 200);
    assert.equal(dashDiario.data.kpis.recaudacion_total, 12500);
    assert.equal(dashDiario.data.kpis.efectivo_en_cajon_actual, 27500);
    assert.ok(dashDiario.data.ventas_por_mes.length >= 1);

    const dashMensual = await httpReq('/api/analitica/dashboard?periodo=mensual', {
      token: tokenDueno,
    });
    assert.equal(dashMensual.status, 200);
    assert.equal(dashMensual.data.kpis.cantidad_tickets, 1);

    // Consulta de auditoría verificando que devuelva `timestamp` ISO string mapeado desde `creado_en`
    const audit = await httpReq('/api/auditoria', { token: tokenDueno });
    assert.equal(audit.status, 200);
    assert.ok(audit.data.logs.length >= 1);
    assert.equal(typeof audit.data.logs[0].timestamp, 'string');
    assert.match(audit.data.logs[0].timestamp, /^\d{4}-\d{2}-\d{2}T/);
  });

  it('3. Fail-Fast en Render, Sanitización de DATABASE_URL, db_engine en /health y Persistencia de Contraseña tras reinicio', async () => {
    // 3a. /api/health y /api/v1/health reportan db_engine='postgresql' y db_host sin credenciales
    const h1 = await httpReq('/api/health');
    assert.equal(h1.status, 200);
    assert.equal(h1.data.db_engine, 'postgresql');
    assert.equal(h1.data.db_host, 'aws-1-sa-east-1.pooler.supabase.com');

    const h2 = await httpReq('/api/v1/health');
    assert.equal(h2.status, 200);
    assert.equal(h2.data.data.db_engine, 'postgresql');
    assert.equal(h2.data.data.db_host, 'aws-1-sa-east-1.pooler.supabase.com');

    // 3b. Sanitización de DATABASE_URL con comillas accidentales y espacios
    assert.equal(
      sanitizeDatabaseUrl('  "postgresql://user:pass@host:6543/postgres"  '),
      'postgresql://user:pass@host:6543/postgres'
    );

    // 3c. Fail-Fast con RENDER=true sin DATABASE_URL -> debe lanzar Error fatal y NO abrir SQLite
    const prevRender = process.env.RENDER;
    const prevDbUrl = process.env.DATABASE_URL;
    try {
      process.env.RENDER = 'true';
      delete process.env.DATABASE_URL;
      assert.throws(() => createDatabase(), /FATAL: DATABASE_URL PostgreSQL obligatoria/);
    } finally {
      if (prevRender === undefined) delete process.env.RENDER;
      else process.env.RENDER = prevRender;
      if (prevDbUrl !== undefined) process.env.DATABASE_URL = prevDbUrl;
    }

    // 3d. Cambiar contraseña de SOPORTE, volver a correr ensureReady() y verificar que se conserva la nueva clave
    const loginSop = await httpReq('/api/v1/auth/login', {
      method: 'POST',
      body: { identifier: 'soporte@cajayarqueo.com', password: process.env.INITIAL_SOPORTE_PASSWORD || '9999' },
    });
    assert.equal(loginSop.status, 200);
    const tokSop = loginSop.data.data.access_token;

    const chgRes = await httpReq('/api/v1/auth/change-password', {
      method: 'POST',
      token: tokSop,
      body: {
        current_password: process.env.INITIAL_SOPORTE_PASSWORD || '9999',
        new_password: 'NuevaClaveSoporte2026!',
      },
    });
    assert.equal(chgRes.status, 200);

    // Simular reinicio de servidor forzando re-ejecución de ensureReady()
    pgDb.initPromise = null;
    await pgDb.ensureReady();

    // Debe entrar con la nueva contraseña y rechazar la anterior
    const loginNew = await httpReq('/api/v1/auth/login', {
      method: 'POST',
      body: { identifier: 'soporte@cajayarqueo.com', password: 'NuevaClaveSoporte2026!' },
    });
    assert.equal(loginNew.status, 200);

    const loginOld = await httpReq('/api/v1/auth/login', {
      method: 'POST',
      body: { identifier: 'soporte@cajayarqueo.com', password: process.env.INITIAL_SOPORTE_PASSWORD || '9999' },
    });
    assert.equal(loginOld.status, 401);
  });
});
