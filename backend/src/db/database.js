const fs = require('node:fs');
const path = require('node:path');
const { AsyncLocalStorage } = require('node:async_hooks');
const { hashPin } = require('../utils/crypto');
const { uuidv7 } = require('../utils/uuidv7');

const DEFAULT_DB_PATH = path.join(__dirname, '..', '..', 'data', 'caja_arqueo.sqlite');
const SCHEMA_PATH = path.join(__dirname, 'schema.sql');

const SQLITE_DEFAULT_EMPRESA_ID = 'emp-default-01';
const PG_DEFAULT_EMPRESA_ID = '01900000-0000-7000-8000-000000000001';
const DEFAULT_EMPRESA_ID = process.env.DATABASE_URL ? PG_DEFAULT_EMPRESA_ID : SQLITE_DEFAULT_EMPRESA_ID;

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const dbContextStorage = new AsyncLocalStorage();

let dbInstance = null;
let pgConfigured = false;

function isValidUuid(value) {
  return typeof value === 'string' && UUID_REGEX.test(value);
}

function getDefaultEmpresaId(db = dbInstance) {
  return db && db.isPostgres ? PG_DEFAULT_EMPRESA_ID : SQLITE_DEFAULT_EMPRESA_ID;
}

function runWithDbContext(context, fn) {
  const parent = dbContextStorage.getStore() || {};
  return dbContextStorage.run(
    {
      ...parent,
      ...context,
    },
    fn
  );
}

/**
 * Convierte placeholders `?` (fuera de comillas simples) al formato posicional `$1, $2, ...` de PostgreSQL.
 */
function convertPlaceholdersToPg(sql) {
  let index = 0;
  let inSingleQuote = false;
  let result = '';

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'") {
      if (inSingleQuote && sql[i + 1] === "'") {
        result += "''";
        i++;
        continue;
      }
      inSingleQuote = !inSingleQuote;
      result += ch;
      continue;
    }
    if (ch === '?' && !inSingleQuote) {
      index += 1;
      result += `$${index}`;
    } else {
      result += ch;
    }
  }
  return result;
}

function normalizePgRow(row) {
  if (!row || typeof row !== 'object') return row;
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = v instanceof Date ? v.toISOString() : v;
  }
  return out;
}

function sanitizeSqliteParams(params = []) {
  return params.map((p) => {
    if (p === undefined) return null;
    if (typeof p === 'boolean') return p ? 1 : 0;
    return p;
  });
}

function sanitizePgParams(params = []) {
  return params.map((p) => (p === undefined ? null : p));
}

/**
 * Limpia parámetros de query incompatibles con Supabase Transaction Pooler (puerto 6543 / Supavisor),
 * como `pgbouncer=true`, `schema=...` u `options=...`, ya que el adaptador fija `search_path` con `SET LOCAL`.
 */
function sanitizeDatabaseUrl(rawUrl) {
  return String(rawUrl || '')
    .trim()
    .replace(/^["']|["']$/g, '');
}

function getSafeDbHost(db) {
  if (!db || !db.isPostgres) return 'local-sqlite';
  return db.dbHost || 'postgresql-remote';
}

function cleanPgConnectionString(rawUrl) {
  try {
    const parsed = new URL(sanitizeDatabaseUrl(rawUrl));
    parsed.searchParams.delete('pgbouncer');
    parsed.searchParams.delete('schema');
    parsed.searchParams.delete('options');
    return parsed.toString();
  } catch {
    return sanitizeDatabaseUrl(rawUrl);
  }
}

function isLocalPostgresUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return ['localhost', '127.0.0.1', '::1', 'ecosistema-postgres'].includes(parsed.hostname);
  } catch {
    return false;
  }
}

function configurePgTypesOnce(pg) {
  if (pgConfigured) return;
  // OID 1700 = NUMERIC -> float para evitar strings en importes monetarios NUMERIC(14,2)
  pg.types.setTypeParser(1700, (val) => (val === null ? null : parseFloat(val)));
  // OID 20 = BIGINT / INT8 (ej. COUNT(*), tamano_bytes) -> Number
  pg.types.setTypeParser(20, (val) => (val === null ? null : Number(val)));
  pgConfigured = true;
}

