# Cobros del servicio Velai

La sección **Administración → Cobros de clientes** controla la cuota mensual de cada
negocio. **Mi cuota** y el aviso del panel muestran exclusivamente la información del
cliente autenticado. La gestión requiere el permiso financiero de Velai.

## Calendario

- Fecha de pago pendiente y día habitual del mes, configurados por cliente.
- Un recordatorio 3 días antes, o 2 si se selecciona esa antelación.
- Un aviso el día del vencimiento, otro al estar vencido y otro en la fecha de corte.
- Corte a las **00:00 de Europe/Madrid, 5 días naturales después del vencimiento**.
  Ejemplo sintético: vence el 25 de noviembre → corte el 30 de noviembre.
- Los WhatsApp se tramitan entre las 09:00 y las 20:00 de Madrid. El corte no depende
  de esa franja ni de que el cron se ejecute: la guarda evalúa la fecha al usar el servicio.
- Si se pierde un tick, sólo se comunica la fase actual. No se envían juntas las fases
  antiguas ni se repite un mensaje diariamente.

El aviso usa un diálogo con fondo semitransparente que cubre la ventana; se puede
cerrar con el botón o Escape. El resumen permanece visible y permite reabrirlo.
Se recuerda el acuse únicamente en esta pestaña, por cliente, cuota, fecha y fase.
El diálogo no bloquea el acceso a la información del negocio.

## Registrar el pago

Después de comprobar el pago, usar **Registrar cuota completa pagada**, indicar su
fecha y referencia. Quedan el actor y la auditoría; se cancelan los avisos aún no
intentados y se crea la siguiente cuota mensual. La operación tiene UUID idempotente
y revisión optimista: un reintento no duplica cuotas ni pagos.

El calendario **no avanza por el mero paso del tiempo**. Si hay varios meses pendientes,
registrar una cuota sólo cubre ese período. En meses cortos se ajusta al último día y
se conserva el día habitual: 31 enero → 28/29 febrero → 31 marzo.

Esta confirmación no realiza un cargo bancario, no crea caja y no emite una factura.
No incorpora pasarela de pago, conciliación bancaria automática ni pagos parciales.
Los movimientos bancarios y la facturación siguen en sus módulos existentes.

## Suspensión y recuperación

La guarda de cobro es independiente de `tenants.active`, del plan y de las pausas de
conversación. Bloquea IA, respuestas salientes, automatismos de avisos del cliente y
nuevas reservas. El webhook firmado de Twilio se confirma sin IA ni respuesta, guardando el entrante una sola vez en el historial; el
canal, número, WABA y credenciales se conservan. Al público se le muestra disponibilidad
del servicio, sin revelar una deuda del negocio. Las citas existentes conservan su
consulta y cancelación por enlace privado.

El pago sólo levanta el bloqueo por cobro. No reactiva una cuenta deshabilitada por
otro motivo ni quita la toma de control humana. La guarda lee D1 sin caché; un error de
almacenamiento con el sistema activado no permite pasar al proveedor de IA.

## WhatsApp y trazabilidad

Se reutilizan los números `team_whatsapp` asignados a cada cliente, normalizados y sin
duplicados. No hay números de destinatarios guardados en el código nuevo.

La nueva plantilla **Cobro del servicio Velai** se crea desde Plantillas **sólo en el
emisor Velai**, en su cuenta padre de Twilio. No se crea una subcuenta ni se modifican
los números del cliente. El sondeo existente confirma la categoría real **UTILITY** y
la aprobación de Meta. Sin plantilla, aprobación, emisor o destinatarios, el bloqueo
queda visible; no se intenta texto libre ni la plantilla de leads.

El ledger identifica cuota + vencimiento + fase + destinatario. Aplazar una fecha conserva el aviso anterior y permite recordar la fecha nueva. Se reclama en D1 antes del envío y
se comprueba nuevamente pago, configuración y destinatario antes de llamar a Twilio.
Un resultado incierto, error o caída tras el claim no provoca un reenvío automático.
Tras 15 minutos, un envío abandonado pasa de `en_proceso` a `revisar`, sin reenviarlo. Los casos `fallido` y `revisar` requieren revisión operativa. Las filas
bloqueadas que nunca se intentaron sí pueden hacer su primer envío al resolverse la
configuración. El cron limita a cuatro nuevos trabajos por tick y precarga el ledger para avanzar a los demás clientes sin consumir consultas en avisos ya resueltos.

**Aceptado** sólo acredita el SID de Twilio, no la recepción. El cron consulta hasta
dos SID aceptados por tick y distingue entrega/lectura confirmadas o fallo. No usa esa
consulta para reenviar mensajes.

## Instalación y activación

La migración `0068_cobros_clientes.sql` crea tablas vacías. No asigna deudas ni fechas,
no envía recordatorios y no cambia cuentas o canales existentes. El número 0067 está
reservado al trabajo separado de Instagram; este módulo no lo incorpora.

`COBROS_ACTIVOS="0"` en producción y staging mantiene apagados los avisos y las
guardas, permitiendo preparar las fichas. Para activar, validar primero en staging con
datos sintéticos, seguir el flujo normal CI → artefacto → staging → producción, tener
la plantilla aprobada y confirmar las fichas concretas. Después cambiar la variable a
`"1"`. Cada perfil tiene además sus opciones de gestión, WhatsApp y corte automático.
La pantalla indica cuando la automatización está pausada.

Un vencimiento pasado introducido expresamente puede suspender al cliente al activar
sus opciones. Revisar la fecha de corte que muestra el formulario antes de guardar.
Los clientes sin perfil no quedan sujetos al cobro por desplegar el módulo.

## API

- `GET /api/admin/cobros`: listado financiero de Velai, estado, historial y ledger.
- `POST /api/admin/cobros/:tenantId/configurar`: UUID de operación, versión, opciones,
  cuota en unidades mínimas, moneda, vencimiento e instrucciones.
- `POST /api/admin/cobros/:tenantId/pago`: UUID de operación, versión, cuota, fecha y referencia.
- `GET /api/admin/cobros/mio`: sólo cliente; el tenant sale del scope, nunca de parámetros.

La auditoría usa `g_auditoria` y los reintentos `g_idempotencia`. Un trigger reclama la
versión del perfil dentro del batch que modifica cuota, historial y auditoría.

## Validación

Tests sobre SQLite real con todas las migraciones: fechas/DST/meses cortos, aislamiento,
versiones, idempotencia, preservación de pausas, webhook firmado sin consumo al suspender,
concurrencia de avisos, aprobaciones y timeouts de proveedor simulado. El panel comprueba
diálogo/acuse, acceso del cliente y reintento del formulario. No son envíos reales ni
demuestran aprobación de una plantilla o activación en producción.
