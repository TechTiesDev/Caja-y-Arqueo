const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { getDb, getDefaultEmpresaId, getSafeDbHost, runWithDbContext } = require('./db/database');
const { verifyPin, issueSessionTokens } = require('./utils/crypto');
const { requirePermission, getCurrentUser, extractUserFromRequest } = require('./middleware/rbac');
const {
  obtenerSnapshotCatalogos,
  crearRubro,
  editarRubro,
  eliminarRubro,
  crearEmpleado,
  crearClienteFiado,
  listarProveedores,
  crearProveedor,
} = require('./services/catalogos.service');
const { listarAuditoria, registrarAuditoria } = require('./services/audit.service');
const {
  abrirTurnoCaja,
  obtenerTurnoActivo,
  obtenerTurnosEnArqueo,
  iniciarCierreTurno,
  registrarMovimientoCaja,
  listarMovimientosCaja,
  obtenerResumenAcotadoSupervisor,
  cerrarTurnoArqueoCiego,
  listarHistorialArqueos,
} = require('./services/turnos.service');
const {
  registrarVenta,
  sincronizarVentasOffline,
  anularVenta,
  listarVentasRecientes,
  obtenerVentaPorId,
} = require('./services/ventas.service');
const { obtenerDashboardEnVivo, exportarReporte } = require('./services/analitica.service');
const {
  registerEmpresa,
  listarUsuariosEmpresa,
  crearUsuarioEmpresa,
  editarUsuarioEmpresa,
  listarUsuariosSoporte,
  crearUsuarioSoporte,
  editarUsuarioSoporte,
  eliminarUsuarioSoporte,
  listarEmpresasParaSoporte,
  ingresarEmpresaSoporte,
  salirEmpresaSoporte,
  cambiarPasswordPropia,
} = require('./services/multitenant.service');
const { subscribeClient } = require('./services/sse.service');
const { createModularApp } = require('./app');

const FRONTEND_DIR = path.join(__dirname, '..', '..', 'frontend');
const modularApp = createModularApp();

function sendJson(res, statusCode, data) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  });
  res.end(JSON.stringify(data));
}

function readJsonBody(req) {
  if (req.__jsonBodyPromise) return req.__jsonBodyPromise;
  if (req.body && typeof req.body === 'object') {
    req.__jsonBodyPromise = Promise.resolve(req.body);
    return req.__jsonBodyPromise;
  }
  req.__jsonBodyPromise = new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1e6) {
        reject(new Error('Payload demasiado grande'));
      }
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('JSON inválido'));
      }
    });
    req.on('error', reject);
  });
  return req.__jsonBodyPromise;
}

function buildActorRlsContext(actor) {
  if (!actor) return { proyecto: 'caja_arqueo', bypassRls: true };
  return {
    proyecto: 'caja_arqueo',
    userId: actor.id,
    userRole: actor.rol,
    empresaId: actor.empresa_id || null,
  };
}