function createPostgresAdapter(connectionString, customPool = null) {
  const pg = require('pg');
  configurePgTypesOnce(pg);

  const cleanUrl = cleanPgConnectionString(connectionString || '');
  const useSsl =
    cleanUrl &&
    String(process.env.PGSSLMODE || '').toLowerCase() !== 'disable' &&
    !/sslmode=disable/i.test(connectionString || '') &&
    !isLocalPostgresUrl(cleanUrl);
  let dbHost = 'postgresql-remote';
  try {
    dbHost = new URL(cleanUrl).hostname || 'postgresql-remote';
  } catch {
    dbHost = 'postgresql-remote';
  }

  const pool =
    customPool ||
    new pg.Pool({
      connectionString: cleanUrl,
      max: Number(process.env.PG_POOL_MAX || 10),
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000,
      ssl: useSsl ? { rejectUnauthorized: false } : false,
    });

  async function applySessionContext(client, store = {}) {
    const proyecto = store.proyecto || 'caja_arqueo';
    // Cuando aún no hay actor autenticado (login, registro de empresa, seed inicial) o se pide bypass interno,
    // usamos rol 'SOPORTE' en el contexto de sesión para cumplir las políticas RLS de `core.*`.
    const role = store.bypassRls || !store.userRole ? 'SOPORTE' : String(store.userRole);
    const empresaId = isValidUuid(store.empresaId) ? store.empresaId : '';
    const userId = isValidUuid(store.userId) ? store.userId : '';

    await client.query(
      `SELECT
         set_config('search_path', 'caja_arqueo, core, public', true),
         set_config('app.current_proyecto', $1, true),
         set_config('app.current_user_role', $2, true),
         set_config('app.current_empresa_id', $3, true),
         set_config('app.current_user_id', $4, true)`,
      [proyecto, role, empresaId, userId]
    );
  }

  async function executeRaw(sql, params = []) {
    const pgSql = convertPlaceholdersToPg(sql);
    const pgParams = sanitizePgParams(params);
    const store = dbContextStorage.getStore() || {};

    if (store.txClient) {
      return store.txClient.query(pgSql, pgParams);
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await applySessionContext(client, store);
      const res = await client.query(pgSql, pgParams);
      await client.query('COMMIT');
      return res;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Ignorar fallo secundario en rollback
      }
      throw err;
    } finally {
      client.release();
    }
  }

  const adapter = {
    isPostgres: true,
    dialect: 'postgres',
    dbHost,
    pool,
    defaultEmpresaId: PG_DEFAULT_EMPRESA_ID,
    initPromise: null,

    async query(sql, params = []) {
      const res = await executeRaw(sql, params);
      return {
        rows: (res.rows || []).map(normalizePgRow),
        rowCount: res.rowCount || 0,
      };
    },

    async get(sql, params = []) {
      const res = await executeRaw(sql, params);
      return res.rows && res.rows[0] ? normalizePgRow(res.rows[0]) : undefined;
    },

    async all(sql, params = []) {
      const res = await executeRaw(sql, params);
      return (res.rows || []).map(normalizePgRow);
    },

    async run(sql, params = []) {
      const res = await executeRaw(sql, params);
      return { changes: res.rowCount || 0, rows: (res.rows || []).map(normalizePgRow) };
    },

    async transaction(fn) {
      const currentStore = dbContextStorage.getStore() || {};
      if (currentStore.txClient) {
        return fn(adapter);
      }

      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await applySessionContext(client, currentStore);
        const result = await dbContextStorage.run(
          { ...currentStore, txClient: client },
          () => fn(adapter)
        );
        await client.query('COMMIT');
        return result;
      } catch (err) {
        try {
          await client.query('ROLLBACK');
        } catch {
          // Ignorar fallo secundario en rollback
        }
        throw err;
      } finally {
        client.release();
      }
    },

    async ensureReady() {
      if (!adapter.initPromise) {
        adapter.initPromise = runWithDbContext({ bypassRls: true, proyecto: 'caja_arqueo' }, async () => {
          await seedInitialSoporte(adapter);
          await seedDefaults(adapter);
          await ensureMigrationsPg(adapter);
        }).catch((err) => {
          adapter.initPromise = null;
          console.error('FATAL_POSTGRES_CONNECTION:', err.message);
          throw err;
        });
      }
      return adapter.initPromise;
    },

    async close() {
      await pool.end();
    },
  };

  return adapter;
}

