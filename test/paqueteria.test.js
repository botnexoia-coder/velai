import test from 'node:test';
import assert from 'node:assert/strict';
import {Hono} from 'hono';
import {HttpError} from '../worker/app.js';
import {gestion} from '../worker/routes/gestion.js';
import {sqliteD1} from './helpers/sqlite-d1.js';
import {previewTarget} from '../worker/mobile-preview.js';
const socio={role:'velai',tenantId:null,email:'socio@velai.test'};
const id=()=>crypto.randomUUID();
const fecha='2026-03-05';
const payload=()=>({id:id(),fecha,empresa:'Empresa ficticia A',conductor:'Repartidor de prueba',ruta:'Zona de prueba',modalidad:'jornada',tarifa:10000,facturado:0,cobrado:null,coste:4000,pagado:0,nota:'Privada ficticia'});
async function fixture(t){
 const DB=await sqliteD1();t.after(()=>DB.close());await DB.exec('PRAGMA foreign_keys=ON;');
 const env={DB,SOCIOS_EMAILS:socio.email},app=new Hono(),scopes=new WeakMap();
 app.use('*',async(c,next)=>{c.set('scope',scopes.get(c.req.raw));c.set('config',{});await next()});
 app.route('/',gestion);app.onError(e=>{throw e});
 const call=async(path,method='GET',body,scope=socio)=>{
  const req=new Request('https://admin.test/api/admin/gestion/'+path,{method,...body===undefined?{}:{body:JSON.stringify(body),headers:{'content-type':'application/json'}}});
  scopes.set(req,scope);return app.fetch(req,env,{waitUntil(){}});
 };
 const api=async(...args)=>(await call(...args)).json();
 return {DB,call,api};
}
const err=code=>e=>e.code===code;
test('Paquetería: alta/reintento, versionado/idempotencia, importes desconocidos, archivo reversible y mes',async t=>{
 const {DB,api,call}=await fixture(t);const b=payload();
 const created=await call('paqueteria','POST',b);assert.equal(created.status,201);const {item:r}=await created.json();
 assert.equal(r.cobrado,null);assert.equal(r.pagado,0);assert.equal(r.generado,10000);assert.equal(r.version,1);
 assert.equal((await call('paqueteria','POST',b)).status,200);
 await assert.rejects(api('paqueteria','POST',{...b,tarifa:11000}),err('idempotencia_conflicto'));
 const edit={version:1,operacion_id:id(),facturado:10000,cobrado:7500,pagado:2000};
 const updated=await api('paqueteria/'+r.id,'PATCH',edit);assert.equal(updated.item.version,2);assert.equal(updated.item.cobrado,7500);
 assert.equal((await api('paqueteria/'+r.id,'PATCH',edit)).repetida,true);
 await assert.rejects(api('paqueteria/'+r.id,'PATCH',{...edit,pagado:1000}),err('idempotencia_conflicto'));
 await assert.rejects(api('paqueteria/'+r.id,'PATCH',{...edit,operacion_id:id()}),err('version_conflicto'));
 let archived=await api('paqueteria/'+r.id,'PATCH',{version:2,operacion_id:id(),archivada:1});assert.equal(archived.item.archivada,1);
 assert.equal((await api('paqueteria?mes=2026-03')).items.length,0);
 assert.equal((await api('paqueteria?mes=2026-03&archivadas=1')).items.length,1);
 await api('paqueteria/'+r.id,'PATCH',{version:3,operacion_id:id(),archivada:0});
 assert.equal((await api('paqueteria?mes=2026-03')).items.length,1);assert.equal((await api('paqueteria?mes=2026-04')).items.length,0);
 assert.equal((await DB.prepare("SELECT count(*) n FROM g_auditoria WHERE objeto_tipo='paqueteria_jornada'").first()).n,4);
 assert.equal((await DB.prepare("SELECT count(*) n FROM g_idempotencia WHERE ruta LIKE 'paqueteria-%'").first()).n,4);
});
test('Enlaces a clientes/conductores existentes y nombres manuales no inventan fichas ni escrituras financieras',async t=>{
 const {DB,api}=await fixture(t);
 const cliente=(await api('terceros','POST',{id:id(),nombre:'Cliente ficticio',rol:'cliente'})).item;
 const conductor=(await api('conductores','POST',{id:id(),nombre:'Conductor ficticio',telefono:'+34000000000'})).item;
 const count=async tab=>(await DB.prepare('SELECT count(*) n FROM '+tab).first()).n;
 const tablas=['g_terceros','g_conductores','g_facturas','g_pagos','g_compras','fin_movimientos'];
 const before=await Promise.all(tablas.map(count));
 const item=(await api('paqueteria','POST',{...payload(),tercero_id:cliente.id,empresa:'Nombre manipulado',conductor_id:conductor.id,conductor:'Nombre manipulado'})).item;
 assert.equal(item.empresa,cliente.nombre);assert.equal(item.conductor,conductor.nombre);assert.equal(item.empresa_clave,'id:'+cliente.id);assert.equal(item.conductor_clave,'id:'+conductor.id);
 await api('paqueteria','POST',payload());
 const after=await Promise.all(tablas.map(count));assert.deepEqual(after,before);
 await assert.rejects(api('paqueteria','POST',{...payload(),tercero_id:id()}),err('empresa_invalida'));
 await assert.rejects(api('paqueteria','POST',{...payload(),conductor_id:id()}),err('conductor_invalido'));
});
test('Privado: cliente y admin sin finanzas no leen/escriben; mobile preview no permite ruta',async t=>{
 const {api}=await fixture(t);const b=payload();
 for(const scope of [{role:'cliente',tenantId:'tenant',email:'cliente@test.invalid'},{role:'velai',tenantId:null,email:'no-socio@test.invalid'}]) {
  await assert.rejects(api('paqueteria?mes=2026-03','GET',undefined,scope),err('not_authorized'));
  await assert.rejects(api('paqueteria','POST',b,scope),err('not_authorized'));
  await assert.rejects(api('paqueteria/'+b.id,'PATCH',{version:1,operacion_id:id(),pagado:10},scope),err('not_authorized'));
 }
 assert.equal(previewTarget('/api/admin/gestion/paqueteria'),null);
});
test('Validación: periodo real, enteros, facturación/cobro/pago coherentes y campos desconocidos',async t=>{
 const {api}=await fixture(t);const cases=[
  [{fecha:'2026-02-31'},'fecha_invalida'],[{tarifa:0.1},'tarifa_invalida'],[{coste:-1},'coste_invalido'],[{facturado:999999},'importe_supera_generado'],[{cobrado:999999},'importe_supera_generado'],[{pagado:4001},'pago_supera_coste'],[{empresa:''},'empresa_invalida'],[{conductor:null},'conductor_invalido'],[{iban:'no'},'campo_no_editable']
 ];
 for(const [changes,code] of cases)await assert.rejects(api('paqueteria','POST',{...payload(),...changes}),err(code));
 await assert.rejects(api('paqueteria?mes=2026-13'),err('mes_invalido'));
 const b=payload();const r=(await api('paqueteria','POST',{...b,tarifa:null,cobrado:null,coste:null,pagado:null})).item;assert.equal(r.generado,null);assert.equal(r.pagado,null);
});
test('Dos actualizaciones concurrentes: una sola versión ganadora y auditoría',async t=>{
 const {api,DB}=await fixture(t);const r=(await api('paqueteria','POST',payload())).item;
 const results=await Promise.allSettled([api('paqueteria/'+r.id,'PATCH',{version:1,operacion_id:id(),pagado:100}),api('paqueteria/'+r.id,'PATCH',{version:1,operacion_id:id(),pagado:200})]);
 assert.equal(results.filter(x=>x.status==='fulfilled').length,1);assert.equal(results.find(x=>x.status==='rejected').reason.code,'version_conflicto');assert.equal((await DB.prepare("SELECT count(*) n FROM g_auditoria WHERE objeto_tipo='paqueteria_jornada'").first()).n,2);
});
test('Por paquete: el servidor calcula tarifa por cantidad exacta y rechaza importes manipulados',async t=>{
 const {api}=await fixture(t);const b={...payload(),modalidad:'paquete',tarifa:135,paquetes:321};
 const r=(await api('paqueteria','POST',b)).item;assert.equal(r.generado,43335);
 const next=(await api('paqueteria/'+r.id,'PATCH',{version:1,operacion_id:id(),paquetes:400})).item;assert.equal(next.generado,54000);
 await assert.rejects(api('paqueteria','POST',{...b,id:id(),paquetes:null}),err('paquetes_requeridos'));
 await assert.rejects(api('paqueteria','POST',{...b,id:id(),paquetes:0.5}),err('paquetes_invalido'));
 await assert.rejects(api('paqueteria','POST',{...b,id:id(),generado:1}),err('campo_no_editable'));
 await assert.rejects(api('paqueteria','POST',{...b,id:id(),tarifa:1000000000,paquetes:1000000}),err('generado_invalido'));
});
