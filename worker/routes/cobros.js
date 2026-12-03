import { Hono } from 'hono';
import { HttpError,json,NO_STORE,readJson } from '../app.js';
import { esSocio,partesAdmin } from '../middleware.js';
import { uuid,idempotente,huella,auditoria } from '../gestion-financiera.js';
import { cobrosActivos,fechaCobro,fechaValida,fechaCorteCobro,siguienteVencimiento,estadoCobro,avisoCobro,destinosCobro,emisorCobros,bloqueoEmisor } from '../cobros.js';

export const cobros=new Hono();
const BASE='/api/admin/cobros';
const fail=code=>{throw new HttpError(400,code);};
function gestor(env,scope){if(!esSocio(env,scope))throw new HttpError(403,'not_authorized');}
function solo(body,campos){if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(k=>!campos.includes(k)))fail('cobros_campo_invalido');}
const bit=v=>[true,false,0,1].includes(v)?Number(Boolean(v)):fail('cobros_campo_invalido');
function importe(v){return v==null?null:Number.isSafeInteger(v)&&v>0&&v<=1e12?v:fail('importe_invalido');}
function texto(v,max){if(typeof v!=='string'||v.length>max)fail('cobros_campo_invalido');return v.trim();}
function version(v){if(!Number.isSafeInteger(v)||v<0)fail('version_invalida');return v;}
async function operacion(env,opts,fn){try{return await idempotente(env,opts,fn);}catch(e){if(String(e.message).includes('cobros_version_conflict'))throw new HttpError(409,'version_conflicto');if(String(e.message).includes('cobros_manual_conflict'))throw new HttpError(409,'corte_manual_activo');throw e;}}
const lock=(env,id,tenantId,v)=>env.DB.prepare('INSERT INTO cobros_operaciones(id,tenant_id,version) VALUES (?,?,?)').bind(id,tenantId,v);
function resumenFicha(env,tenant,perfil,ciclo,ciclos,avisos,privado=false,servicio=null){
  let estado=estadoCobro(perfil,ciclo,fechaCobro(),cobrosActivos(env));
  const manual=Boolean(servicio?.suspendido && cobrosActivos(env));
  const suspension_origen=manual?'manual':estado.suspendido?'automatico':null;
  if(manual)estado={...estado,estado:'suspendido',suspendido:true};
  const publico=c=>c?{id:c.id,vencimiento:c.vencimiento,importe:c.importe,moneda:c.moneda,pagado_en:c.pagado_en,corte_diferido:c.corte_diferido,aviso_web_id:c.aviso_web_id,aviso_web_texto:c.aviso_web_texto,aviso_web_publicado_en:c.aviso_web_publicado_en}:null;
  return {tenant_id:tenant.id,nombre:tenant.name,perfil,ciclo:privado?publico(ciclo):ciclo,historial:ciclos.map(c=>privado?publico(c):c),...estado,
    servicio:servicio?(privado?{suspendido:servicio.suspendido}:servicio):null,suspension_origen,
    mensaje:manual?'El servicio está suspendido por Velai. Puedes consultar tu información en el panel. Contacta con Velai para revisar la reactivación.':estado.fase?avisoCobro(perfil,ciclo,tenant.name,fechaCobro(),cobrosActivos(env)):null,
    ...(privado?{}:{destinatarios:destinosCobro(tenant.team_whatsapp),avisos}),automatizacion:cobrosActivos(env)};
}
export async function fichaCobro(env,tenantId,{privado=false}={}){
  const tenant=await env.DB.prepare('SELECT id,name,team_whatsapp FROM tenants WHERE id=?').bind(tenantId).first();
  if(!tenant)throw new HttpError(404,'not_found');
  const perfil=await env.DB.prepare('SELECT * FROM cobros_perfiles WHERE tenant_id=?').bind(tenantId).first();
  const ciclos=(await env.DB.prepare('SELECT * FROM cobros_ciclos WHERE tenant_id=? ORDER BY vencimiento DESC LIMIT 60').bind(tenantId).all()).results||[];
  // El pendiente no se busca en una ventana de historial: un impago antiguo no desaparece.
  const ciclo=await env.DB.prepare('SELECT * FROM cobros_ciclos WHERE tenant_id=? AND pagado_en IS NULL').bind(tenantId).first();
  const avisos=privado?[]:(await env.DB.prepare(`SELECT a.* FROM cobros_avisos a JOIN cobros_ciclos c ON c.id=a.ciclo_id WHERE c.tenant_id=? ORDER BY a.created_at DESC LIMIT 50`).bind(tenantId).all()).results||[];
  const servicio=await env.DB.prepare('SELECT * FROM cobros_servicio WHERE tenant_id=?').bind(tenantId).first();
  return resumenFicha(env,tenant,perfil,ciclo,ciclos,avisos,privado,servicio);
}

