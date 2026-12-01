# Etapa 8: Validación de Discrepancia en Cierre (Sin Signo), Depuración de UI y Compatibilidad Cloud/Render

**Fecha:** 2026-11-30  
**Módulo:** Caja y Arqueo (`frontend/`, `backend/src/`, `package.json`)

---

## 1. Validación de Discrepancia en el Cierre de Caja (C1)
- **Backend (`backend/src/services/turnos.service.js`) y Motor Autónomo (`frontend/standalone-engine.js`):**
  - Se incorporaron los parámetros `validar_discrepancia` y `forzar_cierre` en `cerrarTurnoArqueoCiego`.
  - Cuando existe diferencia en alguno de los medios de pago evaluados (`efectivo`, `debito`, `credito`, `cuenta_corriente`) y `forzar_cierre` es `false`, el turno no se cierra y devuelve `{ cerrado: false, requiere_confirmacion_discrepancia: true, aviso: 'Discrepancia', campos_con_discrepancia: [...] }` sin exponer signo, montos de diferencia ni etiquetas de sobrante o faltante.
  - Al confirmar con `forzar_cierre: true`, el turno se cierra registrando `cargado_con_error: true` y `campos_con_discrepancia` en el detalle de `audit_logs`.
- **Frontend (`frontend/index.html`, `frontend/styles.css`, `frontend/app.js`):**
  - Se identificó cada contenedor del formulario `#form-arqueo-ciego` con `.arqueo-field-box[data-campo="..."]` y se añadió la clase neutra `.has-discrepancia` para resaltar únicamente los contenedores con diferencia.
  - Se agregó el panel `#panel-discrepancia-cierre` con el aviso **"Discrepancia"** y dos acciones:
    - **"Cargar c/Error" (`#btn-cargar-con-error`):** confirma el cierre registrándolo con discrepancia.
    - **"Modificar importes" (`#btn-modificar-importes`):** desbloquea y enfoca la edición conservando intactos todos los importes ya ingresados.

---

## 2. Eliminación de Transferencia en Cierre (C2) y Resultado Final (C3)
- **C2 (`frontend/index.html`, `frontend/app.js`, `backend/src/services/turnos.service.js`):**
  - Se eliminó el campo `Transferencia / QR ($)` (`#arq-qr`) del flujo de cierre de caja. Si no se envía `declarado_qr`, el servicio conserva el monto esperado de `QR_TRANSFERENCIA` para no generar falsas discrepancias.
- **C3 (`frontend/app.js`, `backend/src/services/turnos.service.js`, `frontend/standalone-engine.js`):**
  - Se incorporó `estado_final_cierre` (`"Cerrada balanceada"` o `"Cerrada con discrepancia"`).
  - `#resultado-arqueo-box` muestra únicamente ese estado final, sin montos de diferencia ni detalle adicional.

---

## 3. Depuración de Panel Supervisor y Estabilidad de Sesión / Despliegue
- **Retiro de "Abrir Cajón sin Venta" (`frontend/index.html`, `frontend/app.js`):**
  - Se retiró el botón `#btn-sup-abrir-cajon` de la vista `#view-supervisor`, su manejador en `app.js` y la opción `APERTURA_CAJON_SIN_VENTA` del selector `#filtro-auditoria-accion`.
- **Persistencia de Sesión, Login y Despliegue (`frontend/index.html`, `frontend/app.js`, `backend/src/db/database.js`, `backend/src/services/sse.service.js`, `package.json`, `.node-version`):**
  - Se añadió el botón **👁 Ver / 🙈 Ocultar** en los campos de contraseña del Login (`#btn-toggle-login-pin`) y Registro de Empresa (`#btn-toggle-reg-pass`), se blindó la restauración de `caja_session` ante recargas de página y se garantizó el sembrado por defecto de `soporte@cajayarqueo.com` en `database.js`.
  - Se liberó la conexión SSE en entornos Serverless (`sse.service.js`), se rehidrataron turnos/catálogos entre contenedores `/tmp` (`turnos.service.js`, `ventas.service.js`), y se configuró `"engines": { "node": ">=22.5.0" }`, `--experimental-sqlite` en `package.json` y `.node-version` (`22.14.0`) para Render.
  - Se incrementó `CACHE_NAME` en `frontend/sw.js` (`v27`) y se actualizó `backend/tests/etapa2_3_4.test.js` (29/29 pruebas aprobadas en 5 suites).
