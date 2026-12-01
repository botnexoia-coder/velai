import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { sqliteD1 } from './helpers/sqlite-d1.js';
import { encryptSecret, decryptSecret } from '../worker/crypto.js';
import { instagramWebhook, instagramEvents, instagramText, sendInstagramText, purgeInstagramReceipts } from '../worker/instagram.js';
import { createInstagramRoutes } from '../worker/routes/instagram.js';
import { handleInstagramMessage, HttpError, testing } from '../worker/app.js';

const ZOE = '00000000-0000-4000-8000-000000000071';
const OTHER = '00000000-0000-4000-8000-000000000072';
const ACCOUNT = '178400000000001', SENDER = '123450000000001';
const TOKEN = 'synthetic-token-not-a-real-instagram-secret';
const baseEnv = { INSTAGRAM_APP_SECRET: 'synthetic-app-secret', INSTAGRAM_VERIFY_TOKEN: 'synthetic-verify-token',
  INSTAGRAM_ENABLED_TENANTS: 'zoe', SECRETS_KEK: btoa('12345678901234567890123456789012') };
function payload(mid = 'mid.test', timestamp = Date.now()) {
  return { object: 'instagram', entry: [{id: ACCOUNT, messaging: [{sender: {id: SENDER}, recipient: {id: ACCOUNT}, timestamp, message: {mid, text: 'Necesito información de un viaje'}}]}] };
}
async function signed(data, env = baseEnv) {
  const body = typeof data === 'string' ? data : JSON.stringify(data);
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.INSTAGRAM_APP_SECRET), {name: 'HMAC', hash: 'SHA-256'}, false, ['sign']);
  const sig = Array.from(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body))), x => x.toString(16).padStart(2, '0')).join('');
  return new Request('https://api.test/instagram/webhook', {method: 'POST', body, headers: {'X-Hub-Signature-256': `sha256=${sig}`}});
}
function execution() {
  const tasks = [];
  return {waitUntil(p) { tasks.push(p); }, async drain() { for(let i = 0; i < tasks.length; i++) await tasks[i]; }};
}
async function fixture(t) {
  const DB = await sqliteD1(); t.after(() => DB.close());
  await DB.prepare(`INSERT INTO tenants(id,slug,name,channel_address,system_prompt,active,plan,created_at,updated_at)
    VALUES(?,'zoe','Zoe de prueba','web:zoe','Atiende consultas de viajes.',1,'profesional','2026-11-27','2026-11-27')`).bind(ZOE).run();
  const encrypted = await encryptSecret(baseEnv, `instagram:${ZOE}:${ACCOUNT}`, TOKEN);
  await DB.prepare('INSERT INTO tenant_instagram(tenant_id,account_id,access_token_enc,enabled,updated_at) VALUES(?,?,?,1,?)').bind(ZOE, ACCOUNT, encrypted, '2026-11-27').run();
  await DB.prepare("INSERT INTO tenant_channels(address,tenant_id,kind,created_at) VALUES(?,?,'instagram',?)").bind(`instagram:${ACCOUNT}`, ZOE, '2026-11-27').run();
  return {DB, env: {...baseEnv, DB}, tenant: {id: ZOE, slug: 'zoe', active: 1, plan: 'profesional', system_prompt: 'Atiende consultas de viajes.'}};
}

test('Instagram rechaza firma ausente, bytes alterados y cuerpos excesivos antes de consultar datos', async () => {
  const env = {...baseEnv, DB: {prepare() { throw Error('DB must not be read'); }}};
  const ctx = execution();
  assert.equal((await instagramWebhook(new Request('https://api.test/instagram/webhook', {method: 'POST', body: '{}'}), env, ctx, () => {})).status, 403);
  const good = await signed(payload());
  const altered = new Request(good.url, {method: 'POST', body: '{}', headers: good.headers});
  assert.equal((await instagramWebhook(altered, env, ctx, () => {})).status, 403);
  assert.equal((await instagramWebhook(new Request(good.url, {method: 'POST', body: 'x'.repeat(262145)}), env, ctx, () => {})).status, 413);
});

test('challenge necesita token exacto, modo y reto numérico; no usa DB', async () => {
  const env = {...baseEnv, DB: {}};
  const url = 'https://api.test/instagram/webhook?hub.mode=subscribe&hub.challenge=123&hub.verify_token=';
  assert.equal((await instagramWebhook(new Request(url+'bad'), env, execution(), () => {})).status, 403);
  assert.equal(await (await instagramWebhook(new Request(url+baseEnv.INSTAGRAM_VERIFY_TOKEN), env, execution(), () => {})).text(), '123');
});

