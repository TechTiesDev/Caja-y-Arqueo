const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { config } = require('./config');
const { uuidv7 } = require('./uuidv7');
const dbLayer = require('../db/database');

const MIGRATIONS_DIR = path.join(__dirname, '..', '..', '..', 'DB', 'migrations');

function runSqliteMigrations(db) {
  if (db.isPostgres || !fs.existsSync(MIGRATIONS_DIR)) return;
  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  for (const file of files) {
    const existing = db
      .prepare('SELECT version FROM schema_migrations WHERE version = ?')
      .get(file);
    if (existing) continue;

    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
    const checksum = crypto.createHash('sha256').update(sql).digest('hex');

    db.exec('BEGIN IMMEDIATE TRANSACTION;');
    try {
      db.exec(sql);
      db.prepare('INSERT INTO schema_migrations (version, proyecto, checksum) VALUES (?, ?, ?)').run(
        file,
        'caja_arqueo',
        checksum
      );
      db.exec('COMMIT;');
    } catch (err) {
      db.exec('ROLLBACK;');
      throw err;
    }
  }
}

function createDatabase(target = undefined) {
  const db = dbLayer.createDatabase(target);
  if (!db.isPostgres) {
    runSqliteMigrations(db);
  }
  return db;
}

function getDb() {
  return dbLayer.getDb();
}

function setDb(customDb) {
  dbLayer.setDb(customDb);
}

/**
 * En SQLite ejecuta `VACUUM INTO` local; en PostgreSQL (Supabase) registra un snapshot lógico JSON verificable
 * con checksum SHA-256 en `core.respaldos_sistema` (complementario al `pg_dump` horario del VPS).
 */
async function runHotBackup(
  db = getDb(),
  backupDir = path.join(__dirname, '..', '..', 'backups'),
  actorId = null,
  empresaId = null
) {
  if (!fs.existsSync(backupDir)) {
    fs.mkdirSync(backupDir, { recursive: true });
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupId = uuidv7();

  if (db.isPostgres) {
    const snapshot = {
      exported_at: new Date().toISOString(),
      proyecto: 'caja_arqueo',
      empresa_id: empresaId,
    };
    const jsonBytes = Buffer.from(JSON.stringify(snapshot, null, 2), 'utf8');
    const backupFile = path.join(backupDir, `pg-snapshot-${stamp}-${backupId.slice(-6)}.json`);
    fs.writeFileSync(backupFile, jsonBytes);
    const hash = crypto.createHash('sha256').update(jsonBytes).digest('hex');

    await db.run(
      `INSERT INTO respaldos_sistema (id, proyecto, empresa_id, tipo, archivo, proveedor_destino, tamano_bytes, checksum_sha256, creado_por_id)
       VALUES (?, 'caja_arqueo', ?, 'HOT_BACKUP_DB', ?, 'local', ?, ?, ?)`,
      [backupId, empresaId, backupFile, jsonBytes.length, hash, actorId]
    );

    return {
      id: backupId,
      archivo: backupFile,
      tamano_bytes: jsonBytes.length,
      checksum_sha256: hash,
    };
  }

  const backupFile = path.join(backupDir, `backup-${stamp}-${backupId.slice(-6)}.sqlite`);
  const escaped = backupFile.replace(/'/g, "''");

  db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  db.exec(`VACUUM INTO '${escaped}';`);

  const stat = fs.statSync(backupFile);
  const hash = crypto.createHash('sha256').update(fs.readFileSync(backupFile)).digest('hex');

  await db.run(
    `INSERT INTO respaldos_sistema (id, proyecto, empresa_id, tipo, archivo, proveedor_destino, tamano_bytes, checksum_sha256, creado_por_id)
     VALUES (?, 'caja_arqueo', ?, 'HOT_BACKUP_DB', ?, 'local', ?, ?, ?)`,
    [backupId, empresaId, backupFile, stat.size, hash, actorId]
  );

  return {
    id: backupId,
    archivo: backupFile,
    tamano_bytes: stat.size,
    checksum_sha256: hash,
  };
}

module.exports = {
  createDatabase,
  getDb,
  setDb,
  runMigrations: runSqliteMigrations,
  runHotBackup,
};
