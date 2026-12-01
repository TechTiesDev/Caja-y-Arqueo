const { getDb, runWithDbContext } = require('./database');
const { abrirTurnoCaja, registrarMovimientoCaja } = require('../services/turnos.service');
const { registrarVenta } = require('../services/ventas.service');

/**
 * Pobla la base de datos (SQLite o PostgreSQL) con un turno abierto y ventas distribuidas por hora y día
 * para visualizar de inmediato el Tablero en Vivo.
 */
async function runDemoSeed() {
  const db = getDb();
  await db.ensureReady();

  await runWithDbContext({ proyecto: 'caja_arqueo', bypassRls: true }, async () => {
    const actorCajero1 = await db.get("SELECT * FROM usuarios WHERE username = 'lucas'");
    const actorCajero2 = await db.get("SELECT * FROM usuarios WHERE username = 'martina'");
    const rubros = await db.all('SELECT * FROM rubros WHERE empresa_id = ? ORDER BY orden ASC', [
      actorCajero1.empresa_id,
    ]);
    const rubroByName = (name) => rubros.find((r) => r.nombre === name)?.id || rubros[0].id;

    let turno = await db.get(
      "SELECT * FROM turnos_caja WHERE empresa_id = ? AND puesto_caja = 'CAJA-01' AND estado = 'ABIERTO'",
      [actorCajero1.empresa_id]
    );
    if (!turno) {
      turno = await abrirTurnoCaja(
        db,
        { puesto_caja: 'CAJA-01', nombre_turno: 'MANANA', fondo_inicial: 20000 },
        actorCajero1
      );
    }

    const rowVentas = await db.get('SELECT COUNT(*) as total FROM ventas WHERE empresa_id = ?', [
      actorCajero1.empresa_id,
    ]);
    if (Number(rowVentas.total) === 0) {
      const hoy = new Date().toISOString().slice(0, 10);
      const ayer = new Date(Date.now() - 86400000).toISOString().slice(0, 10);

      const muestras = [
        {
          cajero: actorCajero1,
          fecha: `${ayer}T10:15:00.000Z`,
          lineas: [{ rubro_id: rubroByName('Almacén'), cantidad: 4, subtotal: 6800 }],
          pagos: [{ codigo_medio: 'EFECTIVO', monto: 6800 }],
        },
        {
          cajero: actorCajero2,
          fecha: `${ayer}T18:30:00.000Z`,
          lineas: [{ rubro_id: rubroByName('Bebidas'), cantidad: 3, subtotal: 5400 }],
          pagos: [{ codigo_medio: 'QR_TRANSFERENCIA', monto: 5400 }],
        },
        {
          cajero: actorCajero1,
          fecha: `${hoy}T09:10:00.000Z`,
          lineas: [
            { rubro_id: rubroByName('Panadería'), cantidad: 2, subtotal: 3200 },
            { rubro_id: rubroByName('Lácteos'), cantidad: 2, subtotal: 4100 },
          ],
          pagos: [{ codigo_medio: 'EFECTIVO', monto: 7300 }],
          efectivo_recibido: 10000,
        },
        {
          cajero: actorCajero1,
          fecha: `${hoy}T11:40:00.000Z`,
          lineas: [{ rubro_id: rubroByName('Fiambrería'), cantidad: 3, subtotal: 8500 }],
          pagos: [
            { codigo_medio: 'EFECTIVO', monto: 3500 },
            { codigo_medio: 'DEBITO', monto: 5000 },
          ],
        },
        {
          cajero: actorCajero2,
          fecha: `${hoy}T13:20:00.000Z`,
          lineas: [{ rubro_id: rubroByName('Limpieza'), cantidad: 2, subtotal: 4900 }],
          pagos: [{ codigo_medio: 'CREDITO', monto: 4900 }],
        },
      ];

      for (const m of muestras) {
        await registrarVenta(
          db,
          {
            turno_id: turno.id,
            cajero_id: m.cajero.id,
            lineas_rubro: m.lineas,
            pagos: m.pagos,
            efectivo_recibido: m.efectivo_recibido || null,
            fecha_venta: m.fecha,
          },
          m.cajero
        );
      }

      await registrarMovimientoCaja(
        db,
        {
          turno_id: turno.id,
          tipo: 'SALIDA',
          categoria: 'PROVEEDOR',
          monto: 4000,
          motivo: 'Pago proveedor lácteos mañana',
        },
        actorCajero1
      );
    }
  });

  console.log('Base de datos inicializada con turno abierto y datos de demostración.');
}

if (require.main === module) {
  runDemoSeed().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { runDemoSeed };