test('un fallo de almacenamiento previo al acuse permite que Meta reintente sin llamar al motor', async () => {
  let calls = 0;
  const env = {...baseEnv, DB: {prepare() { throw Error('synthetic database unavailable'); }}};
  assert.equal((await instagramWebhook(await signed(payload()), env, execution(), () => {calls++;})).status, 503);
  assert.equal(calls, 0);
});

test('ecos, identidad cruzada, recibos y mensajes fuera de ventana no disparan conversación', () => {
  for (const change of [e => {e.message.is_echo = true;}, e => {e.recipient.id = '178499999999999';}, e => {delete e.message;}, e => {e.timestamp = Date.now()-86400001;}, e => {e.timestamp=Date.now()+600000;}]) {
    const p = payload(); change(p.entry[0].messaging[0]); assert.deepEqual(instagramEvents(p), []);
  }
});

test('dos entregas concurrentes y un reintento reclaman el mensaje una sola vez en SQLite', async t => {
  const {env, DB} = await fixture(t); let count = 0; const ctx = execution();
  const handler = async () => {count++;};
  await Promise.all([signed(payload('same')).then(r => instagramWebhook(r, env, ctx, handler)), signed(payload('same')).then(r => instagramWebhook(r, env, ctx, handler))]);
  await ctx.drain();
  await instagramWebhook(await signed(payload('same')), env, ctx, handler); await ctx.drain();
  assert.equal(count, 1);
  assert.equal((await DB.prepare('SELECT state FROM instagram_inbound_events').first()).state, 'processed');
});

test('una cuenta desconocida, otro cliente o un tenant no habilitado no procesa mensajes', async t => {
  const {env} = await fixture(t); const ctx = execution(); let count = 0;
  const p = payload(); p.entry[0].id = p.entry[0].messaging[0].recipient.id = '178499999999999';
  await instagramWebhook(await signed(p), env, ctx, () => {count++;});
  await instagramWebhook(await signed(payload()), {...env, INSTAGRAM_ENABLED_TENANTS: 'another-client'}, ctx, () => {count++;});
  await ctx.drain(); assert.equal(count, 0);
});

test('fallo del procesamiento queda visible y no se reenvía ni consume de nuevo', async t => {
  const {env, DB} = await fixture(t); const ctx = execution(); let count = 0;
  const fail = async () => {count++; throw Error('fake failure');};
  await instagramWebhook(await signed(payload('uncertain')), env, ctx, fail); await ctx.drain();
  await instagramWebhook(await signed(payload('uncertain')), env, ctx, fail); await ctx.drain();
  assert.equal(count, 1); assert.equal((await DB.prepare('SELECT state FROM instagram_inbound_events').first()).state, 'needs_review');
});

