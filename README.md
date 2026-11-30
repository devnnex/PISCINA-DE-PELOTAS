# Piscina de pelotas

Aplicación estática publicada en GitHub Pages, con un backend de Google Apps Script y Google Sheets.

## Comportamiento de esta versión

- El acceso muestra pelotas animadas mientras espera la respuesta real, sin añadir demoras. Respeta la preferencia de movimiento reducido. Un corte temporal puede recuperar el ingreso una vez; si persiste, conserva el correo y la contraseña para reintentar. Los avisos de conexión son neutrales y solo indican Wi-Fi o datos cuando el navegador confirma que está desconectado. Las validaciones de acceso siguen visibles y los cambios sin confirmar conservan sus protecciones existentes.
- Los operadores activos pueden registrar ingresos y finalizar tiempos. Las consultas de sincronización y carga inicial no toman el bloqueo de las escrituras. Una lectura que coincide con un cambio se reintenta para evitar mostrar una mezcla de versiones.
- Las escrituras ocupadas responden `SERVER_BUSY`; la web reintenta con pausas variables. También reconoce el error de bloqueo de implementaciones anteriores. Los nuevos ingresos usan un UUID que se conserva en los reintentos para evitar duplicados si se pierde una respuesta.
- El formulario de ingreso se limpia después de la confirmación del servidor. Si falla, conserva sus campos y su identificador; el borrador se guarda por usuario en la pestaña y se restaura al recargar. Los ingresos aún no confirmados no aparecen como guardados.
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
4. Abre `URL_ACTUAL/exec?action=health`: debe responder `"apiVersion":5`, `"notificationVersion":2` y `"concurrencyVersion":1`. Esta última marca confirma que está publicada la corrección del bloqueo. La primera solicitud añade la hoja `Sessions` y la columna interna `pushAlertedEndTime`, conservando las filas existentes. No borres ni renombres las hojas.
5. Vuelve a cargar la web e ingresa con Walter. Confirma que aparece **Sincronizado · en línea**. Si el servidor anterior sigue publicado, la web usa sincronización de compatibilidad cada 10 segundos e indica que falta actualizarlo; el borrado por lotes requiere el nuevo backend.

No se borran datos de producción automáticamente al instalar esta versión. Walter decide qué juegos y registros eliminar desde la interfaz.

## Actualizaciones de la web

Cada push a `main` ejecuta las pruebas y publica únicamente los archivos de la web en GitHub Pages. El proceso genera automáticamente una versión a partir del contenido de los archivos; no hay que cambiar un número de versión manualmente. El backend de Apps Script se publica por separado cuando se modifica `code.gs`.

Las sesiones que ya incorporan este mecanismo consultan la versión cada minuto y al volver a la ventana. Si hay cambios, la app se actualiza automáticamente cuando no hay formularios pendientes, modales abiertos ni operaciones en curso. Conserva la sesión, el panel, los filtros, las búsquedas y la selección. Una sesión con código anterior a este mecanismo necesita cargar esta versión una primera vez; una página antigua no puede ejecutar lógica que todavía no ha recibido.

**Los conteos regresivos activos no bloquean la actualización.** Se recarga aunque haya niños jugando y sus tiempos continúan desde el `endTime` guardado, sin reiniciarse ni pausarse. También conserva la selección de vencidos y los avisos ya emitidos para no repetirlos por la recarga. Solo se aplaza mientras haya trabajo sin guardar o solicitudes pendientes.

Para preparar los archivos localmente: `npm run build:site`. El resultado está en `dist/`, excluido de Git. Las claves y el código del servidor no se incluyen en ese paquete público.

## Notificaciones

Las notificaciones de vencimiento con la app cerrada están integradas en `code.gs`. No requieren contratar un servidor ni configurar un relay ni copiar claves manualmente.

Después de publicar este archivo y entrar al sistema, el backend genera sus claves privadas en las propiedades de Google Apps Script y crea automáticamente un único disparador cada minuto. El disparador envía Web Push cifrado directamente a los dispositivos suscritos. El archivo incluye la criptografía necesaria; hay que copiarlo **completo**, incluido su bloque final generado. No se descarga ni se ejecuta código externo durante el envío.

Cada dispositivo debe pulsar **Alertas** y aceptar el permiso del navegador. Verá **Alertas completas** cuando su suscripción y el disparador estén activos. Si Google todavía no ha concedido permiso para crear disparadores, el sistema muestra **Alertas con app abierta** y explica el permiso pendiente. En ese caso, el propietario solo debe ejecutar `activarNotificaciones` desde el editor de Apps Script y aceptar la autorización de Google una vez. No debe introducir claves ni URLs. Esa función también sirve para reparar un disparador eliminado; no duplica el existente.

Una autorización ya concedida se reconoce y restaura sin volver a solicitarla, incluso si se perdió la preferencia local de la app. Una desactivación explícita se respeta. Los permisos pertenecen a cada navegador, perfil o instalación de la PWA: otro dispositivo debe autorizarse una primera vez; no se pueden conceder esos permisos desde otra cuenta o equipo.

La restauración automática es silenciosa: no muestra toasts de autorización de Google ni de reconexión. Volver repetidamente a la ventana no vuelve a guardar la misma suscripción; se comprueba como máximo una vez por hora tras un éxito y se espera un minuto tras un fallo. El backend espera cinco minutos antes de repetir una instalación de disparador rechazada por Google; `activarNotificaciones` permite repararla de inmediato tras autorizar.

Con la app abierta hay avisos al quedar menos de dos minutos y al vencer tiempos de cualquier juego. Con la app cerrada, los avisos de vencimiento dependen del disparador de un minuto, la red, los permisos y las restricciones del dispositivo; no se garantiza entrega exacta al segundo. En iPhone/iPad puede ser necesario instalar la web en la pantalla de inicio y habilitar sus notificaciones. [Disparadores de Google](https://developers.google.com/apps-script/guides/triggers/installable), [Web Push en iOS](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/).

Las suscripciones se restauran al ingresar y se renuevan si cambia la clave del servidor. Cerrar sesión o desactivar Alertas desuscribe ese dispositivo. El estado de envío se guarda por registro y fecha de vencimiento; extender un tiempo permite un nuevo aviso. El envío no bloquea las escrituras de registros mientras espera la red. Los destinos se restringen a los proveedores de notificaciones admitidos; las suscripciones expiradas se retiran y los errores temporales se reintentan.

El formato cifrado sigue [RFC 8291](https://www.rfc-editor.org/rfc/rfc8291) y VAPID usa ES256. Las primitivas provienen de [noble-curves](https://github.com/paulmillr/noble-curves) y [noble-ciphers](https://github.com/paulmillr/noble-ciphers), empaquetadas para el entorno de Apps Script. Para regenerar el bloque al modificar esas dependencias: `npm run build:push`. `npm run check:push` comprueba que el archivo está actualizado. Las pruebas verifican el descifrado con otra implementación y validan las firmas con la criptografía nativa de Node.

Se conserva el relay anterior como opción de compatibilidad para instalaciones que ya lo tengan configurado. La instalación normal usa el envío directo de Apps Script.

## Verificación local

```sh
npm ci
npm run check:push
npm test
npx playwright install chromium
npm run test:ui
```

Las pruebas usan hojas simuladas y navegadores aislados; no modifican los datos reales. Cubren permisos, lotes de 10.000 registros, sesiones simultáneas, cambios entre dispositivos, respuestas antiguas, relay y diseño móvil. Las capturas se guardan en `test-results/`, excluido de Git. GitHub Actions ejecuta las mismas verificaciones en cada push y pull request.