// Única apertura al cliente; tenant sale del scope, jamás del body o la URL.
cobros.get(`${BASE}/mio`,async c=>{
  const {env,scope}=partesAdmin(c);
  if(scope.role!=='cliente'||!scope.tenantId)throw new HttpError(403,'not_authorized');
  return json({item:await fichaCobro(env,scope.tenantId,{privado:true})},200,NO_STORE);
});
cobros.get(BASE,async c=>{
  const {env,scope}=partesAdmin(c);gestor(env,scope);
  // Seis consultas en total, independientemente de cuántos clientes haya.
  const data=await env.DB.batch([
    env.DB.prepare('SELECT id,name,team_whatsapp FROM tenants ORDER BY name'),
    env.DB.prepare('SELECT * FROM cobros_perfiles'),
    env.DB.prepare(`SELECT * FROM(SELECT c.*,ROW_NUMBER() OVER(PARTITION BY tenant_id ORDER BY vencimiento DESC) AS posicion FROM cobros_ciclos c) WHERE posicion<=60 OR pagado_en IS NULL ORDER BY vencimiento DESC`),
    env.DB.prepare(`SELECT * FROM(SELECT a.*,c.tenant_id,ROW_NUMBER() OVER(PARTITION BY c.tenant_id ORDER BY a.created_at DESC) AS posicion FROM cobros_avisos a JOIN cobros_ciclos c ON c.id=a.ciclo_id) WHERE posicion<=50 ORDER BY created_at DESC`),
    env.DB.prepare('SELECT * FROM cobros_servicio'),
  ]);
  const agrupar=rows=>{const m=new Map();for(const {posicion,...r} of rows){if(!m.has(r.tenant_id))m.set(r.tenant_id,[]);m.get(r.tenant_id).push(r);}return m;};
  const perfiles=new Map((data[1].results||[]).map(p=>[p.tenant_id,p])),ciclos=agrupar(data[2].results||[]),avisos=agrupar(data[3].results||[]);
  const servicios=new Map((data[4].results||[]).map(s=>[s.tenant_id,s]));
  const items=(data[0].results||[]).map(t=>{const history=ciclos.get(t.id)||[];return resumenFicha(env,t,perfiles.get(t.id)||null,history.find(x=>!x.pagado_en)||null,history,avisos.get(t.id)||[],false,servicios.get(t.id)||null);});
  const emisor=await emisorCobros(env);
  return json({items,automatizacion:cobrosActivos(env),whatsapp_bloqueo:bloqueoEmisor(env,emisor)},200,NO_STORE);
});
cobros.post(`${BASE}/:id/mensual`,async c=>{
  const {env,scope}=partesAdmin(c);gestor(env,scope);
  const tenantId=uuid(c.req.param('id')),b=await readJson(c.req.raw,2000);
  solo(b,['id','version','enabled']);
  const id=uuid(b.id),v=version(b.version),enabled=bit(b.enabled),now=new Date().toISOString();
  await operacion(env,{id,ruta:`cobros/${tenantId}/mensual`,huella:await huella({version:v,enabled}),actor:scope.email,now},async()=>{
    if(!await env.DB.prepare('SELECT tenant_id FROM cobros_perfiles WHERE tenant_id=?').bind(tenantId).first())throw new HttpError(409,'cobro_sin_configurar');
    return [lock(env,id,tenantId,v),
      env.DB.prepare('UPDATE cobros_perfiles SET enabled=?,version=version+1,updated_at=? WHERE tenant_id=?').bind(enabled,now,tenantId),
      env.DB.prepare(`UPDATE cobros_avisos SET estado='cancelado',error='validacion_mensual_cambiada',updated_at=? WHERE estado IN ('pendiente','bloqueado') AND ciclo_id IN(SELECT id FROM cobros_ciclos WHERE tenant_id=?)`).bind(now,tenantId),
      auditoria(env,{actor:scope.email,accion:'cobros_mensual',objeto_tipo:'tenant',objeto_id:tenantId,detalle:{enabled},now})];
  });
  return json({ok:true,item:await fichaCobro(env,tenantId)},200,NO_STORE);
});
cobros.post(`${BASE}/:id/aviso-web`,async c=>{
  const {env,scope}=partesAdmin(c);gestor(env,scope);
  const tenantId=uuid(c.req.param('id')),b=await readJson(c.req.raw,4000);
  solo(b,['id','version','ciclo_id','corte','mensaje']);
  const id=uuid(b.id),v=version(b.version),cicloId=uuid(b.ciclo_id),mensaje=texto(b.mensaje||'',500),now=new Date().toISOString();
  if(!fechaValida(b.corte)||b.corte>'2100-12-31')fail('corte_futuro_requerido');
  await operacion(env,{id,ruta:`cobros/${tenantId}/aviso-web`,huella:await huella({version:v,cicloId,corte:b.corte,mensaje}),actor:scope.email,now},async()=>{
    if(b.corte<=fechaCobro())fail('corte_futuro_requerido');
    if(!cobrosActivos(env))throw new HttpError(409,'cobros_inactivos');
    const ciclo=await env.DB.prepare('SELECT * FROM cobros_ciclos WHERE id=? AND tenant_id=? AND pagado_en IS NULL').bind(cicloId,tenantId).first();
    if(!ciclo)throw new HttpError(409,'cuota_pendiente_requerida');
    if(ciclo.vencimiento>=fechaCobro())fail('cuota_vencida_requerida');
    if(b.corte<fechaCorteCobro(ciclo))fail('no_acortar_plazo');
    const manual=await env.DB.prepare('SELECT suspendido FROM cobros_servicio WHERE tenant_id=?').bind(tenantId).first();
    if(manual?.suspendido)throw new HttpError(409,'corte_manual_activo');
    const antes=await env.DB.prepare('SELECT enabled,corte_automatico FROM cobros_perfiles WHERE tenant_id=?').bind(tenantId).first();
    return [lock(env,id,tenantId,v),
      // Activación y prórroga en el mismo batch: nunca hay una ventana con la
      // fecha antigua armada. La fecha de vencimiento y el día mensual se conservan.
      env.DB.prepare('UPDATE cobros_ciclos SET corte_diferido=?,aviso_web_id=?,aviso_web_texto=?,aviso_web_publicado_en=? WHERE id=? AND tenant_id=? AND pagado_en IS NULL').bind(b.corte,id,mensaje,now,cicloId,tenantId),
      env.DB.prepare('UPDATE cobros_perfiles SET enabled=1,corte_automatico=1,version=version+1,updated_at=? WHERE tenant_id=?').bind(now,tenantId),
      env.DB.prepare("UPDATE cobros_avisos SET estado='cancelado',error='aviso_solo_web',updated_at=? WHERE ciclo_id=? AND estado IN ('pendiente','bloqueado')").bind(now,cicloId),
      auditoria(env,{actor:scope.email,accion:'cobros_aviso_web',objeto_tipo:'tenant',objeto_id:tenantId,detalle:{ciclo_id:cicloId,vencimiento:ciclo.vencimiento,corte:b.corte,mensaje,antes,despues:{enabled:1,corte_automatico:1}},now})];
  });
  return json({ok:true,item:await fichaCobro(env,tenantId)},200,NO_STORE);
});
cobros.post(`${BASE}/:id/servicio`,async c=>{
  const {env,scope}=partesAdmin(c);gestor(env,scope);
  const tenantId=uuid(c.req.param('id')),b=await readJson(c.req.raw,3000);
  solo(b,['id','version','suspendido','motivo']);
  const id=uuid(b.id),v=version(b.version),suspendido=bit(b.suspendido),motivo=texto(b.motivo||'',300),now=new Date().toISOString();
  if(suspendido&&!motivo)fail('corte_motivo_requerido');
  await operacion(env,{id,ruta:`cobros/${tenantId}/servicio`,huella:await huella({version:v,suspendido,motivo}),actor:scope.email,now},async()=>{
    if(suspendido&&!cobrosActivos(env))throw new HttpError(409,'cobros_inactivos');
    if(!await env.DB.prepare('SELECT id FROM tenants WHERE id=?').bind(tenantId).first())throw new HttpError(404,'not_found');
    return [env.DB.prepare('INSERT INTO cobros_servicio_operaciones(id,tenant_id,version) VALUES(?,?,?)').bind(id,tenantId,v),
      env.DB.prepare(`INSERT INTO cobros_servicio(tenant_id,suspendido,motivo,version,updated_at,updated_by) VALUES(?,?,?,1,?,?)
        ON CONFLICT(tenant_id) DO UPDATE SET suspendido=excluded.suspendido,motivo=excluded.motivo,version=cobros_servicio.version+1,updated_at=excluded.updated_at,updated_by=excluded.updated_by`).bind(tenantId,suspendido,motivo,now,scope.email),
      auditoria(env,{actor:scope.email,accion:suspendido?'cobros_corte_manual':'cobros_reactivar_manual',objeto_tipo:'tenant',objeto_id:tenantId,detalle:{suspendido,motivo},now})];
  });
  return json({ok:true,item:await fichaCobro(env,tenantId)},200,NO_STORE);
});
cobros.post(`${BASE}/:id/configurar`,async c=>{
  const {env,scope}=partesAdmin(c);gestor(env,scope);
  const tenantId=uuid(c.req.param('id')), b=await readJson(c.req.raw,8000);
  solo(b,['id','version','enabled','vencimiento','dia','antelacion','corte_automatico','whatsapp','importe','moneda','instrucciones']);
  const id=uuid(b.id),v=version(b.version),now=new Date().toISOString();
  if(!fechaValida(b.vencimiento)||b.vencimiento<'2025-01-01'||b.vencimiento>'2100-12-31')fail('fecha_invalida');
  if(!Number.isInteger(b.dia)||b.dia<1||b.dia>31||![2,3].includes(b.antelacion)||!['EUR','COP','USD'].includes(b.moneda))fail('cobros_campo_invalido');
  const p={enabled:bit(b.enabled),dia:b.dia,antelacion:b.antelacion,corte_automatico:bit(b.corte_automatico),whatsapp:bit(b.whatsapp),importe:importe(b.importe),moneda:b.moneda,instrucciones:texto(b.instrucciones||'',700),vencimiento:b.vencimiento};
  if(!await env.DB.prepare('SELECT id FROM tenants WHERE id=?').bind(tenantId).first())throw new HttpError(404,'not_found');
  await operacion(env,{id,ruta:`cobros/${tenantId}/configurar`,huella:await huella({version:v,...p}),actor:scope.email,now},async()=>{
    const pendiente=await env.DB.prepare('SELECT id FROM cobros_ciclos WHERE tenant_id=? AND pagado_en IS NULL').bind(tenantId).first();
    return [lock(env,id,tenantId,v),env.DB.prepare(`INSERT INTO cobros_perfiles(tenant_id,enabled,dia,antelacion,corte_automatico,whatsapp,importe,moneda,instrucciones,version,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,1,?) ON CONFLICT(tenant_id) DO UPDATE SET enabled=excluded.enabled,dia=excluded.dia,antelacion=excluded.antelacion,
      corte_automatico=excluded.corte_automatico,whatsapp=excluded.whatsapp,importe=excluded.importe,moneda=excluded.moneda,instrucciones=excluded.instrucciones,version=cobros_perfiles.version+1,updated_at=excluded.updated_at`)
      .bind(tenantId,p.enabled,p.dia,p.antelacion,p.corte_automatico,p.whatsapp,p.importe,p.moneda,p.instrucciones,now),
    pendiente?env.DB.prepare(`UPDATE cobros_ciclos SET corte_diferido=CASE WHEN vencimiento=? THEN corte_diferido ELSE NULL END,
      aviso_web_id=CASE WHEN vencimiento=? THEN aviso_web_id ELSE NULL END,aviso_web_texto=CASE WHEN vencimiento=? THEN aviso_web_texto ELSE NULL END,
      aviso_web_publicado_en=CASE WHEN vencimiento=? THEN aviso_web_publicado_en ELSE NULL END,vencimiento=?,importe=?,moneda=? WHERE id=? AND pagado_en IS NULL`)
      .bind(p.vencimiento,p.vencimiento,p.vencimiento,p.vencimiento,p.vencimiento,p.importe,p.moneda,pendiente.id)
      :env.DB.prepare('INSERT INTO cobros_ciclos(id,tenant_id,vencimiento,importe,moneda,created_at) VALUES(?,?,?,?,?,?)').bind(crypto.randomUUID(),tenantId,p.vencimiento,p.importe,p.moneda,now),
    // Los avisos aún no intentados se invalidan al cambiar fechas/configuración.
    env.DB.prepare(`UPDATE cobros_avisos SET estado='cancelado',error='configuracion_cambiada',updated_at=? WHERE estado IN ('pendiente','bloqueado') AND ciclo_id IN(SELECT id FROM cobros_ciclos WHERE tenant_id=?)`).bind(now,tenantId),
    auditoria(env,{actor:scope.email,accion:'cobros_configurar',objeto_tipo:'tenant',objeto_id:tenantId,detalle:p,now})];
  });
  return json({ok:true,item:await fichaCobro(env,tenantId)},200,NO_STORE);
});
cobros.post(`${BASE}/:id/pago`,async c=>{
  const {env,scope}=partesAdmin(c);gestor(env,scope);
  const tenantId=uuid(c.req.param('id')), b=await readJson(c.req.raw,4000);
  solo(b,['id','version','ciclo_id','fecha','referencia']);
  const id=uuid(b.id),v=version(b.version),cicloId=uuid(b.ciclo_id),referencia=texto(b.referencia||'',300),now=new Date().toISOString();
  if(!fechaValida(b.fecha)||b.fecha>fechaCobro()||b.fecha<'2025-01-01')fail('fecha_invalida');
  await operacion(env,{id,ruta:`cobros/${tenantId}/pago`,huella:await huella({version:v,cicloId,fecha:b.fecha,referencia}),actor:scope.email,now},async()=>{
    const perfil=await env.DB.prepare('SELECT * FROM cobros_perfiles WHERE tenant_id=?').bind(tenantId).first();
    const ciclo=await env.DB.prepare('SELECT * FROM cobros_ciclos WHERE id=? AND tenant_id=?').bind(cicloId,tenantId).first();
    if(!perfil||!ciclo)throw new HttpError(404,'not_found');
    if(ciclo.pagado_en)throw new HttpError(409,'cobro_ya_pagado');
    const next=siguienteVencimiento(ciclo.vencimiento,perfil.dia);
    return [lock(env,id,tenantId,v),
      env.DB.prepare('UPDATE cobros_ciclos SET pagado_en=?,pago_id=?,referencia=?,registrado_por=? WHERE id=? AND pagado_en IS NULL').bind(b.fecha,id,referencia,scope.email,cicloId),
      env.DB.prepare('UPDATE cobros_perfiles SET version=version+1,updated_at=? WHERE tenant_id=?').bind(now,tenantId),
      env.DB.prepare('INSERT INTO cobros_ciclos(id,tenant_id,vencimiento,importe,moneda,created_at) VALUES(?,?,?,?,?,?)').bind(crypto.randomUUID(),tenantId,next,perfil.importe,perfil.moneda,now),
      env.DB.prepare(`UPDATE cobros_avisos SET estado='cancelado',error='cuota_pagada',updated_at=? WHERE ciclo_id=? AND estado IN ('pendiente','bloqueado')`).bind(now,cicloId),
      auditoria(env,{actor:scope.email,accion:'cobros_pago',objeto_tipo:'tenant',objeto_id:tenantId,detalle:{ciclo_id:cicloId,fecha:b.fecha,referencia,siguiente:next},now})];
  });
  return json({ok:true,item:await fichaCobro(env,tenantId)},200,NO_STORE);
});