test('envío usa Graph, credencial de ese cliente, ventana firmada y texto UTF-8 de hasta1000bytes', async t => {
  const {env, tenant, DB} = await fixture(t); const original = globalThis.fetch; t.after(() => {globalThis.fetch = original;});
  const calls = [];
  globalThis.fetch = async (url, init) => {calls.push({url, init}); return Response.json({message_id: 'm.out'});};
  await DB.prepare("INSERT INTO instagram_inbound_events VALUES(?,?,?,?,?,'processed',?)").bind(ZOE, ACCOUNT, 'first', SENDER, Date.now(), 'now').run();
  assert.equal((await sendInstagramText(env, tenant, `instagram:${ACCOUNT}`, `instagram:${SENDER}`, 'Hola')).ok, true);
  assert.match(calls[0].url, /^https:\/\/graph.instagram.com\/v27.0\//);
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${TOKEN}`); assert.equal(calls[0].url.includes(TOKEN), false);
  assert.equal((await sendInstagramText(env, tenant, `instagram:${ACCOUNT}`, `instagram:${SENDER}`, '😀'.repeat(251))).error, 'instagram_message_too_long');
  await DB.prepare('UPDATE instagram_inbound_events SET inbound_at=?').bind(Date.now()-86400001).run();
  assert.equal((await sendInstagramText(env, tenant, `instagram:${ACCOUNT}`, `instagram:${SENDER}`, 'Fuera')).error, 'window_closed');
  assert.equal((await sendInstagramText(env, {...tenant, id: OTHER}, `instagram:${ACCOUNT}`, `instagram:${SENDER}`, 'Cruzado')).error, 'instagram_not_configured');
  assert.equal(calls.length, 1);
  assert.ok(new TextEncoder().encode(instagramText('😀'.repeat(600))).length <= 1000);
});

test('conectar valida identidad, cifra token y nunca lo devuelve; cliente no puede gestionar', async t => {
  const {env, DB} = await fixture(t); const original = globalThis.fetch; t.after(() => {globalThis.fetch = original;});
  const calls = []; globalThis.fetch = async (url, init) => {calls.push({url, init}); return Response.json(url.includes('/me?') ? {user_id: ACCOUNT, username: 'zoe_demo'} : {success: true});};
  const app = new Hono(); const scopes = new WeakMap();
  app.use('*', async (c,next) => {c.set('scope', scopes.get(c.req.raw)); c.set('config', {}); await next();}); app.route('/', createInstagramRoutes()); app.onError(e => {throw e;});
  const api = async (method, body, role = 'velai') => {
    const req = new Request(`https://admin.test/api/admin/tenants/${ZOE}/instagram`, {method, ...(body ? {headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)} : {})});
    scopes.set(req, {role, tenantId: role === 'cliente' ? OTHER : null, email: 'admin@test.invalid'}); return app.fetch(req, env, execution());
  };
  await assert.rejects(api('POST', {account_id: ACCOUNT, access_token: TOKEN}, 'cliente'), e => e instanceof HttpError && e.status === 403);
  assert.equal(calls.length, 0);
  const response = await api('POST', {account_id: ACCOUNT, access_token: TOKEN}); assert.equal(response.status, 201);
  const read = await (await api('GET')).text(); assert.equal(read.includes(TOKEN), false); assert.equal(read.includes('access_token_enc'), false);
  const row = await DB.prepare('SELECT access_token_enc FROM tenant_instagram WHERE tenant_id=?').bind(ZOE).first();
  assert.notEqual(row.access_token_enc, TOKEN);
  assert.equal((await decryptSecret(env, `instagram:${ZOE}:${ACCOUNT}`, row.access_token_enc)).value, TOKEN);
  await assert.rejects(decryptSecret(env, `instagram:${OTHER}:${ACCOUNT}`, row.access_token_enc));
  assert.equal((await DB.prepare('SELECT note FROM tenant_versions WHERE tenant_id=?').bind(ZOE).first()).note.includes(TOKEN), false);
});

test('el mensaje firmado llega al motor común y al transporte Instagram sin llamadas reales', async t => {
  const {env, DB} = await fixture(t); const original = globalThis.fetch; t.after(() => {globalThis.fetch = original;});
  const sent = []; globalThis.fetch = async (url, init) => {
    if (String(url).startsWith('https://api.anthropic.com/')) return Response.json({content: [{type: 'text', text: 'Soy Vai, el asistente de Zoe. ¿Qué destino te interesa?'}], stop_reason: 'end_turn', usage: {input_tokens: 10, output_tokens: 10}});
    if (String(url).startsWith('https://graph.instagram.com/')) {sent.push(JSON.parse(init.body)); return Response.json({message_id: 'm.output'});}
    throw Error('Unexpected external call: '+url);
  };
  const ctx = execution();
  await instagramWebhook(await signed(payload('engine')), {...env, ANTHROPIC_API_KEY: 'synthetic'}, ctx,
    (tenant, event, e, c) => handleInstagramMessage({SYSTEM: 'Responde consultas.', DEMOS: {}, GUARDRAILS: ''}, tenant, event, e, c));
  await ctx.drain();
  assert.equal(sent.length, 1); assert.equal(sent[0].recipient.id, SENDER);
  const conv = await DB.prepare("SELECT channel,external_id,inbox_address FROM conversations WHERE tenant_id=?").bind(ZOE).first();
  assert.equal(conv.channel, 'instagram'); assert.equal(conv.external_id, `instagram:${SENDER}`); assert.equal(conv.inbox_address, `instagram:${ACCOUNT}`);
  assert.equal((await DB.prepare('SELECT COUNT(*) n FROM conv_messages').first()).n, 2);
});

