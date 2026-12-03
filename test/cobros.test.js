import test from 'node:test';
import assert from 'node:assert/strict';
import { sqliteD1 } from './helpers/sqlite-d1.js';
import { testing,handleTwilio,sendTwilioText } from '../worker/app.js';
import { cobros } from '../worker/routes/cobros.js';
import { COBRO_TEMPLATE_BODY,fechaCobro,sumarDias,siguienteVencimiento,estadoCobro,cobroSuspendido,procesarCobros,destinosCobro } from '../worker/cobros.js';
const A='00000000-0000-4000-8000-0000000000a1', B='00000000-0000-4000-8000-0000000000b1';
const SOCIO={role:'velai',tenantId:null,email:'socio@velai.test',permisos:['finanzas']};
const CLIENTE={role:'cliente',tenantId:A,email:'cliente@ejemplo.test'};
const NOW=new Date('2026-12-03T11:00:00Z');
async function fixture(t){
 const DB=await sqliteD1();t.after(()=>DB.close());
 const env={DB,COBROS_ACTIVOS:'1',TWILIO_ACCOUNT_SID:'AC'+ 'a'.repeat(32),TWILIO_AUTH_TOKEN:'token-sintetico'};
 for(const [id,name,phone] of [[A,'Cliente A','+34000000001'],[B,'Cliente B','+34000000002']])await DB.prepare(`INSERT INTO tenants(id,slug,name,channel_address,system_prompt,active,created_at,updated_at,team_whatsapp) VALUES(?,?,?,?,?,1,?,?,?)`).bind(id,name.toLowerCase().replace(' ','-'),name,`whatsapp:${phone}`,'Demo',NOW.toISOString(),NOW.toISOString(),'whatsapp:+34000000003,whatsapp:+34000000003').run();
 const call=(path,method='GET',body,scope=SOCIO)=>{const url=new URL(`https://admin.test/api/admin/${path}`);return testing.adminRouter(new Request(url,{method,...(body===undefined?{}:{headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})}),env,{waitUntil(){}},url.pathname,url,{},scope);};
 const api=async(...args)=>(await call(...args)).json();
 const config=(extra={})=>({id:crypto.randomUUID(),version:0,enabled:true,vencimiento:'2026-11-25',dia:25,antelacion:3,corte_automatico:true,whatsapp:true,importe:10000,moneda:'EUR',instrucciones:'Referencia del contrato de prueba',...extra});
 return{DB,env,call,api,config};
}
test('corte manual sin cuota: aislado, auditado, idempotente y con reactivación versionada',async t=>{
 const{api,env,DB}=await fixture(t);
 const cut={id:crypto.randomUUID(),version:0,suspendido:true,motivo:'Revisión interna de contrato'};
 const saved=await api(`cobros/${A}/servicio`,'POST',cut);
 assert.equal(saved.item.suspendido,true);assert.equal(saved.item.suspension_origen,'manual');assert.equal(saved.item.perfil,null);
 assert.equal(await cobroSuspendido(env,A),true);assert.equal(await cobroSuspendido(env,B),false);
 await api(`cobros/${A}/servicio`,'POST',cut);
 assert.equal((await DB.prepare("SELECT COUNT(*) AS n FROM g_auditoria WHERE accion='cobros_corte_manual'").first()).n,1);
 const own=await api('cobros/mio','GET',undefined,CLIENTE);
 assert.equal(own.item.suspension_origen,'manual');assert.equal(own.item.servicio.motivo,undefined);assert.equal(own.item.servicio.updated_by,undefined);assert.ok(!own.item.mensaje.includes(cut.motivo));
 await assert.rejects(api(`cobros/${A}/servicio`,'POST',{...cut,id:crypto.randomUUID(),suspendido:false}),e=>e.code==='version_conflicto');
 await DB.prepare('UPDATE tenants SET active=0 WHERE id=?').bind(A).run();
 await api(`cobros/${A}/servicio`,'POST',{id:crypto.randomUUID(),version:1,suspendido:false,motivo:'Revisión finalizada'});
 assert.equal(await cobroSuspendido(env,A),false);assert.equal((await DB.prepare('SELECT active FROM tenants WHERE id=?').bind(A).first()).active,0);
});
test('validación mensual se apaga por cliente sin pagar, borrar historial o levantar corte manual',async t=>{
 t.mock.timers.enable({apis:['Date'],now:NOW});const{api,config,env,DB}=await fixture(t);
 const saved=await api(`cobros/${A}/configurar`,'POST',config());
 await api(`cobros/${B}/configurar`,'POST',config());
 const off={id:crypto.randomUUID(),version:1,enabled:false};
 await api(`cobros/${A}/mensual`,'POST',off);await api(`cobros/${A}/mensual`,'POST',off);
 assert.equal(await cobroSuspendido(env,A),false);assert.equal(await cobroSuspendido(env,B),true);
 assert.equal((await DB.prepare('SELECT pagado_en FROM cobros_ciclos WHERE id=?').bind(saved.item.ciclo.id).first()).pagado_en,null);
 await api(`cobros/${A}/servicio`,'POST',{id:crypto.randomUUID(),version:0,suspendido:true,motivo:'Pausa manual solicitada'});
 assert.equal(await cobroSuspendido(env,A),true);
 await api(`cobros/${A}/mensual`,'POST',{id:crypto.randomUUID(),version:2,enabled:true});
 await api(`cobros/${A}/pago`,'POST',{id:crypto.randomUUID(),version:3,ciclo_id:saved.item.ciclo.id,fecha:'2026-12-03',referencia:'Comprobado'});
 assert.equal(await cobroSuspendido(env,A),true,'pagar no levanta el corte manual');
 await api(`cobros/${A}/servicio`,'POST',{id:crypto.randomUUID(),version:1,suspendido:false,motivo:'Reactivar'});
 assert.equal(await cobroSuspendido(env,A),false);
 await api(`cobros/${B}/servicio`,'POST',{id:crypto.randomUUID(),version:0,suspendido:true,motivo:'Manual'});
 const lifted=await api(`cobros/${B}/servicio`,'POST',{id:crypto.randomUUID(),version:1,suspendido:false,motivo:'Retirar manual'});
 assert.equal(lifted.item.suspension_origen,'automatico','levantar manual no elude cuota vencida');
});
test('controles rechazan cortes sin motivo o con módulo pausado, y mensual sin ficha',async t=>{
 const{api,env,config}=await fixture(t);
 await assert.rejects(api(`cobros/${A}/servicio`,'POST',{id:crypto.randomUUID(),version:0,suspendido:true,motivo:' '}),e=>e.code==='corte_motivo_requerido');
 await assert.rejects(api(`cobros/${A}/mensual`,'POST',{id:crypto.randomUUID(),version:0,enabled:true}),e=>e.code==='cobro_sin_configurar');
 env.COBROS_ACTIVOS='0';
 await assert.rejects(api(`cobros/${A}/servicio`,'POST',{id:crypto.randomUUID(),version:0,suspendido:true,motivo:'Prueba'}),e=>e.code==='cobros_inactivos');
 await api(`cobros/${A}/configurar`,'POST',config());
 assert.equal(await cobroSuspendido(env,A),false);
});
test('validación mensual apagada no genera avisos ni llega al proveedor',async t=>{
 t.mock.timers.enable({apis:['Date'],now:NOW});const{api,config,env,DB}=await fixture(t);
 await api(`cobros/${A}/configurar`,'POST',config());await approved(DB);
 await api(`cobros/${A}/mensual`,'POST',{id:crypto.randomUUID(),version:1,enabled:false});
 t.mock.method(globalThis,'fetch',async()=>assert.fail('No llamar a Twilio con validación apagada'));
 await procesarCobros(env,NOW);assert.equal((await DB.prepare('SELECT COUNT(*) AS n FROM cobros_avisos').first()).n,0);
});
test('aviso web da plazo a cuota antigua: corte Madrid exacto, reintento posterior y siguiente cuota sin prórroga',async t=>{
 t.mock.timers.enable({apis:['Date'],now:NOW});const{api,config,env,DB}=await fixture(t);
 const saved=await api(`cobros/${A}/configurar`,'POST',config());assert.equal(await cobroSuspendido(env,A),true);
 const body={id:crypto.randomUUID(),version:1,ciclo_id:saved.item.ciclo.id,corte:'2026-12-04',mensaje:'Te avisamos antes de aplicar el corte.'};
 const aviso=await api(`cobros/${A}/aviso-web`,'POST',body);
 assert.equal(aviso.item.ciclo.vencimiento,'2026-11-25');assert.equal(aviso.item.perfil.dia,25);assert.equal(aviso.item.corte,'2026-12-04');assert.equal(aviso.item.suspendido,false);
 assert.match(aviso.item.mensaje,/pago pendiente del 25\/11\/2026/);assert.match(aviso.item.mensaje,/hasta el 03\/12\/2026, inclusive/);assert.match(aviso.item.mensaje,/04\/12\/2026 a las 00:00 de Madrid/);
 assert.match(aviso.item.mensaje,/Referencia del contrato de prueba/,'conserva instrucciones de pago');
 const own=await api('cobros/mio','GET',undefined,CLIENTE);assert.equal(own.item.ciclo.aviso_web_id,body.id);assert.equal(own.item.ciclo.aviso_web_texto,body.mensaje);
 t.mock.timers.setTime(new Date('2026-12-03T22:59:59Z').getTime());assert.equal(await cobroSuspendido(env,A),false);
 t.mock.timers.setTime(new Date('2026-12-03T23:00:00Z').getTime());assert.equal(await cobroSuspendido(env,A),true);
 await api(`cobros/${A}/aviso-web`,'POST',body);
 assert.equal((await DB.prepare("SELECT COUNT(*) AS n FROM g_auditoria WHERE accion='cobros_aviso_web'").first()).n,1);
 const paid=await api(`cobros/${A}/pago`,'POST',{id:crypto.randomUUID(),version:2,ciclo_id:saved.item.ciclo.id,fecha:'2026-12-04',referencia:'Pago verificado'});
 assert.equal(paid.item.ciclo.vencimiento,'2026-12-25');assert.equal(paid.item.ciclo.corte_diferido,null);assert.equal(paid.item.ciclo.aviso_web_id,null);assert.equal(paid.item.mensaje,null);
 assert.equal(await cobroSuspendido(env,A),false);assert.equal(paid.item.historial.find(c=>c.id===saved.item.ciclo.id).aviso_web_id,body.id);
});
test('aviso web arma el calendario y el plazo de forma atómica, no acorta plazos ni admite otra cuota',async t=>{
 t.mock.timers.enable({apis:['Date'],now:NOW});const{api,config,env}=await fixture(t);
 const saved=await api(`cobros/${A}/configurar`,'POST',config({enabled:false,corte_automatico:false}));
 const body={id:crypto.randomUUID(),version:0,ciclo_id:saved.item.ciclo.id,corte:'2026-12-05',mensaje:'Aviso excepcional'};
 await assert.rejects(api(`cobros/${A}/aviso-web`,'POST',body),e=>e.code==='version_conflicto');
 const unchanged=await api('cobros/mio','GET',undefined,CLIENTE);assert.equal(unchanged.item.perfil.enabled,0);assert.equal(unchanged.item.ciclo.aviso_web_id,null);
 const ok=await api(`cobros/${A}/aviso-web`,'POST',{...body,id:crypto.randomUUID(),version:1});
 assert.equal(ok.item.perfil.enabled,1);assert.equal(ok.item.perfil.corte_automatico,1);assert.equal(await cobroSuspendido(env,A),false);
 const audit=JSON.parse((await env.DB.prepare("SELECT detalle FROM g_auditoria WHERE accion='cobros_aviso_web'").first()).detalle);assert.deepEqual(audit.antes,{enabled:0,corte_automatico:0});assert.deepEqual(audit.despues,{enabled:1,corte_automatico:1});
 await assert.rejects(api(`cobros/${A}/aviso-web`,'POST',{...body,id:crypto.randomUUID(),version:2,corte:'2026-12-04'}),e=>e.code==='no_acortar_plazo');
 await assert.rejects(api(`cobros/${B}/aviso-web`,'POST',{...body,id:crypto.randomUUID(),version:0}),e=>e.code==='cuota_pendiente_requerida');
 await api(`cobros/${A}/servicio`,'POST',{id:crypto.randomUUID(),version:0,suspendido:true,motivo:'Manual independiente'});
 await assert.rejects(api(`cobros/${A}/aviso-web`,'POST',{...body,id:crypto.randomUUID(),version:2}),e=>e.code==='corte_manual_activo');
 assert.equal(await cobroSuspendido(env,A),true);
});
test('aviso web sólo para deuda vencida y fecha futura válida; no envía WhatsApp ni cambia sus opciones',async t=>{
 t.mock.timers.enable({apis:['Date'],now:NOW});const{api,config,env,DB}=await fixture(t);await approved(DB);
 const saved=await api(`cobros/${A}/configurar`,'POST',config());
 const body={id:crypto.randomUUID(),version:1,ciclo_id:saved.item.ciclo.id,corte:'2026-12-04',mensaje:''};
 t.mock.method(globalThis,'fetch',async()=>assert.fail('El aviso excepcional es sólo web'));
 for(const corte of ['2026-12-03','2026-11-30','2026-02-30'])await assert.rejects(api(`cobros/${A}/aviso-web`,'POST',{...body,id:crypto.randomUUID(),corte}),e=>e.code==='corte_futuro_requerido');
 const result=await api(`cobros/${A}/aviso-web`,'POST',body);assert.equal(result.item.perfil.whatsapp,1);
 await procesarCobros(env,NOW);await procesarCobros(env,new Date('2026-12-04T11:00:00Z'));assert.equal((await DB.prepare('SELECT COUNT(*) AS n FROM cobros_avisos').first()).n,0);
 const other=await api(`cobros/${B}/configurar`,'POST',config({vencimiento:'2026-12-06'}));
 await assert.rejects(api(`cobros/${B}/aviso-web`,'POST',{...body,id:crypto.randomUUID(),ciclo_id:other.item.ciclo.id,corte:'2026-12-11'}),e=>e.code==='cuota_vencida_requerida');
 env.COBROS_ACTIVOS='0';await assert.rejects(api(`cobros/${A}/aviso-web`,'POST',{...body,id:crypto.randomUUID(),version:2}),e=>e.code==='cobros_inactivos');
});
test('cambiar configuración conserva prórroga; cambiar vencimiento retira el aviso anterior',async t=>{
 t.mock.timers.enable({apis:['Date'],now:NOW});const{api,config}=await fixture(t);
 const saved=await api(`cobros/${A}/configurar`,'POST',config());
 await api(`cobros/${A}/aviso-web`,'POST',{id:crypto.randomUUID(),version:1,ciclo_id:saved.item.ciclo.id,corte:'2026-12-04',mensaje:''});
 const same=await api(`cobros/${A}/configurar`,'POST',config({version:2,whatsapp:false}));assert.equal(same.item.corte,'2026-12-04');assert.ok(same.item.ciclo.aviso_web_id);
 const changed=await api(`cobros/${A}/configurar`,'POST',config({version:3,vencimiento:'2026-12-10'}));assert.equal(changed.item.ciclo.aviso_web_id,null);assert.equal(changed.item.ciclo.corte_diferido,null);assert.equal(changed.item.corte,'2026-12-15');
});
test('corte manual concurrente impide publicar el plazo y revierte el batch completo',async t=>{
 t.mock.timers.enable({apis:['Date'],now:NOW});const{api,config,env,DB}=await fixture(t);
 const saved=await api(`cobros/${A}/configurar`,'POST',config({enabled:false,corte_automatico:false}));
 let inject=true;env.DB={...DB,async batch(statements){if(inject){inject=false;await DB.prepare('INSERT INTO cobros_servicio(tenant_id,suspendido,motivo,version,updated_at,updated_by) VALUES(?,1,?,1,?,?)').bind(A,'Manual concurrente',NOW.toISOString(),'otro@velai.test').run();}return DB.batch(statements);}};
 await assert.rejects(api(`cobros/${A}/aviso-web`,'POST',{id:crypto.randomUUID(),version:1,ciclo_id:saved.item.ciclo.id,corte:'2026-12-04',mensaje:''}),e=>e.code==='corte_manual_activo');
 const p=await DB.prepare('SELECT enabled,corte_automatico,version FROM cobros_perfiles WHERE tenant_id=?').bind(A).first();assert.deepEqual(p,{enabled:0,corte_automatico:0,version:1});
 assert.equal((await DB.prepare('SELECT aviso_web_id FROM cobros_ciclos WHERE id=?').bind(saved.item.ciclo.id).first()).aviso_web_id,null);
 assert.equal((await DB.prepare("SELECT COUNT(*) AS n FROM g_auditoria WHERE accion='cobros_aviso_web'").first()).n,0);assert.equal(await cobroSuspendido(env,A),true);
});
test('calendario Madrid, años bisiestos, mes corto y cinco días exactos',()=>{
 assert.equal(fechaCobro(new Date('2026-12-02T23:30:00Z')),'2026-12-03');
 assert.equal(siguienteVencimiento('2028-01-31',31),'2028-02-29');
 assert.equal(siguienteVencimiento('2028-02-29',31),'2028-03-31');
 assert.equal(sumarDias('2026-10-23',5),'2026-10-28');
 const p={enabled:1,corte_automatico:1,antelacion:3},c={vencimiento:'2026-11-25'};
 for(const [day,phase,blocked]of[['2026-11-21',null,false],['2026-11-22','previo',false],['2026-11-25','vence_hoy',false],['2026-11-29','vencido',false],['2026-11-30','corte',true],['2026-12-03','corte',true]]){const s=estadoCobro(p,c,day);assert.equal(s.fase,phase);assert.equal(s.suspendido,blocked);}
 assert.equal(estadoCobro({...p,antelacion:2},c,'2026-11-22').fase,null);
 assert.equal(estadoCobro(p,c,'2026-12-03',false).suspendido,false);
 assert.deepEqual(destinosCobro('whatsapp:+34000000003,whatsapp:+34000000003,basura'),['whatsapp:+34000000003']);
});
test('sin configurar no se corta; cuota atrasada se paga una vez, avanza mes y preserva otras pausas',async t=>{
 t.mock.timers.enable({apis:['Date'],now:NOW});const{DB,env,api,config}=await fixture(t);
 assert.equal(await cobroSuspendido(env,A),false);
 const saved=await api(`cobros/${A}/configurar`,'POST',config());
 assert.equal(saved.item.suspendido,true);assert.equal(saved.item.corte,'2026-11-30');
 assert.equal(await cobroSuspendido(env,B),false);
 await DB.prepare('UPDATE tenants SET active=0 WHERE id=?').bind(A).run();
 const body={id:crypto.randomUUID(),version:1,ciclo_id:saved.item.ciclo.id,fecha:'2026-12-03',referencia:'Pago comprobado'};
 const payment=await api(`cobros/${A}/pago`,'POST',body);
 assert.equal(payment.item.ciclo.vencimiento,'2026-12-25');assert.equal(payment.item.suspendido,false);
 await api(`cobros/${A}/pago`,'POST',body);
 assert.equal((await DB.prepare('SELECT COUNT(*) AS n FROM cobros_ciclos WHERE tenant_id=?').bind(A).first()).n,2);
 assert.equal((await DB.prepare('SELECT active FROM tenants WHERE id=?').bind(A).first()).active,0);
 assert.equal((await DB.prepare("SELECT COUNT(*) AS n FROM g_auditoria WHERE accion='cobros_pago'").first()).n,1);
 const cash=await DB.prepare('SELECT COUNT(*) AS n FROM fin_movimientos').first();assert.equal(cash.n,0);
 await assert.rejects(api(`cobros/${A}/pago`,'POST',{...body,referencia:'Otro importe'}),e=>e.code==='idempotencia_conflicto');
});
test('versiones concurrentes y payloads inválidos no corrompen el calendario',async t=>{
 const{api,config,DB}=await fixture(t);const body=config();
 await api(`cobros/${A}/configurar`,'POST',body);
 await assert.rejects(api(`cobros/${A}/configurar`,'POST',{...body,id:crypto.randomUUID()}),e=>e.code==='version_conflicto');
 assert.equal((await DB.prepare('SELECT COUNT(*) AS n FROM cobros_operaciones').first()).n,1);
 for(const extra of[{vencimiento:'2026-02-30'},{dia:32},{antelacion:1},{importe:-1},{moneda:'ABC'},{enabled:'true'},{ajeno:B}])await assert.rejects(api(`cobros/${B}/configurar`,'POST',config(extra)),e=>e.status===400);
});
test('aislamiento: cliente sólo lee su cuota, no accede al listado ni confirma pagos',async t=>{
 const{api,call,config,env}=await fixture(t);
 await api(`cobros/${A}/configurar`,'POST',config());await api(`cobros/${B}/configurar`,'POST',config({importe:987654}));
 const own=await api(`cobros/mio?tenant_id=${B}`,'GET',undefined,CLIENTE);
 assert.equal(own.item.tenant_id,A);assert.equal(own.item.ciclo.importe,10000);assert.equal(own.item.destinatarios,undefined);assert.equal(own.item.avisos,undefined);
 for(const route of cobros.routes.filter(r=>r.path!=='/api/admin/cobros/mio')){
  const original=env.DB;env.DB={prepare(){assert.fail('No consultar sin permiso');}};
  try{await assert.rejects(call(route.path.replace('/api/admin/','').replace(':id',A),route.method,route.method==='POST'?{}:undefined,CLIENTE),e=>e.status===403);}finally{env.DB=original;}
 }
});
async function approved(DB){await DB.prepare("UPDATE tenants SET twilio_from=?,twilio_subaccount_sid=NULL WHERE slug='velai'").bind('whatsapp:+34000000004').run();await DB.prepare("INSERT INTO tenant_templates(tenant_id,kind,sid,status,categoria,created_at,updated_at) SELECT id,'aviso_cobro',?,'approved','UTILITY',?,? FROM tenants WHERE slug='velai'").bind('HX'+'b'.repeat(32),NOW.toISOString(),NOW.toISOString()).run();}
test('avisos por destinatario sin duplicados con ticks concurrentes; pago cancela siguientes fases',async t=>{
 t.mock.timers.enable({apis:['Date'],now:NOW});const{api,config,env,DB}=await fixture(t);await approved(DB);
 const saved=await api(`cobros/${A}/configurar`,'POST',config({vencimiento:'2026-12-06',dia:6}));
 let sends=0;t.mock.method(globalThis,'fetch',async(_url,opts)=>{if(opts.method!=='POST')return Response.json({status:'delivered'});sends++;const form=new URLSearchParams(opts.body);assert.equal(form.get('ContentSid'),'HX'+'b'.repeat(32));assert.equal(form.has('Body'),false);assert.match(form.get('ContentVariables'),/06\/12\/2026/);return Response.json({sid:'SM'+'c'.repeat(32)});});
 await Promise.all([procesarCobros(env,NOW),procesarCobros(env,NOW)]);assert.equal(sends,1);
 const a=await DB.prepare('SELECT * FROM cobros_avisos').first();assert.equal(a.estado,'aceptado');assert.match(a.mensaje,/11\/12\/2026/);assert.ok(COBRO_TEMPLATE_BODY.includes('{{6}}'));
 await api(`cobros/${A}/pago`,'POST',{id:crypto.randomUUID(),version:1,ciclo_id:saved.item.ciclo.id,fecha:'2026-12-03',referencia:'Confirmado'});
 await procesarCobros(env,new Date('2026-12-06T11:00:00Z'));assert.equal(sends,1);
});
test('plantilla ausente bloquea visible; aprobación permite primer intento; timeout nunca se reenvía',async t=>{
 t.mock.timers.enable({apis:['Date'],now:NOW});const{api,config,env,DB}=await fixture(t);await api(`cobros/${A}/configurar`,'POST',config());
 let sends=0;t.mock.method(globalThis,'fetch',async()=>{sends++;throw new Error('timeout simulado');});
 await procesarCobros(env,NOW);assert.equal(sends,0);assert.equal((await DB.prepare('SELECT estado FROM cobros_avisos').first()).estado,'bloqueado');
 await approved(DB);await procesarCobros(env,NOW);await procesarCobros(env,NOW);assert.equal(sends,1);assert.equal((await DB.prepare('SELECT estado FROM cobros_avisos').first()).estado,'revisar');
});
test('suspensión bloquea Twilio firmado antes de IA y salida; flag apagado no consulta cobros',async t=>{
 t.mock.timers.enable({apis:['Date'],now:NOW});const{api,config,env}=await fixture(t);await api(`cobros/${A}/configurar`,'POST',config());
 t.mock.method(globalThis,'fetch',async()=>assert.fail('No gastar ni enviar con suspensión'));
 const params={AccountSid:env.TWILIO_ACCOUNT_SID,To:'whatsapp:+34000000001',From:'whatsapp:+34000000009',Body:'Hola',MessageSid:'SM'+'d'.repeat(32)};
 const url='https://worker.test/';const encoded=url+Object.keys(params).sort().map(k=>k+params[k]).join('');
 const key=await crypto.subtle.importKey('raw',new TextEncoder().encode(env.TWILIO_AUTH_TOKEN),{name:'HMAC',hash:'SHA-1'},false,['sign']);
 const sig=btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign('HMAC',key,new TextEncoder().encode(encoded)))));
 const request=()=>new Request(url,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded','X-Twilio-Signature':sig},body:new URLSearchParams(params)});
 const response=await handleTwilio(request(),env,{waitUntil(){}},{});
 assert.equal(response.status,200);assert.ok(!(await response.text()).includes('<Message>'));
 await handleTwilio(request(),env,{waitUntil(){}},{});
 assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM conv_messages WHERE text='Hola'").first()).n,1,'guardar entrante sin IA ni duplicar el reintento');
 assert.equal((await sendTwilioText(env,{id:A},params.To,params.From,'test')).error,'billing_suspended');
 assert.equal(await cobroSuspendido({COBROS_ACTIVOS:'0',DB:{prepare(){assert.fail('off no consulta');}}},A),false);
});
test('aplazar la cuota permite avisar de la nueva fecha y conserva las entregas anteriores',async t=>{
 t.mock.timers.enable({apis:['Date'],now:NOW});const{api,config,env,DB}=await fixture(t);await approved(DB);
 await api(`cobros/${A}/configurar`,'POST',config({vencimiento:'2026-12-06'}));
 let sends=0;t.mock.method(globalThis,'fetch',async(_url,opts)=>opts.method==='POST'?(sends++,Response.json({sid:'SM'+String(sends).repeat(32)})):Response.json({status:'delivered'}));
 await procesarCobros(env,NOW);
 await api(`cobros/${A}/configurar`,'POST',config({version:1,vencimiento:'2026-12-07'}));
 await procesarCobros(env,new Date('2026-12-04T11:00:00Z'));await procesarCobros(env,new Date('2026-12-04T11:05:00Z'));
 assert.equal(sends,2);const rows=(await DB.prepare('SELECT vencimiento,estado FROM cobros_avisos ORDER BY vencimiento').all()).results;
 assert.deepEqual(rows.map(x=>x.vencimiento),['2026-12-06','2026-12-07']);assert.ok(rows.every(x=>x.estado==='entregado'));
});
test('aviso abandonado pasa a revisar sin reenvío',async t=>{
 const{api,config,env,DB}=await fixture(t);await api(`cobros/${A}/configurar`,'POST',config());await procesarCobros(env,NOW);
 await DB.prepare("UPDATE cobros_avisos SET estado='en_proceso',updated_at='2026-12-03T10:00:00Z'").run();
 let sends=0;t.mock.method(globalThis,'fetch',async()=>{sends++;assert.fail('No reenviar un resultado incierto');});
 await procesarCobros(env,NOW);const a=await DB.prepare('SELECT estado,error FROM cobros_avisos').first();
 assert.deepEqual(a,{estado:'revisar',error:'proceso_interrumpido'});assert.equal(sends,0);
});
test('listado con más de veinte clientes mantiene seis consultas y no mezcla sus cuotas',async t=>{
 const{api,config,env,DB}=await fixture(t);await api(`cobros/${A}/configurar`,'POST',config());
 for(let i=0;i<25;i++)await DB.prepare('INSERT INTO tenants(id,slug,name,channel_address,system_prompt,active,created_at,updated_at) VALUES(?,?,?,?,?,1,?,?)').bind(crypto.randomUUID(),`demo-${i}`,`Demo ${i}`,`web:demo-${i}`,'Demo',NOW.toISOString(),NOW.toISOString()).run();
 let queries=0;env.DB={...DB,prepare(sql){queries++;return DB.prepare(sql);}};
 const list=await api('cobros');assert.equal(queries,6);assert.equal(list.items.length,29);
 assert.equal(list.items.filter(x=>x.ciclo).length,1);assert.equal(list.items.find(x=>x.tenant_id===A).ciclo.importe,10000);
});
test('confirmaciones de reserva suspendidas no consumen intentos ni llaman a Twilio',async t=>{
 const{processBookingNotifications}=await import('../worker/app.js');
 let writes=0;const env={COBROS_ACTIVOS:'1',BOOKING_ORIGIN:'https://citas.test',DB:{prepare(sql){return{bind(){return this;},async all(){return{results:[{appointment_id:'demo',tenant_id:A}]};},async first(){assert.match(sql,/cobros_perfiles/);return{enabled:1,corte_automatico:1,vencimiento:'2025-01-01'};},async run(){writes++;return{meta:{changes:1}};}};}}};
 t.mock.method(globalThis,'fetch',async()=>assert.fail('No enviar durante la suspensión'));
 await processBookingNotifications(env);assert.equal(writes,0);
});
test('cron acota consultas y avanza a clientes restantes en el siguiente tick',async t=>{
 const{api,config,env,DB}=await fixture(t);await approved(DB);
 for(let i=0;i<10;i++){
  const id=crypto.randomUUID();await DB.prepare('INSERT INTO tenants(id,slug,name,channel_address,system_prompt,active,created_at,updated_at,team_whatsapp) VALUES(?,?,?,?,?,1,?,?,?)').bind(id,`lote-${i}`,`Lote ${i}`,`web:lote-${i}`,'Demo',NOW.toISOString(),NOW.toISOString(),'whatsapp:+34000000003').run();
  await api(`cobros/${id}/configurar`,'POST',config());
 }
 let queries=0,sends=0;env.DB={...DB,prepare(sql){queries++;return DB.prepare(sql);}};
 t.mock.method(globalThis,'fetch',async(_url,opts)=>opts.method==='POST'?(sends++,Response.json({sid:'SM'+sends.toString(16).repeat(32)})):Response.json({status:'delivered'}));
 await procesarCobros(env,NOW);assert.equal(sends,4);assert.ok(queries<=23,`${queries} consultas en primer tick`);
 queries=0;await procesarCobros(env,new Date('2026-12-03T11:05:00Z'));assert.equal(sends,8);assert.ok(queries<=25,`${queries} consultas en segundo tick`);
});
test('plantilla de cobros se crea y consulta en la cuenta padre de Velai; no en la subcuenta de un cliente',async t=>{
 const{env,DB}=await fixture(t);const parent=await DB.prepare("SELECT id FROM tenants WHERE slug='velai'").first();
 const sid='HX'+'e'.repeat(32),calls=[];
 t.mock.method(globalThis,'fetch',async(url,opts)=>{
  calls.push(String(url));assert.equal(opts.headers.Authorization,`Basic ${btoa(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`)}`);
  if(opts.method==='GET')return Response.json({whatsapp:{status:'approved',category:'UTILITY'}});
  return Response.json({sid});
 });
 const r=await testing.handleProvision(new Request('https://admin.test/',{method:'POST'}),env,{waitUntil(p){p?.catch(()=>{});}},parent.id,'plantillas/aviso_cobro',SOCIO.email);
 assert.equal(r.status,201);assert.equal(calls.length,2);
 await testing.pollTemplateApprovals(env);
 const saved=await DB.prepare("SELECT status,categoria FROM tenant_templates WHERE tenant_id=? AND kind='aviso_cobro'").bind(parent.id).first();
 assert.deepEqual(saved,{status:'approved',categoria:'UTILITY'});
});
