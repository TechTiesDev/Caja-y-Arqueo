const os = require('node:os');
const path = require('node:path');

// En Vercel sin DATABASE_URL, el sistema de archivos es de solo lectura salvo /tmp
if (!process.env.DATABASE_URL && !process.env.DB_PATH) {
  process.env.DB_PATH = path.join(os.tmpdir(), 'caja_arqueo.sqlite');
}

const { getDb } = require('../backend/src/db/database');
const { handleRequest } = require('../backend/src/server');

module.exports = async (req, res) => {
  const db = getDb();
  if (typeof db.ensureReady === 'function') {
    await db.ensureReady();
  }
  return handleRequest(req, res);
};
