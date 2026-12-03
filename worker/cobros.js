// Fechas de cobro: calendario local, nunca intervalos de 24 h ni un cargo bancario.
export const COBROS_TZ = 'Europe/Madrid';
export const COBROS_GRACIA = 5;
export const COBRO_TEMPLATE_BODY = 'Velai · recordatorio de pago\nCliente: {{1}}\nCuota: {{2}}\nPaga como máximo el {{3}}.\nFecha de corte prevista: {{4}} (cinco días después del vencimiento).\n{{5}}\n{{6}}\nSi ya pagaste, contacta con Velai para que verifiquemos el pago. Gracias.';
export const cobrosActivos = env => env.COBROS_ACTIVOS === '1';
export function fechaCobro(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: COBROS_TZ, year:'numeric', month:'2-digit', day:'2-digit' }).format(now);
}
export function fechaValida(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0,10) === value;
}
export function sumarDias(fecha, dias) {
  const d = new Date(`${fecha}T12:00:00Z`); d.setUTCDate(d.getUTCDate()+dias); return d.toISOString().slice(0,10);
}
export function siguienteVencimiento(fecha, dia) {
  const d = new Date(`${fecha}T12:00:00Z`);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth()+2, 0)).getUTCDate();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth()+1, Math.min(dia,last),12)).toISOString().slice(0,10);
}
export function fechaCorteCobro(ciclo) {
  const normal=sumarDias(ciclo.vencimiento,COBROS_GRACIA);
  return ciclo.corte_diferido && ciclo.corte_diferido>normal ? ciclo.corte_diferido : normal;
}
export function estadoCobro(perfil, ciclo, hoy = fechaCobro(), activo = true) {
  if (!perfil?.enabled || !ciclo || ciclo.pagado_en) return { estado:'sin_gestion', corte:null, suspendido:false, fase:null };
  const corte = fechaCorteCobro(ciclo);
  const suspendido = activo && Boolean(perfil.corte_automatico) && hoy >= corte;
  const fase = hoy >= corte ? 'corte' : hoy > ciclo.vencimiento ? 'vencido' : hoy === ciclo.vencimiento ? 'vence_hoy' : hoy >= sumarDias(ciclo.vencimiento,-perfil.antelacion) ? 'previo' : null;
  return { estado:suspendido?'suspendido':hoy>ciclo.vencimiento?'vencido':fase?'proximo':'al_dia', corte, suspendido, fase };
}
// Sin caché: el pago o la desactivación del cobro se ve en la siguiente petición.
// Con la automatización activada, un fallo de D1 se propaga, no permite consumo.
export async function cobroSuspendido(env, tenantId) {
  if (!cobrosActivos(env) || !tenantId) return false;
  const row = await env.DB.prepare(`SELECT s.suspendido,p.enabled,p.corte_automatico,c.vencimiento,c.corte_diferido FROM tenants t
    LEFT JOIN cobros_servicio s ON s.tenant_id=t.id
    LEFT JOIN cobros_perfiles p ON p.tenant_id=t.id
    LEFT JOIN cobros_ciclos c ON c.tenant_id=t.id AND c.pagado_en IS NULL
    WHERE t.id=?`).bind(tenantId).first();
  return Boolean(row?.suspendido || (row?.enabled && row.corte_automatico && row.vencimiento && fechaCobro() >= fechaCorteCobro(row)));
}
export function destinosCobro(value) {
  return [...new Set(String(value||'').split(',').map(v=>v.trim()).filter(v=>/^whatsapp:\+[1-9]\d{6,14}$/.test(v)))].slice(0,10);
}
const fechaTexto = f => f.split('-').reverse().join('/');
export function avisoCobro(perfil, ciclo, nombre, hoy = fechaCobro(), activo = true) {
  const e = estadoCobro(perfil,ciclo,hoy,activo);
  const importe = ciclo.importe == null ? '' : ` (${new Intl.NumberFormat('es-ES',{style:'currency',currency:ciclo.moneda}).format(ciclo.importe/100)})`;
  if(ciclo.aviso_web_id){
    const plazo=e.suspendido?`El servicio está suspendido desde el ${fechaTexto(e.corte)} a las 00:00 de Madrid por falta de pago.`
      :perfil.corte_automatico&&activo?`Mantendremos el servicio hasta el ${fechaTexto(sumarDias(e.corte,-1))}, inclusive. Si no se registra el pago, se cortará el ${fechaTexto(e.corte)} a las 00:00 de Madrid.`
      :'La suspensión automática está pausada.';
    return `Tienes un pago pendiente del ${fechaTexto(ciclo.vencimiento)}${importe}. ${plazo}${perfil.instrucciones?` ${perfil.instrucciones}`:''}${ciclo.aviso_web_texto?` ${ciclo.aviso_web_texto}`:''} Si ya pagaste, contacta con Velai para que verifiquemos el pago.`;
  }
  const inicio = e.fase==='previo' ? 'Recordatorio de pago' : e.fase==='vence_hoy' ? 'Tu cuota vence hoy' : 'Tu cuota sigue pendiente';
  const suspension = e.suspendido ? `El servicio está suspendido desde el ${fechaTexto(e.corte)} por falta de pago.`
    : perfil.corte_automatico && activo ? `Si no se registra el pago, el servicio se suspenderá el ${fechaTexto(e.corte)}, cinco días después del vencimiento.`
      : `La fecha de corte prevista es el ${fechaTexto(e.corte)}. La suspensión automática está pausada.`;
  return `${inicio} · ${nombre}. La fecha de pago es el ${fechaTexto(ciclo.vencimiento)}${importe}. ${suspension}${perfil.instrucciones ? ` ${perfil.instrucciones}` : ''} Si ya has pagado, contacta con Velai para que lo verifiquemos.`;
}
export function variablesAvisoCobro(perfil,ciclo,nombre,hoy=fechaCobro()) {
  const e=estadoCobro(perfil,ciclo,hoy);
  return {'1':nombre,'2':ciclo.importe==null?'Según acuerdo':new Intl.NumberFormat('es-ES',{style:'currency',currency:ciclo.moneda}).format(ciclo.importe/100),
    '3':fechaTexto(ciclo.vencimiento),'4':fechaTexto(e.corte),
    '5':e.suspendido?'Servicio suspendido por falta de pago.':perfil.corte_automatico?'Pago pendiente. Sin pago se suspenderá el servicio en la fecha de corte.':'Pago pendiente. La suspensión automática está pausada.',
    '6':perfil.instrucciones?.replace(/\s+/g,' ')||'Contacta con Velai para confirmar el medio de pago.'};
}
// Sólo un emisor de Velai, con SU plantilla aprobada. Nunca usar la plantilla de
// leads ni enviar texto libre para eludir la ventana de WhatsApp.
export async function emisorCobros(env) {
  return env.DB.prepare(`SELECT t.*,tt.sid AS cobro_sid,tt.status AS cobro_status,tt.categoria AS cobro_categoria
    FROM tenants t LEFT JOIN tenant_templates tt ON tt.tenant_id=t.id AND tt.kind='aviso_cobro'
    WHERE t.slug='velai' AND t.active=1`).first();
}
export function bloqueoEmisor(env, emisor) {
  if (!emisor?.cobro_sid) return 'plantilla_pendiente';
  if (emisor.cobro_status!=='approved' || emisor.cobro_categoria!=='UTILITY') return 'plantilla_no_aprobada';
  if (!env.TWILIO_ACCOUNT_SID || !env.TWILIO_AUTH_TOKEN || !emisor.twilio_from || emisor.twilio_subaccount_sid) return 'emisor_no_configurado';
  return null;
}
export async function enviarAvisoCobro(env, emisor, destino, variables) {
  let response;
  try {
    response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Messages.json`, {
      method:'POST', headers:{Authorization:`Basic ${btoa(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`)}`,'Content-Type':'application/x-www-form-urlencoded'},
      body:new URLSearchParams({From:emisor.twilio_from,To:destino,ContentSid:emisor.cobro_sid,ContentVariables:JSON.stringify(variables)}),signal:AbortSignal.timeout(8000),
    });
    const data = await response.json().catch(()=>null);
    return response.ok && /^SM[0-9a-f]{32}$/i.test(data?.sid||'') ? {estado:'aceptado',sid:data.sid} : {estado:response.ok||response.status>=500?'revisar':'fallido',error:`twilio_${response.status}`};
  } catch (_) { return {estado:'revisar',error:'resultado_incierto'}; }
}
// El ledger se reclama ANTES de la llamada. Un timeout/crash queda para revisión:
// un nuevo tick nunca reenvía un mensaje cuyo resultado se desconoce.
export async function procesarCobros(env, now = new Date()) {
  if (!cobrosActivos(env)) return;
  const hoy = fechaCobro(now), at = now.toISOString();
  await env.DB.prepare("UPDATE cobros_avisos SET estado='revisar',error='proceso_interrumpido',updated_at=? WHERE estado='en_proceso' AND updated_at<?")
    .bind(at,new Date(now.getTime()-15*60000).toISOString()).run();
  await conciliarAvisosCobro(env,at);
  const hora=Number(new Intl.DateTimeFormat('en-GB',{timeZone:COBROS_TZ,hour:'2-digit',hourCycle:'h23'}).format(now));
  // La suspensión es inmediata en las guardas; los recordatorios respetan el descanso.
  if(hora<9||hora>=20)return;
  const rows = (await env.DB.prepare(`SELECT c.*,p.enabled,p.antelacion,p.corte_automatico,p.whatsapp,p.instrucciones,t.name,t.team_whatsapp,p.version
    FROM cobros_ciclos c JOIN cobros_perfiles p ON p.tenant_id=c.tenant_id JOIN tenants t ON t.id=c.tenant_id
    WHERE p.enabled=1 AND t.active=1 AND c.pagado_en IS NULL ORDER BY c.vencimiento,c.id`).all()).results||[];
  // Cargar el ledger en bloque evita gastar consultas en cada aviso ya resuelto
  // y permite que los ticks siguientes avancen a los clientes restantes.
  const anteriores=(await env.DB.prepare(`SELECT a.ciclo_id,a.vencimiento,a.fase,a.destino,a.estado,a.error FROM cobros_avisos a
    JOIN cobros_ciclos c ON c.id=a.ciclo_id WHERE c.pagado_en IS NULL AND a.vencimiento=c.vencimiento`).all()).results||[];
  const clave=(ciclo,vencimiento,fase,destino)=>JSON.stringify([ciclo,vencimiento,fase,destino]);
  const previos=new Map(anteriores.map(a=>[clave(a.ciclo_id,a.vencimiento,a.fase,a.destino),a]));
  let emisor, procesados=0;
  for (const row of rows) {
    const {fase} = estadoCobro(row,row,hoy);
    // Esta cuota usa un aviso excepcional sólo web; no reutilizar una plantilla
    // de WhatsApp que promete el calendario normal de cinco días.
    if (!fase || !row.whatsapp || row.aviso_web_id) continue;
    const variables=variablesAvisoCobro(row,row,row.name,hoy);
    const mensaje=COBRO_TEMPLATE_BODY.replace(/\{\{(\d+)\}\}/g,(_,n)=>variables[n]);
    const destinos = destinosCobro(row.team_whatsapp);
    if (!destinos.length) destinos.push('sin_destino');
    emisor ??= await emisorCobros(env);
    for (const destino of destinos) {
      const id=crypto.randomUUID(), bloqueo=destino==='sin_destino'?'sin_destinatarios':bloqueoEmisor(env,emisor);
      const previo=previos.get(clave(row.id,row.vencimiento,fase,destino));
      if(previo&&!['pendiente','bloqueado','cancelado'].includes(previo.estado))continue;
      if(previo?.estado==='bloqueado'&&bloqueo===previo.error)continue;
      // Comparte el cron con otras tareas: como máximo cuatro trabajos nuevos
      // (incluidos bloqueados), 21 consultas propias + hasta dos conciliaciones.
      if(procesados>=4)return;
      procesados++;
      await env.DB.prepare(`INSERT INTO cobros_avisos(id,ciclo_id,vencimiento,fase,destino,estado,mensaje,error,created_at,updated_at)
        SELECT ?,?,?,?,?, ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM cobros_ciclos c JOIN cobros_perfiles p ON p.tenant_id=c.tenant_id
        WHERE c.id=? AND c.pagado_en IS NULL AND p.enabled=1 AND p.whatsapp=1 AND p.version=?) ON CONFLICT(ciclo_id,vencimiento,fase,destino) DO NOTHING`)
        .bind(id,row.id,row.vencimiento,fase,destino,bloqueo?'bloqueado':'pendiente',mensaje,bloqueo,at,at,row.id,row.version).run();
      if (bloqueo) continue;
      // Una fila bloqueada es segura para volver a evaluar: nunca se intentó enviar.
      // No se reutilizan avisos de otra fase ni un destino retirado de la ficha.
      const claim=await env.DB.prepare(`UPDATE cobros_avisos SET estado='en_proceso',mensaje=?,error=NULL,updated_at=?
        WHERE ciclo_id=? AND vencimiento=? AND fase=? AND destino=? AND estado IN ('pendiente','bloqueado','cancelado')
        AND EXISTS(SELECT 1 FROM cobros_ciclos c JOIN cobros_perfiles p ON p.tenant_id=c.tenant_id
        WHERE c.id=? AND c.pagado_en IS NULL AND p.enabled=1 AND p.whatsapp=1 AND p.version=?)`)
        .bind(mensaje,at,row.id,row.vencimiento,fase,destino,row.id,row.version).run();
      if (!claim.meta?.changes) continue;
      const actual=await env.DB.prepare(`SELECT c.pagado_en,p.enabled,p.whatsapp,p.version,t.active,t.team_whatsapp FROM cobros_ciclos c
        JOIN cobros_perfiles p ON p.tenant_id=c.tenant_id JOIN tenants t ON t.id=c.tenant_id WHERE c.id=?`).bind(row.id).first();
      if(!actual||actual.pagado_en||!actual.enabled||!actual.whatsapp||!actual.active||actual.version!==row.version||!destinosCobro(actual.team_whatsapp).includes(destino)){
        await env.DB.prepare("UPDATE cobros_avisos SET estado='cancelado',error='cuota_o_configuracion_cambiada',updated_at=? WHERE ciclo_id=? AND vencimiento=? AND fase=? AND destino=? AND estado='en_proceso'").bind(at,row.id,row.vencimiento,fase,destino).run();
        continue;
      }
      const outcome=await enviarAvisoCobro(env,emisor,destino,variables);
      await env.DB.prepare(`UPDATE cobros_avisos SET estado=?,proveedor_id=?,error=?,updated_at=? WHERE ciclo_id=? AND vencimiento=? AND fase=? AND destino=? AND estado='en_proceso'`)
        .bind(outcome.estado,outcome.sid||null,outcome.error||null,at,row.id,row.vencimiento,fase,destino).run();
    }
  }
}
// Aceptado no significa entregado. Consultar el SID sólo actualiza la evidencia;
// ningún resultado de esta consulta desencadena un nuevo envío.
export async function conciliarAvisosCobro(env,at=new Date().toISOString()) {
  if(!env.TWILIO_ACCOUNT_SID||!env.TWILIO_AUTH_TOKEN)return;
  const rows=(await env.DB.prepare("SELECT id,proveedor_id FROM cobros_avisos WHERE estado='aceptado' AND proveedor_id IS NOT NULL ORDER BY updated_at LIMIT 2").all()).results||[];
  await Promise.all(rows.map(async row=>{
    if(!/^SM[0-9a-f]{32}$/i.test(row.proveedor_id))return;
    try{
      const r=await fetch(`https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Messages/${row.proveedor_id}.json`,{headers:{Authorization:`Basic ${btoa(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`)}`},signal:AbortSignal.timeout(3000)});
      if(!r.ok)return;const data=await r.json();
      const estado=['delivered','read'].includes(data.status)?'entregado':['failed','undelivered','canceled'].includes(data.status)?'fallido':'aceptado';
      await env.DB.prepare("UPDATE cobros_avisos SET estado=?,error=?,updated_at=? WHERE id=? AND estado='aceptado'")
        .bind(estado,estado==='fallido'?`twilio_${Number(data.error_code)||data.status}`:null,at,row.id).run();
    }catch(_){/* Sigue aceptado; sin inferir entrega ni reenviar. */}
  }));
}
