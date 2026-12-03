import test from 'node:test';
import assert from 'node:assert/strict';
import {sqliteD1} from './helpers/sqlite-d1.js';
import {testing} from '../worker/app.js';
const A='00000000-0000-4000-8000-0000000000a1',B='00000000-0000-4000-8000-0000000000b1';
const NOW=new Date('2026-12-03T11:00:00Z'),at=NOW.toISOString(),future='2027-01-03T11:00:00Z';
const client={role:'cliente',tenantId:A,email:'uno@demo.test',modulos:['calendario']};
async function fixture(t){
 t.mock.timers.enable({apis:['Date'],now:NOW});const DB=await sqliteD1();t.after(()=>DB.close());
 const env={DB,COBROS_ACTIVOS:'1'},keys={};
 for(const [tenant,label]of[[A,'MIO'],[B,'AJENO']]){
  await DB.prepare('INSERT INTO tenants(id,slug,name,channel_address,system_prompt,active,created_at,updated_at) VALUES(?,?,?,?,?,1,?,?)').bind(tenant,label,label,'web:'+label,'Demo',at,at).run();
  const ids={lead:crypto.randomUUID(),conv:crypto.randomUUID(),cita:crypto.randomUUID(),cal:crypto.randomUUID(),cobro:crypto.randomUUID()};keys[tenant]=ids;
  await DB.prepare('INSERT INTO leads(id,tenant_id,request_id,source,name,created_at,updated_at,expires_at) VALUES(?,?,?,?,?,?,?,?)').bind(ids.lead,tenant,crypto.randomUUID(),'web',label,at,at,future).run();
  await DB.prepare("INSERT INTO conversations(id,tenant_id,channel,external_id,msgs,started_at,last_at,expires_at) VALUES(?,?,'web',?,2,?,?,?)").bind(ids.conv,tenant,label,at,at,future).run();
  await DB.prepare("INSERT INTO appointments(id,tenant_id,request_id,channel,customer_name,customer_phone,starts_at,ends_at,timezone,status,created_at) VALUES(?,?,?,'web',?,'+34000000000','2026-12-04T01:00:00Z','2026-12-04T02:00:00Z','America/Bogota','confirmed',?)").bind(ids.cita,tenant,crypto.randomUUID(),label,at).run();
  await DB.prepare("INSERT INTO tenant_editorial(id,tenant_id,fecha,titulo,created_by,created_at,updated_at) VALUES(?,?,'2026-12-06',?,?,?,?)").bind(ids.cal,tenant,label,'demo@demo.test',at,at).run();
  await DB.prepare("INSERT INTO cobros_perfiles(tenant_id,enabled,dia,antelacion,corte_automatico,whatsapp,importe,moneda,version,updated_at) VALUES(?,1,25,3,0,0,10000,'EUR',1,?)").bind(tenant,at).run();
  await DB.prepare("INSERT INTO cobros_ciclos(id,tenant_id,vencimiento,importe,moneda,created_at) VALUES(?,?,'2026-11-25',10000,'EUR','2026-10-25T10:00:00Z')").bind(ids.cobro,tenant).run();
 }
 const call=(path='notificaciones',method='GET',body,scope=client)=>{const u=new URL('https://admin.test/api/admin/'+path);return testing.adminRouter(new Request(u,{method,...(body===undefined?{}:{headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})}),env,{waitUntil(){}},u.pathname,u,{},scope);};
 const api=async(...args)=>(await call(...args)).json();return{DB,env,keys,api};
}
test('campanita reúne fuentes propias sin proveedor ni datos de otro cliente; cita enlaza su día local',async t=>{
 const{api,keys,DB}=await fixture(t);t.mock.method(globalThis,'fetch',async()=>assert.fail('Ningún proveedor en las notificaciones'));
 await DB.prepare("UPDATE leads SET created_at='2026-12-03 10:00:00' WHERE id=?").bind(keys[A].lead).run();
 const feed=await api(`notificaciones?tenant_id=${B}`);
 assert.deepEqual(new Set(feed.items.map(x=>x.tipo)),new Set(['lead','conversacion','cita','calendario','cobro']));assert.equal(feed.sin_leer,5);assert.equal(feed.items[0].tipo,'cobro');
 assert.ok(!JSON.stringify(feed).includes('AJENO'));for(const id of Object.values(keys[B]))assert.ok(!JSON.stringify(feed).includes(id));
 assert.match(feed.items.find(x=>x.tipo==='cita').url,/dia=2026-12-03/,'fecha de la cita en Bogotá, no día de Madrid');
 assert.match(feed.items.find(x=>x.tipo==='lead').url,new RegExp(keys[A].lead));
 assert.equal(feed.items.find(x=>x.tipo==='lead').fecha,'2026-12-03T10:00:00.000Z');
});
test('cambio de cuota vencida a suspensión vuelve a avisar; un aviso resuelto no impide leer los demás',async t=>{
 const{api,DB,keys}=await fixture(t);
 await DB.prepare('UPDATE cobros_perfiles SET corte_automatico=1 WHERE tenant_id=?').bind(A).run();await DB.prepare("UPDATE cobros_ciclos SET corte_diferido='2026-12-04' WHERE id=?").bind(keys[A].cobro).run();
 const feed=await api(),bill=feed.items.find(x=>x.tipo==='cobro');assert.equal(bill.titulo,'Cuota vencida');
 await DB.prepare("UPDATE leads SET status='spam' WHERE id=?").bind(keys[A].lead).run();
 const marked=await api('notificaciones/leidas','POST',{ids:feed.items.map(x=>x.id)});assert.equal(marked.leidas.length,4);assert.ok(!marked.leidas.includes('lead:'+keys[A].lead));
 assert.equal((await api()).sin_leer,0);
 t.mock.timers.setTime(new Date('2026-12-03T23:00:00Z').getTime());const next=await api();assert.equal(next.items[0].titulo,'Servicio suspendido por cobro');assert.notEqual(next.items[0].id,bill.id);assert.equal(next.items[0].leida,false);
});
test('cobros sólo después del vencimiento y pendientes; pago o pausa los retiran',async t=>{
 const{api,DB,env}=await fixture(t);const has=async()=>Boolean((await api()).items.some(x=>x.tipo==='cobro'));
 await DB.prepare("UPDATE cobros_ciclos SET vencimiento='2026-12-03' WHERE tenant_id=?").bind(A).run();assert.equal(await has(),false,'vence hoy no es vencido');
 await DB.prepare("UPDATE cobros_ciclos SET vencimiento='2026-12-04' WHERE tenant_id=?").bind(A).run();assert.equal(await has(),false);
 await DB.prepare("UPDATE cobros_ciclos SET vencimiento='2026-12-02' WHERE tenant_id=?").bind(A).run();assert.equal(await has(),true);
 await DB.prepare("UPDATE cobros_ciclos SET pagado_en='2026-12-03' WHERE tenant_id=?").bind(A).run();assert.equal(await has(),false);
 await DB.prepare('UPDATE cobros_ciclos SET pagado_en=NULL WHERE tenant_id=?').bind(A).run();await DB.prepare('UPDATE cobros_perfiles SET enabled=0 WHERE tenant_id=?').bind(A).run();assert.equal(await has(),false);
 await DB.prepare('UPDATE cobros_perfiles SET enabled=1 WHERE tenant_id=?').bind(A).run();env.COBROS_ACTIVOS='0';assert.equal(await has(),false);
});
test('lecturas persistentes por usuario/tenant, idempotentes, sin marcar conversación ni pagar cuota',async t=>{
 const{api,DB,keys}=await fixture(t),id='lead:'+keys[A].lead;
 await api('notificaciones/leidas','POST',{ids:[id]});await api('notificaciones/leidas','POST',{ids:[id]});
 assert.equal((await api()).sin_leer,4);assert.equal((await api('notificaciones','GET',undefined,{...client,email:'UNO@DEMO.TEST'})).sin_leer,4);
 assert.equal((await api('notificaciones','GET',undefined,{...client,email:'dos@demo.test'})).sin_leer,5);
 await assert.rejects(api('notificaciones/leidas','POST',{ids:['lead:'+keys[B].lead]}),e=>e.status===400);
 await assert.rejects(api('notificaciones/leidas','POST',{ids:[id],tenant_id:B}),e=>e.status===400);
 assert.equal((await DB.prepare('SELECT COUNT(*) AS n FROM panel_notificaciones_leidas').first()).n,1);
 assert.equal((await DB.prepare('SELECT last_read_at FROM conversations WHERE id=?').bind(keys[A].conv).first()).last_read_at,null);
 assert.equal((await DB.prepare('SELECT pagado_en FROM cobros_ciclos WHERE id=?').bind(keys[A].cobro).first()).pagado_en,null);
});
test('no ofrece calendario sin módulo, demos/cancelaciones caducadas ni acceso a admin',async t=>{
 const{api,env,DB,keys}=await fixture(t);
 let sqls=[];env.DB={...DB,prepare(sql){sqls.push(sql);return DB.prepare(sql);}};
 const feed=await api('notificaciones','GET',undefined,{...client,modulos:[]});assert.ok(!feed.items.some(x=>['cita','calendario'].includes(x.tipo)));assert.ok(!sqls.some(x=>/FROM (appointments|tenant_editorial)/.test(x)));
 await DB.prepare("UPDATE conversations SET demo='prueba' WHERE id=?").bind(keys[A].conv).run();await DB.prepare("UPDATE appointments SET status='cancelled' WHERE id=?").bind(keys[A].cita).run();
 const current=await api();assert.ok(!current.items.some(x=>['cita','conversacion'].includes(x.tipo)));
 env.DB={prepare(){assert.fail('No tocar D1 sin scope cliente');}};
 for(const scope of [{role:'velai',email:'root@demo.test'}, {...client,tenantId:null},{...client,email:''}])await assert.rejects(api('notificaciones','GET',undefined,scope),e=>e.status===403);
});
test('feed acotado mantiene impago antiguo, marcar cincuenta usa una escritura y un aviso nuevo vuelve sin leer',async t=>{
 const{api,env,DB,keys}=await fixture(t);
 for(let i=0;i<55;i++)await DB.prepare('INSERT INTO leads(id,tenant_id,request_id,source,created_at,updated_at,expires_at) VALUES(?,?,?,?,?,?,?)').bind(crypto.randomUUID(),A,crypto.randomUUID(),'web',at,at,future).run();
 let reads=0,writes=0;env.DB={...DB,prepare(sql){if(sql.startsWith('INSERT INTO panel_notificaciones_leidas'))writes++;else reads++;return DB.prepare(sql);}};
 const feed=await api();assert.equal(feed.items.length,50);assert.equal(feed.items[0].tipo,'cobro');assert.equal(reads,6);
 await api('notificaciones/leidas','POST',{ids:feed.items.map(x=>x.id)});assert.equal(writes,1);assert.equal((await api()).sin_leer,0);
 await DB.prepare("UPDATE cobros_ciclos SET aviso_web_id=?,corte_diferido='2026-12-04',aviso_web_publicado_en=? WHERE id=?").bind(crypto.randomUUID(),at,keys[A].cobro).run();
 assert.equal((await api()).items[0].leida,false);
});