test('recibos de transporte respetan retención sin borrar el mensaje reciente', async t => {
  const {env, DB} = await fixture(t);
  for (const [mid, age] of [['old', 91], ['new', 1]]) {
    await DB.prepare("INSERT INTO instagram_inbound_events VALUES(?,?,?,?,?,'processed',?)")
      .bind(ZOE, ACCOUNT, mid, SENDER, Date.now()-age*86400000, new Date(Date.now()-age*86400000).toISOString()).run();
  }
  await purgeInstagramReceipts(env, 90);
  assert.deepEqual((await DB.prepare('SELECT message_id FROM instagram_inbound_events').all()).results, [{message_id: 'new'}]);
});

test('un fallo de entrega después de tools queda pendiente de revisión sin repetir el consumo', async t => {
  const {env, DB} = await fixture(t); env.GOOGLE_OAUTH_CLIENT_ID = 'synthetic-client-id'; env.ANTHROPIC_API_KEY = 'synthetic';
  await DB.prepare("INSERT INTO tenant_calendars(tenant_id,provider,refresh_token_enc,connected_by,connected_at,updated_at) VALUES(?,'google','synthetic','test','now','now')").bind(ZOE).run();
  const original = globalThis.fetch; t.after(() => {globalThis.fetch = original;});
  let ai = 0, deliveries = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith('https://api.anthropic.com/')) {
      ai++;
      assert.ok(JSON.parse(init.body).tools.some(tool => tool.name === 'consultar_disponibilidad'));
      return Response.json(ai === 1
        ? {stop_reason: 'tool_use', content: [{type: 'tool_use', id: 'tool.synthetic', name: 'consultar_disponibilidad', input: {fecha: 'invalid'}}]}
        : {stop_reason: 'end_turn', content: [{type: 'text', text: 'Dime qué día te interesa.'}]});
    }
    if (String(url).startsWith('https://graph.instagram.com/')) { deliveries++; return new Response(null, {status: 503}); }
    throw Error('Unexpected external call');
  };
  const ctx = execution(); const callback = (tenant,event,e,c) => handleInstagramMessage({SYSTEM: 'Responde consultas.', DEMOS: {}, GUARDRAILS: ''},tenant,event,e,c);
  await instagramWebhook(await signed(payload('tool.failure')), env, ctx, callback); await ctx.drain();
  assert.equal((await DB.prepare('SELECT state FROM instagram_inbound_events').first()).state, 'needs_review');
  assert.equal((await DB.prepare("SELECT COUNT(*) n FROM conv_messages WHERE role='assistant'").first()).n, 0);
  assert.equal((await DB.prepare("SELECT COUNT(*) n FROM conv_messages WHERE role='user'").first()).n, 1);
  await instagramWebhook(await signed(payload('tool.failure')), env, ctx, callback); await ctx.drain();
  assert.equal(ai, 2); assert.equal(deliveries, 1);
});

test('el control humano pausa Instagram y el panel responde por Graph, no por Twilio', async t => {
  const {env, DB} = await fixture(t); const original = globalThis.fetch; t.after(() => {globalThis.fetch = original;});
  let ai = 0; const sent = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith('https://api.anthropic.com/')) {ai++; return Response.json({content: [{type: 'text', text: 'Hola, soy el asistente virtual de Zoe.'}], stop_reason: 'end_turn', usage: {input_tokens: 1, output_tokens: 1}});}
    if (String(url).startsWith('https://graph.instagram.com/')) {sent.push(JSON.parse(init.body)); return Response.json({message_id: 'out.human'});}
    throw Error('Unexpected provider');
  };
  const actual = {...env, ANTHROPIC_API_KEY: 'synthetic'}, config = {SYSTEM: 'Responde.', DEMOS: {}, GUARDRAILS: ''};
  const handler = (tenant, event, e, c) => handleInstagramMessage(config, tenant, event, e, c);
  const ctx = execution(); await instagramWebhook(await signed(payload('human.first')), actual, ctx, handler); await ctx.drain();
  const conv = await DB.prepare('SELECT id FROM conversations WHERE tenant_id=?').bind(ZOE).first();
  await DB.prepare("UPDATE conversations SET state='humano',agent_email='zoe@example.test' WHERE id=?").bind(conv.id).run();
  await instagramWebhook(await signed(payload('human.second')), actual, ctx, handler); await ctx.drain();
  assert.equal(ai, 1); assert.equal(sent.length, 1);
  const path = `/api/admin/conversations/${conv.id}/reply`, url = new URL(path, 'https://admin.test');
  const req = new Request(url, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({text: 'Una persona del equipo te atiende.'})});
  const response = await testing.adminRouter(req, actual, ctx, path, url, config, {role: 'cliente', tenantId: ZOE, email: 'zoe@example.test'});
  assert.equal(response.status, 200); assert.equal(sent.length, 2); assert.equal(ai, 1);
  assert.equal(sent[1].message.text, 'Una persona del equipo te atiende.');
  assert.equal((await DB.prepare('SELECT COUNT(*) n FROM conv_messages').first()).n, 4);
});

