import test from 'node:test';
import assert from 'node:assert/strict';
import {Hono} from 'hono';
import '../worker/app.js';
import {gestion} from '../worker/routes/gestion.js';
import {fiscal} from '../worker/routes/fiscal.js';
import {sqliteD1} from './helpers/sqlite-d1.js';
const socio={role:'velai',tenantId:null,email:'socio@velai.test'},id=()=>crypto.randomUUID(),BASE='paqueteria/facturacion';
async function fixture(t){
 const DB=await sqliteD1();t.after(()=>DB.close());await DB.exec('PRAGMA foreign_keys=ON;');
 const entidad=id();await DB.prepare('INSERT INTO g_entidades(id,nombre,tipo,estado,nif,direccion,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)').bind(entidad,'Empresa emisora ficticia','sociedad','activa','FICTICIO','Dirección ficticia',socio.email,'2026-01-01','2026-01-01').run();
 let r2Writes=0;const env={DB,SOCIOS_EMAILS:socio.email,FACTURACION_INTERNA_ENTIDAD:entidad,FINANCE_DOCS:{put:async()=>{r2Writes++},delete:async()=>{}}},app=new Hono(),scopes=new WeakMap();app.use('*',async(c,next)=>{c.set('scope',scopes.get(c.req.raw));c.set('config',{});await next()});app.route('/',gestion);app.route('/',fiscal);app.onError(e=>new Response(JSON.stringify({error:e.code??e.message}),{status:e.status??500}));
 const call=async(path,method='GET',body,scope=socio)=>{const req=new Request('https://admin.test/api/admin/gestion/'+path,{method,...body===undefined?{}:body instanceof FormData?{body}:{body:JSON.stringify(body),headers:{'content-type':'application/json'}}});scopes.set(req,scope);const response=await app.fetch(req,env,{waitUntil(){}});return response.headers.get('content-type')?.includes('application/pdf')?{status:response.status,bytes:new Uint8Array(await response.arrayBuffer())}:{status:response.status,...await response.json()}};
 const client=async nombre=>(await call('terceros','POST',{id:id(),nombre,rol:'cliente'})).item;
 const cliente=await client('Cliente de prueba'),otro=await client('Cliente distinto');
 const day=async(extra={})=>{const r=await call('paqueteria','POST',{id:id(),fecha:'2026-01-18',tercero_id:cliente.id,conductor:'CONDUCTOR PRIVADO',ruta:'Zona ficticia',modalidad:'jornada',tarifa:12000,facturado:0,cobrado:null,coste:4000,pagado:0,nota:'NOTA PRIVADA',...extra});assert.equal(r.status,201,JSON.stringify(r));return r.item};
 const req=(rows,inc=true)=>({entidad_id:entidad,tercero_id:cliente.id,desde:'2026-01-18',hasta:'2026-01-25',fuentes:rows.map(r=>({id:r.id,version:r.version})),incluye_detalle:inc});
 const count=async tab=>(await DB.prepare('SELECT count(*) n FROM '+tab).first()).n;
 const preview=async b=>call(BASE+'/vista-previa','POST',b);const save=async(b,h,idValue=id(),extra={})=>call(BASE+'/borradores','POST',{id:idValue,...b,seleccion_hash:h,confirmado:true,tarifa_base_confirmada:true,...extra});
 return {DB,env,call,day,cliente,otro,req,count,preview,save,entidad,r2Writes:()=>r2Writes};
}
test('borrador atómico agrupado: no impuestos, número, cobros o movimientos; anexo selección allowlist',async t=>{
 const f=await fixture(t);const rows=[];for(let i=0;i<5;i++)rows.push(await f.day({fecha:`2026-01-${18+i}`}));rows.push(await f.day({fecha:'2026-01-24',tarifa:13000}));rows.push(await f.day({fecha:'2026-01-24',modalidad:'paquete',tarifa:130,paquetes:500}));rows.push(await f.day({fecha:'2026-01-25',modalidad:'paquete',tarifa:200,paquetes:300}));await f.day({tercero_id:f.otro.id,ruta:'OTRO CLIENTE'});
 const b=f.req(rows),tables=['g_facturas','g_paqueteria_factura_fuentes','g_factura_contadores','g_facturas_prueba','g_facturas_original_nativo','fin_movimientos','g_pagos'],before=await Promise.all(tables.map(f.count));
 const p=await f.preview(b);assert.equal(p.status,200,JSON.stringify(p));assert.equal(p.base_provisional,198000);assert.match(p.lineas[0].descripcion,/18\/01\/2026, 19\/01\/2026, 20\/01\/2026, 21\/01\/2026, 22\/01\/2026/);assert.match(p.lineas[1].descripcion,/24\/01\/2026/);assert.deepEqual(p.lineas.map(l=>[l.cantidad,l.precio_unitario,l.iva_bp]),[['5',12000,null],['1',13000,null],['500',130,null],['300',200,null]]);assert.deepEqual(await Promise.all(tables.map(f.count)),before);
 const rid=id();const saved=await f.save(b,p.seleccion_hash,rid);assert.equal(saved.status,201,JSON.stringify(saved));assert.equal(saved.item.estado,'borrador');assert.equal(saved.item.numero,null);assert.equal(saved.item.fecha_emision,null);assert.equal(saved.item.tratamiento_fiscal,'pendiente');assert.equal(saved.item.base,198000);assert.equal(saved.item.iva,0);assert.equal(saved.item.paqueteria_borrador,1);assert.equal(saved.anexo.fuentes.length,rows.length);assert.doesNotMatch(JSON.stringify(saved.anexo),/OTRO CLIENTE|CONDUCTOR PRIVADO|NOTA PRIVADA|coste|pagado|cobrado/);
 assert.equal((await f.save(b,p.seleccion_hash,rid)).status,200);assert.equal((await f.save({...b,incluye_detalle:false},p.seleccion_hash,rid)).status,409);assert.equal((await f.save(b,p.seleccion_hash)).status,409);
 assert.deepEqual(await Promise.all(tables.map(f.count)),[1,8,...before.slice(2)]);
 const again=await f.call(BASE+'/borradores/'+rid+'/anexo');assert.deepEqual(again.anexo,saved.anexo);
 const list=await f.call('paqueteria?mes=2026-01');assert.equal(list.items.find(i=>i.id===rows[0].id).facturado,0);assert.equal(list.items.find(i=>i.id===rows[0].id).borrador_factura_id,rid);
});
test('rechaza otro cliente, parcial, cero, fecha futura, duplicación y falta confirmaciones',async t=>{
 const f=await fixture(t),row=await f.day(),partial=await f.day({facturado:500}),zero=await f.day({tarifa:0}),other=await f.day({tercero_id:f.otro.id});
 const b=f.req([row]),p=await f.preview(b);assert.equal(p.status,200);
 for(const source of [partial,zero,other])assert.equal((await f.preview(f.req([source]))).status,409);
 assert.equal((await f.preview(f.req([row,row]))).status,400);
 assert.equal((await f.preview({...b,hasta:'2099-01-01'})).status,400);
 assert.equal((await f.save(b,p.seleccion_hash,id(),{tarifa_base_confirmada:false})).status,400);
 assert.equal((await f.save(b,p.seleccion_hash,id(),{confirmado:false})).status,400);
 await f.call('paqueteria/'+row.id,'PATCH',{version:1,operacion_id:id(),tarifa:13000});assert.equal((await f.save(b,p.seleccion_hash)).status,409);assert.equal(await f.count('g_facturas'),0);
});
test('carrera: una reserva, ningún huérfano; edición/emisión/registro/prueba bloqueadas',async t=>{
 const f=await fixture(t),row=await f.day(),b=f.req([row]),p=await f.preview(b);
 const results=await Promise.all([f.save(b,p.seleccion_hash),f.save(b,p.seleccion_hash)]);assert.deepEqual(results.map(r=>r.status).sort(),[201,409]);const saved=results.find(r=>r.status===201).item;assert.equal(await f.count('g_facturas'),1);assert.equal(await f.count('g_paqueteria_factura_fuentes'),1);
 assert.equal((await f.call('facturas/'+saved.id,'PATCH',{version:1,estado:'registrada',origen:'externa',numero:'NO-EMITIR'})).error,'paqueteria_borrador_protegido');
 assert.equal((await f.call('facturas/'+saved.id+'/pruebas','POST',{id:id(),version:1,fecha_emision:'2026-01-25'})).error,'paqueteria_borrador_protegido');
 assert.equal((await f.call('facturas/'+saved.id+'/registrar-original','POST',{version:1})).error,'paqueteria_borrador_protegido');
 assert.equal((await f.call('facturas/'+saved.id+'/validar','POST',{version:1})).error,'paqueteria_borrador_protegido');
 assert.equal((await f.call('paqueteria/'+row.id,'PATCH',{version:1,operacion_id:id(),facturado:10000})).error,'paqueteria_jornada_reservada');
 assert.equal((await f.call('paqueteria/'+row.id,'PATCH',{version:1,operacion_id:id(),coste:5000,cobrado:3000})).status,200);
 assert.equal((await f.call(BASE+'/borradores/'+saved.id+'/anexo')).anexo.base_provisional,12000);
 await assert.rejects(f.DB.prepare('UPDATE g_facturas SET numero=? WHERE id=?').bind('NO-EMITIR',saved.id).run(),/paqueteria_borrador_protegido/);
 await assert.rejects(f.DB.prepare('DELETE FROM g_paqueteria_factura_fuentes WHERE jornada_id=?').bind(row.id).run(),/paqueteria_borrador_protegido/);
});
test('no socios no acceden; detalle opcional no sale por API aunque se conserva reserva',async t=>{
 const f=await fixture(t),row=await f.day(),b=f.req([row],false),p=await f.preview(b),s=await f.save(b,p.seleccion_hash);assert.equal(s.status,201,JSON.stringify(s));assert.equal(s.anexo.incluye_detalle,false);assert.deepEqual(s.anexo.fuentes,[]);assert.equal(await f.count('g_paqueteria_factura_fuentes'),1);
 const q=new URLSearchParams({entidad_id:b.entidad_id,tercero_id:b.tercero_id,desde:b.desde,hasta:b.hasta});const list=await f.call(BASE+'/jornadas?'+q);assert.equal(list.items[0].estado,'reservada');assert.doesNotMatch(JSON.stringify(list),/CONDUCTOR PRIVADO|NOTA PRIVADA|coste/);
 for(const [path,method,body] of [[BASE+'/jornadas?'+q,'GET'],[BASE+'/vista-previa','POST',b],[BASE+'/borradores','POST',b],[BASE+'/borradores/'+s.item.id+'/anexo','GET']])assert.equal((await f.call(path,method,body,{role:'cliente',tenantId:'tenant',email:'otro@test.invalid'})).status,403);
});