function createSqliteAdapter(dbPath = DEFAULT_DB_PATH) {
  const { DatabaseSync } = require('node:sqlite');

  if (dbPath !== ':memory:') {
    const dir = path.dirname(dbPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    if (fs.existsSync(dbPath)) {
      const checkDb = new DatabaseSync(dbPath);
      const hasProyectoCol = checkDb
        .prepare("SELECT 1 FROM pragma_table_info('empresas') WHERE name = 'proyecto'")
        .get();
      checkDb.close();
      if (!hasProyectoCol) {
        fs.unlinkSync(dbPath);
      }
    }
  }

  const sqlite = new DatabaseSync(dbPath);
  sqlite.exec('PRAGMA journal_mode = WAL;');
  sqlite.exec('PRAGMA synchronous = NORMAL;');
  sqlite.exec('PRAGMA foreign_keys = ON;');

  const schemaSql = fs.readFileSync(SCHEMA_PATH, 'utf8');
  sqlite.exec(schemaSql);
  ensureSqliteMigrations(sqlite);

  let txDepth = 0;
  let txQueue = Promise.resolve();

  const adapter = {
    isPostgres: false,
    dialect: 'sqlite',
    raw: sqlite,
    defaultEmpresaId: SQLITE_DEFAULT_EMPRESA_ID,
    initPromise: Promise.resolve(),

    prepare(sql) {
      return sqlite.prepare(sql);
    },

    exec(sql) {
      return sqlite.exec(sql);
    },

    async query(sql, params = []) {
      const trimmed = sql.trim().toUpperCase();
      const cleanParams = sanitizeSqliteParams(params);
      if (trimmed.startsWith('SELECT') || trimmed.startsWith('WITH')) {
        const rows = sqlite.prepare(sql).all(...cleanParams);
        return { rows, rowCount: rows.length };
      }
      const res = sqlite.prepare(sql).run(...cleanParams);
      return { rows: [], rowCount: Number(res.changes || 0) };
    },

    async get(sql, params = []) {
      return sqlite.prepare(sql).get(...sanitizeSqliteParams(params));
    },

    async all(sql, params = []) {
      return sqlite.prepare(sql).all(...sanitizeSqliteParams(params));
    },

    async run(sql, params = []) {
      const res = sqlite.prepare(sql).run(...sanitizeSqliteParams(params));
      return { changes: Number(res.changes || 0), lastInsertRowid: res.lastInsertRowid };
    },

    async transaction(fn) {
      const store = dbContextStorage.getStore() || {};
      if (store.inSqliteTx) {
        txDepth += 1;
        const sp = `sp_${txDepth}`;
        sqlite.exec(`SAVEPOINT ${sp}`);
        try {
          const out = await fn(adapter);
          sqlite.exec(`RELEASE SAVEPOINT ${sp}`);
          return out;
        } catch (err) {
          sqlite.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
          sqlite.exec(`RELEASE SAVEPOINT ${sp}`);
          throw err;
        } finally {
          txDepth -= 1;
        }
      }

      const runExclusive = async () => {
        sqlite.exec('BEGIN IMMEDIATE TRANSACTION;');
        try {
          const out = await dbContextStorage.run({ ...store, inSqliteTx: true }, () => fn(adapter));
          sqlite.exec('COMMIT;');
          return out;
        } catch (err) {
          try {
            sqlite.exec('ROLLBACK;');
          } catch {
            // Ignorar si ya fue revertida
          }
          throw err;
        }
      };

      const next = txQueue.then(runExclusive, runExclusive);
      txQueue = next.catch(() => {});
      return next;
    },

    async ensureReady() {
      return adapter.initPromise;
    },

    close() {
      return sqlite.close();
    },
  };

  seedDefaultsSyncSqlite(sqlite);
  seedInitialSoporteSyncSqlite(sqlite);

  return adapter;
}

function seedCompanyCatalogsSyncSqlite(sqlite, empresaId, useFixedIds = false) {
  const countRubros = sqlite
    .prepare('SELECT COUNT(*) as total FROM rubros WHERE empresa_id = ?')
    .get(empresaId).total;

  if (countRubros === 0) {
    const insertRubro = sqlite.prepare(`
      INSERT INTO rubros (id, empresa_id, nombre, color_hex, icono, orden, activo)
      VALUES (?, ?, ?, ?, ?, ?, 1)
    `);
    const rubrosBase = [
      ['rub-almacen', 'Almacén', '#2563EB', 'package', 1],
      ['rub-bebidas', 'Bebidas', '#0891B2', 'cup-soda', 2],
      ['rub-lacteos', 'Lácteos', '#0284C7', 'milk', 3],
      ['rub-fiambreria', 'Fiambrería', '#DC2626', 'beef', 4],
      ['rub-panaderia', 'Panadería', '#D97706', 'croissant', 5],
      ['rub-limpieza', 'Limpieza', '#16A34A', 'sparkles', 6],
      ['rub-verduleria', 'Verdulería', '#65A30D', 'apple', 7],
    ];
    for (const [fixedId, nombre, color, icono, orden] of rubrosBase) {
      const id = useFixedIds || empresaId === SQLITE_DEFAULT_EMPRESA_ID ? fixedId : uuidv7();
      insertRubro.run(id, empresaId, nombre, color, icono, orden);
    }
  }

  const countMedios = sqlite
    .prepare('SELECT COUNT(*) as total FROM medios_pago WHERE empresa_id = ?')
    .get(empresaId).total;

  if (countMedios === 0) {
    const insertMedio = sqlite.prepare(`
      INSERT INTO medios_pago (id, empresa_id, codigo, nombre, requiere_vuelto, requiere_cliente, es_efectivo_fisico, orden, activo)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
    `);
    const mediosBase = [
      ['mp-efectivo', 'EFECTIVO', 'Efectivo', 1, 0, 1, 1],
      ['mp-debito', 'DEBITO', 'Tarjeta de Débito', 0, 0, 0, 2],
      ['mp-credito', 'CREDITO', 'Tarjeta de Crédito', 0, 0, 0, 3],
      ['mp-qr', 'QR_TRANSFERENCIA', 'QR', 0, 0, 0, 4],
      ['mp-fiado', 'CUENTA_CORRIENTE', 'Cuenta Corriente (Fiado)', 0, 1, 0, 5],
    ];
    for (const [fixedId, codigo, nombre, reqVuelto, reqCli, esEf, orden] of mediosBase) {
      const id = useFixedIds || empresaId === SQLITE_DEFAULT_EMPRESA_ID ? fixedId : uuidv7();
      insertMedio.run(id, empresaId, codigo, nombre, reqVuelto, reqCli, esEf, orden);
    }
  }
}

function seedInitialSoporteSyncSqlite(sqlite) {
  const anySoporte = sqlite.prepare("SELECT id FROM usuarios WHERE rol = 'SOPORTE' LIMIT 1").get();
  if (anySoporte) return;

  const soporteEmail = (process.env.INITIAL_SOPORTE_EMAIL || 'soporte@cajayarqueo.com')
    .trim()
    .toLowerCase();
  const soportePassword = process.env.INITIAL_SOPORTE_PASSWORD || '9999';
  const hashed = hashPin(soportePassword);

  sqlite
    .prepare(
      `INSERT INTO usuarios (id, proyecto, empresa_id, nombre, username, email, pin_hash, password_hash, rol, activo)
       VALUES ('usr-soporte-01', 'global', NULL, 'Soporte', 'soporte', ?, ?, ?, 'SOPORTE', 1)
       ON CONFLICT DO NOTHING`
    )
    .run(soporteEmail, hashed, hashed);
}

function seedDefaultsSyncSqlite(sqlite) {
  const empExistente = sqlite
    .prepare('SELECT id FROM empresas WHERE id = ?')
    .get(SQLITE_DEFAULT_EMPRESA_ID);

  if (!empExistente) {
    sqlite
      .prepare(
        `INSERT INTO empresas (id, proyecto, nombre, slug, identificador_fiscal, telefono, email, direccion, activo)
         VALUES (?, 'caja_arqueo', 'Almacén Central', 'almacen-central', '30-71122334-9', '11-4000-5000', 'admin@almacencentral.com', 'Av. Principal 123', 1)`
      )
      .run(SQLITE_DEFAULT_EMPRESA_ID);
  }

  const countUsers = sqlite
    .prepare('SELECT COUNT(*) as total FROM usuarios WHERE empresa_id = ?')
    .get(SQLITE_DEFAULT_EMPRESA_ID).total;

  if (countUsers === 0) {
    const insertUser = sqlite.prepare(`
      INSERT INTO usuarios (id, proyecto, empresa_id, nombre, username, email, pin_hash, password_hash, rol, activo)
      VALUES (?, 'caja_arqueo', ?, ?, ?, ?, ?, ?, ?, 1)
    `);
    insertUser.run('usr-dueno-01', SQLITE_DEFAULT_EMPRESA_ID, 'Roberto (Dueño)', 'dueno', 'roberto@almacencentral.com', hashPin('9999'), hashPin('9999'), 'DUENO');
    insertUser.run('usr-super-01', SQLITE_DEFAULT_EMPRESA_ID, 'Carla (Supervisora)', 'supervisor', 'carla@almacencentral.com', hashPin('5555'), hashPin('5555'), 'SUPERVISOR');
    insertUser.run('usr-caj-01', SQLITE_DEFAULT_EMPRESA_ID, 'Lucas (Cajero Mañana)', 'lucas', 'lucas@almacencentral.com', hashPin('1111'), hashPin('1111'), 'CAJERO');
    insertUser.run('usr-caj-02', SQLITE_DEFAULT_EMPRESA_ID, 'Martina (Cajera Tarde)', 'martina', 'martina@almacencentral.com', hashPin('2222'), hashPin('2222'), 'CAJERO');
    insertUser.run('usr-caj-03', SQLITE_DEFAULT_EMPRESA_ID, 'Diego (Cajero Refuerzo)', 'diego', 'diego@almacencentral.com', hashPin('3333'), hashPin('3333'), 'CAJERO');
  }

  seedCompanyCatalogsSyncSqlite(sqlite, SQLITE_DEFAULT_EMPRESA_ID, true);

  const countClientes = sqlite
    .prepare('SELECT COUNT(*) as total FROM clientes_fiado WHERE empresa_id = ?')
    .get(SQLITE_DEFAULT_EMPRESA_ID).total;

  if (countClientes === 0) {
    const insertCliente = sqlite.prepare(`
      INSERT INTO clientes_fiado (id, empresa_id, nombre, documento_telefono, limite_credito, saldo_deudor, activo)
      VALUES (?, ?, ?, ?, ?, ?, 1)
    `);
    insertCliente.run('cli-01', SQLITE_DEFAULT_EMPRESA_ID, 'Familia Gómez', '11-4455-6677', 50000, 12000);
    insertCliente.run('cli-02', SQLITE_DEFAULT_EMPRESA_ID, 'Kiosco El Paso', '11-2233-4455', 80000, 0);
    insertCliente.run('cli-03', SQLITE_DEFAULT_EMPRESA_ID, 'Marta Vecina', '11-9988-7766', 25000, 5000);
  }
}

/**
 * Siembra asíncrona de catálogos iniciales (Rubros y 5 Medios de Pago) compatible con PostgreSQL (UUIDv7 puro) y SQLite.
 */
async function seedCompanyCatalogs(db, empresaId, useFixedIds = false) {
  const rowRubros = await db.get('SELECT COUNT(*) as total FROM rubros WHERE empresa_id = ?', [
    empresaId,
  ]);

  if (Number(rowRubros?.total || 0) === 0) {
    const rubrosBase = [
      ['01900000-0000-7000-8000-000000000101', 'rub-almacen', 'Almacén', '#2563EB', 'package', 1],
      ['01900000-0000-7000-8000-000000000102', 'rub-bebidas', 'Bebidas', '#0891B2', 'cup-soda', 2],
      ['01900000-0000-7000-8000-000000000103', 'rub-lacteos', 'Lácteos', '#0284C7', 'milk', 3],
      ['01900000-0000-7000-8000-000000000104', 'rub-fiambreria', 'Fiambrería', '#DC2626', 'beef', 4],
      ['01900000-0000-7000-8000-000000000105', 'rub-panaderia', 'Panadería', '#D97706', 'croissant', 5],
      ['01900000-0000-7000-8000-000000000106', 'rub-limpieza', 'Limpieza', '#16A34A', 'sparkles', 6],
      ['01900000-0000-7000-8000-000000000107', 'rub-verduleria', 'Verdulería', '#65A30D', 'apple', 7],
    ];
    for (const [pgFixedId, sqliteFixedId, nombre, color, icono, orden] of rubrosBase) {
      const id = useFixedIds
        ? db.isPostgres
          ? pgFixedId
          : sqliteFixedId
        : uuidv7();
      await db.run(
        `INSERT INTO rubros (id, empresa_id, nombre, color_hex, icono, orden, activo)
         VALUES (?, ?, ?, ?, ?, ?, TRUE)
         ON CONFLICT (empresa_id, nombre) DO NOTHING`,
        [id, empresaId, nombre, color, icono, orden]
      );
    }
  }

  const rowMedios = await db.get('SELECT COUNT(*) as total FROM medios_pago WHERE empresa_id = ?', [
    empresaId,
  ]);

  if (Number(rowMedios?.total || 0) === 0) {
    const mediosBase = [
      ['01900000-0000-7000-8000-000000000201', 'mp-efectivo', 'EFECTIVO', 'Efectivo', true, false, true, 1],
      ['01900000-0000-7000-8000-000000000202', 'mp-debito', 'DEBITO', 'Tarjeta de Débito', false, false, false, 2],
      ['01900000-0000-7000-8000-000000000203', 'mp-credito', 'CREDITO', 'Tarjeta de Crédito', false, false, false, 3],
      ['01900000-0000-7000-8000-000000000204', 'mp-qr', 'QR_TRANSFERENCIA', 'QR', false, false, false, 4],
      ['01900000-0000-7000-8000-000000000205', 'mp-fiado', 'CUENTA_CORRIENTE', 'Cuenta Corriente (Fiado)', false, true, false, 5],
    ];
    for (const [pgFixedId, sqliteFixedId, codigo, nombre, reqVuelto, reqCli, esEf, orden] of mediosBase) {
      const id = useFixedIds
        ? db.isPostgres
          ? pgFixedId
          : sqliteFixedId
        : uuidv7();
      await db.run(
        `INSERT INTO medios_pago (id, empresa_id, codigo, nombre, requiere_vuelto, requiere_cliente, es_efectivo_fisico, orden, activo)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, TRUE)
         ON CONFLICT (empresa_id, codigo) DO NOTHING`,
        [id, empresaId, codigo, nombre, reqVuelto, reqCli, esEf, orden]
      );
    }
  }
}

/**
 * Siembra idempotente del usuario global SOPORTE (en PostgreSQL usa UUID RFC 9562 y proyecto = 'global').
 */
async function seedInitialSoporte(db) {
  const soporteEmail = (process.env.INITIAL_SOPORTE_EMAIL || 'soporte@cajayarqueo.com')
    .trim()
    .toLowerCase();
  const soportePassword = process.env.INITIAL_SOPORTE_PASSWORD || '9999';
  const hashed = hashPin(soportePassword);

  const existing = await db.get(
    `SELECT id FROM usuarios
     WHERE rol = 'SOPORTE' AND proyecto IN ('caja_arqueo', 'global')
     LIMIT 1`
  );
  if (existing) return existing.id;

  const soporteId = db.isPostgres
    ? '01900000-0000-7000-8000-000000000010'
    : 'usr-soporte-01';

  await db.run(
    `INSERT INTO usuarios (id, proyecto, empresa_id, nombre, username, email, password_hash, rol, activo)
     VALUES (?, 'global', NULL, 'Soporte', 'soporte', ?, ?, 'SOPORTE', TRUE)
     ON CONFLICT DO NOTHING`,
    [soporteId, soporteEmail, hashed]
  );

  return soporteId;
}

/**
 * Siembra idempotente de la empresa demo inicial ('Almacén Central') en PostgreSQL sin borrar ni alterar datos existentes.
 */
async function seedDefaults(db) {
  const defaultEmpId = getDefaultEmpresaId(db);

  const empExistente = await db.get(
    `SELECT id FROM empresas WHERE id = ? OR (proyecto = 'caja_arqueo' AND slug = 'almacen-central') LIMIT 1`,
    [defaultEmpId]
  );

  const targetEmpresaId = empExistente ? empExistente.id : defaultEmpId;

  if (!empExistente) {
    await db.run(
      `INSERT INTO empresas (id, proyecto, nombre, slug, identificador_fiscal, telefono, email, direccion, activo)
       VALUES (?, 'caja_arqueo', 'Almacén Central', 'almacen-central', '30-71122334-9', '11-4000-5000', 'admin@almacencentral.com', 'Av. Principal 123', TRUE)
       ON CONFLICT DO NOTHING`,
      [targetEmpresaId]
    );
  }

  const rowUsers = await db.get(
    'SELECT COUNT(*) as total FROM usuarios WHERE empresa_id = ?',
    [targetEmpresaId]
  );

  if (Number(rowUsers?.total || 0) === 0) {
    const demoUsers = [
      ['01900000-0000-7000-8000-000000000011', 'usr-dueno-01', 'Roberto (Dueño)', 'dueno', 'roberto@almacencentral.com', '9999', 'DUENO'],
      ['01900000-0000-7000-8000-000000000012', 'usr-super-01', 'Carla (Supervisora)', 'supervisor', 'carla@almacencentral.com', '5555', 'SUPERVISOR'],
      ['01900000-0000-7000-8000-000000000013', 'usr-caj-01', 'Lucas (Cajero Mañana)', 'lucas', 'lucas@almacencentral.com', '1111', 'CAJERO'],
      ['01900000-0000-7000-8000-000000000014', 'usr-caj-02', 'Martina (Cajera Tarde)', 'martina', 'martina@almacencentral.com', '2222', 'CAJERO'],
      ['01900000-0000-7000-8000-000000000015', 'usr-caj-03', 'Diego (Cajero Refuerzo)', 'diego', 'diego@almacencentral.com', '3333', 'CAJERO'],
    ];

    for (const [pgId, sqliteId, nombre, username, email, pin, rol] of demoUsers) {
      const uid = db.isPostgres ? pgId : sqliteId;
      await db.run(
        `INSERT INTO usuarios (id, proyecto, empresa_id, nombre, username, email, password_hash, rol, activo)
         VALUES (?, 'caja_arqueo', ?, ?, ?, ?, ?, ?, TRUE)
         ON CONFLICT DO NOTHING`,
        [uid, targetEmpresaId, nombre, username, email, hashPin(pin), rol]
      );
    }
  }

  await seedCompanyCatalogs(db, targetEmpresaId, true);

  const rowClientes = await db.get(
    'SELECT COUNT(*) as total FROM clientes_fiado WHERE empresa_id = ?',
    [targetEmpresaId]
  );

  if (Number(rowClientes?.total || 0) === 0) {
    const demoClientes = [
      ['01900000-0000-7000-8000-000000000301', 'cli-01', 'Familia Gómez', '11-4455-6677', 50000, 12000],
      ['01900000-0000-7000-8000-000000000302', 'cli-02', 'Kiosco El Paso', '11-2233-4455', 80000, 0],
      ['01900000-0000-7000-8000-000000000303', 'cli-03', 'Marta Vecina', '11-9988-7766', 25000, 5000],
    ];
    for (const [pgId, sqliteId, nombre, tel, limite, saldo] of demoClientes) {
      const cid = db.isPostgres ? pgId : sqliteId;
      await db.run(
        `INSERT INTO clientes_fiado (id, empresa_id, nombre, documento_telefono, limite_credito, saldo_deudor, activo)
         VALUES (?, ?, ?, ?, ?, ?, TRUE)
         ON CONFLICT DO NOTHING`,
        [cid, targetEmpresaId, nombre, tel, limite, saldo]
      );
    }
  }
}

function createDatabase(target) {
  if (target && typeof target === 'object' && target.customPool) {
    return createPostgresAdapter(target.connectionString || 'postgresql://localhost/mock', target.customPool);
  }

  if (typeof target === 'string') {
    const cleanTarget = sanitizeDatabaseUrl(target);
    if (cleanTarget.startsWith('postgres://') || cleanTarget.startsWith('postgresql://')) {
      return createPostgresAdapter(cleanTarget);
    }
    return createSqliteAdapter(target);
  }

  const envDatabaseUrl = sanitizeDatabaseUrl(process.env.DATABASE_URL);
  if (envDatabaseUrl.startsWith('postgres://') || envDatabaseUrl.startsWith('postgresql://')) {
    return createPostgresAdapter(envDatabaseUrl);
  }

  // Fail-Fast obligatorio en producción/Render: prohibido caer en silencio a SQLite efímero
  if (process.env.RENDER === 'true' || process.env.NODE_ENV === 'production') {
    throw new Error(
      'FATAL: DATABASE_URL PostgreSQL obligatoria en Render/producción. Abortando para evitar fallback a SQLite efímero.'
    );
  }

  return createSqliteAdapter(process.env.DB_PATH || DEFAULT_DB_PATH);
}

function ensureSqliteMigrations(sqlite) {
  const hasColumn = (table, col) =>
    sqlite
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .some((r) => r.name === col);

  if (!hasColumn('turnos_caja', 'idempotency_key')) {
    sqlite.exec('ALTER TABLE turnos_caja ADD COLUMN idempotency_key TEXT;');
  }
  if (!hasColumn('movimientos_caja', 'contraparte_tipo')) {
    sqlite.exec('ALTER TABLE movimientos_caja ADD COLUMN contraparte_tipo TEXT;');
  }
  if (!hasColumn('movimientos_caja', 'contraparte_id')) {
    sqlite.exec('ALTER TABLE movimientos_caja ADD COLUMN contraparte_id TEXT;');
  }
  if (!hasColumn('movimientos_caja', 'contraparte_nombre')) {
    sqlite.exec('ALTER TABLE movimientos_caja ADD COLUMN contraparte_nombre TEXT;');
  }
  if (!hasColumn('movimientos_caja', 'idempotency_key')) {
    sqlite.exec('ALTER TABLE movimientos_caja ADD COLUMN idempotency_key TEXT;');
  }

  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS proveedores (
      id TEXT PRIMARY KEY,
      empresa_id TEXT NOT NULL DEFAULT 'emp-default-01' REFERENCES empresas(id),
      nombre TEXT NOT NULL,
      telefono TEXT,
      activo INTEGER NOT NULL DEFAULT 1 CHECK (activo IN (0, 1)),
      creado_en TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      UNIQUE(empresa_id, nombre)
    );
    CREATE INDEX IF NOT EXISTS idx_proveedores_empresa ON proveedores(empresa_id, activo);
    CREATE INDEX IF NOT EXISTS idx_movimientos_empresa_fecha ON movimientos_caja(empresa_id, creado_en DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_turnos_unico_abierto ON turnos_caja(empresa_id, puesto_caja) WHERE estado = 'ABIERTO';
    CREATE UNIQUE INDEX IF NOT EXISTS idx_turnos_idempotency ON turnos_caja(empresa_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_movimientos_idempotency ON movimientos_caja(empresa_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
    UPDATE medios_pago SET nombre = 'QR' WHERE codigo = 'QR_TRANSFERENCIA' AND nombre <> 'QR';
  `);
}

async function ensureMigrationsPg(db) {
  // C1: Renombrar etiqueta visible Transferencia / QR -> QR manteniendo codigo QR_TRANSFERENCIA
  try {
    await db.run(
      `UPDATE medios_pago SET nombre = 'QR' WHERE codigo = 'QR_TRANSFERENCIA' AND nombre <> 'QR'`
    );
  } catch (err) {
    console.warn('MIGRATION_QR_LABEL_WARN:', err.message);
  }

  // E1 + C2: DDL idempotente (si el rol de app tiene permisos; de lo contrario ejecutar DB/supabase_c1_c2_e1.sql)
  const ddlStatements = [
    `CREATE TABLE IF NOT EXISTS caja_arqueo.proveedores (
      id UUID PRIMARY KEY,
      empresa_id UUID NOT NULL REFERENCES core.empresas(id) ON DELETE CASCADE,
      nombre TEXT NOT NULL,
      telefono TEXT,
      activo BOOLEAN NOT NULL DEFAULT TRUE,
      creado_en TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (empresa_id, nombre)
    )`,
    `ALTER TABLE caja_arqueo.turnos_caja ADD COLUMN IF NOT EXISTS idempotency_key TEXT`,
    `ALTER TABLE caja_arqueo.movimientos_caja ADD COLUMN IF NOT EXISTS contraparte_tipo TEXT`,
    `ALTER TABLE caja_arqueo.movimientos_caja ADD COLUMN IF NOT EXISTS contraparte_id UUID`,
    `ALTER TABLE caja_arqueo.movimientos_caja ADD COLUMN IF NOT EXISTS contraparte_nombre TEXT`,
    `ALTER TABLE caja_arqueo.movimientos_caja ADD COLUMN IF NOT EXISTS idempotency_key TEXT`,
    `CREATE INDEX IF NOT EXISTS idx_proveedores_empresa ON caja_arqueo.proveedores(empresa_id, activo)`,
    `CREATE INDEX IF NOT EXISTS idx_movimientos_empresa_fecha ON caja_arqueo.movimientos_caja(empresa_id, creado_en DESC)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_turnos_unico_abierto ON caja_arqueo.turnos_caja(empresa_id, puesto_caja) WHERE estado = 'ABIERTO'`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_turnos_idempotency ON caja_arqueo.turnos_caja(empresa_id, idempotency_key) WHERE idempotency_key IS NOT NULL`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_movimientos_idempotency ON caja_arqueo.movimientos_caja(empresa_id, idempotency_key) WHERE idempotency_key IS NOT NULL`,
  ];

  for (const sql of ddlStatements) {
    try {
      await db.run(sql);
    } catch {
      // Si app_caja_arqueo no tiene privilegios DDL, aplicar DB/supabase_c1_c2_e1.sql desde SQL Editor de Supabase
      break;
    }
  }
}

function getDb() {
  if (!dbInstance) {
    dbInstance = createDatabase();
  }
  return dbInstance;
}

function setDb(customDb) {
  dbInstance = customDb;
}

module.exports = {
  DEFAULT_EMPRESA_ID,
  SQLITE_DEFAULT_EMPRESA_ID,
  PG_DEFAULT_EMPRESA_ID,
  isValidUuid,
  getDefaultEmpresaId,
  getSafeDbHost,
  sanitizeDatabaseUrl,
  runWithDbContext,
  convertPlaceholdersToPg,
  cleanPgConnectionString,
  createDatabase,
  createPostgresAdapter,
  createSqliteAdapter,
  getDb,
  setDb,
  seedDefaults,
  seedCompanyCatalogs,
  seedInitialSoporte,
};
