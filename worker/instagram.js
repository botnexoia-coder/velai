// Instagram Login: transporte separado de Twilio. Nunca recibe ni devuelve tokens en logs.
import { decryptSecret } from './crypto.js';
import { redActiva } from './tenant-planes.js';

export const IG_ID = /^\d{5,30}$/;
export const IG_ADDRESS = /^instagram:(\d{5,30})$/;
const GRAPH = 'https://graph.instagram.com/v27.0';
const WINDOW_MS = 24 * 3600000;
const MAX_BYTES = 256 * 1024;
function sameToken(a, b) {
  const x = new TextEncoder().encode(String(a || '')), y = new TextEncoder().encode(String(b || ''));
  if (!x.length || x.length !== y.length) return false;
  let diff = 0; for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

export function instagramEnabled(env, tenant) {
  return Boolean(tenant?.active && env.INSTAGRAM_APP_SECRET && env.INSTAGRAM_VERIFY_TOKEN
    && String(env.INSTAGRAM_ENABLED_TENANTS || '').split(',').map(s => s.trim()).includes(tenant.slug));
}

export function instagramText(text) {
  const value = String(text || '');
  if (new TextEncoder().encode(value).length <= 1000) return value;
  let out = '', bytes = 0;
  for (const c of value) {
    const n = new TextEncoder().encode(c).length;
    if (bytes + n > 997) break;
    out += c; bytes += n;
  }
  return out.trimEnd() + '…';
}

export async function validInstagramSignature(bytes, secret, signature) {
  if (!secret || !/^sha256=[a-f0-9]{64}$/.test(signature || '')) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  const expected = Uint8Array.from(signature.slice(7).match(/../g), x => parseInt(x, 16));
  return crypto.subtle.verify('HMAC', key, expected, bytes);
}

export async function purgeInstagramReceipts(env, days) {
  const before = new Date(Date.now() - days * 86400000).toISOString();
  try {
    await env.DB.prepare('DELETE FROM instagram_inbound_events WHERE rowid IN (SELECT rowid FROM instagram_inbound_events WHERE created_at<? LIMIT 500)').bind(before).run();
  } catch (_) { /* despliegue sin la migración: el resto de canales sigue funcionando */ }
}

async function boundedBody(request) {
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks = []; let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) { await reader.cancel(); return null; }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const part of chunks) { bytes.set(part, offset); offset += part.length; }
  return bytes;
}

export function instagramEvents(payload, now = Date.now()) {
  if (payload?.object !== 'instagram' || !Array.isArray(payload.entry)) return [];
  const out = [];
  for (const entry of payload.entry) {
    if (!IG_ID.test(String(entry.id || '')) || !Array.isArray(entry.messaging)) continue;
    for (const event of entry.messaging) {
      const accountId = String(entry.id), senderId = String(event?.sender?.id || '');
      const mid = event?.message?.mid, timestamp = event?.timestamp;
      if (!IG_ID.test(senderId) || senderId === accountId || String(event?.recipient?.id) !== accountId) continue;
      // Ecos, recibos, ediciones y postbacks no abren un turno ni consumen IA.
      if (!event.message || event.message.is_echo || event.message.is_deleted || event.message.is_unsupported) continue;
      if (typeof mid !== 'string' || !mid || mid.length > 250 || /[\x00-\x1f]/.test(mid)) continue;
      if (!Number.isSafeInteger(timestamp) || timestamp > now + 300000 || timestamp <= now - WINDOW_MS) continue;
      const text = typeof event.message.text === 'string' ? event.message.text.trim().slice(0, 2000) : '';
      const hasMedia = Array.isArray(event.message.attachments) && event.message.attachments.length > 0;
      if (!text && !hasMedia) continue;
      out.push({ accountId, senderId, mid, timestamp, text, hasMedia });
    }
  }
  return out;
}

export async function instagramProfile(token) {
  const response = await fetch(`${GRAPH}/me?fields=user_id,username`, {
    headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(8000), redirect: 'error',
  });
  if (!response.ok) return null;
  const data = await response.json();
  if (!IG_ID.test(String(data.user_id || ''))) return null;
  return { accountId: String(data.user_id), username: typeof data.username === 'string' ? data.username.slice(0, 100) : '' };
}

export async function subscribeInstagram(accountId, token) {
  const response = await fetch(`${GRAPH}/${accountId}/subscribed_apps`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ subscribed_fields: ['messages'] }), signal: AbortSignal.timeout(8000), redirect: 'error',
  });
  if (!response.ok) return false;
  const data = await response.json(); return data.success === true;
}

