# Campanita de los clientes

La campanita aparece en el panel del rol cliente, con contador de avisos sin leer.
Velai Admin conserva sus controles existentes y no recibe una bandeja global de clientes.
La campanita no pide permisos del navegador ni activa sonido o mensajes externos.

Incluye leads nuevos, conversaciones nuevas (una por sesión, no por cada mensaje),
citas confirmadas y entradas nuevas en la planificación del calendario. El calendario
sólo aparece si el cliente tiene contratado ese módulo. Las demos, conversaciones
caducadas, leads spam/perdidos y citas canceladas no se ofrecen.

Los cobros aparecen **sólo después de la fecha de vencimiento**, en el calendario de
Madrid; ni antes ni durante el día de pago. Exigen cuota impaga y validación mensual
activa. Un plazo excepcional mantiene visible la deuda mientras evita el corte antes
de la fecha concedida. Registrar el pago o apagar su validación retira el aviso de la
campanita. La pausa global de cobros lo retira también. No se modifican los popups
y recordatorios previos del módulo de cobros.

Los avisos muestran hasta las 50 actividades más recientes de los últimos 30 días.
La cuota vencida vigente se coloca primero y permanece aunque sea más antigua.
Abrir un aviso lleva al recurso o al día correspondiente del calendario; permite
marcar todas las entradas visibles como leídas. La lectura se conserva por cliente
y usuario, independientemente de otros usuarios o dispositivos. Marcarla como leída
no marca mensajes de la bandeja como atendidos ni confirma pagos o citas.

Los datos se consultan de sus tablas reales, sin generar eventos duplicados ni llamar
a proveedores de IA, Google, Twilio o Meta. El sondeo se realiza cada 30 segundos
con la pestaña visible. No envía WhatsApp ni notificaciones de escritorio; el control
de sonido anterior permanece como opción separada.

`GET /api/admin/notificaciones` sólo admite scope cliente con tenant y email.
`POST /api/admin/notificaciones/leidas` recibe los IDs visibles y valida que estén
en el feed propio. El tenant y usuario siempre salen de la sesión. Las consultas
están acotadas (hasta seis), con índices; marcar 50 entradas usa una escritura
idempotente de 53 parámetros. La migración 0071 sólo añade metadatos de lectura e
índices: no modifica los cobros, canales, contactos, agendas o conversaciones existentes.
