# Etapa 9: Medio de Pago QR, Idempotencia y Optimización PostgreSQL, Titularidad de Movimientos y Auditoría Móvil

**Fecha:** 2026-12-14  
**Módulo:** Caja y Arqueo (`frontend/`, `backend/src/`, `DB/`, `backend/tests/`)

---

## 1. Renombrado e Incorporación de "QR" en Cierre
- **Base de datos (`backend/src/db/database.js`, `DB/supabase_c1_c2_e1.sql`):**
  - Se renombró la etiqueta visible en `medios_pago` de `'Transferencia / QR (MP)'` a `'QR'`, conservando `codigo = 'QR_TRANSFERENCIA'` para mantener la integridad con `pagos_venta` históricos.
- **Cierre de caja (`frontend/index.html`, `frontend/app.js`, `frontend/standalone-engine.js`, `backend/src/services/turnos.service.js`):**
  - Se restauró el campo `QR ($)` (`#arq-qr` / `#box-arq-qr`) dentro de `#form-arqueo-ciego` (sin campos de transferencia bancaria).
  - `cerrarTurnoArqueoCiego` y el motor offline evalúan `declarado_qr` frente al esperado de `QR_TRANSFERENCIA` y resaltan `qr` si existe discrepancia.

---

## 2. Prevención de Duplicados y Optimización de Latencia
- **Interfaz (`frontend/app.js`):**
  - Se incorporó `withButtonLock(btn, asyncFn)` para deshabilitar de inmediato los botones críticos (`#btn-accion-turno`, `#btn-confirmar-cierre-caja`, `#btn-cargar-con-error`, `#btn-confirmar-venta-final`, `#btn-confirmar-movimiento`, `#btn-agregar-proveedor-catalogo`), mostrar `"Procesando..."` y enviar `idempotency_key` por operación lógica.
- **Backend y Esquema (`backend/src/db/schema.sql`, `backend/src/db/database.js`, `DB/supabase_c1_c2_e1.sql`, `backend/src/services/turnos.service.js`, `backend/src/services/catalogos.service.js`, `backend/src/services/analitica.service.js`):**
  - Se añadió `idempotency_key` a `turnos_caja` y `movimientos_caja` junto con índices únicos parciales (`idx_turnos_unico_abierto`, `idx_turnos_idempotency`, `idx_movimientos_idempotency`) y `UPDATE ... WHERE estado <> 'CERRADO'` atómico en cierre.
  - Se unificó `search_path` y el contexto RLS dentro de `applySessionContext` en una sola sentencia `SELECT set_config(...)` y se agruparon `abrirTurnoCaja`, `registrarMovimientoCaja`, `cerrarTurnoArqueoCiego`, `obtenerSnapshotCatalogos` y `obtenerDashboardEnVivo` dentro de `db.transaction()`, reduciendo los round-trips en PostgreSQL (por ejemplo, de 20 a 8 en apertura de turno y de 25 a 8 en snapshot de catálogos).

---

## 3. Titularidad en Movimientos, Proveedores y Cobro Propio
- **Movimientos y Proveedores (`backend/src/db/schema.sql`, `backend/src/services/catalogos.service.js`, `backend/src/services/turnos.service.js`, `backend/src/server.js`, `frontend/index.html`, `frontend/app.js`, `frontend/standalone-engine.js`):**
  - Se creó la tabla `proveedores` y las columnas `contraparte_tipo`, `contraparte_id` y `contraparte_nombre` en `movimientos_caja`, junto con los endpoints `GET/POST /api/catalogos/proveedores` y `GET /api/turnos/movimientos`.
  - `registrarMovimientoCaja` exige contraparte obligatoria y acotada: **Salida** (`DUENO` o `PROVEEDOR`), **Entrada** (`DUENO` o `SUPERVISOR`). En `#mov-step-3` se integró la creación rápida inline (`+ Nuevo Proveedor`) y en `#view-catalogo` se añadió la tarjeta `Proveedores` (`#form-nuevo-proveedor` y `#tbody-catalogo-proveedores`).
  - El historial unificado (`#tbody-historial-movimientos`) muestra `Fecha / Hora`, `Tipo`, `Monto`, `Contraparte` (`"Sin dato"` para registros históricos sin contraparte) y `Usuario que registra`.
- **Cobro Propio (`backend/src/services/ventas.service.js`, `frontend/app.js`):**
  - Se habilitó que los roles `SUPERVISOR` y `DUENO` puedan seleccionarse a sí mismos al iniciar un cobro, manteniendo el bloqueo sobre roles superiores.

---

## 4. Reubicación de Cierres de Caja en Auditoría, Diseño Móvil y Resaltado de Faltante
- **Traslado a Auditoría (`frontend/index.html`, `frontend/app.js`, `backend/src/services/turnos.service.js`, `backend/src/server.js`):**
  - Se renombró el acceso lateral `#tab-auditoria` a `"Auditoría"`.
  - Se movió el bloque **Cierres de Caja del Día e Histórico** (`#tbody-arqueos`) desde `#view-dashboard` hacia `#view-auditoria` (`#card-cierres-arqueos-auditoria`), alimentado por `GET /api/turnos/arqueos` con permiso `VER_AUDIT_LOGS` (`DUENO` y `SOPORTE`).
- **Diseño Responsivo y Token de Faltante (`frontend/styles.css`, `frontend/app.js`):**
  - Se implementó `.responsive-stack-table` para convertir cada cierre en tarjeta apilada (un campo por línea) en resoluciones `<= 768px` (`320px` a `430px` vertical/horizontal), manteniendo la tabla intacta en escritorio.
  - Se definieron tokens CSS (`--danger-text`, `--danger-bg-soft`, `--danger-border-soft`) con soporte para modo claro y `@media (prefers-color-scheme: dark)` (contraste WCAG AA), aplicando `.estado-faltante-badge` (`⚠ Faltante`) y `.valor-faltante` únicamente cuando `estado_cuadre === 'FALTANTE'` y la diferencia es distinta de cero, sin alterar el flujo de cierre ciego del cajero.
- **PWA y Verificación (`frontend/sw.js`, `backend/tests/c1_c2_c3_e1.test.js`, `backend/tests/etapa2_3_4.test.js`):**
  - Se actualizó `CACHE_NAME` a `caja-arqueo-pwa-v33`, se regeneró `CajaYArqueo-prototipo.apk` y se verificó la suite completa (`42/42` pruebas aprobadas en `8` suites).