async function handleRequest(req, res) {
  if (req.method === 'OPTIONS') {
    return sendJson(res, 200, { ok: true });
  }

  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(String(req.method || '').toUpperCase())) {
    readJsonBody(req).catch(() => {});
  }

  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const rawPathname = url.pathname;
  if (rawPathname.startsWith('/api/v1/')) {
    return modularApp.handleRequest(req, res);
  }
  const pathname = rawPathname.startsWith('/auth/') ? `/api${rawPathname}` : rawPathname;
  const db = getDb();

  try {
    // 1. Healthcheck
    if (req.method === 'GET' && pathname === '/api/health') {
      if (typeof db.ensureReady === 'function') {
        await db.ensureReady();
      }
      return sendJson(res, 200, {
        status: 'ok',
        db_engine: db.isPostgres ? 'postgresql' : 'sqlite',
        db_host: getSafeDbHost(db),
        engine: db.dialect || (db.isPostgres ? 'postgres' : 'sqlite'),
        multitenant: true,
        modoSinStock: true,
        timestamp: new Date().toISOString(),
      });
    }

    // Si es una petición a archivos estáticos del frontend, servir sin tocar la BD
    if (req.method === 'GET' && !pathname.startsWith('/api/') && pathname !== '/descargar-apk') {
      const cleanPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const filePath = path.join(FRONTEND_DIR, cleanPath);
      if (
        filePath.startsWith(FRONTEND_DIR) &&
        fs.existsSync(filePath) &&
        fs.statSync(filePath).isFile()
      ) {
        const ext = path.extname(filePath).toLowerCase();
        const mimeTypes = {
          '.html': 'text/html; charset=utf-8',
          '.js': 'application/javascript; charset=utf-8',
          '.css': 'text/css; charset=utf-8',
          '.json': 'application/json; charset=utf-8',
          '.png': 'image/png',
          '.svg': 'image/svg+xml',
          '.ico': 'image/x-icon',
          '.webp': 'image/webp',
        };
        res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'text/plain; charset=utf-8' });
        return res.end(fs.readFileSync(filePath));
      }
    }

    if (typeof db.ensureReady === 'function') {
      await db.ensureReady();
    }

    // 2. Autenticación por username/email + PIN/password
    if (req.method === 'POST' && pathname === '/api/auth/login') {
      const body = await readJsonBody(req);
      const cred = String(body.username || body.email || '').trim().toLowerCase();
      const pass = String(body.pin || body.password || '');

      if (!cred || !pass) {
        return sendJson(res, 400, { error: 'Debe proporcionar usuario/email y PIN/contraseña.' });
      }

      const user = await db.get(
        `SELECT * FROM usuarios
         WHERE proyecto IN ('caja_arqueo', 'global')
           AND (LOWER(username) = ? OR LOWER(email) = ?)
           AND activo = TRUE`,
        [cred, cred]
      );

      if (!user || !verifyPin(pass, user.password_hash || user.pin_hash)) {
        return sendJson(res, 401, { error: 'Credenciales o PIN incorrectos.' });
      }

      let empresaNombre = null;
      if (user.rol === 'SOPORTE') {
        await db.run('UPDATE usuarios SET empresa_id = NULL WHERE id = ?', [user.id]);
        user.empresa_id = null;
      } else if (user.empresa_id) {
        const emp = await db.get('SELECT * FROM empresas WHERE id = ?', [user.empresa_id]);
        if (!emp || !emp.activo) {
          return sendJson(res, 403, { error: 'La empresa asociada se encuentra inactiva.' });
        }
        empresaNombre = emp.nombre;
      }

      const tokens = issueSessionTokens(user, empresaNombre);

      return sendJson(res, 200, {
        ...tokens,
        usuario: {
          id: user.id,
          empresa_id: user.empresa_id,
          empresa_nombre: empresaNombre,
          nombre: user.nombre,
          username: user.username,
          email: user.email,
          rol: user.rol,
        },
      });
    }

    // 3. Registro autónomo de nueva Empresa y su primer Dueño (4.1)
    if (req.method === 'POST' && pathname === '/api/auth/register-empresa') {
      const body = await readJsonBody(req);
      const result = await registerEmpresa(db, body);
      return sendJson(res, 201, result);
    }

    // 4. Sesión actual (/api/auth/me)
    if (req.method === 'GET' && pathname === '/api/auth/me') {
      const user = await getCurrentUser(req, { db, allowWithoutCompany: true });
      return sendJson(res, 200, {
        usuario: {
          id: user.id,
          empresa_id: user.empresa_id,
          empresa_nombre: user.empresa_nombre || null,
          nombre: user.nombre,
          username: user.username,
          email: user.email,
          rol: user.rol,
        },
      });
    }

    // 5. Cambio de propia contraseña/PIN
    if (req.method === 'POST' && pathname === '/api/auth/change-password') {
      const actor = await getCurrentUser(req, { db, allowWithoutCompany: true });
      const body = await readJsonBody(req);
      const resPass = await runWithDbContext(buildActorRlsContext(actor), () =>
        cambiarPasswordPropia(db, body, actor)
      );
      return sendJson(res, 200, resPass);
    }

    // =========================================================================
    // ENDPOINTS DE CONSOLA SOPORTE E INMERSIÓN CONTEXTUAL (4.3 y 4.4)
    // =========================================================================
    if (req.method === 'GET' && pathname === '/api/auth/empresas') {
      const actor = await getCurrentUser(req, { db, allowWithoutCompany: true });
      const search = url.searchParams.get('q') || '';
      const empresas = await runWithDbContext(buildActorRlsContext(actor), () =>
        listarEmpresasParaSoporte(db, actor, search)
      );
      return sendJson(res, 200, { empresas });
    }

    const matchIngresarEmpresa = pathname.match(/^\/api\/auth\/empresas\/([^/]+)\/ingresar$/);
    if (req.method === 'POST' && matchIngresarEmpresa) {
      const actor = await getCurrentUser(req, { db, allowWithoutCompany: true });
      const empresaId = decodeURIComponent(matchIngresarEmpresa[1]);
      const ip = req.socket?.remoteAddress || '127.0.0.1';
      const result = await runWithDbContext(buildActorRlsContext(actor), () =>
        ingresarEmpresaSoporte(db, empresaId, actor, ip)
      );
      return sendJson(res, 200, result);
    }

    if (req.method === 'POST' && pathname === '/api/auth/empresas/salir') {
      const actor = await getCurrentUser(req, { db, allowWithoutCompany: true });
      const ip = req.socket?.remoteAddress || '127.0.0.1';
      const result = await runWithDbContext(buildActorRlsContext(actor), () =>
        salirEmpresaSoporte(db, actor, ip)
      );
      return sendJson(res, 200, result);
    }

    if (req.method === 'GET' && pathname === '/api/auth/soporte/usuarios') {
      const actor = await getCurrentUser(req, { db, allowWithoutCompany: true });
      const usuarios = await runWithDbContext(buildActorRlsContext(actor), () =>
        listarUsuariosSoporte(db, actor)
      );
      return sendJson(res, 200, { usuarios });
    }

    if (req.method === 'POST' && pathname === '/api/auth/soporte/usuarios') {
      const actor = await getCurrentUser(req, { db, allowWithoutCompany: true });
      const body = await readJsonBody(req);
      const creado = await runWithDbContext(buildActorRlsContext(actor), () =>
        crearUsuarioSoporte(db, body, actor)
      );
      return sendJson(res, 201, creado);
    }

    const matchSoporteUserId = pathname.match(/^\/api\/auth\/soporte\/usuarios\/([^/]+)$/);
    if (matchSoporteUserId) {
      const actor = await getCurrentUser(req, { db, allowWithoutCompany: true });
      const targetId = decodeURIComponent(matchSoporteUserId[1]);
      if (req.method === 'PATCH') {
        const body = await readJsonBody(req);
        const editado = await runWithDbContext(buildActorRlsContext(actor), () =>
          editarUsuarioSoporte(db, targetId, body, actor)
        );
        return sendJson(res, 200, editado);
      }
      if (req.method === 'DELETE') {
        const eliminado = await runWithDbContext(buildActorRlsContext(actor), () =>
          eliminarUsuarioSoporte(db, targetId, actor)
        );
        return sendJson(res, 200, eliminado);
      }
    }

    // =========================================================================
    // GESTIÓN DE USUARIOS INTERNOS DE LA EMPRESA ACTIVA (4.2)
    // =========================================================================
    if (req.method === 'GET' && pathname === '/api/auth/usuarios') {
      const actor = await requirePermission(req, 'ADMINISTRAR_CATALOGOS', { db });
      const usuarios = await runWithDbContext(buildActorRlsContext(actor), () =>
        listarUsuariosEmpresa(db, actor)
      );
      return sendJson(res, 200, { usuarios });
    }

    if (req.method === 'POST' && pathname === '/api/auth/usuarios') {
      const actor = await requirePermission(req, 'ADMINISTRAR_CATALOGOS', { db });
      const body = await readJsonBody(req);
      const creado = await runWithDbContext(buildActorRlsContext(actor), () =>
        crearUsuarioEmpresa(db, body, actor)
      );
      return sendJson(res, 201, creado);
    }

    const matchUsuarioInterno = pathname.match(/^\/api\/auth\/usuarios\/([^/]+)$/);
    if (req.method === 'PATCH' && matchUsuarioInterno) {
      const actor = await requirePermission(req, 'ADMINISTRAR_CATALOGOS', { db });
      const targetId = decodeURIComponent(matchUsuarioInterno[1]);
      const body = await readJsonBody(req);
      const editado = await runWithDbContext(buildActorRlsContext(actor), () =>
        editarUsuarioEmpresa(db, targetId, body, actor)
      );
      return sendJson(res, 200, editado);
    }

    // =========================================================================
    // CATÁLOGOS ADMINISTRABLES POR EMPRESA
    // =========================================================================
    if (req.method === 'GET' && pathname === '/api/catalogos/snapshot') {
      const payload = extractUserFromRequest(req);
      let empresaId = getDefaultEmpresaId(db);
      let actor = null;
      if (payload) {
        actor = await getCurrentUser(req, { db });
        empresaId = actor.empresa_id;
      }
      const snapshot = await runWithDbContext(
        actor ? buildActorRlsContext(actor) : { proyecto: 'caja_arqueo', bypassRls: true },
        () => obtenerSnapshotCatalogos(db, empresaId)
      );
      return sendJson(res, 200, snapshot);
    }

    if (req.method === 'POST' && pathname === '/api/catalogos/rubros') {
      const actor = await requirePermission(req, 'ADMINISTRAR_CATALOGOS', { db });
      const body = await readJsonBody(req);
      const nuevoRubro = await runWithDbContext(buildActorRlsContext(actor), () =>
        crearRubro(db, body, actor)
      );
      return sendJson(res, 201, nuevoRubro);
    }

    const matchRubroId = pathname.match(/^\/api\/catalogos\/rubros\/([^/]+)$/);
    if (matchRubroId) {
      const actor = await requirePermission(req, 'ADMINISTRAR_CATALOGOS', { db });
      const rubroId = decodeURIComponent(matchRubroId[1]);
      if (req.method === 'PATCH') {
        const body = await readJsonBody(req);
        const editado = await runWithDbContext(buildActorRlsContext(actor), () =>
          editarRubro(db, rubroId, body, actor)
        );
        return sendJson(res, 200, editado);
      }
      if (req.method === 'DELETE') {
        const eliminado = await runWithDbContext(buildActorRlsContext(actor), () =>
          eliminarRubro(db, rubroId, actor)
        );
        return sendJson(res, 200, eliminado);
      }
    }

    if (req.method === 'POST' && pathname === '/api/catalogos/empleados') {
      const actor = await requirePermission(req, 'ADMINISTRAR_CATALOGOS', { db });
      const body = await readJsonBody(req);
      const nuevoEmpleado = await runWithDbContext(buildActorRlsContext(actor), () =>
        crearEmpleado(db, body, actor)
      );
      return sendJson(res, 201, nuevoEmpleado);
    }

    if (req.method === 'POST' && pathname === '/api/catalogos/clientes-fiado') {
      const actor = await requirePermission(req, 'ADMINISTRAR_CATALOGOS', { db });
      const body = await readJsonBody(req);
      const nuevoCliente = await runWithDbContext(buildActorRlsContext(actor), () =>
        crearClienteFiado(db, body, actor)
      );
      return sendJson(res, 201, nuevoCliente);
    }

    if (req.method === 'GET' && pathname === '/api/catalogos/proveedores') {
      const actor = await getCurrentUser(req, { db });
      const proveedores = await runWithDbContext(buildActorRlsContext(actor), () =>
        listarProveedores(db, actor.empresa_id)
      );
      return sendJson(res, 200, { proveedores });
    }

    if (req.method === 'POST' && pathname === '/api/catalogos/proveedores') {
      const actor = await requirePermission(req, 'REGISTRAR_MOVIMIENTO_CAJA', { db });
      const body = await readJsonBody(req);
      const nuevoProv = await runWithDbContext(buildActorRlsContext(actor), () =>
        crearProveedor(db, body, actor)
      );
      return sendJson(res, 201, nuevoProv);
    }

    // =========================================================================
    // AUDITORÍA DE LA EMPRESA ACTIVA
    // =========================================================================
    if (req.method === 'POST' && pathname === '/api/auditoria/apertura-cajon') {
      const actor = await requirePermission(req, 'ABRIR_CAJON_SIN_VENTA', { db });
      const { terminal = 'POS-01', motivo = 'Cambio / Revisión' } = await readJsonBody(req);
      const log = await runWithDbContext(buildActorRlsContext(actor), () =>
        registrarAuditoria({
          db,
          empresaId: actor.empresa_id,
          usuarioId: actor.id,
          rolUsuario: actor.rol,
          terminal,
          accion: 'APERTURA_CAJON_SIN_VENTA',
          detalle: { motivo },
        })
      );
      return sendJson(res, 201, log);
    }

    if (req.method === 'GET' && pathname === '/api/auditoria') {
      const actor = await requirePermission(req, 'VER_AUDIT_LOGS', { db });
      const accion = url.searchParams.get('accion') || null;
      const limit = Number(url.searchParams.get('limit') || 100);
      const logs = await runWithDbContext(buildActorRlsContext(actor), () =>
        listarAuditoria({ db, empresaId: actor.empresa_id, limit, accion })
      );
      return sendJson(res, 200, { logs });
    }

    // =========================================================================
    // TURNOS, ENTRADAS/SALIDAS Y ARQUEO CIEGO (POR EMPRESA)
    // =========================================================================
    if (req.method === 'GET' && pathname === '/api/turnos/activo') {
      const payload = extractUserFromRequest(req);
      let empresaId = getDefaultEmpresaId(db);
      let actor = null;
      if (payload) {
        actor = await getCurrentUser(req, { db });
        empresaId = actor.empresa_id;
      }
      const puesto = url.searchParams.get('puesto_caja') || 'CAJA-01';
      const dataTurnos = await runWithDbContext(
        actor ? buildActorRlsContext(actor) : { proyecto: 'caja_arqueo', bypassRls: true },
        async () => {
          const turno = await obtenerTurnoActivo(db, puesto, empresaId);
          const turnosEnArqueo = await obtenerTurnosEnArqueo(db, puesto, empresaId);
          return { turno: turno || null, turnos_en_arqueo: turnosEnArqueo };
        }
      );
      return sendJson(res, 200, dataTurnos);
    }

    if (req.method === 'POST' && pathname === '/api/turnos/abrir') {
      const actor = await requirePermission(req, 'ABRIR_CAJA', { db });
      const body = await readJsonBody(req);
      const turno = await runWithDbContext(buildActorRlsContext(actor), () =>
        abrirTurnoCaja(db, body, actor)
      );
      return sendJson(res, 201, turno);
    }

    if (req.method === 'POST' && pathname === '/api/turnos/iniciar-cierre') {
      const actor = await requirePermission(req, 'ARQUEO_CIEGO_CIERRE', { db });
      const body = await readJsonBody(req);
      const turnoEnArqueo = await runWithDbContext(buildActorRlsContext(actor), () =>
        iniciarCierreTurno(db, body, actor)
      );
      return sendJson(res, 200, turnoEnArqueo);
    }

    if (req.method === 'GET' && pathname === '/api/turnos/movimientos') {
      const actor = await requirePermission(req, 'VER_AUDIT_LOGS', { db });
      const turnoId = url.searchParams.get('turno_id') || null;
      const limit = Number(url.searchParams.get('limit') || 50);
      const movimientos = await runWithDbContext(buildActorRlsContext(actor), () =>
        listarMovimientosCaja(db, actor.empresa_id, { limit, turno_id: turnoId })
      );
      return sendJson(res, 200, { movimientos });
    }

    if (req.method === 'POST' && pathname === '/api/turnos/movimientos') {
      const actor = await requirePermission(req, 'REGISTRAR_MOVIMIENTO_CAJA', { db });
      const body = await readJsonBody(req);
      const movimiento = await runWithDbContext(buildActorRlsContext(actor), () =>
        registrarMovimientoCaja(db, body, actor)
      );
      return sendJson(res, 201, movimiento);
    }

    if (req.method === 'GET' && pathname === '/api/turnos/resumen-supervisor') {
      const actor = await requirePermission(req, 'VER_TOTAL_CAJA_TURNO_ACTIVO', { db });
      const turnoId = url.searchParams.get('turno_id');
      if (!turnoId) return sendJson(res, 400, { error: 'Debe indicar turno_id.' });
      const resumen = await runWithDbContext(buildActorRlsContext(actor), () =>
        obtenerResumenAcotadoSupervisor(db, turnoId, actor)
      );
      return sendJson(res, 200, resumen);
    }

    if (req.method === 'GET' && pathname === '/api/turnos/arqueos') {
      const actor = await requirePermission(req, 'VER_AUDIT_LOGS', { db });
      const limit = Number(url.searchParams.get('limit') || 50);
      const historial_arqueos = await runWithDbContext(buildActorRlsContext(actor), () =>
        listarHistorialArqueos(db, actor.empresa_id, { limit })
      );
      return sendJson(res, 200, { historial_arqueos });
    }

    if (req.method === 'POST' && pathname === '/api/turnos/cerrar-arqueo') {
      const actor = await requirePermission(req, 'ARQUEO_CIEGO_CIERRE', { db });
      const body = await readJsonBody(req);
      const resultado = await runWithDbContext(buildActorRlsContext(actor), () =>
        cerrarTurnoArqueoCiego(db, body, actor)
      );
      return sendJson(res, 200, resultado);
    }

    // =========================================================================
    // VENTAS POR RUBRO, PAGOS COMBINADOS Y SINCRONIZACIÓN OFFLINE (POR EMPRESA)
    // =========================================================================
    if (req.method === 'GET' && pathname === '/api/ventas') {
      const actor = await requirePermission(req, 'VER_REPORTES_Y_DASHBOARD_VIVO', { db });
      const turnoId = url.searchParams.get('turno_id') || null;
      const limit = Number(url.searchParams.get('limit') || 25);
      const ventas = await runWithDbContext(buildActorRlsContext(actor), () =>
        listarVentasRecientes(db, {
          empresaId: actor.empresa_id,
          turno_id: turnoId,
          limit,
        })
      );
      return sendJson(res, 200, { ventas });
    }

    const matchVentaId = pathname.match(/^\/api\/ventas\/([^/]+)$/);
    if (
      req.method === 'GET' &&
      matchVentaId &&
      !['offline-sync', 'anular'].includes(matchVentaId[1])
    ) {
      const actor = await requirePermission(req, 'VER_REPORTES_Y_DASHBOARD_VIVO', { db });
      const venta = await runWithDbContext(buildActorRlsContext(actor), () =>
        obtenerVentaPorId(db, decodeURIComponent(matchVentaId[1]), actor)
      );
      return sendJson(res, 200, venta);
    }

    if (req.method === 'POST' && pathname === '/api/ventas') {
      const actor = await requirePermission(req, 'REGISTRAR_VENTA', { db });
      const body = await readJsonBody(req);
      const venta = await runWithDbContext(buildActorRlsContext(actor), () =>
        registrarVenta(db, body, actor)
      );
      return sendJson(res, 201, venta);
    }

    if (req.method === 'POST' && pathname === '/api/ventas/offline-sync') {
      const actor = await requirePermission(req, 'REGISTRAR_VENTA', { db });
      const body = await readJsonBody(req);
      const resultado = await runWithDbContext(buildActorRlsContext(actor), () =>
        sincronizarVentasOffline(db, body, actor)
      );
      return sendJson(res, 200, resultado);
    }

    if (req.method === 'POST' && pathname === '/api/ventas/anular') {
      const actor = await requirePermission(req, 'ANULAR_VENTA_O_RUBRO', { db });
      const body = await readJsonBody(req);
      const ventaAnulada = await runWithDbContext(buildActorRlsContext(actor), () =>
        anularVenta(db, body, actor)
      );
      return sendJson(res, 200, ventaAnulada);
    }

    // =========================================================================
    // TABLERO EN VIVO, FILTROS Y EXPORTACIÓN EXCEL / PDF (POR EMPRESA)
    // =========================================================================
    if (req.method === 'GET' && pathname === '/api/analitica/dashboard') {
      const actor = await requirePermission(req, 'VER_REPORTES_Y_DASHBOARD_VIVO', { db });
      const filtros = {
        empresa_id: actor.empresa_id,
        periodo: url.searchParams.get('periodo') || null,
        fecha: url.searchParams.get('fecha') || null,
        fecha_desde: url.searchParams.get('fecha_desde') || null,
        fecha_hasta: url.searchParams.get('fecha_hasta') || null,
        turno_id: url.searchParams.get('turno_id') || null,
        cajero_id: url.searchParams.get('cajero_id') || null,
        rubro_id: url.searchParams.get('rubro_id') || null,
      };
      const dashboard = await runWithDbContext(buildActorRlsContext(actor), () =>
        obtenerDashboardEnVivo(db, filtros)
      );
      return sendJson(res, 200, dashboard);
    }

    if (req.method === 'GET' && pathname === '/api/analitica/exportar') {
      const actor = await requirePermission(req, 'EXPORTAR_EXCEL_PDF', { db });
      const formato = url.searchParams.get('formato') || 'excel';
      const filtros = {
        empresa_id: actor.empresa_id,
        periodo: url.searchParams.get('periodo') || null,
        fecha: url.searchParams.get('fecha') || null,
        turno_id: url.searchParams.get('turno_id') || null,
        cajero_id: url.searchParams.get('cajero_id') || null,
        rubro_id: url.searchParams.get('rubro_id') || null,
      };
      const archivo = await runWithDbContext(buildActorRlsContext(actor), () =>
        exportarReporte(db, filtros, formato)
      );
      res.writeHead(200, {
        'Content-Type': archivo.contentType,
        'Content-Disposition': `attachment; filename="${archivo.filename}"`,
        'Access-Control-Allow-Origin': '*',
      });
      return res.end(archivo.content);
    }

    if (req.method === 'GET' && pathname === '/api/analitica/stream') {
      return subscribeClient(res);
    }

    // =========================================================================
    // DESCARGA DIRECTA DEL PROTOTIPO APK ANDROID
    // =========================================================================
    if (req.method === 'GET' && pathname === '/descargar-apk') {
      const apkPath = path.join(__dirname, '..', '..', 'CajaYArqueo-prototipo.apk');
      if (fs.existsSync(apkPath)) {
        res.writeHead(200, {
          'Content-Type': 'application/vnd.android.package-archive',
          'Content-Disposition': 'attachment; filename="CajaYArqueo-prototipo.apk"',
        });
        return res.end(fs.readFileSync(apkPath));
      }
    }

    return sendJson(res, 404, { error: `Ruta no encontrada: ${req.method} ${pathname}` });
  } catch (err) {
    const status = err.statusCode || 400;
    return sendJson(res, status, { error: err.message || 'Error interno del servidor' });
  }
}

function createServer() {
  return http.createServer(handleRequest);
}

if (require.main === module) {
  const PORT = process.env.PORT || 4000;
  let db;
  try {
    db = getDb();
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
  Promise.resolve(typeof db.ensureReady === 'function' ? db.ensureReady() : null)
    .then(() => {
      const server = createServer();
      server.listen(PORT, () => {
        console.log(
          `Servidor Caja y Arqueo [db_engine=${db.isPostgres ? 'postgresql' : 'sqlite'} db_host=${getSafeDbHost(db)}] activo en http://localhost:${PORT}`
        );
      });
    })
    .catch((err) => {
      console.error('FATAL: Error al inicializar la base de datos:', err);
      process.exit(1);
    });
}

module.exports = { createServer, handleRequest };