test('cancelación explícita: reserva liberada, factura cancelada inmutable y reintento sin doble alta',async t=>{
 const f=await fixture(t),row=await f.day(),b=f.req([row]),p=await f.preview(b),rid=id();
 const results=await Promise.all([f.save(b,p.seleccion_hash,rid),f.save(b,p.seleccion_hash,rid)]);assert.deepEqual(results.map(r=>r.status).sort(),[200,201]);
 const cancel={version:1,motivo:'Selección por corregir.',confirmado:true};
 assert.equal((await f.call(BASE+'/borradores/'+rid+'/cancelar','POST',{...cancel,confirmado:false})).status,400);
 assert.equal((await f.call(BASE+'/borradores/'+rid+'/cancelar','POST',{...cancel,version:2})).status,409);
 const cancels=await Promise.all([f.call(BASE+'/borradores/'+rid+'/cancelar','POST',cancel),f.call(BASE+'/borradores/'+rid+'/cancelar','POST',cancel)]);assert.deepEqual(cancels.map(x=>x.status),[200,200]);assert.equal(cancels[0].item.paqueteria_cancelado,1);assert.equal(cancels[0].item.version,2);assert.equal(cancels[0].anexo.cancelado,true);
 assert.equal(await f.count('g_paqueteria_factura_cancelaciones'),1);assert.equal(await f.count('g_facturas'),1);
 assert.equal((await f.DB.prepare('SELECT count(*) n FROM g_paqueteria_factura_fuentes WHERE released_at IS NULL').first()).n,0);
 const re=f.req([row]),v=await f.preview(re);assert.equal(v.status,200);const newer=await f.save(re,v.seleccion_hash);assert.equal(newer.status,201,JSON.stringify(newer));assert.equal(await f.count('g_facturas'),2);assert.equal(await f.count('g_paqueteria_factura_fuentes'),2);assert.equal((await f.DB.prepare('SELECT count(*) n FROM g_paqueteria_factura_fuentes WHERE released_at IS NULL').first()).n,1);
 assert.equal((await f.call('facturas/'+rid,'PATCH',{version:2,nota:'No revive'})).error,'paqueteria_borrador_protegido');
 assert.equal((await f.save(b,p.seleccion_hash,rid)).item.paqueteria_cancelado,1);
});
test('un original adjunto o un lote ajeno impiden liberar reservas; rollback si falla la adopción',async t=>{
 const f=await fixture(t),row=await f.day(),b=f.req([row]),p=await f.preview(b),saved=await f.save(b,p.seleccion_hash);assert.equal(saved.status,201,JSON.stringify(saved));
 // Simula un documento fiscal existente, no modifica los bytes de ningún original.
 await f.DB.prepare('INSERT INTO g_documentos (id,tipo,objeto_id,clase,nombre,mime,ext,bytes,sha256,key,autor,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').bind(id(),'factura',saved.item.id,'factura','ficticio.pdf','application/pdf','pdf',1,'a'.repeat(64),'qa/'+id(),socio.email,'2026-01-25').run();
 assert.equal((await f.call(BASE+'/borradores/'+saved.item.id+'/cancelar','POST',{version:1,motivo:'No se debe liberar',confirmado:true})).status,409);
 assert.equal((await f.DB.prepare('SELECT count(*) n FROM g_paqueteria_factura_fuentes WHERE released_at IS NULL').first()).n,1);
 const dia=await f.day(),next=f.req([dia]),prev=await f.preview(next);await f.DB.exec("CREATE TRIGGER qa_abort_lote BEFORE INSERT ON g_paqueteria_factura_fuentes BEGIN SELECT RAISE(ABORT,'paqueteria_seleccion_desactualizada'); END;");
 assert.equal((await f.save(next,prev.seleccion_hash)).status,409);assert.equal(await f.count('g_facturas'),1);assert.equal(await f.count('g_paqueteria_factura_lotes'),1);assert.equal(await f.count('g_paqueteria_factura_fuentes'),1);
});