export async function sendInstagramText(env, tenant, from, to, text, media = []) {
  const accountId = IG_ADDRESS.exec(from || '')?.[1], senderId = IG_ADDRESS.exec(to || '')?.[1];
  if (!accountId || !senderId || !instagramEnabled(env, tenant)) return { error: 'instagram_not_configured' };
  if (!await redActiva(env, tenant, 'instagram')) return { error: 'channel_disabled' };
  if (media.length) return { error: 'instagram_media_not_supported' };
  if (!text || new TextEncoder().encode(text).length > 1000) return { error: 'instagram_message_too_long' };
  const connection = await env.DB.prepare('SELECT account_id,access_token_enc FROM tenant_instagram WHERE tenant_id=? AND account_id=? AND enabled=1').bind(tenant.id, accountId).first();
  if (!connection) return { error: 'instagram_not_configured' };
  // La ventana usa el tiempo firmado de Meta, no la fecha en la que procesamos un reintento.
  const last = await env.DB.prepare('SELECT MAX(inbound_at) AS last_in FROM instagram_inbound_events WHERE tenant_id=? AND account_id=? AND sender_id=?').bind(tenant.id, accountId, senderId).first();
  if (!last?.last_in || last.last_in <= Date.now() - WINDOW_MS) return { error: 'window_closed' };
  let token;
  try { token = (await decryptSecret(env, `instagram:${tenant.id}:${accountId}`, connection.access_token_enc))?.value; }
  catch (_) { return { error: 'instagram_not_configured' }; }
  if (!token) return { error: 'instagram_not_configured' };
  try {
    const response = await fetch(`${GRAPH}/${accountId}/messages`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ recipient: { id: senderId }, message: { text } }),
      signal: AbortSignal.timeout(8000), redirect: 'error',
    });
    if (!response.ok) return { error: `instagram_${response.status}` };
    const data = await response.json();
    return data.message_id ? { ok: true } : { error: 'instagram_invalid_response' };
  } catch (_) { return { error: 'instagram_delivery_unknown' }; }
}

async function claimEvent(event, env) {
  const tenant = await env.DB.prepare(`SELECT t.* FROM tenant_instagram i JOIN tenants t ON t.id=i.tenant_id
    JOIN tenant_channels c ON c.tenant_id=t.id AND c.kind='instagram' AND c.address='instagram:'||i.account_id
    WHERE i.account_id=? AND i.enabled=1 AND t.active=1`).bind(event.accountId).first();
  if (!instagramEnabled(env, tenant) || !await redActiva(env, tenant, 'instagram')) return null;
  // Clave en D1: reclamación atómica, sin la carrera get/put de una caché eventual.
  const claim = await env.DB.prepare(`INSERT OR IGNORE INTO instagram_inbound_events
    (tenant_id,account_id,message_id,sender_id,inbound_at,state,created_at) VALUES (?,?,?,?,?,'processing',?)`)
    .bind(tenant.id, event.accountId, event.mid, event.senderId, event.timestamp, new Date().toISOString()).run();
  return claim.meta?.changes === 1 ? { tenant, event } : null;
}

async function processClaim({tenant, event}, env, ctx, onMessage) {
  let state = 'processed';
  try { await onMessage(tenant, event, env, ctx); }
  catch (_) { state = 'needs_review'; }
  // No reenvío automático tras resultado incierto: evita duplicar mensajes o consumo.
  await env.DB.prepare('UPDATE instagram_inbound_events SET state=? WHERE tenant_id=? AND account_id=? AND message_id=?')
    .bind(state, tenant.id, event.accountId, event.mid).run();
}

export async function instagramWebhook(request, env, ctx, onMessage) {
  if (!env.INSTAGRAM_APP_SECRET || !env.INSTAGRAM_VERIFY_TOKEN || !env.DB) return new Response('Not configured', { status: 503 });
  if (request.method === 'GET') {
    const q = new URL(request.url).searchParams;
    // verify_token no se registra ni se almacena a partir de la petición.
    if (q.get('hub.mode') !== 'subscribe' || !sameToken(q.get('hub.verify_token'), env.INSTAGRAM_VERIFY_TOKEN)) return new Response('Forbidden', { status: 403 });
    const challenge = q.get('hub.challenge');
    return challenge && challenge.length <= 200 && !/[\x00-\x1f]/.test(challenge)
      ? new Response(challenge, { headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } }) : new Response('Bad challenge', { status: 400 });
  }
  if (request.method !== 'POST') return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, POST' } });
  const bytes = await boundedBody(request);
  if (!bytes) return new Response('Too large', { status: 413 });
  if (!await validInstagramSignature(bytes, env.INSTAGRAM_APP_SECRET, request.headers.get('X-Hub-Signature-256'))) return new Response('Forbidden', { status: 403 });
  let payload;
  try { payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch (_) { return new Response('Bad payload', { status: 400 }); }
  const events = instagramEvents(payload);
  if (events.length > 100) return new Response('Too many events', { status: 413 });
  // Persistir ANTES del acuse: si D1 falla, Meta puede reentregar lo no reclamado.
  const claims = []; let failed = false;
  try {
    for (const event of events) { const claim = await claimEvent(event, env); if (claim) claims.push(claim); }
  } catch (_) { failed = true; }
  if (claims.length) ctx.waitUntil((async () => {
    for (const claim of claims) {
      try { await processClaim(claim, env, ctx, onMessage); }
      catch (_) { console.log(JSON.stringify({ level: 'error', code: 'instagram_processing_failed' })); }
    }
  })());
  if (failed) return new Response('Storage unavailable', { status: 503 });
  return new Response('EVENT_RECEIVED', { headers: { 'Content-Type': 'text/plain' } });
}