test('un rechazo directo de Graph conserva el entrante sin presentar una respuesta como entregada', async t => {
  const {env, DB} = await fixture(t); env.ANTHROPIC_API_KEY = 'synthetic';
  const original = globalThis.fetch; t.after(() => {globalThis.fetch = original;});
  globalThis.fetch = async url => {
    if (String(url).startsWith('https://api.anthropic.com/')) return Response.json({stop_reason:'end_turn',content:[{type:'text',text:'Hola, ¿en qué te ayudo?'}]});
    if (String(url).startsWith('https://graph.instagram.com/')) return new Response(null,{status:403});
    throw Error('Unexpected external call');
  };
  const ctx=execution();
  await instagramWebhook(await signed(payload('rejected')),env,ctx,(tenant,event,e,c)=>handleInstagramMessage({SYSTEM:'Atiende consultas.',DEMOS:{},GUARDRAILS:''},tenant,event,e,c));
  await ctx.drain();
  assert.deepEqual((await DB.prepare('SELECT role FROM conv_messages').all()).results,[{role:'user'}]);
  assert.equal((await DB.prepare('SELECT state FROM instagram_inbound_events').first()).state,'needs_review');
});

test('apagar la red impide abrir la ventana y enviar incluso con credencial vigente', async t => {
  const {env, DB,tenant}=await fixture(t); const original=globalThis.fetch; t.after(()=>{globalThis.fetch=original;});
  globalThis.fetch=async()=>{throw Error('Network must not be used');};
  await DB.prepare("INSERT INTO tenant_redes VALUES(?,'instagram','off','test','now')").bind(ZOE).run();
  let processed=0; const ctx=execution();
  assert.equal((await instagramWebhook(await signed(payload('disabled')),env,ctx,async()=>{processed++;})).status,200);
  await ctx.drain();
  assert.equal(processed,0); assert.equal((await DB.prepare('SELECT COUNT(*) n FROM instagram_inbound_events').first()).n,0);
  assert.equal((await sendInstagramText(env,tenant,`instagram:${ACCOUNT}`,`instagram:${SENDER}`,'Hola')).error,'channel_disabled');
});

test('Instagram crea un lead en el esquema completo sin tratar su identificador como teléfono', async t => {
  const {env,DB}=await fixture(t); env.ANTHROPIC_API_KEY='synthetic';
  const original=globalThis.fetch; t.after(()=>{globalThis.fetch=original;});
  globalThis.fetch=async(url,init)=>{
    if(String(url).startsWith('https://api.anthropic.com/')) {
      const request=JSON.parse(init.body);
      const text=request.model.includes('haiku') ? JSON.stringify({nombre:'Cliente de prueba',negocio:'Viajes',necesidad:'Organizar viaje',contexto:'Interés en un destino'}) : '¿Qué fechas tienes previstas?';
      return Response.json({stop_reason:'end_turn',content:[{type:'text',text}]});
    }
    if(String(url).startsWith('https://graph.instagram.com/'))return Response.json({message_id:'m.synthetic'});
    throw Error('Unexpected external call');
  };
  const ctx=execution(), callback=(tenant,event,e,c)=>handleInstagramMessage({SYSTEM:'Atiende consultas.',SUMMARY_PROMPT:'Resume la consulta.',DEMOS:{},GUARDRAILS:''},tenant,event,e,c);
  for(const mid of ['lead.1','lead.2','lead.2']) { await instagramWebhook(await signed(payload(mid)),env,ctx,callback); await ctx.drain(); }
  const leads=(await DB.prepare('SELECT id,source,name,whatsapp,whatsapp_normalized FROM leads').all()).results;
  assert.equal(leads.length,1); assert.equal(leads[0].source,'instagram'); assert.equal(leads[0].name,'Cliente de prueba');
  assert.equal(leads[0].whatsapp,null); assert.equal(leads[0].whatsapp_normalized,null);
  assert.equal((await DB.prepare('SELECT lead_id FROM conversations').first()).lead_id,leads[0].id);
});
