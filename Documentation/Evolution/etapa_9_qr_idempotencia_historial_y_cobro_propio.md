# Etapa 9: Método QR en Cierre, Idempotencia y Optimización de Latencia, Historial Unificado con Contraparte y Cobro Propio

**Fecha:** 2026-12-10  
**Módulo:** Caja y Arqueo (`frontend/`, `backend/src/`, `DB/`)

---

## 1. Método de Pago "QR" y Contabilización en Cierre (C1)
- **Catálogo y Migración (`backend/src/db/database.js`, `DB/supabase_c1_c2_e1.sql`, `frontend/standalone-engine.js`):**
  - Se renombró la etiqueta visible en `medios_pago` de `'Transferencia / QR (MP)'` a `'QR'`, conservando el código interno `QR_TRANSFERENCIA` para mantener la integridad referencial con `pagos_venta` y registros históricos.
- **Cierre de Caja (`frontend/index.html`, `frontend/app.js`, `backend/src/services/turnos.service.js`, `frontend/standalone-engine.js`):**
  - Se reincorporó el campo `QR ($)` (`#arq-qr` / `#box-arq-qr`) en `#form-arqueo-ciego` (sin campos de transferencia bancaria).
  - `cerrarTurnoArqueoCiego` evalúa `declarado_qr` frente a `QR_TRANSFERENCIA`, resalta `data-campo="qr"` ante diferencia y lo incluye en el balance total.

---

## 2. Protección contra Duplicados y Optimización de Latencia (E1)
- **Interfaz (`frontend/app.js`):**
  - Se agregó `withButtonLock(btn, asyncFn)` para deshabilitar botones de forma inmediata, mostrar `"Procesando..."` y rehabilitarlos al finalizar o ante error en apertura/inicio de cierre (`#btn-accion-turno`), cierre (`#btn-confirmar-cierre-caja`, `#btn-cargar-con-error`), cobro (`#btn-confirmar-venta-final`) y movimientos (`#btn-confirmar-movimiento`).
  - Se envía `idempotency_key` por operación lógica en apertura y movimientos (además del `id` UUIDv7 ya existente en ventas).
- **Backend y Base de Datos (`backend/src/db/schema.sql`, `backend/src/db/database.js`, `DB/supabase_c1_c2_e1.sql`, servicios):**
  - Se añadieron `idempotency_key` en `turnos_caja` y `movimientos_caja`, junto con los índices únicos parciales `idx_turnos_unico_abierto`, `idx_turnos_idempotency` e `idx_movimientos_idempotency`, y `UPDATE ... WHERE estado <> 'CERRADO'` atómico en el cierre.
  - Se unificó `applySessionContext` (`search_path` + `set_config` RLS en una sola consulta) y se agruparon `abrirTurnoCaja`, `registrarMovimientoCaja`, `cerrarTurnoArqueoCiego`, `obtenerSnapshotCatalogos` y `obtenerDashboardEnVivo` dentro de `db.transaction()`, reduciendo los round-trips PostgreSQL en ~60%–68% (`abrirTurnoCaja`: 20 → 8 RTT; `obtenerSnapshotCatalogos`: 25 → 8 RTT).

---

## 3. Titularidad en Movimientos e Historial Unificado (C2)
- **Catálogo de Proveedores y Titularidad (`backend/src/db/schema.sql`, `backend/src/services/catalogos.service.js`, `backend/src/services/turnos.service.js`, `backend/src/server.js`):**
  - Se creó la tabla `proveedores` por empresa y los endpoints `GET`/`POST /api/catalogos/proveedores`.
  - `movimientos_caja` incorpora `contraparte_tipo`, `contraparte_id` y `contraparte_nombre`, validando contraparte obligatoria según tipo: `SALIDA` (`DUENO` / `PROVEEDOR`) y `ENTRADA` (`DUENO` / `SUPERVISOR`), además del `usuario_id` de sesión que registra.
  - `GET /api/turnos/movimientos` (`listarMovimientosCaja`) devuelve el historial unificado con fallback `'Sin dato'` para registros históricos sin contraparte.
- **Interfaz (`frontend/index.html`, `frontend/app.js`, `frontend/standalone-engine.js`):**
  - En `#mov-step-3` se reemplazó el texto libre por el selector acotado de tipo/entidad y creación rápida `+ Nuevo Proveedor`.
  - En `#view-auditoria` (`Historial y Auditoría`) se añadió la tabla `#tbody-historial-movimientos` con columnas `Fecha / Hora`, `Tipo`, `Monto`, `Contraparte` y `Usuario que registra`.

---

## 4. Cobro Propio para Supervisor y Dueño (C3) y Verificación
- **Regla de Cobro (`backend/src/services/ventas.service.js`, `frontend/app.js`):**
  - Se habilitó que `SUPERVISOR` y `DUENO` puedan seleccionarse a sí mismos al iniciar un cobro, manteniendo el bloqueo si intentan cobrar a nombre de un rol superior.
- **Verificación:**
  - `frontend/sw.js` actualizado a `caja-arqueo-pwa-v31` y APK reconstruido (`CajaYArqueo-prototipo.apk`).
  - Suite completa `node --experimental-sqlite --test backend/tests/*.test.js` (incluyendo `backend/tests/c1_c2_c3_e1.test.js`): **41/41 pruebas aprobadas en 8 suites**.
