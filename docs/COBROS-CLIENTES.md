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
El acuse se conserva sólo mientras dura el acceso actual, por cliente, cuota, fecha y
fase. Recargar o volver a entrar vuelve a mostrar el aviso pendiente. Cambiar de sección
o refrescar sus datos en el mismo acceso no vuelve a abrirlo. No usa almacenamiento persistente.
El diálogo no bloquea el acceso a la información del negocio.
En la ficha de cobro, **Ver aviso del cliente** muestra el mismo popup con sus datos
y estado, sin cambiar de cuenta, modificar cuotas ni enviar mensajes.

## Controles por cliente

**Validación mensual** se puede encender y apagar desde la ficha. Apagarla pausa los
avisos web, los WhatsApp y el corte automático; conserva el vencimiento pendiente y
el historial. No da una cuota por pagada ni levanta un corte manual. Al encenderla
se retoma el calendario pendiente: una deuda que ya supera el margen puede volver a
suspender el servicio de inmediato; el formulario lo advierte antes de confirmar.

**Cortar servicio manualmente** funciona incluso sin ficha mensual o con la validación
apagada. Requiere un motivo interno y confirmación explícita; **Levantar corte manual**
retira sólo esa suspensión. El pago o el interruptor mensual no levantan el corte
manual, y retirar el manual no elude un corte automático vigente ni otras pausas.
No se modifica `tenants.active`, el plan, los canales o sus credenciales. El cliente
recibe una explicación general; no se le exponen el motivo ni el actor internos.
Las dos acciones usan versiones independientes, UUID idempotente y auditoría.
Con la pausa global `COBROS_ACTIVOS="0"` no se aceptan nuevos cortes manuales y las
guardas permanecen apagadas; sí se permite retirar un corte anterior.

## Registrar el pago

### Cuota antigua: avisar en la web antes de cortar

En una cuota vencida, **Avisar en web y dar plazo** permite publicar un aviso para
los próximos accesos y elegir una fecha futura de corte. Ejemplo: pago pendiente del
25 de noviembre, servicio hasta el 3 de diciembre inclusive y corte el 4 de diciembre
a las **00:00 de Madrid**. Se conserva el vencimiento original y el día habitual del mes.

El formulario admite un texto adicional, explica el último día con servicio y requiere
confirmar la publicación y el corte programado. En una sola transacción activa la
validación mensual y el corte automático, concede el plazo, registra la auditoría y
cancela los recordatorios aún no intentados. Nunca se activa durante un instante la
fecha antigua. Exige cuota vencida e impaga del cliente, fecha futura y una versión
vigente. No permite adelantar un plazo ya concedido ni eludir un corte manual activo;
con el módulo global apagado no publica el aviso.

Esta cuota se avisa **sólo en la web**, sin enviar WhatsApp ni reutilizar una plantilla
que prometa el calendario normal de cinco días. No modifica la preferencia WhatsApp
del perfil. Publicado no significa leído: el aviso aparece en los próximos accesos,
incluidos los de una sesión abierta en su siguiente refresco de datos. Una publicación
nueva cambia su identificador y vuelve a abrir el aviso aun en ese acceso.

La guarda respeta el mayor entre el corte normal y el excepcional. Registrar el pago
retira el aviso actual y crea la siguiente cuota **sin heredar** el aplazamiento; su
historial conserva la publicación anterior. Editar opciones manteniendo el vencimiento
conserva el plazo. Cambiar el vencimiento retira el aviso excepcional anterior y vuelve
al calendario normal; el formulario muestra la nueva fecha de corte antes de guardar.

Este aviso no reactiva otras pausas de la cuenta ni cambia números o canales.

### Confirmar una cuota pagada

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

Las migraciones `0068_cobros_clientes.sql`, `0069_cobros_servicio_manual.sql` y
`0070_cobros_aviso_web.sql` crean tablas vacías y campos opcionales. No asignan deudas ni fechas,
no envían recordatorios y no cambian cuentas o canales existentes. La migración
0067_conductores.sql es anterior; las integraciones de Instagram siguen separadas.

`COBROS_ACTIVOS="1"` habilita los controles del módulo en producción y staging.
Las tablas se crean vacías: cada cliente queda fuera hasta configurar expresamente
su ficha. La autorización de publicación del 3 de diciembre deja esa configuración
a Juanes; el despliegue no incluye altas de clientes, deudas, avisos ni cortes.

La publicación sigue CI → artefacto probado → migración/deploy/humo en staging →
producción. La vía sólo web no requiere Meta. Para los recordatorios WhatsApp se
necesita además la plantilla Utility realmente aprobada. Cada perfil tiene sus
opciones de validación mensual, WhatsApp y corte automático. Como pausa global de
emergencia, `COBROS_ACTIVOS="0"` apaga avisos/guardas e impide nuevos cortes manuales
o avisos con plazo; la pantalla muestra esa pausa y permite preparar las fichas.

Un vencimiento pasado introducido expresamente puede suspender al cliente al activar
sus opciones. Revisar la fecha de corte que muestra el formulario antes de guardar.
Los clientes sin perfil no quedan sujetos al cobro por desplegar el módulo.

## API

- `GET /api/admin/cobros`: listado financiero de Velai, estado, historial y ledger.
- `POST /api/admin/cobros/:tenantId/configurar`: UUID de operación, versión, opciones,
  cuota en unidades mínimas, moneda, vencimiento e instrucciones.
- `POST /api/admin/cobros/:tenantId/pago`: UUID de operación, versión, cuota, fecha y referencia.
- `POST /api/admin/cobros/:tenantId/mensual`: UUID, versión del perfil y `enabled`.
- `POST /api/admin/cobros/:tenantId/servicio`: UUID, versión del control manual (0 si no existe), `suspendido` y motivo interno.
- `POST /api/admin/cobros/:tenantId/aviso-web`: UUID, versión del perfil, cuota pendiente,
  fecha futura de corte y mensaje adicional opcional; sólo web con aplazamiento auditado.
- `GET /api/admin/cobros/mio`: sólo cliente; el tenant sale del scope, nunca de parámetros.

La auditoría usa `g_auditoria` y los reintentos `g_idempotencia`. Un trigger reclama la
versión del perfil dentro del batch que modifica cuota, historial y auditoría.

## Validación

Tests sobre SQLite real con todas las migraciones: fechas/DST/meses cortos, aislamiento,
versiones, idempotencia, preservación de pausas, webhook firmado sin consumo al suspender,
concurrencia de avisos, aprobaciones y timeouts de proveedor simulado. El panel comprueba
diálogo/acuse, acceso del cliente y reintento del formulario. No son envíos reales ni
demuestran aprobación de una plantilla o activación en producción.
