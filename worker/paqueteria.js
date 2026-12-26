import { Hono } from 'hono';
import { partesAdmin, esSocio } from './middleware.js';
import { HttpError, json, NO_STORE, readJson } from './app.js';
import { fail, uuid, uuidOpcional, fechaCivil, entero, enumValor, texto, soloCampos, versionDe, auditoria, huella, idempotente } from './gestion-financiera.js';

export const paqueteria = new Hono();
const BASE='/api/admin/gestion/paqueteria';
const TABLE='g_paqueteria_jornadas';
const FIELDS=['fecha','tercero_id','empresa','conductor_id','conductor','ruta','modalidad','tarifa','paquetes','facturado','cobrado','coste','pagado','nota','archivada'];
const SELECT=`id,fecha,tercero_id,empresa,empresa_clave,conductor_id,conductor,conductor_clave,ruta,modalidad,tarifa,paquetes,generado,facturado,cobrado,coste,pagado,nota,archivada,version,(SELECT f.factura_id FROM g_paqueteria_factura_fuentes f JOIN g_facturas v ON v.id=f.factura_id WHERE f.jornada_id=g_paqueteria_jornadas.id AND f.released_at IS NULL AND v.estado='borrador') AS borrador_factura_id,(SELECT f.factura_id FROM g_paqueteria_factura_fuentes f JOIN g_facturas v ON v.id=f.factura_id WHERE f.jornada_id=g_paqueteria_jornadas.id AND f.released_at IS NULL AND v.estado<>'borrador') AS factura_vinculada_id`;
function abrir(c) {
 const partes=partesAdmin(c);
 if (!esSocio(partes.env,partes.scope)) throw new HttpError(403,'not_authorized');
 return {...partes,now:new Date().toISOString()};
}
async function body(request) {
 const b=await readJson(request,16000);
 if (!b||typeof b!=='object'||Array.isArray(b)) fail('cuerpo_invalido');
 return b;
}
const dinero=(v,code,nullable=true)=>v==null&&nullable?null:entero(v,{max:1000000000,code});
const claveNombre=v=>v.normalize('NFKC').toLocaleLowerCase('es').trim().replace(/\s+/gu,' ');
function mesValido(v) {
 if(typeof v!=='string'||!/^\d{4}-(0[1-9]|1[0-2])$/.test(v)||v<'2000-01'||v>'2100-12') fail('mes_invalido');
 return v;
}
async function row(env,id) {
 const item=await env.DB.prepare(`SELECT ${SELECT} FROM ${TABLE} WHERE id=?`).bind(id).first();
 if(!item) throw new HttpError(404,'not_found');
 return item;
}
const rutaId=c=>{const id=c.req.param('id');try{return uuid(id);}catch{throw new HttpError(404,'not_found');}};
function validar(b,old=null) {
 const pick=(k,def=null)=>b[k]===undefined?(old?old[k]:def):b[k];
 const d={
  fecha:fechaCivil(pick('fecha')),
  tercero_id:uuidOpcional(pick('tercero_id'),'empresa_invalida'),
  empresa:texto(pick('empresa'),160,'empresa_invalida',{opcional:true}),
  conductor_id:uuidOpcional(pick('conductor_id'),'conductor_invalido'),
  conductor:texto(pick('conductor'),120,'conductor_invalido',{opcional:true}),
  ruta:texto(pick('ruta'),160,'ruta_invalida',{opcional:true}),
  modalidad:enumValor(pick('modalidad','jornada'),['jornada','paquete'],'modalidad_invalida'),
  tarifa:dinero(pick('tarifa'),'tarifa_invalida'),
  paquetes:pick('paquetes')==null?null:entero(pick('paquetes'),{max:1000000,code:'paquetes_invalido'}),
  facturado:dinero(pick('facturado',0),'facturado_invalido',false),
  cobrado:dinero(pick('cobrado'),'cobrado_invalido'),
  coste:dinero(pick('coste'),'coste_invalido'),
  pagado:dinero(pick('pagado'),'pagado_invalido'),
  nota:texto(pick('nota'),500,'nota_invalida',{opcional:true}),
  archivada:entero(pick('archivada',0),{max:1,code:'archivada_invalida'})
 };
 if(!d.tercero_id&&!d.empresa) fail('empresa_invalida');
 if(!d.conductor_id&&!d.conductor) fail('conductor_invalido');
 if(d.modalidad==='paquete'&&d.paquetes===null) fail('paquetes_requeridos');
 d.generado=d.tarifa===null?null:entero(d.tarifa*(d.modalidad==='jornada'?1:d.paquetes),{max:1000000000,code:'generado_invalido'});
 if(d.generado!==null&&(d.facturado>d.generado||d.cobrado!==null&&d.cobrado>d.generado)) fail('importe_supera_generado');
 if(d.coste!==null&&d.pagado!==null&&d.pagado>d.coste) fail('pago_supera_coste');
 return d;
}
async function referencias(env,d,old=null) {
 // Conservar nombre histórico si el vínculo no cambió; si se selecciona una
 // ficha, únicamente se toma su nombre del catálogo, nunca lo que envía el navegador.
 if(d.tercero_id){
  if(old?.tercero_id===d.tercero_id) d.empresa=old.empresa;
  else {
   const t=await env.DB.prepare("SELECT nombre,rol FROM g_terceros WHERE id=?").bind(d.tercero_id).first();
   if(!t||!['cliente','ambos','sin_clasificar'].includes(t.rol)) fail('empresa_invalida');
   d.empresa=t.nombre;
  }
 }
 if(d.conductor_id){
  if(old?.conductor_id===d.conductor_id) d.conductor=old.conductor;
  else {
   const t=await env.DB.prepare('SELECT nombre FROM g_conductores WHERE id=?').bind(d.conductor_id).first();
   if(!t) fail('conductor_invalido');
   d.conductor=t.nombre;
  }
 }
 d.empresa_clave=d.tercero_id?'id:'+d.tercero_id:'nombre:'+claveNombre(d.empresa);
 d.conductor_clave=d.conductor_id?'id:'+d.conductor_id:'nombre:'+claveNombre(d.conductor);
 return d;
}
const COLS=[...FIELDS,'generado','empresa_clave','conductor_clave'];
paqueteria.get(BASE,async c=>{
 const {env,url}=abrir(c);
 const mes=mesValido(url.searchParams.get('mes'));
 const archivadas=url.searchParams.get('archivadas')==='1';
 const records=(await env.DB.prepare(`SELECT ${SELECT} FROM ${TABLE} WHERE fecha>=? AND fecha<=? ${archivadas?'':'AND archivada=0'} ORDER BY fecha,id LIMIT 2001`).bind(mes+'-01',mes+'-31').all()).results;
 if(records.length>2000) fail('demasiadas_jornadas',409);
 return json({items:records},200,NO_STORE);
});
paqueteria.post(BASE,async c=>{
 const {env,request,actor,now}=abrir(c),b=await body(request);
 soloCampos(b,['id',...FIELDS.filter(k=>k!=='archivada')]);
 const id=uuid(b.id),d=validar(b);
 const {repetida}=await idempotente(env,{id,ruta:'paqueteria-alta',huella:await huella(d),actor,now},async()=>{
  await referencias(env,d);
  return [env.DB.prepare(`INSERT INTO ${TABLE} (id,${COLS.join(',')},created_by,created_at,updated_at) VALUES (${Array(1+COLS.length+3).fill('?').join(',')})`).bind(id,...COLS.map(k=>d[k]),actor,now,now),
   auditoria(env,{actor,accion:'paqueteria_alta',objeto_tipo:'paqueteria_jornada',objeto_id:id,detalle:{datos:d},now})];
 });
 return json({item:await row(env,id)},repetida?200:201,NO_STORE);
});
paqueteria.patch(BASE+'/:id',async c=>{
 const {env,request,actor,now}=abrir(c),id=rutaId(c),b=await body(request);
 soloCampos(b,['version','operacion_id',...FIELDS]);
 const version=versionDe(b),operacion=uuid(b.operacion_id,'operacion_invalida');
 const {repetida}=await idempotente(env,{id:operacion,ruta:'paqueteria-cambio:'+id,huella:await huella(b),actor,now,resultado_id:id},async()=>{
  const old=await row(env,id);
  if(version!==old.version) fail('version_conflicto',409);
  const d=await referencias(env,validar(b,old),old);
  const campos=COLS.filter(k=>old[k]!==d[k]);
  if((old.borrador_factura_id||old.factura_vinculada_id)&&campos.some(k=>['fecha','tercero_id','empresa','empresa_clave','ruta','modalidad','tarifa','paquetes','generado','facturado','archivada'].includes(k)))fail('paqueteria_jornada_reservada',409);
  // Trigger exige versión siguiente incluso si dos sesiones llegan a la vez;
  // el batch de idempotencia/auditoría se revierte entero si perdió la carrera.
  return [env.DB.prepare(`UPDATE ${TABLE} SET ${COLS.map(k=>k+'=?').join(',')},version=?,updated_at=? WHERE id=?`).bind(...COLS.map(k=>d[k]),version+1,now,id),
   auditoria(env,{actor,accion:'paqueteria_cambio',objeto_tipo:'paqueteria_jornada',objeto_id:id,detalle:{campos,antes:Object.fromEntries(campos.map(k=>[k,old[k]])),despues:Object.fromEntries(campos.map(k=>[k,d[k]]))},now})];
 });
 return json({item:await row(env,id),repetida},200,NO_STORE);
});
