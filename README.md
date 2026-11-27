# Piscina de pelotas

Aplicación estática publicada en GitHub Pages, con un backend de Google Apps Script y Google Sheets.

## Comportamiento de esta versión

- Walter puede administrar marca, tarifas, juegos, usuarios y todos los campos de los registros. El servidor fija su identidad en la propiedad `WALTER_USER_ID`; el rol `admin` de otra cuenta no concede estos permisos.
- La identificación inicial exige una única cuenta cuyo nombre de acceso, antes de `@`, sea exactamente `walter`. Si hay varias, establece `WALTER_USER_ID` con el ID correcto de la hoja `Users` antes de usar la administración.
- Walter puede entrar a los juegos, cambiar o quitar su PIN y eliminarlos sin conocer el PIN anterior. Eliminar un juego conserva sus registros y sus ingresos; se consultan en **Historial → Todos los juegos**.
- Para borrar registros: elige juego o todos los juegos, período y búsqueda; selecciona todos los resultados y escribe `ELIMINAR`. La selección abarca todas las páginas. Se procesa en lotes de hasta 10.000 IDs y conserva los ingresos que lleguen después de seleccionar.
- El historial renderiza como máximo 40 filas por página. Los temporizadores siguen usando la hora real, incluso después de recuperar el foco.
- La sincronización consulta cambios cada 4 segundos con la app visible, más el tiempo de red; baja la frecuencia en segundo plano y tras errores. No es una conexión WebSocket. Las consultas sin cambios evitan cargar la hoja de registros. Cada dispositivo usa su propia sesión, incluso si comparten cuenta.
- Una edición basada en una versión anterior se rechaza para evitar sobrescribir cambios de otro dispositivo.

## Publicar el backend (necesario además del push a GitHub)

El push a `main` publica la web en Pages, pero **no actualiza Google Apps Script**.

1. Abre el [proyecto existente](https://script.google.com/u/0/home/projects/1OouFPp9XMIDWuJMGMsFaeOIv0bZaNWMykn9VJp4dzFsteosJnEWXOEE0/edit) con su cuenta propietaria.
2. Guarda una copia del código actual y reemplaza el contenido del archivo de código existente por [`code.gs`](code.gs). Conserva el manifiesto y la vinculación con la hoja actual.
3. Selecciona **Implementar → Gestionar implementaciones → Editar → Nueva versión → Implementar** en la implementación web actual. Conserva su URL `/exec`, que ya está configurada en `app.js`.
4. Abre `URL_ACTUAL/exec?action=health`: debe responder `"apiVersion":5`. La primera solicitud añade la hoja `Sessions` y la columna interna `pushAlertedEndTime`, conservando las filas existentes. No borres ni renombres las hojas.
5. Vuelve a cargar la web e ingresa con Walter. Confirma que aparece **Sincronizado · en línea**. Si el servidor anterior sigue publicado, la web usa sincronización de compatibilidad cada 10 segundos e indica que falta actualizarlo; el borrado por lotes requiere el nuevo backend.

No se borran datos de producción automáticamente al instalar esta versión. Walter decide qué juegos y registros eliminar desde la interfaz.

## Notificaciones

Cada dispositivo debe activar **Alertas** y aceptar el permiso del navegador. Con la app abierta, recibe avisos al quedar menos de dos minutos y al vencer tiempos de cualquier juego. Se usa el service worker para compatibilidad móvil y hay un respaldo local si el relay falla.

Para recibir avisos de vencimiento con la app cerrada se necesita publicar el relay incluido y activar el disparador del servidor:

1. En un servidor con Node.js 22 o posterior, ejecuta `npm ci --omit=dev` y genera las claves una sola vez con `npm run push:keys`.
2. Configura las variables de `.env.example`: claves pública y privada, `VAPID_SUBJECT` con un correo válido y `PUSH_RELAY_TOKEN` aleatorio de al menos 32 caracteres. Mantén privadas la clave privada y el token.
3. Ejecuta `npm run push:relay` detrás de HTTPS. El endpoint de envío es `/push`; `/health` permite verificar el servicio. GitHub Pages solo aloja los archivos estáticos y no ejecuta este servidor.
4. En **Configuración del proyecto → Propiedades del script** de Apps Script, establece `WEB_PUSH_PUBLIC_KEY`, `WEB_PUSH_RELAY_URL` (URL HTTPS terminada en `/push`) y `WEB_PUSH_RELAY_TOKEN`. Deben coincidir con los valores del relay.
5. Ejecuta `installNotificationTrigger` una vez desde el editor y autoriza sus permisos. Es idempotente y crea un disparador cada minuto. Los avisos en segundo plano dependen de esa frecuencia, la red y las restricciones del sistema; no se garantiza entrega exacta al segundo. [Documentación de disparadores](https://developers.google.com/apps-script/guides/triggers/installable).
6. Activa Alertas en cada dispositivo y realiza una prueba de vencimiento. Las suscripciones se restauran al ingresar; cerrar sesión o desactivar Alertas desuscribe ese dispositivo.

El relay autentica las solicitudes, limita los proveedores de destino y descarta suscripciones expiradas. El estado de envío se guarda por registro y fecha de vencimiento, de modo que extender un tiempo permite un nuevo aviso. No se usan credenciales privadas en `app.js`. [Biblioteca Web Push](https://github.com/web-push-libs/web-push), [notificaciones del service worker](https://developer.mozilla.org/en-US/docs/Web/API/ServiceWorkerRegistration/showNotification).

## Verificación local

```sh
npm ci
npm test
npx playwright install chromium
npm run test:ui
```

Las pruebas usan hojas simuladas y navegadores aislados; no modifican los datos reales. Cubren permisos, lotes de 10.000 registros, sesiones simultáneas, cambios entre dispositivos, respuestas antiguas, relay y diseño móvil. Las capturas se guardan en `test-results/`, excluido de Git. GitHub Actions ejecuta las mismas verificaciones en cada push y pull request.
