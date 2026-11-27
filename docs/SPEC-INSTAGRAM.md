# Instagram DM · implementación y puesta en servicio

Implementación de un canal de mensajes para cuentas profesionales de Instagram. Una rama con pruebas no equivale a una cuenta conectada: siguen siendo necesarios el acceso de Meta, una app y cuenta profesional autorizadas y la comprobación del canal publicado.

## Arquitectura

Facebook Messenger conserva su transporte por Twilio. Instagram usa **Instagram API with Instagram Login**, `graph.instagram.com/v27.0`, sin pasar por Twilio. Esta ruta no exige una página de Facebook vinculada; conectar Facebook para Messenger es un trabajo separado. No se reutilizan las credenciales de WhatsApp para Instagram.

- `worker/instagram.js`: challenge, firma HMAC-SHA256 sobre bytes originales, identidad/ventana, recibos duraderos y envío Graph.
- `/instagram/webhook`, GET/POST: autenticación previa a consultas o consumo. Ecos, recibos, destinatarios incompatibles y mensajes antiguos no abren turnos.
- La reclamación se persiste en D1 **antes del acuse**. Si falla D1 antes de reclamar, devuelve 503. Los ya reclamados no repiten motor o envío. Un fallo posterior queda `needs_review`, sin reenvío automático.
- Motor común: historial, contexto, calendario, lead y atención humana. El Instagram-scoped ID nunca se guarda como teléfono.
- La salida humana o automática usa su canal. Instagram no cae al token global de Twilio. Ventana conservadora de 24 h desde el último timestamp entrante firmado; no se amplía mediante etiquetas.
- Texto UTF-8 de hasta 1000 bytes: el bot lo acota antes de guardar; el exceso humano se rechaza. Medios entrantes sin texto reciben aviso de escribir la consulta. La primera versión no envía adjuntos ni ofrece biblioteca.

## Condiciones de habilitación

Desactivado por defecto. Los otros canales no necesitan secretos Instagram ni su migración para seguir funcionando.

1. Aplicar `0067_instagram_messaging.sql` por el flujo normal, con respaldo y comprobación previa. No contiene altas ni activa canales.
2. Preparar app Instagram Login y cuenta profesional del cliente. Permisos `instagram_business_basic` e `instagram_business_manage_messages`. Meta distingue Standard Access para cuentas propias/gestionadas o añadidas a la app y Advanced Access para cuentas ajenas: comprobar el caso real; no afirmar revisión obligatoria universal ni darla por concedida.
3. El titular autorizado carga `INSTAGRAM_APP_SECRET` y `INSTAGRAM_VERIFY_TOKEN` como secretos del Worker. Verify token aleatorio. **Nunca por WhatsApp, Git, informes o este chat.** Cifrado con `SECRETS_KEK` existente y AAD `instagram:<tenant_id>:<account_id>`.
4. Callback HTTPS `<origen-del-worker>/instagram/webhook` y challenge en Meta. La implementación suscribe `messages`.
5. `INSTAGRAM_ENABLED_TENANTS=<slug-del-cliente>` sólo cuando se autorice la conexión. Allowlist comprobada al conectar/recibir/enviar; no habilita otros clientes.
6. Clientes → ficha del cliente → Identidad y canal: ID profesional y token obtenido mediante Instagram Login, en el campo protegido. Write-only: no vuelve en GET, historial, errores o logs. Se contrasta con `/me?fields=user_id,username`; no se admite ID incompatible. Se cifra, suscribe y guarda conexión/enrutado en un batch.
7. Comprobar derecho Instagram en Plan y módulos. Conectar no concede un derecho revocado; apagarlo conserva el registro sin responder.
8. Comprobación acordada con una cuenta del equipo: entrante/respuesta, conversación aislada, toma de control y respuesta humana. Registrar entorno/app/cuenta/resultado. Puede usar proveedores reales: las pruebas locales no lo hacen ni sustituyen esta comprobación.

## Operación y recuperación

- El panel muestra entregas pendientes de revisión. El entrante se conserva; la respuesta sólo se incorpora al hilo después de que Graph confirme el envío. Un rechazo no aparece como una respuesta entregada. Comprobar el hilo antes de repetir un envío incierto; no hay reenvío automático.
- Mantener vigente el token desde la administración autorizada. Esta versión no añade OAuth de renovación automática: renovar/reconectar cuando corresponda. No prometer disponibilidad indefinida con un token de prueba.
- Desconectar en Vai retira token/enrutado local. La suscripción en Meta se conserva y el panel lo explica; el administrador puede retirarla allí.
- Recibos sin cuerpos/tokens con retención de conversaciones, purga en lotes de 500. Las conversaciones conservan su propio mecanismo.
- Si falla el guardado D1 después de suscribir en Meta, no hay nuevo enrutado ni bot atendiendo esa cuenta. Revisar antes de reintentar. No se anuncia conexión correcta hasta completar el batch.
- Retirar conexión o allowlist del cliente detiene atención. No borrar/migrar WABA o número de WhatsApp para instalar Instagram.

## Facebook Messenger

Página real del cliente autorizada en el canal Messenger de su subcuenta Twilio, callback del Worker e ID numérico. Después conectar mediante el panel existente. No usar URL, ID inventado o número WhatsApp como Page ID. Rol de portfolio y permisos de la integración se verifican por separado.

## Pruebas locales

`npm run check` incluye `test/instagram.test.js`: firma/tamaño/challenge, destinatario/ventana, duplicados concurrentes SQLite, fallo D1 previo al acuse, aislamiento, cifrado/write-only, envío Graph simulado, motor y retención. Panel: confirmación y limpieza de token. También casos anteriores WhatsApp/Messenger y tipos/compilación. No conectan cuentas reales en producción.

## Fuentes oficiales

- [Instagram: mensajes, permisos y niveles de acceso](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login/messaging-api)
- [Changelog de Instagram Login](https://developers.facebook.com/docs/instagram/platform/instagram-api/changelog/)
- [Twilio: canales](https://www.twilio.com/docs/messaging/channels)