test('una factura de alquiler de la misma contraparte no reserva ni suma jornadas',async t=>{
 const f=await fixture(t),row=await f.day(),b=f.req([row]);
 const alquiler=await f.call('facturas','POST',{id:id(),entidad_id:b.entidad_id,negocio:'velai',tipo:'emitida',estado:'registrada',origen:'externa',clase:'ordinaria',tratamiento_fiscal:'general',moneda:'EUR',numero:'ALQ-FICTICIA',fecha_emision:'2026-01-18',contraparte_nombre:f.cliente.nombre,lineas:[{descripcion:'Alquiler independiente',cantidad:'1',precio_unitario:50000,iva_bp:2100,retencion_bp:0}]});assert.equal(alquiler.status,201,JSON.stringify(alquiler));
 const prev=await f.preview(b);assert.equal(prev.base_provisional,12000);const saved=await f.save(b,prev.seleccion_hash);assert.equal(saved.status,201,JSON.stringify(saved));assert.equal(await f.count('g_facturas'),2);const links=await f.DB.prepare('SELECT factura_id,jornada_id FROM g_paqueteria_factura_fuentes').all();assert.deepEqual(links.results,[{factura_id:saved.item.id,jornada_id:row.id}]);
});

test('la sociedad emisora debe ser la autorizada y activa; sin ID de configuración no se escribe',async t=>{
 const f=await fixture(t),row=await f.day(),b=f.req([row]);delete f.env.FACTURACION_INTERNA_ENTIDAD;assert.equal((await f.preview(b)).error,'paqueteria_emisor_no_configurado');
 const otra=id();await f.DB.prepare('INSERT INTO g_entidades(id,nombre,tipo,estado,nif,direccion,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)').bind(otra,'Otra sociedad ficticia','sociedad','activa','OTRA-QA','Dirección ficticia','qa','2026-01-01','2026-01-01').run();
 f.env.FACTURACION_INTERNA_ENTIDAD=f.entidad;assert.equal((await f.preview({...b,entidad_id:otra})).error,'paqueteria_emisor_invalido');
 await f.DB.prepare("UPDATE g_entidades SET estado='pendiente',version=version+1 WHERE id=?").bind(f.entidad).run();assert.equal((await f.preview(b)).error,'paqueteria_emisor_invalido');assert.equal(await f.count('g_facturas'),0);
});
test('multipart genérico no almacena R2 original de borrador reservado o cancelado; cancelar sigue posible',async t=>{
 const f=await fixture(t),r=await f.day(),b=f.req([r]),p=await f.preview(b),s=await f.save(b,p.seleccion_hash);assert.equal(s.status,201,JSON.stringify(s));
 const upload=()=>{const form=new FormData();for(const [k,v] of Object.entries({id:id(),tipo:'factura',objeto_id:s.item.id,clase:'factura',nombre:'original-ficticio.pdf'}))form.set(k,v);form.set('archivo',new File(['%PDF-1.4\n% prueba\n%%EOF'],'ficticio.pdf',{type:'application/pdf'}));return f.call('documentos','POST',form)};
 assert.equal((await upload()).error,'paqueteria_borrador_protegido');assert.equal(f.r2Writes(),0);assert.equal(await f.count('g_documentos'),0);
 assert.equal((await f.call(BASE+'/borradores/'+s.item.id+'/cancelar','POST',{version:1,motivo:'Cancelar prueba',confirmado:true})).status,200);assert.equal((await upload()).error,'paqueteria_borrador_protegido');assert.equal(f.r2Writes(),0);
});
test('mes natural único; todas las fechas de tarifa y mismo importe con o sin anexo',async t=>{
 const f=await fixture(t),rows=[];for(let i=0;i<31;i++){const fecha=new Date(Date.UTC(2026,0,i+1)).toISOString().slice(0,10);rows.push(await f.day({fecha}));}
 const req={...f.req(rows,false),desde:'2026-01-01',hasta:'2026-01-31'};const p=await f.preview(req),det=await f.preview({...req,incluye_detalle:true});assert.equal(p.status,200,JSON.stringify(p));assert.equal(det.status,200);assert.equal(p.base_provisional,det.base_provisional);assert.deepEqual(p.lineas,det.lineas);assert.deepEqual(p.fuentes,det.fuentes);assert.equal(p.grupos[0].fechas.length,31);assert.match(p.lineas[0].descripcion,/01\/01\/2026/);assert.match(p.lineas[0].descripcion,/31\/01\/2026/);assert.ok(p.lineas[0].descripcion.length<=500);assert.equal((await f.preview({...req,hasta:'2026-02-01'})).error,'paqueteria_periodo_invalido');
});

