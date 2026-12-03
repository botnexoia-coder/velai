import { Hono } from 'hono';
import { partesAdmin,scopeClause } from '../middleware.js';
import { HttpError,json,NO_STORE,readJson,UUID_RE } from '../app.js';
import { cobrosActivos,fechaCobro,sumarDias,avisoCobro,estadoCobro } from '../cobros.js';

export const notificaciones=new Hono();
const BASE='/api/admin/notificaciones';
function cliente(scope){
  if(scope.role!=='cliente'||!UUID_RE.test(scope.tenantId||'')||!scope.email)throw new HttpError(403,'not_authorized');
  return String(scope.email).trim().toLowerCase();
}
// Los eventos se leen de sus fuentes reales: no se duplican leads/citas ni se
// disparan proveedores. La lectura de la campana no marca la bandeja como leída.
export async function obtenerNotificaciones(env,scope){
  const email=cliente(scope),now=new Date(),cutoff=new Date(now.getTime()-30*86400000).toISOString();
  const sc=scopeClause(scope,'l'),cv=scopeClause(scope,'c');
  const queries=[
    env.DB.prepare(`SELECT l.id,l.created_at,l.name FROM leads l WHERE 1=1${sc.sql} AND l.created_at>=? AND l.expires_at>? AND l.status NOT IN ('spam','lost') ORDER BY l.created_at DESC,l.id DESC LIMIT 50`).bind(...sc.args,cutoff,now.toISOString()),
    env.DB.prepare(`SELECT c.id,c.started_at,c.channel FROM conversations c WHERE 1=1${cv.sql} AND c.started_at>=? AND c.expires_at>? AND c.demo='' AND c.msgs>0 ORDER BY c.started_at DESC,c.id DESC LIMIT 50`).bind(...cv.args,cutoff,now.toISOString()),
  ];
  let citas=-1,editorial=-1,cobro=-1;
  if(scope.modulos?.includes('calendario')){
    citas=queries.length;queries.push(env.DB.prepare("SELECT id,created_at,starts_at,timezone FROM appointments WHERE tenant_id=? AND created_at>=? AND status='confirmed' ORDER BY created_at DESC,id DESC LIMIT 50").bind(scope.tenantId,cutoff));
    editorial=queries.length;queries.push(env.DB.prepare('SELECT id,created_at,fecha,titulo FROM tenant_editorial WHERE tenant_id=? AND created_at>=? ORDER BY created_at DESC,id DESC LIMIT 50').bind(scope.tenantId,cutoff));
  }
  if(cobrosActivos(env)){
    cobro=queries.length;queries.push(env.DB.prepare(`SELECT c.*,p.enabled,p.corte_automatico,p.antelacion,p.instrucciones,t.name FROM cobros_ciclos c
      JOIN cobros_perfiles p ON p.tenant_id=c.tenant_id JOIN tenants t ON t.id=c.tenant_id
      WHERE c.tenant_id=? AND p.enabled=1 AND c.pagado_en IS NULL AND c.vencimiento<?`).bind(scope.tenantId,fechaCobro(now)));
  }
  const data=await env.DB.batch(queries),rows=i=>i<0?[]:data[i]?.results||[];
  const items=rows(0).map(x=>({id:`lead:${x.id}`,tipo:'lead',titulo:'Lead nuevo',detalle:x.name?`Nuevo contacto: ${x.name}`:'Has recibido un nuevo contacto.',fecha:x.created_at,url:`/leads?lead=${encodeURIComponent(x.id)}`}));
  for(const x of rows(1))items.push({id:`conversacion:${x.id}`,tipo:'conversacion',titulo:'Conversación nueva',detalle:`Nueva conversación por ${{web:'la web',whatsapp:'WhatsApp',messenger:'Facebook Messenger'}[x.channel]||'un canal del negocio'}.`,fecha:x.started_at,url:`/conversaciones?conversation=${encodeURIComponent(x.id)}`});
  for(const x of rows(citas)){
    let dia,cuando;try{const d=new Date(x.starts_at),tz=x.timezone||'Europe/Madrid';dia=new Intl.DateTimeFormat('en-CA',{timeZone:tz,year:'numeric',month:'2-digit',day:'2-digit'}).format(d);cuando=new Intl.DateTimeFormat('es-ES',{dateStyle:'short',timeStyle:'short',timeZone:tz}).format(d);}catch{continue;}
    items.push({id:`cita:${x.id}`,tipo:'cita',titulo:'Cita nueva',detalle:`Se ha agendado una cita para el ${cuando}.`,fecha:x.created_at,url:`/calendario?seccion=citas&dia=${dia}`});
  }
  for(const x of rows(editorial))items.push({id:`calendario:${x.id}`,tipo:'calendario',titulo:'Nueva entrada en el calendario',detalle:`${x.titulo} · ${x.fecha.split('-').reverse().join('/')}`,fecha:x.created_at,url:`/calendario?seccion=editorial&dia=${x.fecha}`});
  // Normalizar también timestamps SQLite antiguos antes de ordenar y enviarlos
  // a Safari/iOS, que no admite todas las variantes con espacio y sin zona.
  for(const item of items){let raw=String(item.fecha).replace(' ','T');if(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(raw))raw+='Z';const ms=Date.parse(raw);item.fecha=Number.isFinite(ms)?new Date(ms).toISOString():null;}
  const valid=items.filter(x=>x.fecha);
  valid.sort((a,b)=>b.fecha.localeCompare(a.fecha)||a.id.localeCompare(b.id));
  // El impago vigente no desaparece por antigüedad o volumen de conversaciones.
  for(const x of rows(cobro)){const suspendido=estadoCobro(x,x,fechaCobro(now),true).suspendido;valid.unshift({id:`cobro:${x.id}:${x.vencimiento}:${x.aviso_web_id||'normal'}:${suspendido?'suspendido':'vencido'}`,tipo:'cobro',titulo:suspendido?'Servicio suspendido por cobro':'Cuota vencida',detalle:avisoCobro(x,x,x.name,fechaCobro(now),true),fecha:x.aviso_web_publicado_en||sumarDias(x.vencimiento,1),url:'/mis-pagos'});}
  const selected=valid.slice(0,50);
  // Sólo se consultan las lecturas de estos avisos, no el historial completo del usuario.
  const leidas=new Set(selected.length?(await env.DB.prepare(`SELECT notificacion_id FROM panel_notificaciones_leidas WHERE tenant_id=? AND email=? AND notificacion_id IN (${selected.map(()=>'?').join(',')})`).bind(scope.tenantId,email,...selected.map(x=>x.id)).all()).results?.map(x=>x.notificacion_id)||[]:[]);
  for(const item of selected)item.leida=leidas.has(item.id);
  return {items:selected,sin_leer:selected.filter(x=>!x.leida).length,limite:50,ventana_dias:30};
}
notificaciones.get(BASE,async c=>{
  const{env,scope}=partesAdmin(c);cliente(scope);
  return json(await obtenerNotificaciones(env,scope),200,NO_STORE);
});
notificaciones.post(`${BASE}/leidas`,async c=>{
  const{env,scope}=partesAdmin(c),email=cliente(scope),b=await readJson(c.req.raw,12000);
  if(!b||Object.keys(b).some(k=>k!=='ids')||!Array.isArray(b.ids)||b.ids.length<1||b.ids.length>50||b.ids.some(x=>typeof x!=='string'||x.length>180))throw new HttpError(400,'notificaciones_invalidas');
  const requested=[...new Set(b.ids)],feed=await obtenerNotificaciones(env,scope),allowed=new Set(feed.items.map(x=>x.id));
  const ids=requested.filter(x=>allowed.has(x));
  // Un aviso resuelto o desplazado del límite no impide leer los demás. Nunca
  // se acusa ni se guarda como leído un ID que no pertenezca al feed actual.
  if(!ids.length)throw new HttpError(400,'notificacion_no_disponible');
  const now=new Date().toISOString();
  // Una escritura, como máximo 53 parámetros, incluso al marcar cincuenta avisos.
  const source=ids.map((_id,i)=>i?'SELECT ?':'SELECT ? AS id').join(' UNION ALL ');
  await env.DB.prepare(`INSERT INTO panel_notificaciones_leidas(tenant_id,email,notificacion_id,leida_en)
    SELECT ?,?,id,? FROM (${source}) WHERE 1 ON CONFLICT(tenant_id,email,notificacion_id) DO NOTHING`)
    .bind(scope.tenantId,email,now,...ids).run();
  return json({ok:true,leidas:ids},200,NO_STORE);
});
