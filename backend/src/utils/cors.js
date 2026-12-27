function getAllowedOrigins() {
  const raw = process.env.CORS_ORIGINS;
  if (!raw || !String(raw).trim()) return null;
  const list = String(raw)
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  return list.length > 0 ? list : null;
}

function buildCorsHeaders(req = null, extraHeaders = {}) {
  const allowed = getAllowedOrigins();
  if (!allowed) {
    return {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Request-Id',
      ...extraHeaders,
    };
  }

  const reqOrigin = req && req.headers && req.headers.origin
    ? String(req.headers.origin).trim().replace(/\/+$/, '')
    : '';
  const allowOrigin = allowed.includes(reqOrigin) ? reqOrigin : allowed[0];

  return {
    'Access-Control-Allow-Origin': allowOrigin,
    Vary: 'Origin',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Request-Id',
    ...extraHeaders,
  };
}

module.exports = {
  getAllowedOrigins,
  buildCorsHeaders,
};