test('preparación fiscal explícita no emite; original nativo permitido solo con su guarda y anexo congelado',async t=>{
 const f=await fixture(t);await f.DB.prepare('UPDATE g_terceros SET nif=?,direccion=?,version=version+1 WHERE id=?').bind('QA-CLIENTE-001','Domicilio ficticio cliente',f.cliente.id).run();
 const row=await f.day({cobrado:3000}),b=f.req([row]),p=await f.preview(b),s=await f.save(b,p.seleccion_hash);assert.equal(s.status,201,JSON.stringify(s));const factura=s.item.id;
 const prep={version:1,serie:'F',fecha_operacion:row.fecha,iva_bp:[2100],revision:'Tratamiento confirmado para la prueba sintética.',confirmado:true,retencion_cero_confirmada:true,seleccion_hash:p.seleccion_hash};
 assert.equal((await f.call(BASE+'/borradores/'+factura+'/preparar-fiscal','POST',{...prep,confirmado:false})).status,400);
 assert.equal((await f.call(BASE+'/borradores/'+factura+'/preparar-fiscal','POST',{...prep,iva_bp:[null]})).status,409);
 assert.equal((await f.call(BASE+'/borradores/'+factura+'/preparar-fiscal','POST',{...prep,retencion_cero_confirmada:false})).status,400);
 assert.equal((await f.call(BASE+'/borradores/'+factura+'/preparar-fiscal','POST',{...prep,serie:'ALQ'})).status,409);
 const ready=await f.call(BASE+'/borradores/'+factura+'/preparar-fiscal','POST',prep);assert.equal(ready.status,200,JSON.stringify(ready));assert.equal(ready.item.estado,'borrador');assert.equal(ready.item.numero,null);assert.equal(ready.item.version,2);assert.equal(ready.item.base,12000);assert.equal(ready.item.iva,2520);assert.equal(ready.item.total,14520);assert.equal(ready.item.paqueteria_preparado,1);assert.equal(await f.count('g_facturas_original_nativo'),0);assert.equal(await f.count('g_factura_contadores'),0);
 assert.equal((await f.call(BASE+'/borradores/'+factura+'/preparar-fiscal','POST',prep)).status,200);
 const emit={version:2,confirmado:true,paqueteria_sha256:p.seleccion_hash};assert.equal((await f.call('facturas/'+factura+'/emitir','POST',emit)).error,'emision_fiscal_no_configurada');
 // Activación exclusivamente en fixture SQLite ficticia, no configuración de producción.
 f.env.FACTURACION_INTERNA_TRANSITORIA='uso-propio-revisado';assert.equal((await f.call('facturas/'+factura+'/emitir','POST',{...emit,paqueteria_sha256:'a'.repeat(64)})).status,409);
 const issues=await Promise.all([f.call('facturas/'+factura+'/emitir','POST',emit),f.call('facturas/'+factura+'/emitir','POST',emit)]);assert.ok(issues.every(x=>x.status===200),JSON.stringify(issues));const emitted=issues[0];assert.equal(emitted.item.estado,'registrada');assert.match(emitted.item.numero,/^F-\d{4}-\d{3,}$/);assert.equal(emitted.item.paqueteria_finalizado,1);assert.equal(await f.count('g_facturas_original_nativo'),1);assert.equal(await f.count('g_paqueteria_factura_finalizaciones'),1);
 const source=(await f.call('paqueteria?mes=2026-01')).items.find(x=>x.id===row.id);assert.equal(source.facturado,12000);assert.equal(source.cobrado,3000);assert.equal(source.borrador_factura_id,null);assert.equal(source.factura_vinculada_id,factura);assert.equal(await f.count('fin_movimientos'),0);assert.equal(await f.count('g_pagos'),0);
 assert.equal((await f.call(BASE+'/borradores/'+factura+'/cancelar','POST',{version:3,motivo:'No liberar emitida',confirmado:true})).status,409);assert.equal((await f.preview(f.req([source]))).status,409);
 const originalBefore=await f.call('facturas/'+factura+'/original-pdf'),annexBefore=await f.call(BASE+'/borradores/'+factura+'/anexo-pdf');assert.equal(originalBefore.status,200);assert.equal(annexBefore.status,200);assert.notDeepEqual(originalBefore.bytes,annexBefore.bytes);
 const validated=await f.call('facturas/'+factura+'/validar','POST',{version:3,iva_deducible:0,revision:'Revisado original sintético'});assert.equal(validated.status,200,JSON.stringify(validated));assert.equal(validated.item.estado,'validada');assert.deepEqual((await f.call('facturas/'+factura+'/original-pdf')).bytes,originalBefore.bytes);assert.deepEqual((await f.call(BASE+'/borradores/'+factura+'/anexo-pdf')).bytes,annexBefore.bytes);
});
test('preparada puede cancelarse sin números; cambio de identidad fiscal bloquea emisión',async t=>{
 const f=await fixture(t);await f.DB.prepare('UPDATE g_terceros SET nif=?,direccion=?,version=version+1 WHERE id=?').bind('QA-CLIENTE-002','Domicilio ficticio',f.cliente.id).run();const r=await f.day(),b=f.req([r]),p=await f.preview(b),saved=await f.save(b,p.seleccion_hash);const prep={version:1,serie:'F',fecha_operacion:r.fecha,iva_bp:[2100],revision:'Revisión sintética de ejemplo',confirmado:true,retencion_cero_confirmada:true,seleccion_hash:p.seleccion_hash};assert.equal((await f.call(BASE+'/borradores/'+saved.item.id+'/preparar-fiscal','POST',prep)).status,200);
 f.env.FACTURACION_INTERNA_TRANSITORIA='uso-propio-revisado';await f.DB.prepare('UPDATE g_terceros SET direccion=?,version=version+1 WHERE id=?').bind('Otra dirección ficticia',f.cliente.id).run();const failed=await f.call('facturas/'+saved.item.id+'/emitir','POST',{version:2,confirmado:true,paqueteria_sha256:p.seleccion_hash});assert.equal(failed.status,409,JSON.stringify(failed));assert.equal(await f.count('g_facturas_original_nativo'),0);assert.equal((await f.call(BASE+'/borradores/'+saved.item.id+'/cancelar','POST',{version:2,motivo:'Datos fiscales cambiaron',confirmado:true})).status,200);assert.equal((await f.DB.prepare('SELECT count(*) n FROM g_paqueteria_factura_fuentes WHERE released_at IS NULL').first()).n,0);
});
