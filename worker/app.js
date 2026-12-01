import { PLANES, MODULOS, REDES, modulosDe, redesDe, canalesOcupados } from './planes.js';
import { assertPlanChannelLimit, assertTenantModulo, tieneModulo, redActiva } from './tenant-planes.js';
import { Hono } from 'hono';
import { NAYA_TENANT_ID, nayaEventStatements, nayaFollowupPending, nayaSafeBookingReply } from './event-codes.js';
import { ADMIN_HEADERS, ADMIN_HTML } from './admin-page.js';
import { previewTarget, readOnlyEnv } from './mobile-preview.js';
import {
  adminOrigin, adminHost, adminCorsGuard, adminIdentity, envAdmins, resolveScope,
  recordAuthFailure, scopeClause, assertOwnTenant, clienteAllowed,
  mwAdminHost, mwAdminCors, mwAdminIdentity, mwResolveScope, workspaceGate, clienteGate, moduloGate,
} from './middleware.js';
import { publico } from './routes/publico.js';
import { reserva } from './routes/reserva.js';
import { bookingHost, bookingOrigin } from './booking-security.js';
import { monthAvailability, bookAppointment, serviceFor, validDate, invalidateAvailability } from './agenda.js';
import { leads as rutasLeads } from './routes/leads.js';
import { conversaciones as rutasConversaciones } from './routes/conversaciones.js';
import { tenants as rutasTenants } from './routes/tenants.js';
import { configuracion as rutasConfig } from './routes/config.js';
import { biblioteca as rutasBiblioteca } from './routes/biblioteca.js';
import { purgeMedia, tenantMedia, mediaTools, mediaSystem, mediaExecutor, recordMediaSent } from './biblioteca.js';
import { finanzas as rutasFinanzas } from './routes/finanzas.js';
import { gestion as rutasGestion } from './routes/gestion.js';
import { fiscal as rutasFiscal } from './routes/fiscal.js';
import { conexiones as rutasConexiones } from './routes/conexiones.js';
import { calendario as rutasCalendario } from './routes/calendario.js';
import { editorial as rutasEditorial } from './routes/editorial.js';
import { solicitudes as rutasSolicitudes } from './routes/solicitudes.js';
import { eventos as rutasEventos } from './routes/eventos.js';
import { encryptSecret, decryptSecret } from './crypto.js';
import { cloudflareConfigured, syncTurnstileDomains, syncAccessGroup, syncAdminGroup, verifyCfToken } from './cloudflare.js';
import { createSubaccount, fetchSubaccount, findSubaccountByName, createContentTemplate, submitTemplateApproval, fetchApprovalStatus, createWhatsAppSender, verifySender, fetchSenderStatus, listWhatsAppSenders, updateSenderWebhook, updateSenderProfile, fetchSender } from './twilio.js';
import { instagramText, sendInstagramText, purgeInstagramReceipts } from './instagram.js';
import { createInstagramRoutes } from './routes/instagram.js';
import { calendarTools, CALENDAR_TOOLS, CALENDAR_GUARDRAILS, DEFAULT_BUSINESS_HOURS, freeSlots, localToUtcMs, localDateStr, localWeekday, utcToLocalHHMM, googleAuthUrl, exchangeGoogleCode, refreshGoogleToken, revokeGoogleToken, googleBusy, createGoogleEvent, deleteGoogleEvent } from './calendar.js';
import { templateKind, templateOptions, variablesPara, validarTexto, textoEditable, nombreRevision } from './plantillas.js';

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8' };
// URL pública del worker: webhook de Twilio (senders) y de Telegram apuntan aquí.
const WORKER_PUBLIC_URL = 'https://vai-worker.botnexo-ia.workers.dev';
// Desde cuándo existe `conversations.lead_id` (migración 0021). La tasa de captura
// usa esas mismas filas para numerador y denominador; `conv_daily` empezó un día antes,
// pero no permite saber qué conversación concreta acabó en lead.
export const CONV_TRACKING_SINCE = '2026-08-26';
export function publicMediaBase(env) { return String(env.PUBLIC_MEDIA_BASE || 'https://api.hirevai.com').replace(/\/$/, ''); }
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const STATUSES = new Set(['new', 'contacted', 'qualified', 'won', 'lost', 'spam']);
const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'gclid', 'fbclid'];

export function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: { ...JSON_HEADERS, ...headers } });
}

export function adminPageResponse() {
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(18))));
  const headers = {
    ...ADMIN_HEADERS,
    // font-src es la ÚNICA apertura: las fuentes de marca se sirven desde hirevai.com
    // (con CORS en _headers de Pages); el resto sigue cerrado con nonce.
    'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; img-src 'self' https: data:; font-src https://hirevai.com; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
  };
  return new Response(ADMIN_HTML.replaceAll('__NONCE__', nonce), { headers });
}

export function clean(value, max = 200) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

export function normalizePhone(value) {
  const raw = clean(value, 40);
  const digits = raw.replace(/\D/g, '');
  return digits.length >= 6 && digits.length <= 15 ? (raw.startsWith('+') ? '+' : '') + digits : '';
}

// El número del sender se teclea a mano en el panel, y la gente pega lo que tiene
// delante: la ficha muestra `whatsapp:+34…` en twilio_from, así que eso es justo lo que
// se copia. También llegan espacios, guiones y el `0034` internacional. Todas esas
// formas son el MISMO número, y rechazarlas con invalid_phone obligaba a adivinar el
// formato exacto — bloqueó el alta de zoe (2026-09-21) y antes la de otro cliente.
// Lo que NO se acepta son los dígitos pelados sin `+` ni `00`: sin prefijo de país no
// se sabe qué número es, y equivocarse crea un sender de OTRO país, que cuesta dinero
// y un ticket de soporte para deshacer. Ahí el 400 es la respuesta correcta.
export function senderPhone(value) {
  const raw = clean(value, 60).replace(/^\s*whatsapp:\s*/i, '').trim();
  if (!/^(\+|00)/.test(raw)) return '';
  const digits = raw.replace(/\D/g, '').replace(/^00/, '');
  return /^[1-9]\d{6,14}$/.test(digits) ? `+${digits}` : '';
}

// Sin '.' en la clase (importes «40.000»), sin fechas y con longitud de teléfono real:
// una conversación sobre facturación o CIFs no debe disparar la captura de lead.
const DATE_RE = /\b\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}\b/;
function extractPhone(text) {
  const candidates = String(text || '').match(/\+?\d[\d\s()-]{7,}\d/g) || [];
  for (const candidate of candidates) {
    if (DATE_RE.test(candidate)) continue;
    const digits = candidate.replace(/\D/g, '');
    if (digits.length < 9 || digits.length > 15) continue;
    const phone = normalizePhone(candidate);
    if (phone) return phone;
  }
  return '';
}

// El teléfono puede haberse dado varios turnos antes de la confirmación final. Buscarlo
// solo en el mensaje actual hacía que «Sí» cerrase la conversación sin capturar nada.
// Se recorren únicamente mensajes del cliente, del más reciente al más antiguo.
function extractPhoneFromMessages(messages) {
  for (let i = (messages || []).length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!message || message.role !== 'user') continue;
    const phone = extractPhone(message.content);
    if (phone) return phone;
  }
  return '';
}

// Base del entorno (los orígenes de Velai). El tope sube de 1000 a 4000 y, si algún
// día se alcanza, se loguea: clean() truncaba EN SILENCIO y hacia el cliente ~15 el
// último dominio dejaba de funcionar con un origin_not_allowed inexplicable.
function envOrigins(env) {
  const raw = String(env.ALLOWED_WEB_ORIGINS || '');
  if (raw.length > 4000) console.log(JSON.stringify({ level: 'error', code: 'allowed_origins_truncated', length: raw.length }));
  return raw.slice(0, 4000).split(',').map((x) => x.trim()).filter(Boolean);
}

// Orígenes permitidos = los del entorno + los `web_origins` de los tenants ACTIVOS
// (D1, migración 0008). Caché en KV 5 min bajo 'origins:all', invalidada por
// invalidateTenantCache. Si D1 o KV fallan, la base del entorno sostiene nuestro sitio.
async function allowedOrigins(env) {
  const base = envOrigins(env);
  if (!env.DB) return base;
  if (env.KV) {
    try { const cached = await env.KV.get('origins:all', 'json'); if (Array.isArray(cached)) return cached; } catch (_) {}
  }
  let rows = [];
  try {
    rows = (await env.DB.prepare('SELECT web_origins FROM tenants WHERE active = 1 AND web_origins IS NOT NULL').all()).results || [];
  } catch (_) { return base; }
  const set = new Set(base);
  for (const row of rows) {
    try { for (const o of JSON.parse(row.web_origins)) if (ORIGIN_RE.test(o)) set.add(o); } catch (_) {}
  }
  const list = [...set];
  if (env.KV) { try { await env.KV.put('origins:all', JSON.stringify(list), { expirationTtl: TENANT_TTL }); } catch (_) {} }
  return list;
}

export async function publicCors(request, env) {
  const origin = request.headers.get('Origin') || '';
  if (!origin || !(await allowedOrigins(env)).includes(origin)) return null;
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

export async function readJson(request, maxBytes = 16000) {
  const length = Number(request.headers.get('Content-Length') || 0);
  if (length > maxBytes) throw new HttpError(413, 'payload_too_large');
  let text = await request.text();
  if (new TextEncoder().encode(text).byteLength > maxBytes) throw new HttpError(413, 'payload_too_large');
  // Las rutas JSON exigen su content-type (415); el webhook de Twilio va aparte
  // como x-www-form-urlencoded y nunca pasa por aquí.
  const contentType = request.headers.get('Content-Type') || '';
  if (!/^application\/json(?:\s*;|$)/i.test(contentType)) throw new HttpError(415, 'unsupported_media_type');
  let parsed;
  try { parsed = JSON.parse(text); } catch (_) { throw new HttpError(400, 'invalid_json'); }
  // `null`, arrays o primitivos son entrada inválida (400), no un 500 al leer .campo
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new HttpError(400, 'invalid_json');
  return parsed;
}

export class HttpError extends Error {
  // `why` = el detalle CRUDO del tercero que falló (el "description" de Telegram, el
  // "message" de Twilio). Va aparte del código a propósito: el código es contrato con el
  // panel y es traducible; el why es diagnóstico y puede cambiar sin romper a nadie.
  // Sin esto, un fallo de un tercero llega al panel como "reintenta" y al log como nada:
  // exactamente lo que dejó el alta de Telegram de los clientes muerta y sin rastro
  // desde el 2026-08-21 (ningún cliente llegó a vincular; ver IMPLEMENTADO.md).
  constructor(status, code, why) { super(code); this.status = status; this.code = code; if (why) this.why = String(why).slice(0, 200); }
}

// Freno EN MEMORIA para actores ya autenticados (el panel): KV cobra una escritura por
// petición y una sola carga del panel dispara ~8 llamadas — así se agotó media cuota
// diaria en un día de pruebas (aviso de Cloudflare, 2026-08-24). Es por isolate, así que
// vale como tope anti-bucle, no como defensa: para lo público sigue el contador en KV.
const memHits = new Map();
function memLimited(key, limit, windowMs = 60000) {
  const now = Date.now();
  const hit = memHits.get(key);
  if (!hit || now - hit.at > windowMs) { memHits.set(key, { at: now, n: 1 }); if (memHits.size > 5000) memHits.clear(); return false; }
  hit.n += 1;
  return hit.n > limit;
}

export async function rateLimited(env, ip, bucket, limit) {
  // El panel (identidad verificada por Access) no gasta cuota de KV.
  if (bucket === 'admin') return memLimited(`${bucket}:${ip}`, limit);
  if (!env.KV || !ip) return false;
  const key = `rl:${bucket}:${ip}`;
  try {
    const current = Number(await env.KV.get(key) || 0);
    if (current >= limit) return true;
    await env.KV.put(key, String(current + 1), { expirationTtl: 60 });
  } catch (_) { /* fail open; Turnstile remains authoritative */ }
  return false;
}

export async function verifyTurnstile(env, token, request, expectedAction, expectedHostname = null) {
  if (!env.TURNSTILE_SECRET_KEY) throw new HttpError(503, 'turnstile_not_configured');
  if (!clean(token, 2048)) throw new HttpError(403, 'human_verification_required');
  const form = new FormData();
  form.append('secret', env.TURNSTILE_SECRET_KEY);
  form.append('response', token);
  const ip = request.headers.get('CF-Connecting-IP');
  if (ip) form.append('remoteip', ip);
  const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST', body: form, signal: AbortSignal.timeout(6000),
  });
  if (!response.ok) throw new HttpError(503, 'human_verification_unavailable');
  const result = await response.json();
  if (!result.success || (result.action && result.action !== expectedAction)) {
    throw new HttpError(403, 'human_verification_failed');
  }
  if (expectedHostname && (result.action !== expectedAction || result.hostname !== expectedHostname)) throw new HttpError(403, 'human_verification_failed');
  // Un token emitido para un hostname ajeno no vale aunque sea "success": la lista
  // sale de ALLOWED_WEB_ORIGINS (config del servidor), nunca del Origin del cliente.
  if (result.hostname) {
    const okHosts = new Set((await allowedOrigins(env)).map((o) => { try { return new URL(o).hostname; } catch (_) { return ''; } }));
    okHosts.add('localhost'); okHosts.add('127.0.0.1');
    if (!okHosts.has(result.hostname)) throw new HttpError(403, 'human_verification_failed');
  }
}

// Presupuesto diario de llamadas al modelo en dos niveles. El cupo POR TENANT evita
// que el tráfico anómalo de un cliente tumbe el chat de los demás; el techo GLOBAL
// se mantiene como red anti-catástrofe de la API key ante un abuso distribuido.
// Contadores en KV por día UTC; fail-open si KV cae (igual que el rate limit —
// Turnstile sigue siendo la barrera principal). Sin tenant (preview del panel)
// solo aplica el techo global.
async function aiBudgetGuard(env, tenant) {
  if (!env.KV) return;
  const day = new Date().toISOString().slice(0, 10);
  // Cupo del tenant primero: su 429 nombra al culpable. La columna ai_daily_limit
  // (migración 0011) permite estrangular a UN cliente sin deploy; la caché de
  // tenants (5 min) aplica el cambio casi al momento. Clave por id, no por slug:
  // el slug es editable y renombrarlo no debe resetear el contador.
  let tenantKey = null; let tenantCount = 0;
  if (tenant && tenant.id) {
    const tenantLimit = Number(tenant.ai_daily_limit) || Number(env.AI_TENANT_DAILY_LIMIT) || 300;
    tenantKey = `budget:ai:${tenant.id}:${day}`;
    try { tenantCount = Number(await env.KV.get(tenantKey) || 0); } catch (_) { tenantKey = null; }
    // Aviso al 80%, una vez al día: subir el tope sin avisar antes solo retrasa la
    // sorpresa. Este es el aviso que convierte el corte en algo que vemos venir.
    if (tenantKey && tenantCount >= Math.floor(tenantLimit * 0.8) && tenantCount < tenantLimit) {
      try {
        const warnKey = `alert:ai80:${tenant.id}:${day}`;
        if (!(await env.KV.get(warnKey))) {
          await env.KV.put(warnKey, '1', { expirationTtl: 2 * 86400 });
          console.log(JSON.stringify({ level: 'warn', code: 'ai_tenant_budget_warning', tenant: tenant.slug, used: tenantCount, limit: tenantLimit }));
          await sendTelegramText(env, `⚠️ <b>Velai</b>: <b>${escapeHtml(tenant.name)}</b> (${escapeHtml(tenant.slug)}) va por ${tenantCount} de ${tenantLimit} llamadas de IA hoy (80%). Si llega al tope, sus canales responden 429. Súbele el límite en su ficha si el tráfico es legítimo.`);
        }
      } catch (_) {}
    }
    if (tenantKey && tenantCount >= tenantLimit) {
      try {
        const alertKey = `alert:aibudget:${tenant.id}`;
        if (!(await env.KV.get(alertKey))) {
          await env.KV.put(alertKey, '1', { expirationTtl: 3600 });
          await sendTelegramText(env, `⚠️ <b>Velai</b>: presupuesto de IA agotado para <b>${escapeHtml(tenant.name)}</b> (${escapeHtml(tenant.slug)}): ${tenantLimit} llamadas hoy. Sus canales responden 429 hasta mañana o hasta subir su límite.`);
        }
      } catch (_) {}
      throw new HttpError(429, 'ai_tenant_budget_exhausted');
    }
  }
  const limit = Number(env.AI_DAILY_LIMIT) || 1000;
  const key = `budget:ai:${day}`;
  let current = 0;
  try { current = Number(await env.KV.get(key) || 0); } catch (_) { return; }
  if (current >= limit) {
    try {
      if (!(await env.KV.get('alert:aibudget'))) {
        await env.KV.put('alert:aibudget', '1', { expirationTtl: 3600 });
        await sendTelegramText(env, `⚠️ <b>Velai</b>: presupuesto diario de IA agotado (techo GLOBAL, ${limit} llamadas). El chat responde 429 hasta mañana o hasta subir AI_DAILY_LIMIT.`);
      }
    } catch (_) {}
    throw new HttpError(429, 'ai_budget_exhausted');
  }
  // Se incrementan AMBOS contadores tras pasar ambos cortes: así un 429 del techo
  // global no gasta cupo del tenant.
  try { await env.KV.put(key, String(current + 1), { expirationTtl: 2 * 86400 }); } catch (_) {}
  if (tenantKey) { try { await env.KV.put(tenantKey, String(tenantCount + 1), { expirationTtl: 2 * 86400 }); } catch (_) {} }
}

// options: { tenant }  → presupuesto por tenant además del global.
//          { retries, timeoutMs } → el webhook de Twilio usa 0 reintentos / 10 s
//          (Twilio corta a ~15 s; reintentar aquí garantizaba perder la respuesta).
//          Los demás llamadores mantienen 1 reintento / 15 s.
// Devuelve el JSON COMPLETO de la API: con tools el primer bloque puede ser
// tool_use y content[0].text no existe — el wrapper callAnthropic (texto) queda
// para los llamadores sin herramientas.
// Precios oficiales por millón de tokens (verificados en la referencia de la API de
// Anthropic, 2026-08-24). El caché escribe a 1,25x y lee a 0,1x del precio de entrada.
// Si un día cambian, se cambian AQUÍ: el panel calcula el gasto con esta tabla.
const AI_PRICES = {
  'claude-sonnet-4-6': { in: 3, out: 15 },
  'claude-haiku-4-5-20251001': { in: 1, out: 5 },
  'claude-haiku-4-5': { in: 1, out: 5 },
};
const AI_PRICE_FALLBACK = { in: 3, out: 15 };   // modelo desconocido: se estima como Sonnet

// Topes de salida del modelo, por canal.
// Web: sin límite de canal, así que manda la calidad de la respuesta. Con 300 se cortaban
// consultas legítimas por la mitad (GOgestión, 2026-08-26).
const WEB_MAX_TOKENS = 700;
// WhatsApp: el tope lo pone el CANAL, no el modelo — Twilio corta el cuerpo en 1.600
// caracteres y rechaza de largo (21617). ~400 tokens de español son ~1.500 caracteres:
// subir más cambiaría un truncado por un envío fallido, que es peor porque el cliente
// final no recibe nada.
export const WA_MAX_TOKENS = 400;
const WA_TOOL_MAX_TOKENS = 500;   // el JSON de tool_use consume output aparte del texto
export const WA_BODY_LIMIT = 1500;       // margen sobre los 1.600 de WhatsApp

// Cuerpo apto para WhatsApp: recorta a la última frase completa dentro del límite del
// canal, en vez de partir una palabra o dejar que Twilio rechace el mensaje entero.
function waBody(text) {
  const value = String(text || '');
  return value.length <= WA_BODY_LIMIT ? value : trimToSentence(value.slice(0, WA_BODY_LIMIT));
}


export function aiCost(row) {
  const p = AI_PRICES[row.model] || AI_PRICE_FALLBACK;
  const m = 1e6;
  return (row.in_tokens * p.in + row.out_tokens * p.out
    + row.cache_w_tokens * p.in * 1.25 + row.cache_r_tokens * p.in * 0.1) / m;
}

// Acumula el consumo de UNA llamada. Nunca lanza: el registro no puede tumbar una
// respuesta al cliente. UPSERT para no crear una fila por llamada.
async function recordAiUsage(env, tenant, model, usage) {
  if (!env.DB || !usage) return;
  const day = new Date().toISOString().slice(0, 10);
  try {
    await env.DB.prepare(`INSERT INTO ai_usage (tenant_id,day,model,calls,in_tokens,out_tokens,cache_w_tokens,cache_r_tokens,updated_at)
      VALUES (?,?,?,1,?,?,?,?,?)
      ON CONFLICT(tenant_id,day,model) DO UPDATE SET calls=calls+1, in_tokens=in_tokens+excluded.in_tokens,
        out_tokens=out_tokens+excluded.out_tokens, cache_w_tokens=cache_w_tokens+excluded.cache_w_tokens,
        cache_r_tokens=cache_r_tokens+excluded.cache_r_tokens, updated_at=excluded.updated_at`)
      .bind((tenant && tenant.id) || '', day, String(model || 'desconocido'),
        usage.input_tokens || 0, usage.output_tokens || 0,
        usage.cache_creation_input_tokens || 0, usage.cache_read_input_tokens || 0,
        new Date().toISOString()).run();
  } catch (error) {
    console.log(JSON.stringify({ level: 'warn', code: 'ai_usage_not_recorded', error: clean(String(error.message || error), 60) }));
  }
}

async function callAnthropicRaw(env, payload, options = {}) {
  const { retries = 1, timeoutMs = 15000, tenant = null } = options;
  if (!env.ANTHROPIC_API_KEY) throw new HttpError(503, 'ai_not_configured');
  await aiBudgetGuard(env, tenant);
  // Caché de prompt (CONTEXTOS-AMPLIOS fase 1): el system es estable por tenant y se
  // reenvía EN CADA turno — con cache_control la relectura cuesta 0,1x desde el segundo
  // mensaje de la conversación (escritura 1,25x, TTL 5 min). Por debajo del mínimo
  // cacheable (1.024 tokens en Sonnet) la API lo ignora sin coste. El bloque debe ser
  // idéntico byte a byte: nada variable (fechas, nombres) puede entrar en el system.
  const body = { ...payload };
  // Un system en array llega YA en bloques (calendario: [estable cacheado, volátil
  // con la fecha]) y no se toca; el string simple se envuelve como siempre.
  if (typeof body.system === 'string' && body.system) {
    body.system = [{ type: 'text', text: body.system, cache_control: { type: 'ephemeral' } }];
  }
  let response;
  for (let attempt = 0; attempt <= retries; attempt++) {
    response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.ok || ![429, 500, 502, 503, 504].includes(response.status) || attempt >= retries) break;
  }
  if (!response.ok) throw new HttpError(response.status === 429 ? 429 : 502, 'ai_unavailable');
  const data = await response.json();
  // Contadores del caché al log (sin PII): si cache_w y cache_r son siempre 0, el
  // caché NO está acertando — y la API no avisa. Verificable en Workers Logs.
  if (data.usage) {
    console.log(JSON.stringify({ level: 'info', code: 'ai_usage', in: data.usage.input_tokens || 0, out: data.usage.output_tokens || 0, cache_w: data.usage.cache_creation_input_tokens || 0, cache_r: data.usage.cache_read_input_tokens || 0 }));
    // …y ADEMÁS a D1 por cliente: el log se pierde y no se puede sumar.
    await recordAiUsage(env, tenant, payload.model, data.usage);
  }
  return data;
}

// Un corte por max_tokens deja la frase a medias («…te recomiendo que») y eso llega tal
// cual al cliente final del cliente. Se recorta a la última frase COMPLETA: mejor una
// respuesta que acaba antes que una que acaba a mitad de palabra.
// El guarda de 40 evita dejar un fragmento inútil cuando se cortó muy pronto: ahí es menos
// malo mandar la frase incompleta que un saludo suelto.
function trimToSentence(text) {
  const value = String(text || '').trimEnd();
  for (let i = value.length - 1; i > 40; i--) {
    if ('.!?…'.includes(value[i])) return value.slice(0, i + 1);
  }
  return value;
}

// Truncado por max_tokens: hasta ahora era INVISIBLE — stop_reason solo se miraba para
// tool_use, así que una respuesta cortada salía al cliente y no quedaba rastro en ninguna
// parte. Se registra con el cliente y el modelo para poder subir el tope donde haga falta.
// Cierre de emergencia cuando la respuesta se cortó IGUAL. Nadie se queda a mitad de una
// conversación: se recorta a la última frase completa y se cierra ofreciendo el siguiente
// paso. Es la ÚLTIMA red — la primera es la regla «ESPACIO Y CIERRE» de GUARDRAILS, que le
// pide al modelo resumir y cerrar ANTES de agotar el espacio.
// En español fijo: todos los negocios atendidos hoy son de mercado español y sus prompts
// están en español. Si algún día hay un tenant que atienda en otro idioma se verá en
// `reply_truncated` y tocará hacerlo por tenant.
const TRUNCATED_CLOSING = {
  cita: '\n\nTe lo cuento entero y sin dejarme nada: ¿te agendo una cita?',
  equipo: '\n\nQueda algún detalle que conviene ver contigo: ¿quieres que el equipo te escriba para contártelo completo?',
};

function settleReply(data, options, raw) {
  if (data.stop_reason !== 'max_tokens') return raw;
  console.log(JSON.stringify({ level: 'warn', code: 'reply_truncated',
    tenant: (options.tenant && options.tenant.slug) || null, model: data.model || null, chars: raw.length }));
  const closing = TRUNCATED_CLOSING[options.closing === 'cita' ? 'cita' : 'equipo'];
  // El presupuesto se descuenta ANTES de recortar: si el cierre se añadiera después, el
  // guarda del canal lo volvería a cortar y se comería justamente el cierre.
  const budget = (options.bodyLimit || 8000) - closing.length;
  return trimToSentence(String(raw).slice(0, Math.max(0, budget))) + closing;
}

export async function callAnthropic(env, payload, options = {}) {
  const data = await callAnthropicRaw(env, payload, options);
  const reply = data.content?.[0]?.text;
  if (!reply) throw new HttpError(502, 'ai_invalid_response');
  return settleReply(data, options, reply);
}

function contentText(data) {
  return (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
}

// ── Bucle de tool use (SPEC-CALENDARIO §3) ───────────────────────────────────
// Contrato de la Messages API blindado por tests: los tool_result de una vuelta
// van en UN SOLO mensaje user (cada uno con su tool_use_id) y el content del
// assistant se reenvía ENTERO. Cada vuelta pasa por aiBudgetGuard (cada una se
// factura). Un fallo del executor es tool_result con is_error, nunca rompe el bucle.
const MAX_TOOL_ITERATIONS = 3;
async function runToolLoop(env, payload, tools, executor, options = {}, first = null) {
  const messages = payload.messages.slice();
  let data = first;
  for (let round = 0; ; round++) {
    if (!data) data = await callAnthropicRaw(env, { ...payload, messages, tools }, options);
    const toolUses = (data.content || []).filter((b) => b.type === 'tool_use');
    if (data.stop_reason !== 'tool_use' || !toolUses.length) return settleReply(data, options, contentText(data));
    if (round >= MAX_TOOL_ITERATIONS) {
      console.log(JSON.stringify({ level: 'warn', code: 'tool_loop_overflow', rounds: round }));
      return null; // el llamador pone la disculpa del canal
    }
    const results = [];
    for (const use of toolUses) {
      try {
        results.push({ type: 'tool_result', tool_use_id: use.id, content: String(await executor(use.name, use.input || {})) });
      } catch (error) {
        // El proveedor caído no debe tumbar la conversación: el modelo se disculpa.
        console.log(JSON.stringify({ level: 'error', code: 'calendar_tool_failed', tool: use.name, error: clean(error.message, 60) }));
        results.push({ type: 'tool_result', tool_use_id: use.id, content: JSON.stringify({ error: 'herramienta_no_disponible' }), is_error: true });
      }
    }
    messages.push({ role: 'assistant', content: data.content });
    messages.push({ role: 'user', content: results });
    data = null;
  }
}

export function expiryDate(env) {
  // `Number('')` es 0 (finito) y el clamp lo convertía en 1 mes; `|| 24` cubre '', 0 y NaN.
  const months = Number(env.LEAD_RETENTION_MONTHS) || 24;
  const date = new Date();
  date.setUTCMonth(date.getUTCMonth() + Math.min(60, Math.max(1, months)));
  return date.toISOString();
}

// ── Multi-tenant ─────────────────────────────────────────────────────────────
// La config de cada negocio es un dato (tabla `tenants`); los guardrails
// antiinyección son código y se concatenan SIEMPRE (systemFor). El webhook de
// Twilio enruta por `To`; el canal web por `body.tenant` (default: velai).
// 30 min: CUALQUIER edición desde el panel invalida estas claves al instante
// (invalidateTenantCache), así que el TTL solo cubre cambios hechos por SQL directo. Con
// 300 s se reescribía cada 5 minutos por clave y tenant — cientos de escrituras al día.
const TENANT_TTL = 1800;

// Caché en KV para no pegarle a D1 en cada mensaje. Se cachea también el fallo
// (objeto vacío) para que un bombardeo a un To inexistente no golpee la base.
async function tenantCached(env, cacheKey, query, bindValue) {
  if (env.KV) {
    try {
      const cached = await env.KV.get(cacheKey, 'json');
      if (cached) return cached.id ? cached : null;
    } catch (_) {}
  }
  const row = await env.DB.prepare(query).bind(bindValue).first();
  if (env.KV) { try { await env.KV.put(cacheKey, JSON.stringify(row || {}), { expirationTtl: TENANT_TTL }); } catch (_) {} }
  return row || null;
}

async function tenantByAddress(env, address) {
  if (!env.DB) throw new HttpError(503, 'tenant_storage_not_configured');
  // tenant_channels permite N canales por cliente (0017); tenants.channel_address se
  // mantiene como fallback y fuente del canal primario. El SQL conserva el prefijo
  // histórico a propósito: los mocks de tests casan por startsWith.
  return tenantCached(env, `tenant:addr:${address}`, `SELECT * FROM tenants WHERE channel_address = ?1 AND active = 1
    UNION ALL SELECT t.* FROM tenants t JOIN tenant_channels c ON c.tenant_id = t.id WHERE c.address = ?1 AND t.active = 1
    LIMIT 1`, address);
}

// El canal es la llave que enruta TODOS los mensajes entrantes del cliente: antes de
// escribirlo hay que saber que no desviaría las conversaciones de otro.
export async function assertChannelFree(env, address, tenantId) {
  if (!/^(whatsapp|messenger|instagram):/.test(String(address || ''))) return;
  const row = await env.DB.prepare('SELECT tenant_id FROM tenant_channels WHERE address=?').bind(address).first();
  if (row && row.tenant_id !== tenantId) throw new HttpError(409, 'address_taken');
}

// Para altas/ediciones: canal y ficha cambian en el mismo batch, bajo la revisión
// adquirida por el UPDATE. Un guardado concurrente no deja filas de enrutado huérfanas.
export function primaryChannelStatements(env, tenantId, previousAddress, newAddress, revision) {
  const kindOf = (a) => /^(whatsapp|messenger):/.exec(String(a || ''))?.[1];
  const guard = 'EXISTS (SELECT 1 FROM tenants WHERE id=? AND plan_revision=?)';
  const statements = [];
  if (kindOf(previousAddress)) statements.push(env.DB.prepare(`DELETE FROM tenant_channels WHERE address=? AND tenant_id=? AND ${guard}`).bind(previousAddress, tenantId, tenantId, revision));
  const kind = kindOf(newAddress);
  if (kind) {
    statements.push(env.DB.prepare(`DELETE FROM tenant_channels WHERE tenant_id=? AND kind=? AND ${guard}`).bind(tenantId, kind, tenantId, revision));
    statements.push(env.DB.prepare(`INSERT INTO tenant_channels(address,tenant_id,kind,created_at) SELECT ?,?,?,? WHERE ${guard}`)
      .bind(newAddress, tenantId, kind, new Date().toISOString(), tenantId, revision));
  }
  return statements;
}

// Mantiene tenant_channels como espejo del canal primario (tenants.channel_address).
// Secuencial y tolerante: si el INSERT fallara a mitad, el enrutado sigue vivo por el
// fallback a channel_address — la tabla nunca es un punto único de fallo.
export async function syncPrimaryChannel(env, tenantId, previousAddress, newAddress) {
  const kindOf = (a) => { const m = /^(whatsapp|messenger):/.exec(String(a || '')); return m ? m[1] : null; };
  const oldKind = kindOf(previousAddress);
  const newKind = kindOf(newAddress);
  if (oldKind) await env.DB.prepare('DELETE FROM tenant_channels WHERE address=? AND tenant_id=?').bind(previousAddress, tenantId).run();
  if (!newKind) return;
  await env.DB.prepare('DELETE FROM tenant_channels WHERE tenant_id=? AND kind=?').bind(tenantId, newKind).run();
  try {
    await env.DB.prepare('INSERT INTO tenant_channels (address,tenant_id,kind,created_at) VALUES (?,?,?,?)')
      .bind(newAddress, tenantId, newKind, new Date().toISOString()).run();
  } catch (error) { throw tenantWriteError(error); }
}

async function tenantBySlug(env, slug) {
  if (!env.DB) throw new HttpError(503, 'tenant_storage_not_configured');
  return tenantCached(env, `tenant:slug:${slug}`, 'SELECT * FROM tenants WHERE slug = ? AND active = 1', slug);
}

function defaultTenantSlug(env) {
  return clean(env.DEFAULT_TENANT_SLUG, 40) || 'velai';
}

// Resuelve el tenant del canal web: slug del body, o el de por defecto. El widget
// de un cliente solo tendrá que definir window.VELAI_TENANT y adjuntarlo al payload.
async function webTenant(env, body) {
  const slug = clean(body && body.tenant, 40) || defaultTenantSlug(env);
  const tenant = await tenantBySlug(env, slug);
  if (!tenant) throw new HttpError(400, 'invalid_tenant');
  return tenant;
}

// Un sender registrado en Twilio sin fila en `tenants` es un agujero negro: los
// mensajes llegan y nadie los ve. Que avise, no que se pierda en un log. Antirebote 1 h.
async function alertUnknownTenant(env, address) {
  if (!env.KV) return;
  const key = `alert:tenant:${address}`;
  try {
    if (await env.KV.get(key)) return;
    await env.KV.put(key, '1', { expirationTtl: 3600 });
  } catch (_) {}
  try {
    await sendTelegramText(env, `⚠️ <b>Velai</b>: mensaje entrante para <code>${escapeHtml(address)}</code> sin fila en <code>tenants</code>. El cliente no está siendo atendido.`);
  } catch (_) {}
}

// ── Gestión de tenants desde el panel (Fase 2) ──────────────────────────────
export const ADDRESS_RE = /^(whatsapp:\+[1-9]\d{6,14}|messenger:\d{5,25})$/;
// Dirección reservada para clientes en negociación (prospectos): NO es enrutable
// (Twilio nunca manda un To con este prefijo) y ocupa el UNIQUE sin pisar la real.
export const PENDING_RE = /^pending:[a-z0-9][a-z0-9-]{1,39}$/;
// Cliente solo-web: atiende por `body.tenant` (resuelto por slug), nunca por webhook de
// Twilio. Es una dirección legal y ACTIVABLE — al revés que `pending:`, que fuerza inactivo.
const WEB_RE = /^web:[a-z0-9][a-z0-9-]{1,39}$/;
const ACCOUNT_SID_RE = /^AC[0-9a-f]{32}$/i;
const WABA_RE = /^\d{10,20}$/;
const PARTNER_STATUS = new Set(['pendiente', 'concedido', 'revocado']);
const WA_RE = /^whatsapp:\+[1-9]\d{6,14}$/;
// Twilio rechaza con 63031 cuando From y To son el MISMO número: si team_whatsapp
// incluye el número del bot, TODOS los avisos de ese cliente caen en silencio
// (5 reintentos → failed, sin error legible). El agujero es de la FILA, no de un
// formulario: la guarda corre en el PATCH general Y en el endpoint de autoservicio.
export function assertTeamNotFrom(fields, previous) {
  const from = String(fields.twilio_from ?? previous.twilio_from ?? '');
  const list = String(fields.team_whatsapp ?? previous.team_whatsapp ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  if (from && list.includes(from)) throw new HttpError(400, 'team_whatsapp_equals_from');
}
const TEMPLATE_RE = /^HX[0-9a-f]{32}$/i;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;
const CHAT_ID_RE = /^-?\d{5,20}$/;
const HHMM_RE = /^\d{2}:\d{2}$/;
// El mínimo de 50 evita que un guardado accidental con el campo casi vacío deje
// al bot de un cliente sin contexto contestando cualquier cosa.
export const PROMPT_MIN = 50, PROMPT_MAX = 20000;
// Marca del widget (migración 0007): el chat en la web de un cliente lleva SU marca.
const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;
// Orígenes web del tenant (migración 0008): https, sin path ni barra final.
const ORIGIN_RE = /^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const WA_DIGITS_RE = /^[1-9]\d{5,14}$/;
const THEMES = new Set(['auto', 'light', 'dark']);
const FOLLOWUP_MINUTES_MIN = 15;
const FOLLOWUP_MINUTES_MAX = 23 * 60;
const FOLLOWUP_MESSAGE_MAX = 1200;

export function validateTenant(body, { partial = false } = {}) {
  const out = {}; const bad = (f) => { throw new HttpError(400, `invalid_${f}`); };
  const has = (k) => body[k] !== undefined;
  if (has('slug') || !partial) {
    out.slug = clean(body.slug, 40).toLowerCase();
    if (!SLUG_RE.test(out.slug)) bad('slug');
  }
  if (has('name') || !partial) {
    out.name = clean(body.name, 120); if (!out.name) bad('name');
  }
  if (has('channel_address') || !partial) {
    out.channel_address = clean(body.channel_address, 80);
    if (!ADDRESS_RE.test(out.channel_address) && !PENDING_RE.test(out.channel_address)
      && !WEB_RE.test(out.channel_address)) bad('channel_address');
  }
  if (has('twilio_from')) {
    out.twilio_from = clean(body.twilio_from, 80) || null;
    if (out.twilio_from && !WA_RE.test(out.twilio_from)) bad('twilio_from');
  }
  if (has('team_whatsapp')) {
    const list = clean(body.team_whatsapp, 1000).split(',').map((x) => x.trim()).filter(Boolean);
    if (list.length > 10 || list.some((x) => !WA_RE.test(x))) bad('team_whatsapp');
    out.team_whatsapp = list.join(',') || null;
  }
  if (has('telegram_chat_id')) {
    out.telegram_chat_id = clean(body.telegram_chat_id, 30) || null;
    if (out.telegram_chat_id && !CHAT_ID_RE.test(out.telegram_chat_id)) bad('telegram_chat_id');
  }
  if (has('lead_template_sid')) {
    out.lead_template_sid = clean(body.lead_template_sid, 40) || null;
    if (out.lead_template_sid && !TEMPLATE_RE.test(out.lead_template_sid)) bad('lead_template_sid');
  }
  if (has('system_prompt') || !partial) {
    out.system_prompt = String(body.system_prompt ?? '').trim().slice(0, PROMPT_MAX + 1);
    if (out.system_prompt.length < PROMPT_MIN || out.system_prompt.length > PROMPT_MAX) bad('system_prompt');
  }
  if (has('twilio_subaccount_sid')) {
    out.twilio_subaccount_sid = clean(body.twilio_subaccount_sid, 40) || null;
    if (out.twilio_subaccount_sid && !ACCOUNT_SID_RE.test(out.twilio_subaccount_sid)) bad('twilio_subaccount_sid');
  }
  if (has('waba_id')) {
    out.waba_id = clean(body.waba_id, 30) || null;
    if (out.waba_id && !WABA_RE.test(out.waba_id)) bad('waba_id');
  }
  if (has('meta_partner_status')) {
    out.meta_partner_status = clean(body.meta_partner_status, 20);
    if (!PARTNER_STATUS.has(out.meta_partner_status)) bad('meta_partner_status');
  }
  if (has('bot_name')) out.bot_name = clean(body.bot_name, 40) || null;
  if (has('brand_name')) out.brand_name = clean(body.brand_name, 80) || null;
  if (has('logo_url')) {
    out.logo_url = clean(body.logo_url, 300) || null;
    // https obligatorio: un logo por http rompería las webs de los clientes (mixed content).
    if (out.logo_url && !/^https:\/\/[^\s]+$/i.test(out.logo_url)) bad('logo_url');
  }
  if (has('portrait_url')) {
    out.portrait_url = clean(body.portrait_url, 300) || null;
    if (out.portrait_url && !/^https:\/\/[^\s]+$/i.test(out.portrait_url)) bad('portrait_url');
  }
  if (has('accent_color')) {
    out.accent_color = clean(body.accent_color, 10) || null;
    if (out.accent_color && !HEX_COLOR_RE.test(out.accent_color)) bad('accent_color');
  }
  if (has('teaser_title')) out.teaser_title = clean(body.teaser_title, 80) || null;
  if (has('teaser_copy')) out.teaser_copy = clean(body.teaser_copy, 200) || null;
  if (has('teaser_title_en')) out.teaser_title_en = clean(body.teaser_title_en, 80) || null;
  if (has('teaser_copy_en')) out.teaser_copy_en = clean(body.teaser_copy_en, 200) || null;
  if (has('agent_color')) {
    const raw = clean(body.agent_color, 10);
    if (!raw) out.agent_color = null;
    else if (!HEX_COLOR_RE.test(raw)) bad('agent_color');
    else out.agent_color = raw;
  }
  if (has('brand_color')) {
    out.brand_color = clean(body.brand_color, 10) || null;
    if (out.brand_color && !HEX_COLOR_RE.test(out.brand_color)) bad('brand_color');
  }
  if (has('brand_color_2')) {
    out.brand_color_2 = clean(body.brand_color_2, 10) || null;
    if (out.brand_color_2 && !HEX_COLOR_RE.test(out.brand_color_2)) bad('brand_color_2');
  }
  if (has('greeting')) out.greeting = clean(body.greeting, 300) || null;
  if (has('greeting_en')) out.greeting_en = clean(body.greeting_en, 300) || null;
  if (has('chips_json')) {
    // Acepta array o JSON string; se guarda normalizado. Máximo 5 chips de 60 car.
    let chips = body.chips_json;
    if (typeof chips === 'string' && chips.trim()) { try { chips = JSON.parse(chips); } catch (_) { bad('chips_json'); } }
    if (chips == null || (typeof chips === 'string' && !chips.trim()) || (Array.isArray(chips) && !chips.length)) out.chips_json = null;
    else {
      if (!Array.isArray(chips) || chips.length > 5 || chips.some((c) => typeof c !== 'string' || !c.trim() || c.length > 60)) bad('chips_json');
      out.chips_json = JSON.stringify(chips.map((c) => c.trim()));
    }
  }
  if (has('placeholder')) out.placeholder = clean(body.placeholder, 60) || null;
  if (has('wa_number')) {
    out.wa_number = clean(body.wa_number, 20).replace(/\D/g, '') || null;
    if (out.wa_number && !WA_DIGITS_RE.test(out.wa_number)) bad('wa_number');
  }
  if (has('theme')) {
    out.theme = clean(body.theme, 10) || null;
    if (out.theme && !THEMES.has(out.theme)) bad('theme');
  }
  if (has('web_origins')) {
    // Acepta array o JSON string; normaliza (minúsculas, sin barra final) y guarda
    // JSON. Máximo 6 por tenant. Estos orígenes entran en la allowlist de CORS y en
    // el cruce de hostname de Turnstile: solo https y sin path.
    let origins = body.web_origins;
    if (typeof origins === 'string' && origins.trim()) { try { origins = JSON.parse(origins); } catch (_) { bad('web_origins'); } }
    if (origins == null || (typeof origins === 'string' && !origins.trim()) || (Array.isArray(origins) && !origins.length)) out.web_origins = null;
    else {
      if (!Array.isArray(origins) || origins.length > 6) bad('web_origins');
      const normalized = origins.map((o) => String(o).trim().toLowerCase().replace(/\/$/, ''));
      if (normalized.some((o) => !ORIGIN_RE.test(o))) bad('web_origins');
      out.web_origins = JSON.stringify([...new Set(normalized)]);
    }
  }
  if (has('active')) out.active = body.active ? 1 : 0;
  if (has('weekly_report')) out.weekly_report = body.weekly_report ? 1 : 0;
  // Espacio de Velai (migración 0058). Solo los guarda el PATCH de Velai: el alta tiene
  // columnas explícitas y el autoservicio del cliente pasa un subconjunto sin ellos.
  if (has('espacio_velai')) out.espacio_velai = [true, 1, '1'].includes(body.espacio_velai) ? 1 : 0;
  if (has('espacio_atender')) out.espacio_atender = [true, 1, '1'].includes(body.espacio_atender) ? 1 : 0;
  if (has('followup_enabled')) out.followup_enabled = [true, 1, '1'].includes(body.followup_enabled) ? 1 : 0;
  if (has('followup_delay_minutes')) {
    const raw = String(body.followup_delay_minutes ?? '').trim();
    const n = Number(raw);
    if (!Number.isInteger(n) || n < FOLLOWUP_MINUTES_MIN || n > FOLLOWUP_MINUTES_MAX) bad('followup_delay_minutes');
    out.followup_delay_minutes = n;
  }
  if (has('followup_message')) {
    out.followup_message = String(body.followup_message ?? '').trim() || null;
    if (out.followup_message && out.followup_message.length > FOLLOWUP_MESSAGE_MAX) bad('followup_message');
  }
  // Saldo mensual de tokens del plan (contador, no corta) y cupo diario de llamadas
  // (guarda anti-abuso, sí corta). Vacío = NULL = el default del toml, para no tener que
  // tocar seis filas cuando cambie el plan estándar.
  // Horario de atención HUMANA. Llega como texto desde el textarea de la ficha (misma
  // convención que el horario del calendario) y se valida con las mismas reglas: si entra
  // basura, la interacción humana quedaría abierta o cerrada a lo loco.
  if (has('support_tz')) out.support_tz = clean(body.support_tz, 60) || null;
  if (has('support_hours')) {
    const raw = String(body.support_hours ?? '').trim();
    if (!raw) out.support_hours = null;
    else {
      let table = null;
      try { table = JSON.parse(raw); } catch (_) { bad('support_hours'); }
      if (table !== null) {
        if (!table || typeof table !== 'object' || Array.isArray(table)) bad('support_hours');
        else {
          const DIAS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
          let malo = false;
          for (const [day, windows] of Object.entries(table)) {
            if (!DIAS.includes(day) || !Array.isArray(windows) || windows.length > 4) { malo = true; break; }
            for (const w of windows) {
              if (!Array.isArray(w) || w.length !== 2 || !HHMM_RE.test(w[0]) || !HHMM_RE.test(w[1]) || w[0] >= w[1]) { malo = true; break; }
            }
            if (malo) break;
          }
          if (malo) bad('support_hours'); else out.support_hours = JSON.stringify(table);
        }
      }
    }
  }
  for (const [field, min, max] of [['ai_monthly_tokens', 10000, 1e10], ['ai_daily_limit', 1, 100000]]) {
    if (!has(field)) continue;
    const raw = String(body[field] ?? '').trim();
    if (!raw) { out[field] = null; continue; }
    const n = Number(raw);
    if (!Number.isFinite(n) || n < min || n > max) bad(field);
    else out[field] = Math.floor(n);
  }
  return out;
}

// ── Marca del widget: GET /widget/boot?tenant=<slug> ─────────────────────────
// Endpoint PÚBLICO de solo lectura: devuelve la marca del tenant (nunca nada sensible)
// para que el widget en la web del cliente pinte su logo, nombre, saludo y colores.
// Devuelve null en lo no configurado y el WIDGET aplica sus defaults de Velai: así
// hirevai.com (fila velai sin marca) queda idéntico byte a byte. La caché es la misma
// fila que tenantBySlug (KV 5 min) y se invalida con invalidateTenantCache.
// Almacén de medios (logos de marca). R2 es el sitio natural, pero exige activarlo una
// vez en el dashboard (error 10042 si no): mientras no esté, los logos viven en KV, que
// admite valores de hasta 25 MB y ya está enlazado. En cuanto exista el binding MEDIA,
// las subidas NUEVAS van a R2 y las viejas se siguen sirviendo desde KV.
export const MEDIA_KEY_RE = /^[a-z0-9][a-z0-9/_.-]{0,120}$/i;

export async function mediaPut(env, key, bytes, contentType, { required = false } = {}) {
  if (env.MEDIA) { await env.MEDIA.put(key, bytes, { httpMetadata: { contentType } }); return 'r2'; }
  if (required) throw new HttpError(503, 'media_store_required');
  if (!env.KV) throw new HttpError(503, 'media_not_configured');
  await env.KV.put(`media:${key}`, bytes, { metadata: { contentType } });
  return 'kv';
}

export async function mediaGet(env, key) {
  if (env.MEDIA) {
    const obj = await env.MEDIA.get(key);
    if (obj) return { body: obj.body, contentType: (obj.httpMetadata && obj.httpMetadata.contentType) || 'application/octet-stream', etag: obj.httpEtag };
  }
  if (!env.KV) return null;
  const hit = await env.KV.getWithMetadata(`media:${key}`, 'arrayBuffer');
  if (!hit || !hit.value) return null;
  return { body: hit.value, contentType: (hit.metadata && hit.metadata.contentType) || 'application/octet-stream', etag: null };
}

export async function handleWidgetBoot(request, env, url) {
  const origin = request.headers.get('Origin') || '';
  // GET simple: el navegador no hace preflight, pero el Allow-Origin es obligatorio.
  const cors = origin && (await allowedOrigins(env)).includes(origin)
    ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {};
  const slug = clean(url.searchParams.get('tenant'), 40) || defaultTenantSlug(env);
  const tenant = await tenantBySlug(env, slug);
  // Un slug desconocido no cae a la marca de Velai: pintaría la marca equivocada en la
  // web de un cliente con el snippet mal puesto — mejor que el error se vea en consola.
  if (!tenant) throw new HttpError(404, 'invalid_tenant');
  let chips = null;
  if (tenant.chips_json) { try { const p = JSON.parse(tenant.chips_json); if (Array.isArray(p) && p.length) chips = p.slice(0, 5).map(String); } catch (_) {} }
  return json({
    bot_name: tenant.bot_name || null,
    brand_name: tenant.brand_name || null,
    logo_url: tenant.logo_url || null,
    portrait_url: tenant.portrait_url || null,
    accent_color: tenant.accent_color || null,
    teaser_title: tenant.teaser_title || null,
    teaser_copy: tenant.teaser_copy || null,
    teaser_title_en: tenant.teaser_title_en || null,
    teaser_copy_en: tenant.teaser_copy_en || null,
    brand_color: tenant.brand_color || null,
    // Acento de la burbuja del equipo. Vacío = el color de marca del cliente (nunca el
    // violeta por defecto para todos).
    agent_color: tenant.agent_color || null,
    brand_color_2: tenant.brand_color_2 || null,
    greeting: tenant.greeting || null,
    greeting_en: tenant.greeting_en || null,
    chips,
    placeholder: tenant.placeholder || null,
    wa_number: tenant.wa_number || null,
    theme: THEMES.has(tenant.theme) ? tenant.theme : 'auto',
  }, 200, { ...cors, 'Cache-Control': 'public, max-age=300' });
}

// ── Ajustes cifrados en D1 (tabla settings, migración 0010) ──────────────────
// Hoy solo 'cf_api_token': el token de API de Cloudflare rotable desde el panel
// (solo admins raíz). El valor del panel tiene PRIORIDAD sobre el secret del worker
// (withCfToken); el secret queda como respaldo raíz.
export async function getSetting(env, key) {
  try {
    const row = await env.DB.prepare('SELECT value_enc FROM settings WHERE key=?').bind(key).first();
    if (!row) return null;
    const out = await decryptSecret(env, `setting:${key}`, row.value_enc);
    return out ? out.value : null;
  } catch (_) { return null; }
}

export async function setSetting(env, key, value, actor) {
  const enc = await encryptSecret(env, `setting:${key}`, value);
  await env.DB.prepare(`INSERT INTO settings (key, value_enc, updated_by, updated_at) VALUES (?,?,?,?)
    ON CONFLICT(key) DO UPDATE SET value_enc=excluded.value_enc, updated_by=excluded.updated_by, updated_at=excluded.updated_at`)
    .bind(key, enc, actor, new Date().toISOString()).run();
}

async function withCfToken(env) {
  const stored = await getSetting(env, 'cf_api_token');
  return stored ? { ...env, CF_API_TOKEN: stored } : env;
}

// Write-only: el auth token de la subcuenta entra en claro, se guarda cifrado y
// nunca vuelve a salir del worker. No pasa por validateTenant (cifrar es asíncrono)
// y NUNCA entra en el versionado de tenant_versions.
export async function tenantTokenColumn(env, tenantId, body) {
  if (body.twilio_auth_token === undefined || body.twilio_auth_token === '') return null;
  const token = clean(body.twilio_auth_token, 64);
  if (!/^[0-9a-f]{32}$/i.test(token)) throw new HttpError(400, 'invalid_twilio_auth_token');
  return encryptSecret(env, tenantId, token);
}

// Activar un prospecto sin ponerle antes su dirección real dejaría una fila "activa"
// que no atiende a nadie y que tapa el hueco del semáforo. Se rechaza explícitamente.
// Los canales de un cliente, LEÍDOS de donde de verdad viven: la ficha ya no los
// declara en una caja de texto. Web entra por slug y no tiene dirección que enrutar;
// whatsapp y messenger viven en tenant_channels (con el canal primario como respaldo
// histórico); telegram en su propia columna. Un solo sitio que conteste «qué canales
// tiene este cliente» y que no pueda discrepar del enrutado real.
// Lo que se le CUENTA al cliente sobre sus canales, en un solo sitio testeable. Los
// estados de diagnóstico (sin enrutar, cliente inactivo) no viajan a su espacio: si su
// WhatsApp no está enrutado eso es trabajo pendiente NUESTRO, no un problema que él pueda
// accionar — se le dice que lo estamos dejando listo, no «404 unknown_tenant». Velai, en
// la misma vista, sigue viendo el estado crudo: ahí el diagnóstico sí sirve.
const CLIENT_STATE = { live: 'on', inactive: 'paused', unrouted: 'preparing', from_mismatch: 'preparing', disabled: 'paused', off: 'off' };
export function channelsForScope(scope, channels) {
  if (scope.role === 'velai') return channels;
  return channels.map((c) => ({ ...c, state: CLIENT_STATE[c.state] || 'off' }));
}

// Alias técnicos heredados. `velai-messenger` nació antes de que `tenant_channels`
// soportara varios canales por cliente y sigue siendo dueño del enrutado/histórico.
// Se declara, no se infiere por prefijos: un slug parecido de otro cliente no puede
// mezclarse por accidente. Conexiones lo presenta bajo el negocio principal y dice
// qué perfil lo gestiona; Canales conserva la fila física.
const LEGACY_CHANNEL_ALIASES = { velai: ['velai-messenger'] };

/** Una sola interpretación del estado de una fila enrutada para Canales y Conexiones. */
export function routingChannelState(row) {
  if (!row.slug) return 'orphan';
  if (!row.active) return 'inactive';
  // Red apagada en «Plan y módulos»: la fila se conserva (re-encender no obliga a
  // reconectar la página) pero el webhook no la atiende. Sin plan en la fila (consultas o
  // mocks antiguos) = Profesional, el mismo valor por defecto que el resto del worker.
  if (REDES.includes(row.kind)
    && !redesDe(row.plan ?? 'profesional', row.red_estado ? [{ kind: row.kind, estado: row.red_estado }] : []).includes(row.kind)) return 'disabled';
  if (row.kind === 'whatsapp' && row.twilio_from && row.twilio_from !== row.address) return 'from_mismatch';
  return 'live';
}

export async function tenantChannelSummary(env, tenant) {
  // Object.hasOwn evita que slugs válidos como "constructor" hereden propiedades del
  // prototipo. Los alias solo prestan Messenger: nunca WhatsApp ni futuros kinds.
  const aliases = Object.hasOwn(LEGACY_CHANNEL_ALIASES, tenant.slug) ? LEGACY_CHANNEL_ALIASES[tenant.slug] : [];
  const aliasSql = aliases.length ? ` OR (t.slug IN (${aliases.map(() => '?').join(',')}) AND c.kind='messenger')` : '';
  const rawRows = (await env.DB.prepare(`SELECT c.address, c.kind, c.tenant_id,
           t.slug, t.name, t.active, t.twilio_from, t.plan, r.estado AS red_estado
    FROM tenant_channels c JOIN tenants t ON t.id = c.tenant_id
    LEFT JOIN tenant_redes r ON r.tenant_id = c.tenant_id AND r.kind = c.kind
    WHERE c.tenant_id=?${aliasSql}`).bind(tenant.id, ...aliases).all()).results || [];
  return summarizeTenantChannels(tenant, rawRows);
}

// El listado reutiliza la interpretación de Conexiones sin una consulta por cliente.
// Solo se consultan direcciones y datos de enrutado; nunca credenciales.
export async function tenantChannelSummaries(env, tenants) {
  if (!tenants.length) return [];
  const rows = (await env.DB.prepare(`SELECT c.address, c.kind, c.tenant_id,
           t.slug, t.name, t.active, t.twilio_from, t.plan, r.estado AS red_estado
    FROM tenant_channels c JOIN tenants t ON t.id = c.tenant_id
    LEFT JOIN tenant_redes r ON r.tenant_id = c.tenant_id AND r.kind = c.kind`).all()).results || [];
  const byTenant = new Map();
  const messengerBySlug = new Map();
  for (const row of rows) {
    const own = byTenant.get(row.tenant_id) || [];
    own.push(row);
    byTenant.set(row.tenant_id, own);
    if (row.kind === 'messenger') messengerBySlug.set(row.slug, row);
  }
  return tenants.map((tenant) => {
    const aliases = Object.hasOwn(LEGACY_CHANNEL_ALIASES, tenant.slug) ? LEGACY_CHANNEL_ALIASES[tenant.slug] : [];
    return summarizeTenantChannels(tenant, [
      ...(byTenant.get(tenant.id) || []),
      ...aliases.map((slug) => messengerBySlug.get(slug)).filter(Boolean),
    ]);
  });
}

function summarizeTenantChannels(tenant, rawRows) {
  const byKind = Object.create(null);
  for (const raw of rawRows) {
    // Compatibilidad con el fallback y con D1 antiguo: si una fila propia no trae las
    // columnas del JOIN, el tenant ya leído contiene la misma verdad.
    const r = raw.tenant_id ? raw : { ...tenant, ...raw, tenant_id: tenant.id };
    if (r.tenant_id !== tenant.id && r.kind !== 'messenger') continue;
    if (!byKind[r.kind] || r.tenant_id === tenant.id) byKind[r.kind] = r;
  }
  const primary = /^(whatsapp|messenger):/.exec(String(tenant.channel_address || ''));
  if (primary && !byKind[primary[1]]) {
    // Enruta por el fallback histórico aunque aún no exista el espejo en la tabla.
    byKind[primary[1]] = { ...tenant, tenant_id: tenant.id, kind: primary[1], address: tenant.channel_address };
  }
  const off = (kind) => ({ kind, address: null, state: 'off' });
  const routed = (kind, row) => ({
    kind,
    address: row.address,
    state: routingChannelState(row),
    ...(row.tenant_id !== tenant.id ? { managed_by: row.name || row.slug } : {}),
  });
  // Direcciones LEGIBLES: el dominio del cliente en vez del slug y el nombre del grupo en
  // vez del chat_id. Un `-100123456789` no le dice nada a nadie, y menos al cliente.
  let web = tenant.slug;
  try { const o = JSON.parse(tenant.web_origins || '[]'); if (o.length) web = new URL(o[0]).hostname.replace(/^www\./, ''); } catch (_) {}
  const channels = [{ kind: 'web', address: web, state: tenant.active ? 'live' : 'inactive' }];
  // `unrouted` es el caso gogestion: sender propio en Twilio y ninguna fila que lo
  // enrute. Aquí se ve en la ficha, no solo en la vista global de Canales.
  if (byKind.whatsapp) channels.push(routed('whatsapp', byKind.whatsapp));
  else if (tenant.sender_sid && tenant.twilio_from) channels.push({ kind: 'whatsapp', address: tenant.twilio_from, state: 'unrouted' });
  else channels.push(off('whatsapp'));
  channels.push(tenant.telegram_chat_id
    ? { kind: 'telegram', address: tenant.telegram_chat_title || String(tenant.telegram_chat_id), state: tenant.active ? 'live' : 'inactive' }
    : off('telegram'));
  channels.push(byKind.messenger ? routed('messenger', byKind.messenger) : off('messenger'));
  if (byKind.instagram) channels.push(routed('instagram', byKind.instagram));
  return channels;
}

export function assertNotActivePending(finalAddress, finalActive) {
  if (Number(finalActive) === 1 && PENDING_RE.test(String(finalAddress))) {
    throw new HttpError(400, 'pending_tenant_cannot_be_active');
  }
}

// Los choques de unicidad se traducen, no revientan en 500. address_taken es EL error
// que desviaría las conversaciones de un cliente al prompt de otro: mensaje claro.
export function tenantWriteError(error) {
  const msg = String(error);
  if (/UNIQUE.*slug/i.test(msg)) return new HttpError(409, 'slug_taken');
  if (/UNIQUE.*channel_address/i.test(msg)) return new HttpError(409, 'address_taken');
  if (/UNIQUE.*tenant_channels/i.test(msg)) return new HttpError(409, 'address_taken');
  if (/UNIQUE.*twilio_subaccount_sid/i.test(msg)) return new HttpError(409, 'subaccount_taken');
  return error;
}

// La caché KV guarda la fila COMPLETA del tenant: CUALQUIER edición (también el
// prompt) debe invalidar, y al cambiar dirección o slug hay que borrar las claves
// viejas Y las nuevas. También tras un alta: los fallos de lookup se cachean.
export async function invalidateTenantCache(env, tenants) {
  if (!env.KV) return;
  // 'origins:all' cae con CUALQUIER edición: activar/desactivar un tenant o tocar sus
  // web_origins cambia la allowlist de CORS y no puede esperar 5 minutos.
  const keys = new Set(['origins:all']);
  const ids = [];
  for (const t of tenants) {
    if (!t) continue;
    if (t.channel_address) keys.add(`tenant:addr:${t.channel_address}`);
    if (t.slug) keys.add(`tenant:slug:${t.slug}`);
    if (t.id) { keys.add(`calcfg:${t.id}`); ids.push(t.id); } // la config de calendario se cachea aparte
  }
  // channel_address es UNO; el enrutado real vive en tenant_channels (N por cliente) y
  // tenantByAddress cachea CADA dirección — el fallo incluido (objeto vacío, 5 min). Sin
  // barrer esas claves, registrar un canal nuevo deja al bot mudo hasta que el negativo
  // caduque, y editar la ficha deja atendiendo a la versión vieja por WhatsApp.
  if (ids.length && env.DB) {
    try {
      const rows = (await env.DB.prepare(`SELECT address FROM tenant_channels WHERE tenant_id IN (${ids.map(() => '?').join(',')})`).bind(...ids).all()).results || [];
      for (const r of rows) if (r.address) keys.add(`tenant:addr:${r.address}`);
    } catch (_) { /* la caché caduca sola en 5 min: no se rompe la escritura por esto */ }
  }
  await Promise.all([...keys].map((k) => env.KV.delete(k).catch(() => {})));
}

// ── Telegram en autoservicio (SPEC-CONEXIONES PR1) ───────────────────────────
// El cliente pulsa su enlace t.me con un token de un solo uso, Telegram nos entrega
// el /start por webhook, y la fila del tenant queda vinculada a SU chat sin que
// nadie transcriba un chat id a mano.

// Comparación en tiempo constante para el secreto del webhook (mismo principio que
// la firma de Twilio): longitudes desiguales salen rápido, el resto no filtra bytes.
export function timingSafeEqual(a, b) {
  const x = String(a); const y = String(b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

// Token del bot PROPIO del tenant (marca blanca). null = usa el bot de Velai.
// Un token indescifrable se loguea y devuelve null: el aviso saldrá por el bot de
// Velai y, si ese bot no está en el chat del cliente, el ledger lo mostrará failed
// — visible, nunca un silencio.
export async function tenantTelegramToken(env, tenant) {
  if (!tenant || !tenant.telegram_bot_token_enc) return null;
  try {
    const out = await decryptSecret(env, `telegram:${tenant.id}`, tenant.telegram_bot_token_enc);
    return out ? out.value : null;
  } catch (_) {
    console.log(JSON.stringify({ level: 'error', code: 'telegram_bot_undecryptable', tenant: tenant.slug || tenant.id }));
    return null;
  }
}

export const TELEGRAM_BOT_TOKEN_RE = /^\d{5,12}:[A-Za-z0-9_-]{25,60}$/;

// Registra (o retira) el webhook de UN bot apuntando al worker, con el secreto
// compartido: todos los bots (el de Velai y los de marca blanca) entran por el
// mismo endpoint — el token de /start ya identifica al tenant.
// Telegram solo admite A-Z a-z 0-9 _ - en secret_token (1-256). Un secreto generado con
// `openssl rand -base64 32` trae +, / y = y Telegram rechaza el setWebhook ENTERO con un
// 400 genérico. Se comprueba aquí para poder decirlo con esas palabras en vez de dejar
// al cliente con un "reintenta" que no arregla nada por muchas veces que lo pulse.
const TELEGRAM_SECRET_RE = /^[A-Za-z0-9_-]{1,256}$/;

// Registra (o retira) el webhook de UN bot. Devuelve el motivo cuando falla: el
// `description` de Telegram es lo único que distingue un token malo de un secreto con
// caracteres prohibidos o de un tope de peticiones, y antes se tiraba a la basura.
export async function telegramSetWebhook(env, botToken) {
  if (!TELEGRAM_SECRET_RE.test(String(env.TELEGRAM_WEBHOOK_SECRET || ''))) {
    return { ok: false, code: 'webhook_secret_invalid', why: 'TELEGRAM_WEBHOOK_SECRET tiene caracteres que Telegram no admite (solo A-Z a-z 0-9 _ -)' };
  }
  let response; let data = {};
  try {
    response = await fetch(`https://api.telegram.org/bot${botToken}/setWebhook`, {
      method: 'POST', headers: JSON_HEADERS,
      body: JSON.stringify({ url: `${WORKER_PUBLIC_URL}/telegram/webhook`, secret_token: env.TELEGRAM_WEBHOOK_SECRET, allowed_updates: ['message'] }),
      signal: AbortSignal.timeout(8000),
    });
    data = await response.json().catch(() => ({}));
  } catch (error) {
    return { ok: false, code: 'telegram_setup_failed', why: `red: ${String(error.message || error).slice(0, 80)}` };
  }
  if (response.ok && data.ok) return { ok: true };
  const why = clean(data.description, 200) || `HTTP ${response.status}`;
  const lower = why.toLowerCase();
  // Traducción a códigos accionables, mismo criterio que los Temas del grupo (§Telegram):
  // el cliente tiene que saber si el problema es SU token o nuestra configuración.
  let code = 'telegram_setup_failed';
  if (lower.includes('secret_token')) code = 'webhook_secret_invalid';
  else if (data.error_code === 401 || lower.includes('unauthorized')) code = 'invalid_bot_token';
  else if (data.error_code === 429 || lower.includes('too many requests')) code = 'telegram_rate_limited';
  else if (lower.includes('url') || lower.includes('https')) code = 'webhook_url_invalid';
  return { ok: false, code, why };
}

// Diagnóstico del webhook, de SOLO LECTURA. Existe porque la alternativa para saber por
// qué no llegan los /start era `getUpdates`, y eso NO se puede usar con un webhook activo:
// Telegram responde 409 «can't use getUpdates method while webhook is active» — las dos
// vías de entrega son excluyentes para que un mensaje no se entregue dos veces. Volver a
// getUpdates exigiría un deleteWebhook, que deja a TODOS los clientes sin poder vincular.
// getWebhookInfo no toca nada y trae lo único que hacía falta: last_error_message, o sea
// qué falló en el último intento de entrega. No devuelve el secret_token.
export async function telegramWebhookInfo(env) {
  if (!env.TELEGRAM_TOKEN) return { configured: false };
  let data;
  try {
    const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/getWebhookInfo`, { signal: AbortSignal.timeout(8000) });
    data = await response.json();
  } catch (error) { return { configured: true, error: `red: ${String(error.message || error).slice(0, 80)}` }; }
  if (!data || !data.ok) return { configured: true, error: clean(data && data.description, 200) || 'telegram_error' };
  const r = data.result || {};
  const esperada = `${WORKER_PUBLIC_URL}/telegram/webhook`;
  return {
    configured: true,
    url: clean(r.url, 200) || null,
    esperada,
    // La comprobación que de verdad importa: un webhook apuntando a otro sitio es un
    // webhook «activo» que no nos entrega nada, y desde fuera se ve idéntico a uno sano.
    coincide: r.url === esperada,
    pendientes: Number(r.pending_update_count) || 0,
    ultimoError: r.last_error_message
      ? { mensaje: clean(r.last_error_message, 200), cuando: r.last_error_date ? new Date(r.last_error_date * 1000).toISOString() : null }
      : null,
    maxConexiones: Number(r.max_connections) || null,
    ip: clean(r.ip_address, 60) || null,
  };
}

// Usuario del bot (para construir los enlaces t.me): se descubre con getMe y se
// cachea en KV — sin variable nueva que pueda quedar desincronizada del token.
export async function telegramBotUsername(env) {
  if (!env.TELEGRAM_TOKEN) return null;
  if (env.KV) { try { const cached = await env.KV.get('tg:botuser'); if (cached) return cached; } catch (_) {} }
  try {
    const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/getMe`, { signal: AbortSignal.timeout(8000) });
    const data = await response.json();
    const username = (data && data.ok && data.result && clean(data.result.username, 64)) || null;
    if (username && env.KV) { try { await env.KV.put('tg:botuser', username, { expirationTtl: 86400 }); } catch (_) {} }
    return username;
  } catch (_) { return null; }
}

// Alta/actualización de un Tema del grupo vinculado. El nombre lo pone EL CLIENTE
// en su Telegram; aquí solo se registra el mapa tema→hilo para clasificar avisos.
async function registerTelegramTopic(env, ctx, chatId, threadId, name) {
  if (!threadId || !name) return json({ ok: true }, 200, NO_STORE);
  const tenant = await env.DB.prepare('SELECT id, slug, name, channel_address, telegram_topics, telegram_bot_token_enc, telegram_whitelabel FROM tenants WHERE telegram_chat_id = ?').bind(chatId).first();
  if (!tenant) return json({ ok: true }, 200, NO_STORE);
  // Los Temas son parte del paquete de marca blanca (decisión de Juan 2026-08-22):
  // sin el flag, el tema del grupo se ignora — nada se registra ni clasifica.
  if (!tenant.telegram_whitelabel) {
    console.log(JSON.stringify({ level: 'info', code: 'telegram_topic_ignored', tenant: tenant.slug }));
    return json({ ok: true }, 200, NO_STORE);
  }
  let topics = [];
  try { topics = JSON.parse(tenant.telegram_topics || '[]'); } catch (_) {}
  if (!Array.isArray(topics)) topics = [];
  const existing = topics.find((t) => t && String(t.thread_id) === String(threadId));
  if (existing) existing.name = name; else topics.push({ thread_id: Number(threadId), name });
  topics = topics.slice(0, 25); // tope defensivo: nadie clasifica contra 200 temas
  const now = new Date().toISOString();
  await env.DB.prepare('UPDATE tenants SET telegram_topics=?, updated_at=? WHERE id=?').bind(JSON.stringify(topics), now, tenant.id).run();
  await invalidateTenantCache(env, [tenant]);
  console.log(JSON.stringify({ level: 'info', code: 'telegram_topic_registered', tenant: tenant.slug, topics: topics.length }));
  if (!existing) {
    const botToken = await tenantTelegramToken(env, tenant);
    ctx.waitUntil(sendTelegramText(env, `📌 Tema registrado: los leads que encajen con «${escapeHtml(name)}» llegarán aquí.`, chatId, { botToken, threadId }).catch(() => {}));
  }
  return json({ ok: true }, 200, NO_STORE);
}

// Crea un Tema en el grupo del cliente DESDE el panel (pedido de Juan: nombre +
// descripción definidos en nuestra plataforma). Requiere que el grupo tenga Temas
// activados y que el bot sea admin con «Gestionar temas» — los dos fallos típicos
// se traducen a códigos que el panel explica.
export async function createTelegramTopic(env, tenant, chatId, name) {
  const botToken = (await tenantTelegramToken(env, tenant)) || env.TELEGRAM_TOKEN;
  if (!botToken) throw new HttpError(503, 'telegram_not_configured');
  const response = await fetch(`https://api.telegram.org/bot${botToken}/createForumTopic`, {
    method: 'POST', headers: JSON_HEADERS,
    body: JSON.stringify({ chat_id: chatId, name }),
    signal: AbortSignal.timeout(8000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.ok || !data.result || !data.result.message_thread_id) {
    const why = String(data.description || '').toLowerCase();
    if (why.includes('forum')) throw new HttpError(400, 'group_sin_temas');
    if (why.includes('rights') || why.includes('administrator')) throw new HttpError(400, 'bot_sin_permisos');
    throw new HttpError(502, 'telegram_topic_failed');
  }
  return { threadId: data.result.message_thread_id, botToken };
}

// Clasifica el lead en uno de los Temas que el cliente creó en su grupo. Estricto:
// el modelo responde el nombre EXACTO de un tema o GENERAL, y ante cualquier duda
// o fallo la respuesta es null (chat General) — un aviso jamás se pierde por esto.
async function telegramThreadFor(env, tenant, lead) {
  if (!tenant.telegram_whitelabel) return null; // Temas = marca blanca
  let topics = [];
  try { topics = JSON.parse(tenant.telegram_topics || '[]'); } catch (_) {}
  topics = Array.isArray(topics) ? topics.filter((t) => t && t.thread_id && t.name) : [];
  if (!topics.length) return null;
  try {
    const reply = await callAnthropic(env, {
      model: 'claude-haiku-4-5-20251001', max_tokens: 20,
      // La DESCRIPCIÓN del tema (escrita por el cliente en el panel) es la señal
      // principal del enrutado; el nombre solo es la etiqueta de respuesta.
      system: `Clasifica el lead en UNO de estos temas de Telegram definidos por el negocio y responde SOLO con el nombre exacto del tema, sin nada más. Si ninguno encaja claramente, responde GENERAL.\nTemas:\n${topics.map((t) => `- «${t.name}»${t.description ? `: ${t.description}` : ''}`).join('\n')}`,
      messages: [{ role: 'user', content: JSON.stringify({ fuente: lead.source, sector: lead.sector, necesidad: lead.need, contexto: lead.context, nota: lead.note }) }],
    }, { tenant, retries: 0, timeoutMs: 8000 });
    const pick = String(reply).trim().toLowerCase();
    const hit = topics.find((t) => String(t.name).trim().toLowerCase() === pick);
    return hit ? hit.thread_id : null;
  } catch (_) { return null; }
}

export async function handleTelegramWebhook(request, env, ctx) {
  const update = await readJson(request, 16000).catch(() => null);
  const message = update && update.message;
  const text = clean(message && message.text, 200);
  const chatOk = message && message.chat && message.chat.id !== undefined;
  const threadId = (chatOk && message.message_thread_id) || null;
  // 1) El cliente creó o renombró un Tema en su grupo: Telegram lo cuenta con un
  //    mensaje de servicio — se registra solo, sin que nadie copie nada.
  const topicEvent = message && (message.forum_topic_created || message.forum_topic_edited);
  if (topicEvent && chatOk) {
    return registerTelegramTopic(env, ctx, String(message.chat.id), threadId, clean(topicEvent.name, 64));
  }
  // 2) '/tema' DENTRO de un tema que ya existía antes de añadir el bot: el mensaje
  //    trae el hilo y (vía reply_to_message) el nombre del tema.
  if (chatOk && threadId && /^\/tema(?:@\w+)?\s*$/i.test(text)) {
    const topicName = clean(message.reply_to_message && message.reply_to_message.forum_topic_created && message.reply_to_message.forum_topic_created.name, 64);
    return registerTelegramTopic(env, ctx, String(message.chat.id), threadId, topicName);
  }
  // 3) Vinculación por token de un solo uso. En grupos el cliente llega como
  //    '/start@NombreDelBot <token>': aceptar ambas formas.
  const match = text.match(/^\/start(?:@\w+)?\s+([0-9a-f]{32})\b/i);
  if (!match || !message.chat || message.chat.id === undefined) return json({ ok: true }, 200, NO_STORE);
  const token = match[1].toLowerCase();
  let stored = null;
  try { stored = await env.KV.get(`tglink:${token}`, 'json'); } catch (_) {}
  if (!stored || !stored.tenantId) {
    // Nada al chat: un token caducado no debe confirmar que un cliente existe.
    console.log(JSON.stringify({ level: 'info', code: 'telegram_link_expired' }));
    return json({ ok: true }, 200, NO_STORE);
  }
  // Un solo uso: borrar ANTES de escribir — el reintento del mismo update no revincula.
  await env.KV.delete(`tglink:${token}`);
  const chatId = String(message.chat.id);
  if (!CHAT_ID_RE.test(chatId)) return json({ ok: true }, 200, NO_STORE);
  const title = clean(message.chat.title || message.chat.first_name, 100) || null;
  const row = await env.DB.prepare('SELECT id, slug, name, channel_address, telegram_bot_token_enc FROM tenants WHERE id=?').bind(stored.tenantId).first();
  if (!row) return json({ ok: true }, 200, NO_STORE);
  const now = new Date().toISOString();
  await env.DB.prepare('UPDATE tenants SET telegram_chat_id=?, telegram_chat_title=?, telegram_linked_at=?, updated_at=? WHERE id=?')
    .bind(chatId, title, now, now, stored.tenantId).run();
  await invalidateTenantCache(env, [row]);
  console.log(JSON.stringify({ level: 'info', code: 'telegram_linked', tenant: row.slug }));
  ctx.waitUntil(env.DB.prepare('INSERT INTO tenant_versions (tenant_id,actor_email,field,previous_value,note,created_at) VALUES (?,?,?,?,?,?)')
    .bind(stored.tenantId, stored.actor, 'telegram', null, `vinculado: ${title || 'chat'}`, now).run().catch(() => {}));
  // Confirmación al propio chat (el cliente ve que funcionó sin volver al panel),
  // desde SU bot si tiene marca blanca — es el bot que está dentro de ese chat…
  const ownBot = await tenantTelegramToken(env, row);
  ctx.waitUntil(sendTelegramText(env, `✅ Listo. Los avisos de leads de <b>${escapeHtml(row.name)}</b> llegarán a este chat.`, chatId, { botToken: ownBot }).catch(() => {}));
  // …y alerta operativa a Velai (aquí el respaldo global es correcto: es interna).
  ctx.waitUntil(sendTelegramText(env, `🔗 <b>${escapeHtml(row.name)}</b> vinculó su Telegram (${escapeHtml(title || chatId)}).`).catch(() => {}));
  return json({ ok: true }, 200, NO_STORE);
}

// ── Handoff a humano (SPEC-HANDOFF §A) ───────────────────────────────────────
// El modelo termina con [[HUMANO]] SOLO cuando la persona pide hablar con alguien
// del equipo (instrucción en GUARDRAILS). El centinela se quita SIEMPRE del texto:
// jamás debe llegar al cliente final.
const WANTS_HUMAN = /\[\[HUMANO\]\]/;
const EMPTY_TWIML = '<?xml version="1.0" encoding="UTF-8"?><Response></Response>';

// Pausa por tenant + cliente final (nunca global): crear la clave ES el antirebote —
// con el bot pausado no hay modelo, no hay centinela y no hay aviso repetido.
// TTL 4 h: si nadie atendió, mejor que el bot vuelva a un silencio indefinido.
// Antes esto pausaba el bot 4 h SIEMPRE, aunque no hubiera nadie para contestar: si el
// aviso llegaba de noche, el cliente final se quedaba en silencio cuatro horas justo
// después de pedir ayuda. Ahora solo se cede el turno si de verdad hay alguien.
// Devuelve si escaló, porque el que llama tiene que capturar el lead si no.
async function escalateToHuman(env, tenant, from, lastMessage, convId = null, options = {}) {
  if (!options.assumeAvailable && !(await advisorAvailable(env, tenant))) {
    console.log(JSON.stringify({ level: 'info', code: 'handoff_declined', tenant: tenant.slug }));
    return false;
  }
  // La pausa de KV se mantiene EN PARALELO al estado nuevo a propósito: es la que ya
  // gobierna la guarda del webhook y la vista de Escalaciones. Si el estado nuevo se
  // comportara mal, el fallo es «el bot se queda callado», nunca «el bot habla por encima
  // de una persona» — y de eso se sale con el botón Reanudar de siempre.
  // En el canal web manda el ESTADO, no la clave de KV: la guarda de handleChat mira
  // conv.state, y una escritura de KV por escalada es justo lo que no sobra.
  if (env.KV && !options.stateOnly) { try { await env.KV.put(`pause:${tenant.id}:${from}`, '1', { expirationTtl: 4 * 3600 }); } catch (_) {} }
  if (convId && env.DB) {
    try {
      await env.DB.prepare("UPDATE conversations SET state='esperando', state_at=?, agent_email=NULL WHERE id=? AND state='bot'")
        .bind(new Date().toISOString(), convId).run();
    } catch (error) {
      console.log(JSON.stringify({ level: 'error', code: 'handoff_state_failed', tenant: tenant.slug, error: clean(String(error.message || error), 60) }));
    }
  }
  await sendTelegramText(env, `🙋 <b>Handoff</b> — <b>${escapeHtml(tenant.name)}</b>: <code>${escapeHtml(from)}</code> pide hablar con una persona.\nÚltimo mensaje: «${escapeHtml(String(lastMessage).slice(0, 300))}»\nToma el control en el panel (Conversaciones). Queda en cola ${QUEUE_MAX_MIN} min: a los ${TAKEOVER_GRACE_MIN} Vai le avisa de que seguís buscando, y al final retoma y le pide el teléfono.`);
  return true;
}

// prompt efectivo = negocio del tenant (D1) + guardrails (código, innegociables).
// Si el prompt sigue en 'PENDIENTE' (entre migración y seed) cae al SYSTEM de código:
// el bot nunca contesta vacío.
function systemFor(config, tenant) {
  const base = tenant && tenant.system_prompt && tenant.system_prompt !== 'PENDIENTE'
    ? tenant.system_prompt : config.SYSTEM;
  // La identidad de la marca viaja SIEMPRE con el contexto: en la web el saludo fijo
  // del widget la disimulaba, pero en WhatsApp/Telegram el primer mensaje lo genera el
  // modelo y se presentaba sin nombre (visto con Alma/Diálogos, 2026-08-22). Va al
  // principio del bloque estable: cachea igual que el resto del system.
  const who = tenant && tenant.bot_name
    ? `Te llamas ${tenant.bot_name} y eres el asistente de ${tenant.brand_name || tenant.name}. Preséntate por tu nombre.\n`
    : '';
  // El saludo de marca del widget también es la personalidad del bot en el resto de
  // canales: sin esto, la web sonaba a Alma y WhatsApp a un genérico educado. Es
  // referencia de tono, no un guion: si la conversación ya está en marcha no se repite.
  const tone = tenant && tenant.greeting
    ? `Tu saludo característico, y la referencia de tu tono y personalidad en TODOS los canales: «${tenant.greeting}». Al iniciar una conversación nueva saluda en ese estilo; si la persona ya plantea algo concreto, responde directo manteniendo esa personalidad, sin repetir el saludo.\n`
    : '';
  return `${who}${tone}${base}\n${config.GUARDRAILS || ''}`.trim();
}

// Guarda contra claves heredadas del prototipo ('constructor', '__proto__', …):
// un demo inválido nunca debe colar un valor no-string como system prompt.
function isDemoKey(config, key) {
  return typeof key === 'string' && key !== ''
    && Object.prototype.hasOwnProperty.call(config.DEMOS, key)
    && typeof config.DEMOS[key] === 'string';
}

function safeUtm(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const key of UTM_KEYS) if (raw[key] != null) out[key] = clean(String(raw[key]), 300);
  return out;
}

async function persistLead(env, input) {
  if (!env.DB) throw new HttpError(503, 'lead_storage_not_configured');
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  // Keep the legacy globally unique storage key separate from caller idempotency.
  // 0049 preserves historical request IDs and scopes tenant_request_id, including NULL.
  const args = [
    id, input.tenantId || null, crypto.randomUUID(), input.conversationId || null, input.source, input.name || null,
    input.whatsapp || null, input.phone || null, input.sector || null, input.messagesPerDay || null,
    input.channel || null, input.currentResponder || null, input.score, input.note || null,
    input.need || null, input.context || null, JSON.stringify(input.utm || {}), input.pageUrl || null,
    now, now, expiryDate(env), input.requestId,
  ];
  try {
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO leads
        (id,tenant_id,request_id,conversation_id,source,name,whatsapp,whatsapp_normalized,sector,messages_per_day,channel,current_responder,score,note,need,context,attribution_json,page_url,created_at,updated_at,expires_at,tenant_request_id)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(...args),
      env.DB.prepare("INSERT INTO lead_notifications (lead_id,channel,status,updated_at) VALUES (?,'telegram','pending',?)").bind(id, now),
      env.DB.prepare("INSERT INTO lead_notifications (lead_id,channel,status,updated_at) VALUES (?,'whatsapp','pending',?)").bind(id, now),
    ]);
    return { id, created: true };
  } catch (error) {
    if (!/UNIQUE|constraint/i.test(String(error))) throw error;
    const existing = await env.DB.prepare('SELECT id FROM leads WHERE tenant_id IS ? AND (tenant_request_id = ? OR (conversation_id = ? AND whatsapp_normalized = ?)) ORDER BY (tenant_request_id = ?) DESC LIMIT 1')
      .bind(input.tenantId || null, input.requestId, input.conversationId || '', input.phone || '', input.requestId).first();
    if (!existing) throw error;
    // Recaptura sobre un lead YA guardado: rellena solo los HUECOS. El motivo se sabe al
    // segundo mensaje pero el nombre llega más tarde, y antes la fila se quedaba «sin
    // nombre» para siempre porque el conflicto no actualizaba nada. COALESCE es la regla:
    // un valor que ya existe NO se pisa — puede haberlo corregido una persona en el panel.
    const fill = [['name', input.name], ['sector', input.sector], ['need', input.need], ['context', input.context]]
      .filter(([, val]) => val);
    if (fill.length) {
      await env.DB.prepare(`UPDATE leads SET ${fill.map(([col]) => `${col}=COALESCE(${col},?)`).join(',')}, updated_at=? WHERE id=? AND tenant_id IS ?`)
        .bind(...fill.map(([, val]) => val), now, existing.id, input.tenantId || null).run();
    }
    return { id: existing.id, created: false, enriched: fill.length > 0 };
  }
}

export function escapeHtml(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// El título lleva el NOMBRE del cliente dueño del lead (pedido de Juan, 2026-08-22:
// el primer lead real de Diálogos llegó como «VELAI»); sin tenant (leads de la web
// propia), Velai.
function messengerThreadUrl(env, lead) {
  if (lead.source !== 'messenger' || lead.whatsapp || !UUID_RE.test(String(lead.conversation_id || ''))) return '';
  try {
    const origin = new URL(env.ADMIN_ORIGIN);
    if (origin.protocol !== 'https:' && origin.protocol !== 'http:') return '';
    return `${origin.origin}/conversaciones?conversation=${encodeURIComponent(lead.conversation_id)}`;
  } catch (_) { return ''; }
}

function notificationText(env, lead, tenant) {
  const owner = (tenant && tenant.name) ? String(tenant.name).toUpperCase() : 'VELAI';
  let text = `📨 <b>NUEVO LEAD — ${escapeHtml(owner)} (${escapeHtml(lead.source)})</b>\n\n`;
  if (lead.name) text += `👤 Nombre: ${escapeHtml(lead.name)}\n`;
  if (lead.whatsapp) text += `📱 WhatsApp: ${escapeHtml(lead.whatsapp)}\n`;
  if (lead.sector) text += `🏪 Sector: ${escapeHtml(lead.sector)}\n`;
  if (lead.messages_per_day) text += `💬 Mensajes/día: ${escapeHtml(lead.messages_per_day)}\n`;
  if (lead.channel) text += `📡 Canal: ${escapeHtml(lead.channel)}\n`;
  if (lead.need) text += `🎯 Necesidad: ${escapeHtml(lead.need)}\n`;
  if (lead.note) text += `📝 ${escapeHtml(lead.note)}\n`;
  const threadUrl = messengerThreadUrl(env, lead);
  if (threadUrl) text += `💬 <a href="${escapeHtml(threadUrl)}">Abrir conversación en el panel</a>\n`;
  return text + '\n⚡ <b>Contactar hoy mismo</b>';
}

// El respaldo a env.TELEGRAM_CHAT_ID es para las alertas OPERATIVAS de Velai
// (provision_orphan, tokens indescifrables…), NUNCA para el aviso de lead de un
// cliente: ahí un chat id vacío tiene que ser un skip visible, no un mensaje que
// acaba en el Telegram de Velai diciendo ok:true (SPEC-CONEXIONES §1.2).
// botToken: bot PROPIO del tenant (marca blanca) — sin él, el bot de Velai.
// threadId: Tema del grupo (message_thread_id) al que va el mensaje.
export async function sendTelegramText(env, text, chatId, { allowFallback = true, botToken = null, threadId = null } = {}) {
  const bot = botToken || env.TELEGRAM_TOKEN;
  const target = chatId || (allowFallback ? env.TELEGRAM_CHAT_ID : null);
  if (!bot || !target) return { skipped: true, error: 'not_configured' };
  const response = await fetch(`https://api.telegram.org/bot${bot}/sendMessage`, {
    method: 'POST', headers: JSON_HEADERS,
    body: JSON.stringify({ chat_id: target, text, parse_mode: 'HTML', ...(threadId ? { message_thread_id: Number(threadId) } : {}) }),
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) return { error: `telegram_${response.status}` };
  const data = await response.json();
  return data.ok ? { ok: true } : { error: 'telegram_rejected' };
}

// WhatsApp rechaza variables de plantilla vacías, con saltos de línea o con más de
// 4 espacios seguidos. Todo campo se normaliza y lleva respaldo.
function templateVar(value, fallback) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
  return text || fallback;
}

// Orden fijado por la plantilla velai_nuevo_lead: 1 WhatsApp, 2 Nombre, 3 Negocio, 4 Necesidad.
// Si cambias la plantilla, cambia esto a la vez.
function leadTemplateVariables(lead) {
  return JSON.stringify({
    // E.164 (whatsapp_normalized) para que el equipo pueda pulsar-para-llamar.
    1: templateVar(lead.whatsapp_normalized || lead.whatsapp, 'sin teléfono'),
    2: templateVar(lead.name, 'sin nombre'),
    3: templateVar(lead.sector, 'sin especificar'),
    4: templateVar(lead.need || lead.note, 'sin especificar'),
  });
}

// Los canales de aviso se resuelven por tenant con respaldo a las variables de
// entorno: Velai sigue funcionando aunque su fila falte o esté incompleta.
// ¿A dónde llegan de verdad los leads de este cliente? El panel prometía «los avisos
// llegan por Telegram mientras WhatsApp aprueba la plantilla» sin comprobar que hubiera un
// Telegram vinculado: con gogestión y dialogos era MENTIRA — los dos canales salían
// `skipped` y nadie se enteraba de sus leads (2026-08-24). Espeja las condiciones de
// deliver() a propósito y vive pegado a ella: si una cambia, la otra se ve al lado.
export function leadAlertStatus(env, tenant) {
  const telegram = Boolean(tenant.telegram_chat_id) ? 'on' : 'off';
  const sub = Boolean(tenant.twilio_subaccount_sid);
  // Con subcuenta NO hay respaldo con los recursos del padre: dentro de ella no existen.
  const recipients = clean(tenant.team_whatsapp || env.TEAM_WHATSAPP, 1000).split(',').map((x) => x.trim()).filter(Boolean);
  const templateSid = tenant.lead_template_sid || (sub ? null : env.TWILIO_LEAD_TEMPLATE_SID);
  const fromAddress = tenant.twilio_from || (sub ? null : env.TWILIO_FROM);
  let whatsapp = 'off';
  if (recipients.length && fromAddress && templateSid && env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN) {
    // Plantilla propia creada pero sin aprobar: Meta la rechaza, así que aún NO entrega.
    whatsapp = (tenant.lead_template_status && tenant.lead_template_status !== 'approved'
      && tenant.lead_template_sid === templateSid) ? 'pending_template' : 'on';
  }
  return { telegram, whatsapp, any: telegram === 'on' || whatsapp === 'on' };
}

async function deliver(env, channel, lead, tenant) {
  if (channel === 'telegram') {
    // Entrega DUAL (decisión de Juan, 2026-08-21): el aviso del cliente va a SU chat
    // — y sin chat propio es un skip VISIBLE, no un fallback silencioso — pero a
    // Velai intenta una copia operativa best effort de cada lead. Solo una respuesta
    // confirmada activa la deduplicación; KV no garantiza exclusión entre concurrencias.
    const chatId = tenant ? tenant.telegram_chat_id : env.TELEGRAM_CHAT_ID;
    // Operational copies are live alerts, not a backlog. The tenant ledger can
    // remain skipped indefinitely; its 30-day KV marker must never replay old leads.
    const createdAt = lead.created_at ? Date.parse(lead.created_at) : Date.now();
    const freshOperationalAlert = Number.isFinite(createdAt) && Date.now() - createdAt < 24 * 3600000;
    if (freshOperationalAlert && env.TELEGRAM_CHAT_ID && String(chatId || '') !== String(env.TELEGRAM_CHAT_ID)) {
      try {
        const dedupeId = lead.id || lead.request_id || '';
        const opsKey = `opsping:${dedupeId}`;
        if (!dedupeId || !env.KV || !(await env.KV.get(opsKey))) {
          const opsOutcome = await sendTelegramText(env, notificationText(env, lead, tenant), env.TELEGRAM_CHAT_ID);
          if (opsOutcome.ok) {
            if (dedupeId && env.KV) await env.KV.put(opsKey, '1', { expirationTtl: 30 * 86400 });
          } else {
            console.log(JSON.stringify({ level: 'warn', code: 'lead_ops_notify_failed', leadId: lead.id || null, error: opsOutcome.error || 'not_delivered' }));
          }
        }
      } catch (error) {
        // Best effort: visible failure, without changing the tenant's delivery ledger.
        console.log(JSON.stringify({ level: 'warn', code: 'lead_ops_notify_failed', leadId: lead.id || null, error: error.name || 'network_error' }));
      }
    }
    if (tenant && !chatId) return { skipped: true, error: 'telegram_not_configured' };
    // Marca blanca: el aviso del cliente sale desde SU bot si lo configuró; y si el
    // grupo tiene Temas registrados, Vai clasifica el lead hacia el que encaje.
    const botToken = tenant ? await tenantTelegramToken(env, tenant) : null;
    const threadId = tenant ? await telegramThreadFor(env, tenant, lead) : null;
    let outcome = await sendTelegramText(env, notificationText(env, lead, tenant), chatId, { allowFallback: false, botToken, threadId });
    if (!outcome.ok && threadId) {
      // Tema borrado o hilo cerrado: el aviso cae al chat General, nunca se pierde.
      outcome = await sendTelegramText(env, notificationText(env, lead, tenant), chatId, { allowFallback: false, botToken });
    }
    return outcome;
  }
  const sub = tenant && tenant.twilio_subaccount_sid;
  const recipientsRaw = (tenant && tenant.team_whatsapp) || env.TEAM_WHATSAPP;
  // Los recursos del padre (número y plantilla de Velai) NO existen dentro de una
  // subcuenta: si el tenant tiene subcuenta, no hay respaldo cruzado posible —
  // Twilio rechazaría siempre (21606/20404) y quemaría los 5 intentos en silencio.
  const templateSid = (tenant && tenant.lead_template_sid) || (sub ? null : env.TWILIO_LEAD_TEMPLATE_SID);
  const fromAddress = (tenant && tenant.twilio_from) || (sub ? null : env.TWILIO_FROM);
  const recipients = clean(recipientsRaw, 1000).split(',').map((x) => x.trim()).filter(Boolean);
  if (!recipients.length || !fromAddress || !env.TWILIO_ACCOUNT_SID || !env.TWILIO_AUTH_TOKEN) {
    return { skipped: true, error: 'not_configured' };
  }
  // Sin plantilla, el aviso al equipo es un mensaje iniciado por el negocio fuera de la
  // ventana de 24 h y WhatsApp lo rechaza siempre con 63016. Mejor 'skipped' explícito.
  if (!templateSid) return { skipped: true, error: 'template_not_configured' };
  // Una plantilla creada por el panel pero aún no aprobada por Meta no puede enviar:
  // el cron la marcará 'approved' y a partir de ahí sale sola.
  if (tenant && tenant.lead_template_status && tenant.lead_template_status !== 'approved' && tenant.lead_template_sid === templateSid) {
    return { skipped: true, error: 'template_not_approved' };
  }
  // CORREGIDO con la doc de Twilio: los recursos DE una subcuenta se operan con las
  // credenciales DE esa subcuenta (las del padre no valen). El token es el mismo que
  // valida la firma del webhook: ya está cifrado en la fila y se descifra aquí.
  const sendAccountSid = (tenant && tenant.twilio_subaccount_sid) || env.TWILIO_ACCOUNT_SID;
  const sendToken = tenant && tenant.twilio_subaccount_sid
    ? await twilioAuthTokenFor(env, tenant)
    : env.TWILIO_AUTH_TOKEN;
  if (!sendToken) return { skipped: true, error: 'not_configured' };
  const auth = `Basic ${btoa(`${sendAccountSid}:${sendToken}`)}`;
  const variables = leadTemplateVariables(lead);
  // allSettled, no all: con Promise.all un timeout de un destinatario tumbaba el envío
  // entero y el reintento duplicaba el mensaje a quien sí lo había recibido.
  const results = await Promise.allSettled(recipients.map((to) => fetch(
    `https://api.twilio.com/2010-04-01/Accounts/${sendAccountSid}/Messages.json`, {
      method: 'POST',
      headers: { Authorization: auth, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        From: fromAddress,
        To: to,
        ContentSid: templateSid,
        ContentVariables: variables,
      }),
      signal: AbortSignal.timeout(8000),
    })));
  const delivered = results.filter((r) => r.status === 'fulfilled' && r.value.ok).length;
  if (!delivered) return { error: 'twilio_rejected' };
  return { ok: true, partial: delivered < recipients.length };
}

export async function processNotifications(env, leadId, force = false) {
  if (!env.DB) return;
  const lead = await env.DB.prepare('SELECT * FROM leads WHERE id = ?').bind(leadId).first();
  if (!lead) return;
  const tenant = lead.tenant_id
    ? await env.DB.prepare('SELECT * FROM tenants WHERE id = ?').bind(lead.tenant_id).first()
    : null;
  // 'skipped' (canal sin configurar) no consume intentos y se revisita cada 6 h:
  // al configurar el canal, el aviso sale solo sin pasar por el botón Reintentar.
  const jobs = (await env.DB.prepare(`SELECT * FROM lead_notifications WHERE lead_id = ? AND ((status IN ('pending','failed') AND attempts < 5) OR status = 'skipped')`).bind(leadId).all()).results;
  for (const job of jobs) {
    if (!force && job.next_attempt_at && job.next_attempt_at > new Date().toISOString()) continue;
    let outcome;
    try { outcome = await deliver(env, job.channel, lead, tenant); }
    catch (error) { outcome = { error: error.name === 'TimeoutError' ? 'timeout' : 'network_error' }; }
    const now = new Date().toISOString();
    const attempts = outcome.skipped ? job.attempts : job.attempts + 1;
    const status = outcome.ok ? 'sent' : outcome.skipped ? 'skipped' : 'failed';
    const next = status === 'failed' && attempts < 5 ? new Date(Date.now() + attempts * attempts * 5 * 60000).toISOString()
      : status === 'skipped' ? new Date(Date.now() + 6 * 3600000).toISOString() : null;
    await env.DB.prepare('UPDATE lead_notifications SET status=?, attempts=?, next_attempt_at=?, last_error=?, sent_at=?, updated_at=? WHERE id=?')
      .bind(status, attempts, next, outcome.error || null, outcome.ok ? now : null, now, job.id).run();
  }
}

function inputToNotifiable(input) {
  return {
    source: input.source, name: input.name, whatsapp: input.whatsapp, whatsapp_normalized: input.phone,
    sector: input.sector, messages_per_day: input.messagesPerDay, channel: input.channel,
    need: input.need, note: input.note, conversation_id: input.conversationId,
  };
}

// Degradación controlada: D1 → aviso directo → cola en KV (TTL 30 días, drenada por el
// cron). Una caída de D1 no puede costar leads; la respuesta indica la garantía obtenida
// via `stored` ('d1' | 'kv' | 'notification') y `degraded`.
async function storeLead(env, ctx, input) {
  try {
    const result = await persistLead(env, input);
    if (result.created) {
      ctx.waitUntil(processNotifications(env, result.id).catch((error) => {
        console.log(JSON.stringify({ level: 'error', code: 'lead_notify_failed', leadId: result.id, error: error.name }));
      }));
    }
    return { ok: true, leadId: result.id, duplicate: !result.created, stored: 'd1' };
  } catch (error) {
    // Distinguir la caída transitoria del error de configuración: un binding DB
    // ausente NO debe pasar por "degradado OK" en silencio.
    const misconfigured = error instanceof HttpError && error.code === 'lead_storage_not_configured';
    console.log(JSON.stringify({ level: 'error', code: misconfigured ? 'lead_d1_misconfigured' : 'lead_d1_fallback', error: error.code || error.name }));
    // El aviso directo del modo degradado sale SIEMPRE por los canales de Velai (env):
    // con D1 caída no se puede resolver la fila del tenant. Por eso, si el lead es de
    // un tenant cliente, NO se registran notifiedChannels — al drenar, sus filas quedan
    // 'pending' y el cron notifica por los canales correctos del cliente. Marcarlas
    // habría dejado al cliente sin su aviso con un 'sent' falso en el panel.
    let alerted = false;
    const notifiedChannels = [];
    for (const channel of ['telegram', 'whatsapp']) {
      try {
        if ((await deliver(env, channel, inputToNotifiable(input))).ok) {
          alerted = true;
          if (input.tenantIsDefault !== false) notifiedChannels.push(channel);
        }
      } catch (_) {}
    }
    const notified = notifiedChannels.length > 0;
    let queued = false;
    if (env.KV) {
      try {
        await env.KV.put(`leadq:${encodeURIComponent(input.tenantId || '')}:${encodeURIComponent(input.requestId)}`, JSON.stringify({ ...input, notified, notifiedChannels }), { expirationTtl: 30 * 86400 });
        queued = true;
      } catch (_) {}
    }
    // Alerta al equipo con antirebote de 1 h: el modo degradado no puede ser invisible.
    if (env.KV) {
      try {
        if (!(await env.KV.get('alert:degraded'))) {
          const backup = queued ? 'cola KV' : alerted ? 'aviso directo al equipo' : 'sin respaldo confirmado';
          const alertOutcome = await sendTelegramText(env, `⚠️ <b>Velai</b>: D1 no disponible. Respaldo de este lead: ${backup}. Revisar el binding DB del worker.`);
          if (alertOutcome.ok) await env.KV.put('alert:degraded', '1', { expirationTtl: 3600 });
          else console.log(JSON.stringify({ level: 'warn', code: 'lead_degraded_alert_failed', error: alertOutcome.error || 'not_delivered' }));
        }
      } catch (error) {
        console.log(JSON.stringify({ level: 'warn', code: 'lead_degraded_alert_failed', error: error.name || 'network_error' }));
      }
    }
    if (!queued && !alerted) throw error;
    console.log(JSON.stringify({ level: 'error', code: 'lead_degraded', stored: queued ? 'kv' : 'notification' }));
    return { ok: true, duplicate: false, stored: queued ? 'kv' : 'notification', degraded: true };
  }
}

export async function handleLead(request, env, cors, ctx) {
  const body = await readJson(request);
  if (!UUID_RE.test(body.requestId || '')) throw new HttpError(400, 'invalid_request_id');
  await verifyTurnstile(env, body.turnstileToken, request, 'lead');
  const phone = normalizePhone(body.whatsapp);
  if (!phone) throw new HttpError(400, 'invalid_phone');
  if (!clean(body.nombre, 100)) throw new HttpError(400, 'invalid_name');
  const score = body.score == null ? null : Number(body.score);
  if (score != null && (!Number.isFinite(score) || score < 0 || score > 100)) throw new HttpError(400, 'invalid_score');
  const tenant = await webTenant(env, body);
  const result = await storeLead(env, ctx, {
    requestId: body.requestId, source: clean(body.fuente, 80) || 'formulario web',
    tenantId: tenant.id, tenantIsDefault: tenant.slug === defaultTenantSlug(env),
    name: clean(body.nombre, 100), whatsapp: clean(body.whatsapp, 40), phone,
    sector: clean(body.sector, 100), messagesPerDay: clean(body.mensajesDia, 50),
    channel: clean(body.canal, 50), currentResponder: clean(body.quienResponde, 80), score,
    note: clean(body.nota, 500), utm: safeUtm(body.utm), pageUrl: clean(body.pageUrl, 500),
  });
  return json(result, 201, cors);
}

// Entrada servidor-a-servidor para formularios de clientes. No usa Turnstile porque
// el navegador nunca conoce este endpoint ni su secreto: la web del cliente valida y
// persiste primero, y su backend firma la entrega. El requestId hace idempotente todo
// el recorrido (lead, reserva y consentimiento) ante reintentos de red.
async function eventIntakeToken(secret, tenantSlug) {
  const bytes = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', bytes.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signed = new Uint8Array(await crypto.subtle.sign('HMAC', key, bytes.encode(`event-intake:${tenantSlug}`)));
  return btoa(String.fromCharCode(...signed)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function handleEventIntake(request, env, ctx) {
  const secret = String(env.EVENT_INTAKE_SECRET || '');
  if (!secret) throw new HttpError(404, 'not_found');
  const body = await readJson(request);
  const tenantSlug = clean(body.tenant, 40);
  const authorization = request.headers.get('Authorization') || '';
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
  const expectedToken = await eventIntakeToken(secret, tenantSlug);
  if (!timingSafeEqual(token, expectedToken)) throw new HttpError(401, 'invalid_integration_token');

  if (!UUID_RE.test(body.requestId || '')) throw new HttpError(400, 'invalid_request_id');
  const tenant = tenantSlug ? await tenantBySlug(env, tenantSlug) : null;
  if (!tenant) throw new HttpError(400, 'invalid_tenant');

  await assertTenantModulo(env, tenant.id, 'eventos');
  const name = clean(body.name, 100);
  const phone = normalizePhone(body.whatsapp);
  const eventLabel = clean(body.event, 160);
  const email = clean(body.email, 200);
  const notes = clean(body.notes, 1000);
  const attendees = Number(body.attendees == null ? 1 : body.attendees);
  if (!name) throw new HttpError(400, 'invalid_name');
  if (!phone || !phone.startsWith('+')) throw new HttpError(400, 'invalid_phone');
  if (!eventLabel) throw new HttpError(400, 'invalid_event');
  if (!Number.isInteger(attendees) || attendees < 1 || attendees > 20) throw new HttpError(400, 'invalid_attendees');
  if (body.contactConsent !== true) throw new HttpError(400, 'contact_consent_required');

  const ownEvent = /(?:organizar|crear|montar|hacer)\s+(?:mi|nuestro|un)\s+(?:propio\s+)?evento|propio evento/i.test(eventLabel);
  const activeEvent = ownEvent ? null : await activeTenantEvent(env, tenant.id);
  const need = ownEvent
    ? `Quiere organizar su propio evento (${attendees} ${attendees === 1 ? 'persona' : 'personas'})`
    : `${eventLabel} · ${attendees} ${attendees === 1 ? 'persona' : 'personas'}`;
  const detailParts = [need, email ? `Email: ${email}` : '', notes].filter(Boolean);
  const result = await storeLead(env, ctx, {
    requestId: body.requestId,
    tenantId: tenant.id,
    tenantIsDefault: tenant.slug === defaultTenantSlug(env),
    source: 'formulario web de eventos',
    name,
    whatsapp: phone,
    phone,
    sector: 'Eventos',
    channel: 'web',
    score: null,
    need,
    note: notes || null,
    context: email ? `Email: ${email}` : null,
    pageUrl: clean(body.pageUrl, 500),
    utm: safeUtm(body.utm),
  });

  const now = new Date().toISOString();
  const consentStatus = body.marketingConsent === true ? 'accepted' : 'declined';
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO event_reservations
      (id,tenant_id,event_id,conversation_id,lead_id,kind,name,contact,details,status,created_at,updated_at,request_id)
      VALUES (?,?,?,?,?,?,?,?,?,'pending',?,?,?)
      ON CONFLICT(tenant_id,request_id) WHERE request_id IS NOT NULL DO UPDATE SET
        lead_id=excluded.lead_id,event_id=excluded.event_id,name=excluded.name,contact=excluded.contact,
        details=excluded.details,updated_at=excluded.updated_at`)
      .bind(crypto.randomUUID(), tenant.id, activeEvent && activeEvent.id || null, null, result.leadId,
        ownEvent ? 'own_event' : 'event_reservation', name, phone, clean(detailParts.join(' · '), 1000), now, now, body.requestId),
    env.DB.prepare(`INSERT INTO contact_consents
      (tenant_id,contact,purpose,status,channel,conversation_id,evidence,text_version,created_at,request_id)
      VALUES (?,?,'future_events',?,'web',NULL,?,'future-events-web-v1',?,?)
      ON CONFLICT(tenant_id,request_id) WHERE request_id IS NOT NULL DO NOTHING`)
      .bind(tenant.id, phone, consentStatus,
        body.marketingConsent === true ? 'Casilla opcional de futuros eventos marcada en el formulario web' : 'Casilla opcional de futuros eventos no marcada en el formulario web',
        now, body.requestId),
  ]);

  return json({ ok: true, leadId: result.leadId, reservation: ownEvent ? 'own_event' : 'event_reservation', duplicate: result.duplicate }, 201, NO_STORE);
}

async function validTwilioSignature(authToken, url, params, signature) {
  if (!authToken || !signature) return false;
  const data = url + Object.keys(params).sort().map((key) => key + params[key]).join('');
  const bytes = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', bytes.encode(authToken), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const signed = await crypto.subtle.sign('HMAC', key, bytes.encode(data));
  const expected = btoa(String.fromCharCode(...new Uint8Array(signed)));
  if (expected.length !== signature.length) return false;
  let difference = 0;
  for (let i = 0; i < expected.length; i++) difference |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
  return difference === 0;
}

async function summarizeLead(config, env, tenant, messages) {
  const conversation = messages.map((m) => `${m.role === 'user' ? 'Cliente' : 'Vai'}: ${m.content}`).join('\n');
  try {
    const raw = await callAnthropic(env, { model: 'claude-haiku-4-5-20251001', max_tokens: 200, system: config.SUMMARY_PROMPT, messages: [{ role: 'user', content: conversation }] }, { tenant });
    return JSON.parse(raw.match(/\{[\s\S]*\}/)?.[0] || '{}');
  } catch (_) { return {}; }
}

// Un lead sin NOMBRE no le sirve a quien tiene que llamar, y archivarlo en el primer turno
// útil es lo que llenó el panel de «Lead sin nombre» (2026-08-24). Pero DIFERIR la captura
// perdería el lead si la conversación acaba antes de dar el nombre — y un teléfono con una
// conversación real siempre es un lead. Así que: se guarda ya (el equipo se entera al
// momento) y se ENRIQUECE en los turnos siguientes, hasta que llegue el nombre o se agote
// la paciencia. La marca de KV cierra la captura solo cuando ya no hay nada que ganar.
const LEAD_PATIENCE = 8;
function leadFromSummary(summary) {
  return {
    name: clean(summary.nombre, 100), sector: clean(summary.negocio, 100),
    need: clean(summary.necesidad, 200), context: clean(summary.contexto, 300),
  };
}
// Cerrar la captura: con nombre no hay más que buscar; sin él, se reintenta en cada mensaje
// hasta LEAD_PATIENCE turnos — y ahí se deja de gastar resúmenes y se registra el hueco.
function leadCaptureDone(env, tenant, fields, userTurns) {
  if (fields.name) return true;
  if (userTurns < LEAD_PATIENCE) return false;
  console.log(JSON.stringify({ level: 'warn', code: 'lead_sin_nombre', tenant: tenant.slug, turns: userTurns }));
  return true;
}

// ── Eventos y consentimiento (0041) ─────────────────────────────────────────
// Los datos del evento se conservan al revocar el módulo; la captura deja de ofrecerse.
async function activeTenantEvent(env, tenantId, requireModule = true) {
  if (!env.DB) return null;
  try {
    if (requireModule && !await tieneModulo(env, tenantId, 'eventos')) return null;
    return await env.DB.prepare("SELECT id,name FROM tenant_events WHERE tenant_id=? AND status='active' ORDER BY starts_at ASC LIMIT 1")
      .bind(tenantId).first();
  } catch (_) { return null; } // deploy compatible antes de aplicar la migración
}

async function captureEventInterest(env, tenant, convId, leadId, contact, fields, messages) {
  if (!convId || !leadId) return { active: false, saved: false };
  const event = await activeTenantEvent(env, tenant.id);
  if (!event) return { active: false, saved: false };
  // Una conversación comercial no es todavía una reserva. Antes se insertaba aquí
  // desde el segundo turno y el panel acababa lleno de «Por completar», incluso con
  // simples saludos. Solo materializamos la reserva cuando el cliente confirma el
  // resumen final y ya constan nombre completo y cantidad de asistentes.
  const closing = eventClosingState(messages, fields);
  if (!closing.confirmed || !closing.fullName || !closing.attendees) {
    return { active: true, saved: false };
  }
  const transcript = (messages || []).filter((m) => m.role === 'user').map((m) => m.content).join(' ');
  const combined = `${fields.need || ''} ${fields.context || ''} ${transcript}`;
  const own = /(?:mi|nuestro|hacer|organizar|montar|preparar)\s+(?:propio\s+)?evento|cumplea[nñ]os|despedida|boda|comuni[oó]n|celebraci[oó]n|fiesta privada/i.test(combined);
  const kind = own ? 'own_event' : 'event_reservation';
  const details = clean([closing.summary, fields.need, fields.context].filter(Boolean).join(' · ') || transcript, 1000);
  const pricing = eventReservationPricing(closing.summary);
  const now = new Date().toISOString();
  try {
    await env.DB.prepare(`INSERT INTO event_reservations
      (id,tenant_id,event_id,conversation_id,lead_id,kind,name,contact,details,status,created_at,updated_at,
       individual_tickets,couple_tickets,quoted_total_cents,currency,promotion_applied,payment_status)
      VALUES (?,?,?,?,?,?,?,?,?,'pending',?,?,?,?,?,?,'pending')
      ON CONFLICT(tenant_id,conversation_id,kind) WHERE conversation_id IS NOT NULL DO UPDATE SET
        lead_id=excluded.lead_id,name=COALESCE(excluded.name,event_reservations.name),contact=COALESCE(excluded.contact,event_reservations.contact),
        details=COALESCE(NULLIF(excluded.details,''),event_reservations.details),updated_at=excluded.updated_at,
        individual_tickets=COALESCE(excluded.individual_tickets,event_reservations.individual_tickets),
        couple_tickets=COALESCE(excluded.couple_tickets,event_reservations.couple_tickets),
        quoted_total_cents=COALESCE(excluded.quoted_total_cents,event_reservations.quoted_total_cents),
        currency=COALESCE(excluded.currency,event_reservations.currency),promotion_applied=excluded.promotion_applied`)
      .bind(crypto.randomUUID(), tenant.id, own ? null : event.id, convId, leadId, kind,
        fields.name || null, clean(contact, 80) || null, details || null, now, now,
        pricing.individualTickets, pricing.coupleTickets, pricing.totalCents,
        pricing.totalCents == null ? null : 'EUR', pricing.promotionApplied).run();
    return { active: true, saved: true, kind };
  } catch (error) {
    console.log(JSON.stringify({ level: 'warn', code: 'event_interest_not_saved', tenant: tenant.slug, error: clean(String(error.message || error), 60) }));
    return { active: true, saved: false };
  }
}

function normalizedIntent(value) {
  return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase().replace(/[.!¡¿?]/g, '').replace(/\s+/g, ' ');
}

function eventClosingState(messages, fields = {}) {
  const trail = Array.isArray(messages) ? messages : [];
  let userIndex = -1;
  for (let i = trail.length - 1; i >= 0; i--) {
    if (trail[i]?.role === 'user') { userIndex = i; break; }
  }
  let summary = '';
  for (let i = userIndex - 1; i >= 0; i--) {
    if (trail[i]?.role === 'assistant') { summary = String(trail[i].content || ''); break; }
  }
  const answer = normalizedIntent(userIndex >= 0 ? trail[userIndex].content : '');
  const affirmative = /^(?:si|confirmo|correcto|todo correcto|de acuerdo|vale|ok|okay|dale|perfecto|asi es)(?:[\s,;:]|$)/.test(answer);
  const askedToClose = /(?:est[aá]\s+todo\s+correcto|confirmas?(?:\s+la)?\s+(?:solicitud|reserva|resumen)|lo\s+dejo\s+solicitad|dejo\s+(?:la\s+)?(?:solicitud|reserva)\s+(?:preparada|registrada)|para\s+que\s+el\s+equipo\s+(?:la\s+)?(?:prepare|confirme))/i.test(summary);
  const fullName = clean(fields.name, 100).split(/\s+/).filter(Boolean).length >= 2;
  const userText = trail.filter((m) => m?.role === 'user').map((m) => String(m.content || '')).join(' ');
  const attendees = /(?:\b\d{1,3}\b|\b(?:una?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)\b)\s*(?:personas?|entradas?|asistentes?|invitados?)/i.test(userText);
  return { confirmed: affirmative && askedToClose, fullName, attendees, summary };
}

function eventReservationPricing(summary) {
  const text = String(summary || '');
  const integer = (pattern) => {
    const match = text.match(pattern);
    return match ? Number(match[1]) : null;
  };
  const money = (pattern) => {
    const match = text.match(pattern);
    if (!match) return null;
    const value = Number(match[1].replace(',', '.'));
    return Number.isFinite(value) ? Math.round(value * 100) : null;
  };
  return {
    individualTickets: integer(/(\d+)\s*(?:entradas?\s*)?(?:individual(?:es)?|personas?)/i),
    coupleTickets: integer(/(\d+)\s*(?:entradas?\s*)?(?:de\s+)?pareja/i),
    totalCents: money(/total(?:\s+anunciado)?\s*:?\s*(\d+(?:[.,]\d{1,2})?)\s*€/i),
    promotionApplied: /(?:10\s*%|descuento|reserva\s+anticipada|pago\s+anticipado)/i.test(text) ? 1 : 0,
  };
}

async function eventPaymentProofReply(env, tenant, conv, hasMedia) {
  if (!hasMedia || !env.DB || !conv?.id) return null;
  const recentlyAskedForProof = (conv.messages || []).slice(-10).some((turn) =>
    turn?.role === 'assistant' && /(?:bizum|comprobante|justificante)[\s\S]{0,220}(?:whatsapp|env[ií]a|pago)|(?:env[ií]a|manda)[\s\S]{0,120}(?:comprobante|justificante)/i.test(String(turn.content || '')),
  );
  if (!recentlyAskedForProof) return null;
  try {
    const reservation = await env.DB.prepare(`SELECT id FROM event_reservations
      WHERE tenant_id=? AND conversation_id=? AND kind='event_reservation' AND status='pending'
      ORDER BY updated_at DESC LIMIT 1`).bind(tenant.id, conv.id).first();
    if (!reservation) return null;
    await env.DB.prepare("UPDATE event_reservations SET payment_status='proof_received',updated_at=? WHERE id=? AND tenant_id=?")
      .bind(new Date().toISOString(), reservation.id, tenant.id).run();
    return '¡Recibido! He dejado tu comprobante pendiente de validación por el equipo. Tu plaza se confirma cuando verifiquen el pago. Si no te llega la confirmación antes del evento, muestra en la entrada este comprobante y esta conversación de WhatsApp para que puedan revisarlo.';
  } catch (_) {
    return null;
  }
}

async function recordEventConsent(env, tenant, conv, channel, contact, status, evidence) {
  try {
    await env.DB.prepare(`INSERT INTO contact_consents
      (tenant_id,contact,purpose,status,channel,conversation_id,evidence,text_version,created_at)
      VALUES (?,?,'future_events',?,?,?,?,?,?)`)
      .bind(tenant.id, clean(contact, 80), status, channel, conv.id, clean(evidence, 500), 'future-events-v1', new Date().toISOString()).run();
    return true;
  } catch (error) {
    console.log(JSON.stringify({ level: 'warn', code: 'event_consent_not_saved', tenant: tenant.slug, error: clean(String(error.message || error), 60) }));
    return false;
  }
}

// BAJA es siempre determinista. El sí/no solo se interpreta como consentimiento si el
// turno anterior preguntó expresamente por futuros eventos: un «sí» a una reserva jamás
// puede convertirse por accidente en permiso comercial.
async function eventConsentReply(env, tenant, conv, channel, contact, message) {
  // Los consentimientos pendientes y las bajas se siguen atendiendo tras la revocación.
  if (!await activeTenantEvent(env, tenant.id, false)) return null;
  const intent = normalizedIntent(message);
  const withdraw = ['baja', 'cancelar promociones', 'no mas mensajes', 'no quiero mas mensajes'].includes(intent);
  if (withdraw) {
    const saved = await recordEventConsent(env, tenant, conv, channel, contact, 'withdrawn', message);
    return saved
      ? 'Listo 💛 He registrado que no quieres recibir avisos de futuros eventos. Si algún día quieres volver, solo escríbeme.'
      : 'No he podido registrar la baja ahora mismo. No te enviaré información promocional desde esta conversación y avisaré al equipo para que lo revise.';
  }
  const previous = [...(conv.messages || [])].reverse().find((m) => m.role === 'assistant')?.content || '';
  if (!/(?:futuros eventos|avisarte[^.]{0,60}whatsapp|guardar[^.]{0,40}n[uú]mero)/i.test(previous)) return null;
  const accepted = /^(?:si|claro|vale|ok|de acuerdo|acepto|por supuesto)$/.test(intent);
  const declined = /^(?:no|ahora no|no gracias|prefiero que no)$/.test(intent);
  if (!accepted && !declined) return null;
  const saved = await recordEventConsent(env, tenant, conv, channel, contact, accepted ? 'accepted' : 'declined', message);
  if (!saved) return 'Ahora mismo no he podido guardar esa preferencia. Te la volveré a preguntar más adelante para no asumir nada.';
  return accepted
    ? '¡Perfecto! 🎉 Guardaré tu número para avisarte de próximos eventos. Puedes darte de baja cuando quieras escribiendo BAJA.'
    : 'Perfecto, no guardaré tu número para avisos de futuros eventos. Tu solicitud sigue su curso con el equipo 😊';
}

// Las marcas nuevas guardan el leadId, pero durante 30 días pueden sobrevivir marcas
// antiguas con valor "1". En ese caso se resuelve por request_id, siempre dentro del
// tenant. Así una sesión nueva de 72 h queda enlazada al mismo lead sin volver a avisar.
async function linkMarkedCapture(env, tenant, requestId, markerValue, convId, currentLeadId = null) {
  // convLoad ya leyó este dato con el resto de la sesión. Si existe, no hace falta
  // buscar el lead antiguo ni escribir de nuevo la misma FK.
  if (!convId || currentLeadId) return;
  let leadId = UUID_RE.test(String(markerValue || '')) ? String(markerValue) : '';
  if (!leadId && env.DB) {
    try {
      const existing = await env.DB.prepare('SELECT id FROM leads WHERE tenant_id=? AND tenant_request_id=? LIMIT 1')
        .bind(tenant.id, requestId).first();
      leadId = existing && existing.id ? String(existing.id) : '';
    } catch (error) {
      console.log(JSON.stringify({ level: 'warn', code: 'marked_lead_lookup_failed', tenant: tenant.slug, error: clean(String(error.message || error), 60) }));
    }
  }
  if (leadId) await convLinkLead(env, convId, leadId);
}

async function captureChatLead(config, env, ctx, tenant, body, phone, messages, convId) {
  // Mismas guardas que el canal WhatsApp: una captura por conversación (marca en KV),
  // mínimo 2 turnos del usuario. Claves namespaceadas por tenant: dos clientes con el
  // mismo usuario final no se pisan el UNIQUE(request_id).
  const mark = `lead:web:${tenant.id}:${body.conversationId}`;
  if (env.KV && await env.KV.get(mark)) return;
  const userTurns = messages.filter((m) => m.role === 'user').length;
  if (userTurns < 2) return;
  const summary = await summarizeLead(config, env, tenant, messages);
  const fields = leadFromSummary(summary);
  // Este canal NO tenía guarda: guardaba el resumen tal cual, vacíos incluidos. Sin motivo
  // ni negocio no hay nada que contarle a nadie — se espera al siguiente mensaje.
  if (!fields.need && !fields.sector) return;
  const result = await storeLead(env, ctx, {
    requestId: `chat:${tenant.id}:${body.conversationId}:${phone}`, conversationId: body.conversationId,
    tenantId: tenant.id, tenantIsDefault: tenant.slug === defaultTenantSlug(env),
    source: 'chat web', whatsapp: phone, phone, ...fields,
    pageUrl: clean(body.pageUrl, 500), utm: safeUtm(body.utm), score: null,
  });
  if (result.ok) await convLinkLead(env, convId, result.leadId);
  const eventCapture = result.ok
    ? await captureEventInterest(env, tenant, convId, result.leadId, phone, fields, messages)
    : { active: false, saved: false };
  if (result.ok && env.KV && leadCaptureDone(env, tenant, fields, userTurns)
    && (!eventCapture.active || eventCapture.saved || userTurns >= LEAD_PATIENCE)) {
    await env.KV.put(mark, '1', { expirationTtl: 30 * 86400 });
  }
}

// Los canales de Twilio también capturan leads: WhatsApp conserva el teléfono y
// Messenger conserva únicamente su PSID en el request_id (nunca en campos de teléfono).
// Se captura una sola vez por remitente mediante marca en KV + request_id idempotente.
// Se dispara con intención comercial mínima: ≥2 turnos del cliente y un resumen
// de Haiku que detecte negocio o necesidad.
async function captureWhatsAppLead(config, env, ctx, tenant, from, contactId, messages, convId, options = {}) {
  const source = /^(messenger|instagram):/.exec(from)?.[1] || 'whatsapp';
  const prefix = source === 'whatsapp' ? 'wa' : source;
  const mark = `lead:${prefix}:${tenant.id}:${from}`;
  const requestId = `${prefix}:${tenant.id}:${contactId}`;
  const marked = env.KV ? await env.KV.get(mark) : null;
  if (marked) {
    await linkMarkedCapture(env, tenant, requestId, marked, convId, options.currentLeadId);
    return;
  }
  const userTurns = messages.filter((m) => m.role === 'user').length;
  // Con force (pidió una persona y no había nadie) basta UN turno: el lead es lo único que
  // le queda al negocio de esa petición, y perderlo por la guarda de dos turnos sería peor.
  if (userTurns < (options.force ? 1 : 2)) return;
  const summary = await summarizeLead(config, env, tenant, messages);
  const fields = leadFromSummary(summary);
  if (!options.force && !fields.need && !fields.sector) return;
  if (options.force && !fields.need) fields.need = 'Pidió hablar con una persona del equipo';
  const result = await storeLead(env, ctx, {
    requestId, conversationId: convId, source,
    tenantId: tenant.id, tenantIsDefault: tenant.slug === defaultTenantSlug(env),
    // Un PSID de Messenger no es un teléfono: no se mete en las columnas WhatsApp.
    // El hilo queda enlazado por convLinkLead y el request_id conserva la idempotencia.
    whatsapp: source === 'whatsapp' ? contactId : null,
    phone: source === 'whatsapp' ? contactId : null,
    ...fields, score: null,
  });
  if (result.ok) await convLinkLead(env, convId, result.leadId);
  const eventCapture = result.ok
    ? await captureEventInterest(env, tenant, convId, result.leadId, source === 'whatsapp' ? contactId : from, fields, messages)
    : { active: false, saved: false };
  if (result.ok && env.KV && leadCaptureDone(env, tenant, fields, userTurns)
    && (!eventCapture.active || eventCapture.saved || userTurns >= LEAD_PATIENCE)) {
    await env.KV.put(mark, result.leadId || '1', { expirationTtl: 30 * 86400 });
  }
}

// ── Calendario por tenant (SPEC-CALENDARIO fase 1, solo Google) ──────────────
// La conexión vive en tenant_calendars (migración 0012) con el refresh_token
// cifrado (AAD `calendar:<tenant_id>`); la config se cachea en KV como los tenants.
async function tenantCalendar(env, tenant) {
  if (!env.DB || !tenant || !env.GOOGLE_OAUTH_CLIENT_ID) return null;
  // El derecho se lee de D1 incluso con caché: un llenado en vuelo o un borrado
  // fallido puede dejar en KV una conexión cuyo módulo ya se revocó. Si la lectura
  // falla, el chat sigue respondiendo sin ofrecer las tools de calendario.
  try { if (!await tieneModulo(env, tenant.id, 'calendario')) return null; } catch (_) { return null; }
  const key = `calcfg:${tenant.id}`;
  if (env.KV) {
    try { const cached = await env.KV.get(key, 'json'); if (cached) return cached.tenant_id ? cached : null; } catch (_) {}
  }
  let row = null;
  // try/catch deliberado: si la tabla aún no existe (deploy antes de migrar en dev),
  // el tenant simplemente no tiene calendario — el chat nunca se cae por esto.
  try {
    row = await env.DB.prepare("SELECT tenant_id,provider,refresh_token_enc,calendar_id,timezone,slot_minutes,business_hours,status,booking_enabled,min_notice_min,max_days_ahead,booking_note,booking_revision FROM tenant_calendars WHERE tenant_id = ? AND status = 'connected'").bind(tenant.id).first();
  } catch (_) { return null; }
  if (row) row.services = (await env.DB.prepare('SELECT slug,name,minutes FROM tenant_services WHERE tenant_id=? AND active=1 ORDER BY position,name').bind(tenant.id).all()).results || [];
  if (env.KV) { try { await env.KV.put(key, JSON.stringify(row || {}), { expirationTtl: TENANT_TTL }); } catch (_) {} }
  return row || null;
}

// invalid_grant = el negocio revocó el acceso (o caducó el token en modo Testing de
// Google): la conexión pasa a error, alerta con antirebote, y las tools dejan de
// ofrecerse en ≤5 min (caché de calcfg) — el bot vuelve a contestar sin calendario.
export async function calendarAccessToken(env, cal) {
  const kvKey = `caltoken:${cal.tenant_id}`;
  if (env.KV) { try { const cached = await env.KV.get(kvKey); if (cached) return cached; } catch (_) {} }
  let secret;
  try { secret = await decryptSecret(env, `calendar:${cal.tenant_id}`, cal.refresh_token_enc); } catch (_) { secret = null; }
  if (!secret) {
    console.log(JSON.stringify({ level: 'error', code: 'calendar_token_undecryptable', tenant: cal.tenant_id }));
    throw new HttpError(503, 'calendar_not_configured');
  }
  let data;
  try {
    data = await refreshGoogleToken(env, secret.value);
  } catch (error) {
    if (error.message === 'invalid_grant') {
      try {
        await env.DB.prepare("UPDATE tenant_calendars SET status='error', last_error='invalid_grant', updated_at=? WHERE tenant_id=?").bind(new Date().toISOString(), cal.tenant_id).run();
        await env.KV?.delete(`calcfg:${cal.tenant_id}`);
        const alertKey = `alert:calendar:${cal.tenant_id}`;
        if (env.KV && !(await env.KV.get(alertKey))) {
          await env.KV.put(alertKey, '1', { expirationTtl: 3600 });
          await sendTelegramText(env, `⚠️ <b>Velai</b>: la conexión de Google Calendar del tenant <code>${escapeHtml(cal.tenant_id)}</code> fue revocada o caducó. Reconectar desde el panel; mientras tanto el bot atiende sin citas.`);
        }
      } catch (_) {}
    }
    console.log(JSON.stringify({ level: 'error', code: 'calendar_refresh_failed', tenant: cal.tenant_id, error: clean(error.message, 40) }));
    throw new HttpError(503, 'calendar_unavailable');
  }
  if (env.KV) { try { await env.KV.put(kvKey, data.access_token, { expirationTtl: Math.max(60, (Number(data.expires_in) || 3600) - 60) }); } catch (_) {} }
  return data.access_token;
}

// system con calendario = [bloque ESTABLE cacheado (negocio + guardrails de citas),
// bloque VOLÁTIL sin cache_control (fecha/hora actual)]. La fecha JAMÁS puede entrar
// en el bloque cacheado: rompería el contrato byte-a-byte de CONTEXTOS-AMPLIOS.
function calendarSystem(config, tenant, cal, handoff = null) {
  const tz = cal.timezone || 'Europe/Madrid';
  const now = new Intl.DateTimeFormat('es-ES', { timeZone: tz, dateStyle: 'full', timeStyle: 'short' }).format(new Date());
  return [
    { type: 'text', text: `${systemFor(config, tenant)}\n${CALENDAR_GUARDRAILS}`, cache_control: { type: 'ephemeral' } },
    // Volátil: la fecha y, cuando el canal lo sabe, si hay asesores disponibles ahora.
    { type: 'text', text: `Ahora mismo es ${now} (zona horaria del negocio: ${tz}). Las citas duran ${Number(cal.slot_minutes) || 30} minutos.`
      + `\nServicios disponibles: ${JSON.stringify(cal.services || [])}. Antelación mínima: ${cal.min_notice_min ?? 15} minutos; máximo ${cal.max_days_ahead ?? 60} días.`
      + (handoff === null ? '' : `\n${handoff ? HANDOFF_ON : HANDOFF_OFF}`) },
  ];
}

function calendarHoursFor(cal, weekday) {
  let table = null;
  try { table = cal.business_hours ? JSON.parse(cal.business_hours) : null; } catch (_) {}
  const source = table && typeof table === 'object' ? table : DEFAULT_BUSINESS_HOURS;
  const windows = source[weekday];
  return Array.isArray(windows) ? windows.filter((w) => Array.isArray(w) && /^\d{2}:\d{2}$/.test(w[0]) && /^\d{2}:\d{2}$/.test(w[1])) : [];
}

// null si la fecha es operable; si no, el JSON de error que se devuelve al modelo.
function validCalendarDate(cal, fecha) {
  if (!validDate(fecha)) return JSON.stringify({ error: 'fecha_invalida', nota: 'usa YYYY-MM-DD' });
  const tz = cal.timezone || 'Europe/Madrid';
  const today = localDateStr(tz, Date.now());
  const max = localDateStr(tz, Date.now() + (cal.max_days_ahead ?? 60) * 86400000);
  if (fecha < today) return JSON.stringify({ error: 'fecha_pasada', hoy: today });
  if (fecha > max) return JSON.stringify({ error: 'fecha_lejana', nota: `máximo ${cal.max_days_ahead ?? 60} días vista` });
  return null;
}

// Huecos libres del día: horario del negocio menos la ocupación REAL de su Google
// Calendar (releída del proveedor — es la barrera principal contra dobles reservas).
async function availableSlots(env, cal, fecha, service = null) {
  const selected = service || await serviceFor(env, cal);
  const days = await monthAvailability(env, cal, { from: fecha, to: fecha, service: selected, fresh: true });
  return days[fecha] || [];
}

// El executor es un CLOSURE sobre el tenant ya resuelto por el canal: las tools no
// aceptan identificadores — ni el modelo ni una inyección del usuario final pueden
// apuntar al calendario de otro cliente. Todo input del modelo se trata como
// entrada hostil (clean/regex/normalizePhone) y NUNCA lanza hacia el bucle salvo
// fallo real del proveedor (que el bucle convierte en is_error).
function calendarExecutor(env, tenant, cal, meta) {
  return async (name, rawInput) => {
    const input = rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) ? rawInput : {};
    if (name === 'enviar_enlace_reserva') {
      const current = await env.DB.prepare("SELECT booking_enabled FROM tenant_calendars WHERE tenant_id=? AND status='connected'").bind(cal.tenant_id).first();
      if (!current?.booking_enabled || !bookingOrigin(env)) return JSON.stringify({ error: 'tool_desconocida' });
      const slug = clean(input.servicio, 60);
      if (slug) await serviceFor(env, cal, slug);
      const url = `${bookingOrigin(env)}/${encodeURIComponent(tenant.slug)}/reservas${slug ? '?s=' + encodeURIComponent(slug) : ''}`;
      meta.bookingCard = { type: 'booking', url, label: 'Ver calendario' };
      return JSON.stringify({ ok: true, url });
    }
    if (name === 'consultar_disponibilidad') {
      const fecha = clean(input.fecha, 10);
      const invalid = validCalendarDate(cal, fecha);
      if (invalid) return invalid;
      const service = await serviceFor(env, cal, clean(input.servicio, 60));
      const huecos = await availableSlots(env, cal, fecha, service);
      return JSON.stringify(huecos.length ? { fecha, huecos } : { fecha, huecos, nota: 'sin huecos ese día, prueba otro' });
    }
    if (name === 'agendar_cita') {
      const fechaHora = clean(input.fecha_hora, 16);
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(fechaHora)) return JSON.stringify({ error: 'fecha_invalida', nota: 'usa YYYY-MM-DDTHH:MM' });
      const [fecha, hhmm] = fechaHora.split('T');
      const invalid = validCalendarDate(cal, fecha);
      if (invalid) return invalid;
      const nombre = clean(input.nombre, 100);
      // En WhatsApp el From del canal vale como teléfono: no se le pide dos veces.
      const telefono = normalizePhone(clean(input.telefono, 40)) || meta.defaultPhone || '';
      if (!nombre || !telefono) return JSON.stringify({ error: 'datos_incompletos', nota: 'hacen falta nombre y teléfono' });
      const motivo = clean(input.motivo, 200);
      const service = await serviceFor(env, cal, clean(input.servicio, 60));
      try {
        const appt = await bookAppointment(env, cal, service, { fecha_hora: fechaHora, nombre, telefono: meta.defaultPhone || telefono, motivo }, meta);
        // El enlace privado de gestión NO pasa por el modelo (no puede mutilarlo ni
        // inventarlo): el canal lo añade a la respuesta final con withManageLink.
        meta.booked = { id: appt.id, url: appt.manage_token && bookingOrigin(env) && tenant.slug ? `${bookingOrigin(env)}/${tenant.slug}/cita/${appt.manage_token}` : null };
        return JSON.stringify({ ok: true, fecha, hora: hhmm, nombre: appt.customer_name, duracion_min: service.minutes, nota: 'el enlace para gestionar la cita se añade solo al final de tu respuesta: no escribas ningún enlace' });
      } catch (error) {
        if (!(error instanceof HttpError) || error.status >= 500) throw error;
        return JSON.stringify({ error: error.code, alternativas: error.code === 'hueco_ocupado' ? (await availableSlots(env, cal, fecha, service)).slice(0, 6) : [] });
      }
    }
    // SPEC-CONFIRMACIONES F2: cancelar/confirmar por texto libre. MISMO contrato de
    // seguridad que agendar_cita: el input del modelo es hostil. La cita se localiza
    // SOLO por teléfono del remitente + tenant del closure — jamás por un id del
    // modelo — y solo entre citas FUTURAS confirmadas. En WhatsApp el teléfono es el
    // From del canal y lo que diga el modelo SE IGNORA; en web no hay remitente y se
    // acepta el que el cliente dio en conversación (mismo nivel de confianza que
    // agendar_cita, que también lo recibe del modelo).
    if (name === 'cancelar_cita' || name === 'confirmar_cita') {
      // A self-reported phone is not proof of identity. The web visitor must use
      // the unguessable management link they received when booking.
      if (!meta.defaultPhone) return JSON.stringify({ error: 'manage_link_required', nota: 'Usa el enlace Gestionar mi cita de tu confirmación, o escribe desde el WhatsApp de la reserva.' });
      const telefono = meta.defaultPhone || normalizePhone(clean(input.telefono, 40));
      if (!telefono) return JSON.stringify({ error: 'telefono_requerido', nota: 'pide al cliente el teléfono con el que agendó' });
      const rows = (await env.DB.prepare(`SELECT id, tenant_id, starts_at, timezone, reason, customer_name, customer_phone, provider_event_id, status
        FROM appointments WHERE tenant_id=? AND status='confirmed' AND starts_at > ? ORDER BY starts_at ASC LIMIT 20`)
        .bind(cal.tenant_id, new Date().toISOString()).all()).results || [];
      const mias = rows.filter((a) => samePhone(a.customer_phone, telefono));
      if (!mias.length) return JSON.stringify({ error: 'sin_citas_futuras', nota: 'no hay ninguna cita futura con ese teléfono' });
      const etiqueta = (a) => {
        const tz = a.timezone || cal.timezone || 'Europe/Madrid';
        const ms = Date.parse(a.starts_at);
        return { fecha: localDateStr(tz, ms), hora: utcToLocalHHMM(tz, ms), ...(a.reason ? { motivo: a.reason } : {}) };
      };
      let cita = mias[0];
      if (mias.length > 1) {
        // Ambigüedad: la tool devuelve la lista y Vai pregunta cuál (guardrail).
        const fechaHora = clean(input.fecha_hora, 16);
        const elegida = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(fechaHora)
          ? mias.find((a) => Date.parse(a.starts_at) === localToUtcMs(a.timezone || cal.timezone || 'Europe/Madrid', ...fechaHora.split('T')))
          : null;
        if (!elegida) return JSON.stringify({ error: 'varias_citas', citas: mias.slice(0, 5).map(etiqueta), nota: 'pregunta cuál y repite con fecha_hora' });
        cita = elegida;
      }
      // El ancla del UPDATE es el tenant del CLOSURE (cal.tenant_id, el mismo que
      // filtró el SELECT); tenant.id puede faltar en algún llamador antiguo.
      const owner = tenant && tenant.id ? tenant : { ...tenant, id: cal.tenant_id };
      if (name === 'confirmar_cita') {
        const confirmada = await markAppointmentConfirmed(env, owner, cita);
        if (confirmada) await settleAppointmentSideEffects(env, owner, cita, 'confirmada');
        return JSON.stringify({ ok: true, confirmada: etiqueta(cita) });
      }
      const changed = await markAppointmentCancelled(env, owner, cita);
      if (changed) await settleAppointmentSideEffects(env, owner, cita, 'cancelada');
      return JSON.stringify({ ok: true, cancelada: etiqueta(cita), nota: 'ofrece reagendar: consulta huecos y agenda si el cliente quiere' });
    }
    return JSON.stringify({ error: 'tool_desconocida' });
  };
}

// Cita agendada por Vai DENTRO de una conversación (SPEC-NOTIFICACION-CITA): Vai ya
// confirma fecha y hora en el hilo, así que no se manda además la plantilla (sería un
// duplicado); lo único que faltaba es el enlace privado para consultar, cancelar o
// cambiar la cita. Se añade de forma determinista al final de la respuesta, una vez.
export function withManageLink(reply, meta) {
  const url = meta && meta.booked && meta.booked.url;
  const text = String(reply || '');
  if (!url || text.includes(url)) return text;
  return `${text.trim()}\n\nPuedes consultar, cancelar o cambiar tu cita aquí: ${url}`.trim();
}

// ── Confirmaciones (SPEC-CONFIRMACIONES F1): recordatorio de cita por WhatsApp ─
// Recordatorio 24 h antes de cada cita, por la subcuenta del tenant y SIN modelo
// (nada de esto pasa por aiBudgetGuard). Mismo molde que lead_notifications:
// sembrar ledger → entregar con reintentos y backoff, en el reloj de 5 min.
// Slot GENÉRICO del ledger (0031): UN recordatorio previo por cita, tenga la
// antelación que tenga. Si el kind llevara las horas en el nombre, cambiar la
// antelación de un tenant re-sembraría sus citas ya recordadas (el NOT EXISTS de la
// siembra busca por kind) y saldría un segundo recordatorio.
export const REMINDER_KIND = 'previo';
const REMINDER_MAX_ATTEMPTS = 5;
const REMINDER_BATCH = 10; // presupuesto D1 del cron acotado (plan gratuito: 50 consultas/tick)
// La mayor antelación curada del catálogo (1/2/6/8/12/24/48): fija la ventana del SQL
// de siembra — un valor por encima nunca vencería dentro de ella.
const REMINDER_MAX_HOURS = 48;

// Antelación del tenant: curada 1/2/6/8/12/24/48 con default 24 (evolución del 2026-09-01;
// se elige en el diálogo de alta de la plantilla y se edita después sin nueva
// aprobación — es config del addon, no de la plantilla). reminder_hours sigue siendo
// CSV por si un día hay varios recordatorios: se lee el primer valor, acotado a
// [1, REMINDER_MAX_HOURS] para no prometer antelaciones fuera de la ventana del cron.
export function reminderHoursFor(tenant) {
  const first = Number(String((tenant && tenant.reminder_hours) || '24').split(',')[0]);
  return Number.isFinite(first) && first >= 1 && first <= REMINDER_MAX_HOURS ? first : 24;
}

// Un mismo teléfono puede vivir con o sin prefijo de país según el canal que lo
// capturó ('+34612…' del From de WhatsApp, '612…' tecleado en el chat web): se
// comparan los dígitos y se acepta el sufijo solo cuando la parte corta es un número
// nacional completo (≥9 dígitos) — nunca menos, para no casar por 6 dígitos sueltos.
export function samePhone(a, b) {
  const da = String(a || '').replace(/\D/g, '');
  const db = String(b || '').replace(/\D/g, '');
  if (!da || !db) return false;
  if (da === db) return true;
  const [longer, shorter] = da.length >= db.length ? [da, db] : [db, da];
  return shorter.length >= 9 && longer.endsWith(shorter);
}

// Fecha y hora de la cita EN LA ZONA DEL NEGOCIO (appointments.timezone): el cliente
// final lee «jueves, 4 de septiembre a las 10:00», nunca UTC.
function reminderWhen(appt) {
  const tz = appt.timezone || 'Europe/Madrid';
  const start = new Date(appt.starts_at);
  return {
    fecha: new Intl.DateTimeFormat('es-ES', { timeZone: tz, weekday: 'long', day: 'numeric', month: 'long' }).format(start),
    hora: new Intl.DateTimeFormat('es-ES', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false }).format(start),
  };
}

// Valores por NOMBRE de las variables de las plantillas de citas (worker/plantillas.js,
// CAMPOS_TEXTO). La numeración {{1}}..{{n}} NO vive aquí: la saca variablesPara() del
// MISMO texto con el que se creó la plantilla activa (tenant_templates.texto; NULL = el
// defecto del catálogo), así que un texto editado por el cliente no puede desalinear
// el contrato.
function appointmentTemplateValues(tenant, appt) {
  const { fecha, hora } = reminderWhen(appt);
  return {
    nombre: templateVar(appt.customer_name, 'Hola'),
    negocio: templateVar(tenant.brand_name || tenant.name, 'el negocio'),
    servicio: templateVar(appt.reason, 'tu cita'),
    fecha: templateVar(fecha, 'próximamente'),
    hora: templateVar(hora, 'la hora acordada'),
  };
}

// CONTRATO con recordatorio_cita: con el texto por defecto sale lo de siempre (1 nombre,
// 2 negocio, 3 fecha, 4 hora, 5 motivo, 6 id); con texto propio, el orden de aparición
// y el id de la cita (payload de los botones) en la variable siguiente a las del cuerpo.
export function reminderTemplateVariables(tenant, appt, texto = null) {
  return JSON.stringify(variablesPara(templateKind('recordatorio_cita'), texto, appointmentTemplateValues(tenant, appt), [appt.id]));
}

// CONTRATO con confirmacion_reserva: lo mismo más el enlace privado de gestión.
export function confirmationTemplateVariables(env, tenant, appt, texto = null) {
  const valores = { ...appointmentTemplateValues(tenant, appt), enlace: `${bookingOrigin(env)}/${tenant.slug}/cita/${appt.manage_token}` };
  return JSON.stringify(variablesPara(templateKind('confirmacion_reserva'), texto, valores));
}

// CONTRATO con retomar_conversacion. `nombre` es el del lead de la conversación: el
// nombre de perfil de WhatsApp no se guarda en ninguna parte (no hay columna). Sin
// nombre, «de nuevo» y no el «Hola» de las citas: con el texto por defecto («Hola
// {{nombre}}, …») saldría «Hola Hola,»; así queda «Hola de nuevo, te escribimos…».
export function reengageValues(tenant, leadName) {
  return {
    nombre: templateVar(leadName, 'de nuevo'),
    negocio: templateVar(tenant.brand_name || tenant.name, 'el negocio'),
  };
}
export function reengageTemplateVariables(tenant, leadName, texto = null) {
  return JSON.stringify(variablesPara(templateKind('retomar_conversacion'), texto, reengageValues(tenant, leadName)));
}

// Estado de UNA plantilla del catálogo para este tenant (tenant_templates, 0030).
// try/catch por si la tabla aún no existe (deploy antes de migrar): sin fila no hay
// plantilla, y el resto del sistema lo trata como no configurado — nunca revienta.
export async function tenantTemplate(env, tenantId, kind) {
  // Con texto/revisión (0047) y, si la migración aún no está, la forma anterior: el
  // texto NULL es el defecto del catálogo, que casa con las plantillas creadas antes.
  for (const cols of ['sid, status, opciones, texto, revision_sid, revision_status, revision_texto, revision_motivo, revision_at', 'sid, status, opciones', 'sid, status']) {
    try {
      return await env.DB.prepare(`SELECT ${cols} FROM tenant_templates WHERE tenant_id=? AND kind=?`)
        .bind(tenantId, kind).first();
    } catch (_) { /* columna o tabla aún sin migrar: siguiente forma */ }
  }
  return null;
}

// Envía UN recordatorio. Regla de oro de deliver(): los recursos de una subcuenta se
// operan con SUS credenciales, y un mensaje iniciado por el negocio va SIEMPRE con
// plantilla aprobada (63016). Mismo contrato de resultado que deliver:
// {ok} | {skipped, error} | {error}.
async function deliverReminder(env, tenant, template, appt, variables = null) {
  if (!Number(tenant.reminders_enabled)) return { skipped: true, error: 'reminders_disabled' };
  return deliverAppointmentTemplate(env, tenant, template, appt, variables || reminderTemplateVariables(tenant, appt, template && template.texto));
}

// El envío en sí, sin la puerta del addon de recordatorios: la confirmación de cita
// agendada NO depende de reminders_enabled (SPEC-NOTIFICACION-CITA §decisiones) — su
// opt-in es tener la plantilla confirmacion_reserva creada y aprobada.
async function deliverAppointmentTemplate(env, tenant, template, appt, variables) {
  if (!template || !template.sid) return { skipped: true, error: 'template_not_configured' };
  if (template.status !== 'approved') return { skipped: true, error: 'template_not_approved' };
  const sub = tenant.twilio_subaccount_sid;
  const fromAddress = tenant.twilio_from || (sub ? null : env.TWILIO_FROM);
  if (!fromAddress || !env.TWILIO_ACCOUNT_SID || !env.TWILIO_AUTH_TOKEN) return { skipped: true, error: 'not_configured' };
  const sendAccountSid = sub || env.TWILIO_ACCOUNT_SID;
  const sendToken = sub ? await twilioAuthTokenFor(env, tenant) : env.TWILIO_AUTH_TOKEN;
  if (!sendToken) return { skipped: true, error: 'not_configured' };
  const phone = String(appt.customer_phone || '').replace(/\s/g, '');
  if (!/^\+?\d{6,15}$/.test(phone)) return { skipped: true, error: 'invalid_customer_phone' };
  const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sendAccountSid}/Messages.json`, {
    method: 'POST',
    headers: { Authorization: `Basic ${btoa(`${sendAccountSid}:${sendToken}`)}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      From: fromAddress,
      To: `whatsapp:${phone.startsWith('+') ? phone : `+${phone}`}`,
      ContentSid: template.sid,
      ContentVariables: variables,
    }),
    signal: AbortSignal.timeout(8000),
  });
  return response.ok ? { ok: true } : { error: `twilio_${response.status}` };
}

// Confirmación de cita AGENDADA (plantilla confirmacion_reserva). La fila la siembra
// bookAppointment solo cuando el tenant YA tiene la plantilla aprobada (agenda.js); aquí
// se entrega. Puertas: tenant activo + plantilla aprobada — NO el addon de
// recordatorios. BOOKING_NOTIFY_FRESH_MS: una confirmación que no salió en las dos
// primeras horas ya no se manda (llegaría como ruido, horas o días después).
const BOOKING_NOTIFY_FRESH_MS = 2 * 3600000;
export async function processBookingNotifications(env, appointmentId = null) {
  if (!bookingOrigin(env)) return;
  const nowMs = Date.now();
  const due = (await env.DB.prepare(`SELECT n.appointment_id,n.tenant_id FROM booking_notifications n
    JOIN appointments a ON a.id=n.appointment_id AND a.tenant_id=n.tenant_id
    JOIN tenants t ON t.id=n.tenant_id AND t.active=1
    JOIN tenant_templates tt ON tt.tenant_id=t.id AND tt.kind='confirmacion_reserva' AND tt.status='approved' AND tt.sid IS NOT NULL
    WHERE n.status IN ('pending','failed') AND n.attempts<3 AND a.status='confirmed' AND a.starts_at>? AND a.created_at>?
    AND (? IS NULL OR n.appointment_id=?) ORDER BY n.updated_at LIMIT 5`)
    .bind(new Date(nowMs).toISOString(), new Date(nowMs - BOOKING_NOTIFY_FRESH_MS).toISOString(), appointmentId, appointmentId).all()).results || [];
  for (const n of due) {
    const claimed = await env.DB.prepare("UPDATE booking_notifications SET status='sending',attempts=attempts+1,updated_at=? WHERE appointment_id=? AND tenant_id=? AND status IN ('pending','failed') AND attempts<3").bind(new Date().toISOString(),n.appointment_id,n.tenant_id).run();
    if (!claimed.meta.changes) continue;
    // No automatic retry after an ambiguous network timeout: a message might have
    // been delivered. A known HTTP failure is retryable, an uncertain send stays held.
    try {
      const tenant = await env.DB.prepare('SELECT * FROM tenants WHERE id=? AND active=1').bind(n.tenant_id).first();
      const appt = await env.DB.prepare("SELECT * FROM appointments WHERE id=? AND tenant_id=? AND status='confirmed'").bind(n.appointment_id,n.tenant_id).first();
      if (!tenant || !appt || !appt.manage_token) continue;
      const template = await tenantTemplate(env,n.tenant_id,'confirmacion_reserva');
      const result = await deliverAppointmentTemplate(env,tenant,template,appt,confirmationTemplateVariables(env,tenant,appt,template && template.texto));
      await env.DB.prepare('UPDATE booking_notifications SET status=?,updated_at=? WHERE appointment_id=? AND tenant_id=?').bind(result.ok?'sent':'failed',new Date().toISOString(),appt.id,tenant.id).run();
      console.log(JSON.stringify({ level: result.ok ? 'info' : 'warn', code: result.ok ? 'booking_notification_sent' : 'booking_notification_failed', tenant: tenant.slug, error: result.error || undefined }));
    } catch (_) { console.log(JSON.stringify({level:'warn',code:'booking_notification_uncertain',tenant:n.tenant_id})); }
  }
}

// Siembra el ledger: citas confirmadas que entran en la ventana de antelación y aún no
// tienen fila. La cita creada YA dentro de la ventana nace 'skipped' con motivo: el
// cliente acaba de hablar con Vai y recordarle lo recién agendado sería ruido.
async function seedReminders(env, nowMs) {
  const now = new Date(nowMs).toISOString();
  // Ventana = la mayor antelación curada. Además el SQL filtra las que YA vencen con la
  // antelación de SU tenant (espejo de reminderHoursFor: primer valor del CSV, fuera de
  // [1, REMINDER_MAX_HOURS] → 24): sin ese filtro, con antelaciones cortas (1-2 h) diez
  // citas aún no vencidas de un tenant llenaban el LIMIT cada tick y dejaban sin sembrar
  // la cita ya vencida de otro tenant con 24/48 h (inanición entre tenants).
  const max = new Date(nowMs + REMINDER_MAX_HOURS * 3600000).toISOString();
  let rows = [];
  try {
    rows = (await env.DB.prepare(`
      SELECT a.id, a.starts_at, a.created_at, t.reminder_hours
      FROM appointments a
      JOIN tenants t ON t.id = a.tenant_id
      JOIN tenant_templates tt ON tt.tenant_id = t.id AND tt.kind = 'recordatorio_cita'
        AND tt.status = 'approved' AND tt.sid IS NOT NULL
      WHERE t.active = 1 AND t.reminders_enabled = 1
        AND a.status = 'confirmed' AND a.starts_at > ? AND a.starts_at <= ?
        AND julianday(a.starts_at) - (CASE WHEN CAST(t.reminder_hours AS INTEGER) BETWEEN 1 AND ${REMINDER_MAX_HOURS}
          THEN CAST(t.reminder_hours AS INTEGER) ELSE 24 END) / 24.0 <= julianday(?)
        AND NOT EXISTS (SELECT 1 FROM appointment_reminders r WHERE r.appointment_id = a.id AND r.kind = ?)
      ORDER BY a.starts_at ASC LIMIT ?`).bind(now, max, now, REMINDER_KIND, REMINDER_BATCH).all()).results || [];
  } catch (_) { return; } // tabla aún sin migrar: el cron no revienta
  for (const appt of rows) {
    const dueMs = Date.parse(appt.starts_at) - reminderHoursFor(appt) * 3600000;
    if (dueMs > nowMs) continue; // el SQL ya filtra; esto es la red por si difieren
    const recien = Date.parse(appt.created_at) >= dueMs;
    try {
      await env.DB.prepare(`INSERT INTO appointment_reminders (appointment_id,kind,status,attempts,last_error,updated_at)
        VALUES (?,?,?,0,?,?) ON CONFLICT(appointment_id,kind) DO NOTHING`)
        .bind(appt.id, REMINDER_KIND, recien ? 'skipped' : 'pending', recien ? 'creada_dentro_de_ventana' : null, now).run();
    } catch (_) { /* carrera entre ticks: el UNIQUE siembra una sola vez */ }
  }
}

// Entrega lo sembrado con los reintentos del molde de lead_notifications (backoff
// attempts²·5 min, 5 intentos). 'skipped' aquí es terminal a propósito: la ventana de
// un recordatorio es corta y revisitarlo tras arreglar la config llegaría tarde.
async function sendDueReminders(env, nowMs) {
  const now = new Date(nowMs).toISOString();
  let jobs = [];
  try {
    jobs = (await env.DB.prepare(`
      SELECT r.id AS reminder_id, r.attempts AS reminder_attempts,
             a.id, a.tenant_id, a.customer_name, a.customer_phone, a.reason,
             a.starts_at, a.timezone, a.status
      FROM appointment_reminders r
      JOIN appointments a ON a.id = r.appointment_id
      WHERE r.status IN ('pending','failed') AND r.attempts < ?
        AND (r.next_attempt_at IS NULL OR r.next_attempt_at <= ?)
      ORDER BY r.updated_at ASC LIMIT ?`).bind(REMINDER_MAX_ATTEMPTS, now, REMINDER_BATCH).all()).results || [];
  } catch (_) { return; }
  for (const job of jobs) {
    const tenant = await env.DB.prepare('SELECT * FROM tenants WHERE id = ?').bind(job.tenant_id).first();
    let outcome;
    if (!tenant) outcome = { skipped: true, error: 'tenant_missing' };
    else if (job.status !== 'confirmed') outcome = { skipped: true, error: 'cita_no_confirmada' };
    else if (Date.parse(job.starts_at) <= nowMs) outcome = { skipped: true, error: 'cita_pasada' };
    else {
      const template = await tenantTemplate(env, job.tenant_id, 'recordatorio_cita');
      try { outcome = await deliverReminder(env, tenant, template, job, reminderTemplateVariables(tenant, job, template && template.texto)); }
      catch (error) { outcome = { error: error.name === 'TimeoutError' ? 'timeout' : 'network_error' }; }
    }
    const attempts = outcome.skipped ? job.reminder_attempts : job.reminder_attempts + 1;
    const status = outcome.ok ? 'sent' : outcome.skipped ? 'skipped' : 'failed';
    const next = status === 'failed' && attempts < REMINDER_MAX_ATTEMPTS
      ? new Date(nowMs + attempts * attempts * 5 * 60000).toISOString() : null;
    await env.DB.prepare('UPDATE appointment_reminders SET status=?, attempts=?, next_attempt_at=?, last_error=?, sent_at=?, updated_at=? WHERE id=?')
      .bind(status, attempts, next, outcome.error || null, outcome.ok ? now : null, now, job.reminder_id).run();
    // Log sin PII: código + tenant + intento, jamás nombres ni teléfonos.
    console.log(JSON.stringify({
      level: status === 'failed' ? 'error' : 'info',
      code: status === 'sent' ? 'reminder_sent' : status === 'failed' ? 'reminder_failed' : 'reminder_skipped',
      tenant: tenant ? tenant.slug : null, attempts, error: outcome.error || undefined,
    }));
  }
}

export async function processReminders(env, nowMs = Date.now()) {
  await seedReminders(env, nowMs);
  await sendDueReminders(env, nowMs);
}

// ── Confirmaciones: qué hizo el cliente con su cita ──────────────────────────

// Borra el evento de Google de una cita cancelada. Best-effort y NUNCA lanza: sin
// conexión de calendario o con el proveedor caído la cita queda cancelada igual —
// el hueco de Google se limpia a mano y el log lo cuenta.
async function removeAppointmentEvent(env, tenant, appt) {
  if (!appt.provider_event_id) return;
  try {
    const cal = await tenantCalendar(env, tenant);
    if (!cal) return;
    const token = await calendarAccessToken(env, cal);
    await deleteGoogleEvent(env, token, cal.calendar_id, appt.provider_event_id);
  } catch (error) {
    console.log(JSON.stringify({ level: 'warn', code: 'appointment_event_not_removed', tenant: tenant.slug, error: clean(String(error.message || error), 60) }));
  }
}

// Aviso al negocio (molde del aviso de leads: Telegram a SU chat, con su bot si es
// marca blanca; sin chat vinculado, skip VISIBLE — nunca el fallback de Velai).
// Nunca lanza: el aviso no puede tumbar la respuesta al cliente final.
async function notifyAppointmentChange(env, tenant, appt, action) {
  try {
    if (!tenant.telegram_chat_id) {
      console.log(JSON.stringify({ level: 'info', code: 'appointment_notice_skipped', tenant: tenant.slug, error: 'telegram_not_configured' }));
      return;
    }
    const { fecha, hora } = reminderWhen(appt);
    const verbo = action === 'confirmada' ? '✅ confirmó' : '❌ canceló';
    const texto = `📅 <b>${escapeHtml(tenant.name)}</b>: ${escapeHtml(appt.customer_name)} ${verbo} su cita del ${escapeHtml(fecha)} a las ${escapeHtml(hora)}${appt.reason ? ` (${escapeHtml(appt.reason)})` : ''}.`;
    const botToken = await tenantTelegramToken(env, tenant);
    const outcome = await sendTelegramText(env, texto, tenant.telegram_chat_id, { allowFallback: false, botToken });
    if (!outcome.ok) console.log(JSON.stringify({ level: 'warn', code: 'appointment_notice_failed', tenant: tenant.slug, error: outcome.error || 'skipped' }));
  } catch (error) {
    console.log(JSON.stringify({ level: 'warn', code: 'appointment_notice_failed', tenant: tenant.slug, error: clean(String(error.message || error), 60) }));
  }
}

// Los efectos que acompañan al cambio de estado (Google + aviso al negocio), aparte
// de la escritura en D1: el webhook los difiere con waitUntil (Twilio corta a ~15 s)
// y las tools del bucle los esperan inline. Nunca lanza.
async function settleAppointmentSideEffects(env, tenant, appt, action) {
  if (action === 'cancelada') await removeAppointmentEvent(env, tenant, appt);
  await notifyAppointmentChange(env, tenant, appt, action);
}

// Escrituras idempotentes y SIEMPRE ancladas al tenant: un segundo botón (o un
// reintento del bucle de tools) no repite efectos — changes=0 y el llamante lo sabe.
export async function markAppointmentCancelled(env, tenant, appt) {
  const res = await env.DB.prepare("UPDATE appointments SET status='cancelled', cancelled_by='customer' WHERE id=? AND tenant_id=? AND status='confirmed'")
    .bind(appt.id, tenant.id).run();
  const changed = Boolean(res.meta && res.meta.changes);
  if (changed) {
    await invalidateAvailability(env, tenant.id);
    console.log(JSON.stringify({ level: 'info', code: 'appointment_cancelled_by_customer', tenant: tenant.slug }));
  }
  return changed;
}

async function markAppointmentConfirmed(env, tenant, appt) {
  const res = await env.DB.prepare("UPDATE appointments SET customer_confirmed_at=? WHERE id=? AND tenant_id=? AND status='confirmed' AND customer_confirmed_at IS NULL")
    .bind(new Date().toISOString(), appt.id, tenant.id).run();
  const changed = Boolean(res.meta && res.meta.changes);
  if (changed) console.log(JSON.stringify({ level: 'info', code: 'appointment_confirmed_by_customer', tenant: tenant.slug }));
  return changed;
}

// Botones del recordatorio: camino DETERMINISTA antes de Vai, sin modelo. El payload
// viaja por WhatsApp y puede forjarse, así que se valida TODO: la cita existe, es DEL
// TENANT enrutado por To (aislamiento — un payload con la cita de otro cliente es un
// no-op logueado) y el From es el teléfono de la cita. Un rechazo responde TwiML
// vacío: ni confirma ni niega que esa cita exista.
async function handleReminderButton(env, ctx, tenant, from, to, action, apptId, buttonText) {
  const empty = () => new Response(EMPTY_TWIML, { headers: { 'Content-Type': 'text/xml; charset=utf-8' } });
  const appt = await env.DB.prepare('SELECT * FROM appointments WHERE id=? AND tenant_id=?').bind(apptId, tenant.id).first();
  if (!appt || !samePhone(from.replace(/^(whatsapp|messenger):/i, ''), appt.customer_phone)) {
    console.log(JSON.stringify({ level: 'warn', code: 'reminder_button_rejected', tenant: tenant.slug, reason: appt ? 'from_mismatch' : 'appointment_unknown' }));
    return empty();
  }
  let reply;
  if (action === 'conf') {
    const changed = await markAppointmentConfirmed(env, tenant, appt);
    if (changed) ctx.waitUntil(settleAppointmentSideEffects(env, tenant, appt, 'confirmada').catch(() => {}));
    const { fecha, hora } = reminderWhen(appt);
    reply = appt.status === 'confirmed'
      ? `¡Gracias, ${appt.customer_name}! Tu cita del ${fecha} a las ${hora} queda confirmada. Hasta entonces.`
      : 'Esa cita ya estaba cancelada. Si quieres otra, dímelo por aquí y te propongo huecos.';
  } else if (appt.manage_token && bookingOrigin(env)) {
    reply = `Puedes cancelar o cambiar tu cita aquí: ${bookingOrigin(env)}/${tenant.slug}/cita/${appt.manage_token}`;
  } else {
    const changed = await markAppointmentCancelled(env, tenant, appt);
    if (changed) ctx.waitUntil(settleAppointmentSideEffects(env, tenant, appt, 'cancelada').catch(() => {}));
    // Enlace natural con la fase 2: la siguiente respuesta del cliente ya es texto
    // libre (su ventana de 24 h está abierta) y Vai reagenda con las tools de siempre.
    reply = 'Hecho: tu cita queda cancelada. Si quieres buscar otro momento, dímelo por aquí mismo y te propongo huecos.';
  }
  // El intercambio queda en el historial para que Vai tenga el contexto del botón si
  // el cliente sigue escribiendo. Best-effort: un fallo aquí no rompe la respuesta.
  try {
    const channel = from.startsWith('messenger:') ? 'messenger' : 'whatsapp';
    const conv = await convLoad(env, tenant, channel, from, to);
    await convAppend(env, conv, [
      { role: 'user', content: buttonText || (action === 'conf' ? 'Confirmo' : 'Cancelar') },
      { role: 'assistant', content: reply },
    ]);
  } catch (_) {}
  return new Response(`<?xml version="1.0" encoding="UTF-8"?><Response><Message>${escapeHtml(waBody(reply))}</Message></Response>`, { headers: { 'Content-Type': 'text/xml; charset=utf-8' } });
}

// La vuelta del canal web (migración 0026). El widget pregunta por lo nuevo SOLO cuando la
// conversación no la lleva el bot: con la IA atendiendo —el 99% del tráfico— no hay ni una
// petición extra, y eso es lo que hace que esto no se coma el plan gratuito de Workers.
// El panel usa el alias del correo como identidad visible. Solo publicamos ese
// alias, sin dominio ni etiquetas +tag; no el correo de acceso completo.
function publicAgentName(email) {
  if (typeof email !== 'string' || !/^[^\s@]+@[^\s@]+$/.test(email)) return null;
  const alias = clean(email.split('@')[0].split('+')[0].replace(/[._-]+/g, ' '), 60);
  return alias ? alias.charAt(0).toUpperCase() + alias.slice(1) : null;
}

export async function handleChatPoll(request, env, cors, url) {
  if (!env.DB) throw new HttpError(503, 'conversation_storage_not_configured');
  const cid = clean(url.searchParams.get('conversationId'), 40);
  if (!UUID_RE.test(cid)) throw new HttpError(400, 'invalid_conversation_id');
  // Limitador EN MEMORIA, no en KV: una escritura de KV por sondeo sería el peor uso
  // posible del recurso más escaso del sistema (docs/VOLUMEN-Y-ALMACENAMIENTO.md).
  if (memLimited(`poll:${cid}`, 40)) throw new HttpError(429, 'rate_limited');
  const tenant = await webTenant(env, { tenant: clean(url.searchParams.get('tenant'), 40) });
  const row = await env.DB.prepare(`SELECT id, state, state_at FROM conversations
     WHERE tenant_id=? AND channel='web' AND external_id=? ORDER BY last_at DESC LIMIT 1`)
    .bind(tenant.id, cid).first();
  // Sin conversación no se dice nada más: quien sondea un id inventado recibe lo mismo que
  // quien sondea uno recién creado.
  if (!row) return json({ state: 'bot', messages: [] }, 200, cors);
  const after = Math.max(0, Math.min(1e12, Number(url.searchParams.get('after')) || 0));
  const rows = (await env.DB.prepare(`SELECT id, role, text, created_at, agent_email, attachments_json FROM conv_messages
     WHERE conversation_id=? AND id > ? AND role <> 'user' ORDER BY id ASC LIMIT 20`)
    .bind(row.id, after).all()).results || [];
  // La marca de presencia: es lo que le dice al panel si el visitante sigue delante. Sin
  // ella, una persona del equipo escribiría a una pestaña cerrada creyendo que atiende.
  try { await env.DB.prepare('UPDATE conversations SET visitor_seen_at=? WHERE id=?').bind(new Date().toISOString(), row.id).run(); } catch (_) {}
  return json({
    state: row.state || 'bot',
    messages: rows.map((m) => ({ id: m.id, role: m.role, text: m.text, at: m.created_at,
      agent_name: m.role === 'agent' ? publicAgentName(m.agent_email) : null, attachments: parseAttachments(m.attachments_json) })),
  }, 200, cors);
}

async function acceptedHumanMessage(env, conv, messageId, message) {
  const row = await env.DB.prepare("SELECT id,text FROM conv_messages WHERE conversation_id=? AND client_message_id=? AND role='user'")
    .bind(conv.id, messageId).first();
  if (row && row.text !== message) throw new HttpError(409, 'message_id_conflict');
  return row;
}

export async function handleChat(request, env, cors, ctx, config) {
  const body = await readJson(request, 8000);
  if (!UUID_RE.test(body.conversationId || '')) throw new HttpError(400, 'invalid_conversation_id');
  const message = clean(body.message, 2000);
  if (!message) throw new HttpError(400, 'invalid_message');
  if (body.messageId != null && (typeof body.messageId !== 'string' || !UUID_RE.test(body.messageId))) throw new HttpError(400, 'invalid_message_id');
  if (body.messageId) body.messageId = body.messageId.toLowerCase();
  if (body.demo && !isDemoKey(config, body.demo)) throw new HttpError(400, 'invalid_demo');
  // La conversación vive en D1 desde la migración 0021 (antes en KV, con TTL de 24 h y
  // recortada a 20 mensajes). Sin base no hay memoria, y responder sin memoria es peor
  // que no responder — el 503 es el mismo contrato que tenía KV.
  if (!env.DB) throw new HttpError(503, 'conversation_storage_not_configured');
  // Límite también por conversación: rotar de IP (CGNAT/móvil) no multiplica el cupo.
  if (await rateLimited(env, body.conversationId, 'chatconv', 20)) throw new HttpError(429, 'rate_limited');
  const tenant = await webTenant(env, body);
  const conv = await convLoad(env, tenant, 'web', body.conversationId);
  if (conv.isNew) {
    await verifyTurnstile(env, body.turnstileToken, request, 'chat');
    conv.demo = isDemoKey(config, body.demo) ? body.demo : '';
    // Turnstile ya pasó: es una conversación real, no un bot contando de más.
    if (!conv.demo) ctx.waitUntil(recordConversation(env, tenant, 'web'));
  }
  if (body.demo && conv.demo !== body.demo) throw new HttpError(409, 'conversation_mode_mismatch');
  // El recibo se consulta antes del estado: reintentar una entrega humana ya aceptada
  // nunca la reenvía a la IA si el asesor terminó entre ambas peticiones.
  const accepted = body.messageId && !conv.isNew ? await acceptedHumanMessage(env, conv, body.messageId, message) : null;
  if (accepted) return json({ reply: null, state: conv.state, lastId: accepted.id, accepted: true }, 200, cors);
  // Mismas reglas que WhatsApp desde la migración 0026. La cuenta atrás vence aquí además
  // de en el cron: si el visitante vuelve a escribir y el plazo pasó, la IA le contesta en
  // este mismo mensaje en vez de hacerle esperar otra ventana del cron.
  if (conv.state === 'esperando' && graceExpired(conv.stateAt)) {
    conv.state = 'bot';
    try { await env.DB.prepare("UPDATE conversations SET state='bot', state_at=? WHERE id=? AND state='esperando'").bind(new Date().toISOString(), conv.id).run(); } catch (_) {}
    console.log(JSON.stringify({ level: 'info', code: 'takeover_expired', tenant: tenant.slug, via: 'mensaje_web' }));
  }
  // Con una persona al mando el bot NO contesta: el mensaje se guarda y el widget lo
  // recogerá por el sondeo. Dos voces en el mismo hilo es peor que ninguna.
  if (['esperando', 'humano'].includes(conv.state)) {
    conv.clientMessageId = body.messageId || null;
    const saved = await convAppend(env, conv, [{ role: 'user', content: message }]);
    if (!saved) {
      // Un duplicado concurrente revierte TODO el batch (incluido msgs). Solo un
      // recibo durable del mismo texto permite aceptar la segunda petición.
      const duplicate = body.messageId ? await acceptedHumanMessage(env, conv, body.messageId, message) : null;
      if (!duplicate) throw new HttpError(503, 'conversation_message_not_saved');
      conv.lastId = duplicate.id;
    }
    console.log(JSON.stringify({ level: 'info', code: 'bot_paused', tenant: tenant.slug, state: conv.state, channel: 'web' }));
    return json({ reply: null, state: conv.state, lastId: conv.lastId || 0, accepted: true }, 200, cors);
  }
  // El widget DECLARA que sabe recibir respuestas (`live`). Sin eso no se cede el turno:
  // los widgets cacheados en las webs de clientes (v=8, caché de un año) no saben sondear,
  // y escalar ahí dejaría al visitante hablándole a una pared. Sin `live` se comporta
  // exactamente como hasta ahora: la IA atiende y captura el lead.
  const live = body.live === true && !conv.demo;
  const hayAsesor = live && await advisorAvailable(env, tenant);
  // Se GUARDA todo y al modelo se le manda solo la ventana: el slice de antes tiraba lo
  // viejo, que es justo lo que dejamos de hacer.
  const history = [...conv.messages, { role: 'user', content: message }].slice(-CONV_WINDOW);
  // Con calendario conectado (y fuera de demo) el turno va por el bucle de tools.
  // WEB_MAX_TOKENS: el canal web no tiene límite de longitud, y 300 cortaba respuestas
  // legítimas por la mitad (una consulta de trámites en GOgestión, 2026-08-26). El JSON de
  // tool_use consume output, así que el camino del calendario necesita al menos tanto.
  const cal = isDemoKey(config, conv.demo) ? null : await tenantCalendar(env, tenant);
  const media = isDemoKey(config, conv.demo) ? [] : await tenantMedia(env, tenant, 'web');
  let reply;
  const bookingMeta = { channel: 'web', conversationKey: body.conversationId, defaultPhone: '' };
  if (cal || media.length) {
    reply = await runToolLoop(env, {
      model: 'claude-sonnet-4-6', max_tokens: WEB_MAX_TOKENS,
      system: mediaSystem(cal ? calendarSystem(config, tenant, cal, hayAsesor) : systemWithHandoff(config, tenant, hayAsesor), media), messages: history,
    }, [...(cal ? calendarTools(cal, Boolean(bookingOrigin(env))) : []), ...mediaTools(media.length > 0)], mediaExecutor(env, tenant, bookingMeta, conv, cal ? calendarExecutor(env, tenant, cal, bookingMeta) : null), { tenant, closing: cal ? 'cita' : 'equipo' });
    reply = reply || (bookingMeta.attachment ? `Te comparto ${bookingMeta.attachment.name}.` : cal ? 'Ahora mismo no puedo consultar la agenda. Déjame tu nombre y teléfono y el equipo te confirma la cita enseguida.' : 'No puedo consultar el material ahora mismo. El equipo puede ayudarte.');
    if (bookingMeta.booked) {
      reply = withManageLink(reply, bookingMeta);
      // En el chat web no hay ventana de WhatsApp abierta: la confirmación sale por la
      // plantilla aprobada al teléfono que dio el cliente (si el tenant la tiene).
      ctx.waitUntil(processBookingNotifications(env, bookingMeta.booked.id).catch(() => {}));
    }
  } else {
    reply = await callAnthropic(env, {
      model: 'claude-sonnet-4-6', max_tokens: WEB_MAX_TOKENS,
      // Las DEMOS son material comercial de Velai, no de un tenant: van tal cual.
      // Las DEMOS van tal cual: son material comercial de Velai, no de un tenant, y ahí no
      // hay asesores que ofrecer.
      system: isDemoKey(config, conv.demo) ? config.DEMOS[conv.demo] : systemWithHandoff(config, tenant, hayAsesor), messages: history,
    }, { tenant, closing: 'equipo' });
  }
  reply = await nayaSafeBookingReply(env, conv, message, reply);
  // El centinela de handoff jamás llega al usuario, tampoco en el canal web.
  const wantsHuman = WANTS_HUMAN.test(reply);
  reply = reply.replace(WANTS_HUMAN, '').trim() || 'De acuerdo, aviso al equipo para que te contacten.';
  if (!await convAppend(env, conv, [{ role: 'user', content: message }, attachmentTurn(reply, bookingMeta.attachment)])) {
    throw new HttpError(503, 'conversation_message_not_saved');
  }
  if (bookingMeta.attachment) await noteMediaSent(env, tenant, bookingMeta.attachment);
  // Se cede el turno DESPUÉS de guardar, para que el panel abra el hilo con el último
  // mensaje ya dentro. assumeAvailable: la disponibilidad ya se resolvió arriba y no hace
  // falta volver a consultarla. stateOnly: en web manda el estado, no la clave de KV.
  if (wantsHuman && hayAsesor) {
    ctx.waitUntil(escalateToHuman(env, tenant, body.conversationId, message, conv.id, { assumeAvailable: true, stateOnly: true })
      .catch((error) => console.log(JSON.stringify({ level: 'error', code: 'handoff_alert_failed', tenant: tenant.slug, error: error.name }))));
  }
  const trail = [...history, { role: 'assistant', content: reply }].slice(-CONV_WINDOW);
  // No basta con mirar `message`: en recorridos que resumen y piden confirmación, el
  // último texto suele ser «Sí» y el WhatsApp quedó uno o dos turnos atrás.
  const phone = extractPhoneFromMessages(trail);
  if (!conv.demo && phone) {
    ctx.waitUntil(captureChatLead(config, env, ctx, tenant, body, phone, trail, conv.id).catch((error) => {
      console.log(JSON.stringify({ level: 'error', code: 'chat_lead_capture_failed', conversationId: body.conversationId, error: error.name }));
    }));
  }
  // `state` y `lastId` los usa el widget para decidir si tiene que empezar a preguntar por
  // mensajes nuevos, y desde qué punto. Un widget viejo ignora los dos campos.
  return json({ reply: reply + (bookingMeta.attachment && body.media !== true ? `\n${bookingMeta.attachment.url}` : ''), ...(bookingMeta.attachment ? { attachments: [bookingMeta.attachment] } : {}), ...(bookingMeta.bookingCard ? { booking: bookingMeta.bookingCard } : {}), state: wantsHuman && hayAsesor ? 'esperando' : 'bot', lastId: conv.lastId || 0 }, 200, cors);
}

// Una conversación NUEVA (no cada mensaje): es el denominador de la tasa de captura.
// Nunca lanza y va en waitUntil: contar no puede estropear una respuesta.
async function recordConversation(env, tenant, channel) {
  if (!env.DB || !tenant || !tenant.id) return;
  const now = new Date().toISOString();
  try {
    await env.DB.prepare(`INSERT INTO conv_daily (tenant_id,day,channel,convs,updated_at) VALUES (?,?,?,1,?)
      ON CONFLICT(tenant_id,day,channel) DO UPDATE SET convs=convs+1, updated_at=excluded.updated_at`)
      .bind(tenant.id, now.slice(0, 10), channel, now).run();
  } catch (error) {
    console.log(JSON.stringify({ level: 'warn', code: 'conv_not_counted', error: clean(String(error.message || error), 60) }));
  }
}

// ── Historial de conversación en D1 (migración 0021) ─────────────────────────
// `conversations` + `conv_messages` son la FUENTE ÚNICA del estado de la conversación:
// sustituyen al `conv:web:*` / `conv:wa:*` de KV, no lo acompañan. El motivo no es solo
// poder leerla en el panel — es que KV era el techo de volumen REAL del sistema (cinco
// escrituras por turno contra 1.000/día; ver docs/VOLUMEN-Y-ALMACENAMIENTO.md).
const CONV_WINDOW = 20;          // lo que ve el modelo; se GUARDA todo
const CONV_SESSION_HOURS = 72;   // tras este silencio, la siguiente entrada abre sesión nueva
const CONV_RETENTION_DAYS = 90;  // default; la var CONV_RETENTION_DAYS del toml lo pisa

function convRetentionDays(env) {
  const raw = Number(env.CONV_RETENTION_DAYS);
  return Number.isFinite(raw) && raw >= 1 && raw <= 3650 ? Math.floor(raw) : CONV_RETENTION_DAYS;
}

// Respuestas en las que el bot admite no resolver. Deliberadamente CONSERVADOR: en el
// informe semanal del cliente es mejor contar de menos que inflar «preguntas que no supe
// contestar». El recuento se guarda en la fila al escribir (reprocesar transcripciones
// enteras después sale caro) y se puede recalcular sobre conv_messages si se afina.
// «sé» CON acento a propósito: «no se admiten perros» o «no se puede pagar en efectivo»
// son respuestas perfectamente resueltas, y `no se` las contaría todas. El modelo escribe
// español con acentos, así que la forma acentuada es la señal fiable.
const UNANSWERED_RE = /no (?:lo )?sé(?![a-z])|no tengo (?:esa|esta|la) informaci[óo]n|no dispongo de|no puedo (?:darte|facilitarte|confirmarte)|no figura|no aparece en|no estoy seguro|lo consulto con el equipo|te lo confirma el equipo/i;

// La sesión ABIERTA de una dirección, con su ventana de mensajes. Nunca devuelve null:
// si no hay sesión viva devuelve una nueva SIN escribir nada — el INSERT ocurre en
// convAppend, porque en el camino web todavía falta pasar Turnstile y una conversación
// rechazada no debe dejar fila.
async function convLoad(env, tenant, channel, externalId, inbox = null) {
  const since = new Date(Date.now() - CONV_SESSION_HOURS * 3600000).toISOString();
  const row = await env.DB.prepare(`SELECT id, demo, msgs, state, state_at, agent_email, lead_id FROM conversations
     WHERE tenant_id=? AND channel=? AND external_id=? AND last_at > ?
     ORDER BY last_at DESC LIMIT 1`).bind(tenant.id, channel, externalId, since).first();
  const base = { tenant: tenant.id, channel, externalId, inbox };
  if (!row) return { ...base, id: crypto.randomUUID(), demo: '', msgs: 0, isNew: true, messages: [], state: 'bot', stateAt: null, leadId: null };
  // DESC + LIMIT + reverse: leer la cola de una conversación larga por el índice, no
  // barrer la conversación entera para quedarse con el final.
  const rows = (await env.DB.prepare('SELECT role, text FROM conv_messages WHERE conversation_id=? ORDER BY id DESC LIMIT ?')
    .bind(row.id, CONV_WINDOW).all()).results || [];
  return {
    ...base, id: row.id, demo: row.demo || '', msgs: Number(row.msgs) || 0, isNew: false,
    state: row.state || 'bot', stateAt: row.state_at || null, agentEmail: row.agent_email || null,
    leadId: row.lead_id || null,
    // 'agent' se le presenta al modelo como 'assistant': la API solo conoce user y
    // assistant, y el modelo TIENE que ver lo que dijo la persona del equipo — si no, al
    // expirar la pausa retomaría la conversación contradiciéndola.
    messages: rows.reverse().map((m) => ({ role: m.role === 'user' ? 'user' : 'assistant', content: m.text })),
  };
}

// Cierra el turno: la fila de la conversación y sus mensajes en UN batch (transacción,
// así que el orden INSERT-conversación → INSERT-mensajes satisface la FK).
// Se hace AWAIT, no waitUntil: esto es el estado de la conversación y perderlo deja al
// turno siguiente sin memoria. Pero NO lanza: el modelo ya respondió y esa respuesta se
// ha pagado — devolverla sin memoria es malo, tirarla es peor.
// `expires_at` se recalcula en cada turno para que el reloj de retención corra desde el
// último mensaje: una conversación viva no se purga a media frase.
export function parseAttachments(value) {
  try { const data = JSON.parse(value || '[]'); return Array.isArray(data) ? data.slice(0, 2) : []; } catch (_) { return []; }
}
function attachmentTurn(reply, attachment) {
  return { role: 'assistant', content: reply + (attachment ? `\n[enviado: ${attachment.name}]` : ''), ...(attachment ? { attachments: [attachment] } : {}) };
}
async function noteMediaSent(env, tenant, attachment) {
  try { await recordMediaSent(env, tenant, attachment); } catch (error) { console.log(JSON.stringify({ level: 'error', code: 'media_count_failed', tenant: tenant.id, error: error.name })); }
}

export async function convAppend(env, conv, turns) {
  const list = (turns || []).filter((t) => t && t.content);
  if (!list.length) return false;
  const now = new Date().toISOString();
  const expires = new Date(Date.now() + convRetentionDays(env) * 86400000).toISOString();
  const unanswered = list.filter((t) => t.role === 'assistant' && UNANSWERED_RE.test(t.content)).length;
  // Marca de «entró algo del cliente final». El aviso del panel se apoya en esto: con
  // last_at, una respuesta del propio equipo se avisaría a sí misma.
  const inbound = list.some((t) => t.role === 'user') ? now : null;
  const head = conv.isNew
    ? env.DB.prepare(`INSERT INTO conversations (id,tenant_id,channel,external_id,demo,msgs,unanswered,started_at,last_at,expires_at,inbox_address,last_inbound_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
      .bind(conv.id, conv.tenant, conv.channel, conv.externalId, conv.demo || '', list.length, unanswered, now, now, expires, conv.inbox || null, inbound)
    // COALESCE en inbox_address: una conversación abierta antes de la migración 0023 lo
    // tiene a NULL y el siguiente mensaje entrante lo rellena, en vez de quedarse muda
    // para siempre. Y un valor ya guardado no se pisa con NULL.
    // COALESCE en last_inbound_at: un turno sin mensaje del cliente no debe borrar la marca
    // del último que sí lo hubo.
    : env.DB.prepare('UPDATE conversations SET msgs=msgs+?, unanswered=unanswered+?, last_at=?, expires_at=?, inbox_address=COALESCE(inbox_address,?), last_inbound_at=COALESCE(?,last_inbound_at) WHERE id=?')
      .bind(list.length, unanswered, now, expires, conv.inbox || null, inbound, conv.id);
  try {
    const eventWrites = await nayaEventStatements(env, conv, list);
    const out = await env.DB.batch([head, ...list.map((t) => env.DB
      .prepare(conv.clientMessageId
        ? 'INSERT INTO conv_messages (conversation_id,role,agent_email,text,created_at,attachments_json,client_message_id) VALUES (?,?,?,?,?,?,?)'
        : 'INSERT INTO conv_messages (conversation_id,role,agent_email,text,created_at,attachments_json) VALUES (?,?,?,?,?,?)')
      .bind(conv.id, t.role, t.agentEmail || null, t.content, now, t.attachments?.length ? JSON.stringify(t.attachments) : null,
        ...(conv.clientMessageId ? [t.role === 'user' ? conv.clientMessageId : null] : []))), ...eventWrites]);
    const last = out && out[list.length];
    if (last && last.meta && last.meta.last_row_id) conv.lastId = last.meta.last_row_id;
    else {
      // Respaldo: el cursor del widget depende de esto. Sin un lastId real, /chat mandaría 0
      // y el primer sondeo le repintaría la conversación entera al visitante.
      try {
        const row = await env.DB.prepare('SELECT MAX(id) AS id FROM conv_messages WHERE conversation_id=?').bind(conv.id).first();
        if (row && row.id) conv.lastId = row.id;
      } catch (_) { /* sin cursor el sondeo no duplica: solo pinta de más una vez */ }
    }
  } catch (error) {
    // Sin texto del mensaje: los logs no llevan PII, tampoco cuando fallan.
    console.log(JSON.stringify({ level: 'error', code: 'conv_state_not_saved', channel: conv.channel, error: clean(String(error.message || error), 80) }));
    return false;
  }
  conv.isNew = false;
  conv.msgs += list.length;
  return true;
}

// ── Disponibilidad de asesores (migración 0025, docs/IMPLEMENTADO.md) ───────
// Regla de Juan: el BOT no tiene restricción horaria; hablar con una persona SÍ. Fuera de
// horario no se ofrece interacción humana, y si la piden se rechaza con explicación.
const CONV_STATES = ['bot', 'esperando', 'humano'];
// La cola de espera (migración 0027). Los 5 minutos son el primer AVISO, no el final:
// con un asesor ocupado en otra conversación, rendirse a los 5 minutos saltaba casi
// siempre y el visitante lo leía como «no hay nadie», cuando sí había.
export const TAKEOVER_GRACE_MIN = 5;    // primer aviso: «seguimos buscando a alguien»
export const QUEUE_MAX_MIN = 15;        // final: la IA retoma y pide el teléfono

// Mismo formato y mismo default que tenant_calendars.business_hours: si la interacción
// humana va con horario, un NULL no puede significar «sin límite».
function supportWindows(tenant, weekday) {
  let table = null;
  try { table = tenant && tenant.support_hours ? JSON.parse(tenant.support_hours) : null; } catch (_) {}
  const source = table && typeof table === 'object' && !Array.isArray(table) ? table : DEFAULT_BUSINESS_HOURS;
  const windows = source[weekday];
  return Array.isArray(windows) ? windows.filter((w) => Array.isArray(w) && HHMM_RE.test(w[0]) && HHMM_RE.test(w[1])) : [];
}

// hourCycle h23 a propósito: con otras variantes la medianoche sale como «24:00» y la
// comparación de cadenas dejaría fuera la primera hora del día.
export function withinSupportHours(tenant, nowMs = Date.now()) {
  const tz = (tenant && tenant.support_tz) || 'Europe/Madrid';
  const when = new Date(nowMs);
  let day; let hhmm;
  try {
    day = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short' }).format(when).toLowerCase();
    hhmm = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(when);
  } catch (_) {
    // Zona horaria inválida en la fila: se cae al default en vez de dejar de atender.
    return withinSupportHours({ ...tenant, support_tz: null }, nowMs);
  }
  return supportWindows(tenant, day).some(([from, to]) => hhmm >= from && hhmm < to);
}

// Minutos que lleva esperando. Sin state_at devuelve Infinity: una fila a medias no puede
// dejar a nadie esperando para siempre.
function waitedMin(stateAt, nowMs = Date.now()) {
  if (!stateAt) return Infinity;
  const at = Date.parse(stateAt);
  if (!Number.isFinite(at)) return Infinity;
  return (nowMs - at) / 60000;
}

// ¿Se acabó la cola? Ojo: mide QUEUE_MAX_MIN, no los 5 del primer aviso — confundir los dos
// es exactamente el fallo que había.
function graceExpired(stateAt, nowMs = Date.now()) {
  return waitedMin(stateAt, nowMs) >= QUEUE_MAX_MIN;
}

// ¿Se puede ofrecer un asesor AHORA? Interruptor de alguien encendido Y dentro de horario.
// Nunca lanza: si la tabla de presencia no existe aún (deploy antes de migrar), no hay
// asesores y el bot sigue atendiendo — que es el comportamiento seguro.
async function advisorAvailable(env, tenant) {
  if (!env.DB || !tenant || !tenant.id) return false;
  if (!withinSupportHours(tenant)) return false;
  try {
    const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM agent_presence WHERE tenant_id=? AND available=1').bind(tenant.id).first();
    return Number(row && row.n) > 0;
  } catch (_) { return false; }
}

// «Fuera de horario NO se ofrece interacción humana» (Juan). La forma limpia de que el bot
// no prometa lo que no puede dar es DECÍRSELO, no censurar su respuesta después. Va en un
// bloque volátil, sin cache_control: el bloque estable del system sigue cacheando igual.
const HANDOFF_ON = 'AHORA MISMO hay alguien del equipo disponible y puede entrar EN ESTA MISMA CONVERSACIÓN. Si la persona pide hablar con alguien: dile que avisas a un compañero y que se une aquí en un momento, y termina tu mensaje con el marcador [[HUMANO]]. NO le pidas el teléfono ni el WhatsApp para eso: no hace falta ningún dato, porque la persona del equipo escribe en este mismo chat, y pedírselo da a entender que le van a llamar en otro momento. Esta regla tiene PRIORIDAD sobre cualquier instrucción de conseguir su contacto.';
const HANDOFF_OFF = 'AHORA MISMO no hay nadie del equipo disponible (fuera del horario de atención, o sin nadie conectado). NO ofrezcas pasar la conversación a una persona ni digas que alguien va a entrar ahora. Si la persona lo pide, dile con naturalidad que en este momento no hay nadie del equipo, pídele su nombre y su teléfono si no los tienes, y dile que el equipo le escribe en cuanto pueda. Sigue ayudándole tú con lo que puedas. NO uses el marcador [[HUMANO]].';

function systemWithHandoff(config, tenant, available) {
  return [
    { type: 'text', text: systemFor(config, tenant), cache_control: { type: 'ephemeral' } },
    { type: 'text', text: available ? HANDOFF_ON : HANDOFF_OFF },
  ];
}

// Velai atiende SOLO sus propias conversaciones (decisión de Juan, 2026-08-26). Puede VER
// las de todos los clientes —lo necesita para dar soporte y diagnosticar— pero no
// responderlas ni tomar su control: el cliente final de un negocio no debe encontrarse a
// Velai dentro de su chat, y la burbuja del panel lleva el correo de quien escribe.
export async function velaiTenantId(env) {
  const slug = clean(env.DEFAULT_TENANT_SLUG, 40) || 'velai';
  try {
    const row = await env.DB.prepare('SELECT id FROM tenants WHERE slug = ?').bind(slug).first();
    return row ? row.id : null;
  } catch (_) { return null; }
}

// ¿Puede ESTA persona atender ESTA conversación? Un cliente, las suyas; Velai, solo las de
// Velai. Excepción (migración 0058): un admin de Velai DENTRO del espacio de un cliente con
// espacio_atender=1 —empresa propia o con acuerdo— atiende las de ese cliente y ninguna más.
// Devuelve booleano y no lanza: el código de error lo elige el que llama.
export async function canAttend(env, scope, tenantId) {
  if (!tenantId) return false;
  if (scope.workspaceAdmin) return tenantId === scope.tenantId && scope.workspaceAttend === true;
  if (scope.role !== 'velai') return scope.tenantId === tenantId;
  const mine = await velaiTenantId(env);
  return Boolean(mine) && tenantId === mine;
}

const META_WINDOW_HOURS = 24;
// Margen para considerar que el visitante sigue en la página: el widget refresca cada 6 s
// mientras hay una persona al otro lado, así que 90 s aguanta un tropiezo de red sin
// declararlo ausente a las primeras de cambio.
const VISITOR_AWAY_MS = 90000;

// La ventana de atención al cliente de Meta: 24 h desde el ÚLTIMO mensaje ENTRANTE. Fuera
// de ella, el texto libre se rechaza con 63016 y hace falta una plantilla aprobada. Wati es
// el único del grupo que la expone; un cajón de escritura que no la conoce es una trampa —
// el agente escribe, pulsa enviar y el mensaje muere en Twilio.
// Devuelve el MOTIVO cuando está cerrada: el panel lo traduce y cierra el cajón antes de
// que alguien escriba, en vez de después.
export async function replyWindow(env, conv) {
  // El cajón se abre SOLO con el control tomado (migración 0025): escribir en una
  // conversación que la IA sigue atendiendo mete dos voces en el mismo hilo.
  if (conv.state !== 'humano') return { open: false, reason: conv.state === 'esperando' ? 'sin_control' : 'atiende_la_ia' };
  // Canal web (migración 0026): no hay ventana de Meta, pero sí la pregunta equivalente —
  // ¿sigue delante? El mensaje se guarda igual y le llegará si vuelve dentro de la sesión,
  // así que esto AVISA, no bloquea: bloquear le quitaría a la persona la única forma de
  // dejar algo escrito.
  if (conv.channel === 'web') {
    const seen = conv.visitor_seen_at ? Date.parse(conv.visitor_seen_at) : 0;
    const away = !seen || Date.now() - seen > VISITOR_AWAY_MS;
    return { open: true, web: true, away, seenAt: conv.visitor_seen_at || null };
  }
  if (!conv.inbox_address) return { open: false, reason: 'inbox_address_unknown' };
  if (conv.channel === 'instagram') {
    const row = await env.DB.prepare('SELECT MAX(inbound_at) AS last_in FROM instagram_inbound_events WHERE tenant_id=? AND account_id=? AND sender_id=?')
      .bind(conv.tenant_id, String(conv.inbox_address).replace(/^instagram:/, ''), String(conv.external_id).replace(/^instagram:/, '')).first();
    if (!row?.last_in) return { open: false, reason: 'no_inbound' };
    const closesAt = new Date(row.last_in + META_WINDOW_HOURS * 3600000).toISOString();
    return closesAt > new Date().toISOString() ? { open: true, closesAt, lastIn: new Date(row.last_in).toISOString() } : { open: false, reason: 'window_closed', closesAt };
  }
  const row = await env.DB.prepare("SELECT MAX(created_at) AS last_in FROM conv_messages WHERE conversation_id=? AND role='user'").bind(conv.id).first();
  const lastIn = row && row.last_in;
  if (!lastIn) return { open: false, reason: 'no_inbound' };
  const closesAt = new Date(new Date(lastIn).getTime() + META_WINDOW_HOURS * 3600000).toISOString();
  return closesAt > new Date().toISOString()
    ? { open: true, closesAt, lastIn }
    : { open: false, reason: 'window_closed', closesAt, lastIn };
}

// Enlaza la conversación con el lead que salió de ella. `leads.conversation_id` existe
// desde la migración 0001, pero solo lo rellena el canal web y guarda el id del widget:
// el camino de vuelta (ficha del lead → lo que se dijo) necesita esto, y en WhatsApp es
// el ÚNICO camino. Nunca lanza: es navegación del panel, no el lead.
async function convLinkLead(env, convId, leadId) {
  if (!env.DB || !convId || !leadId) return;
  try {
    await env.DB.prepare('UPDATE conversations SET lead_id=? WHERE id=? AND lead_id IS NULL').bind(leadId, convId).run();
  } catch (error) {
    console.log(JSON.stringify({ level: 'warn', code: 'conv_lead_not_linked', error: clean(String(error.message || error), 60) }));
  }
}

// Límites del plan GRATUITO de Cloudflare, verificados en su documentación el
// 2026-08-25. Si se pasa a un plan de pago, actualizar aquí (el panel pinta el % con
// estos números y un límite equivocado da una falsa sensación de holgura).
const CF_FREE_LIMITS = {
  worker_requests: 100000,   // Workers: 100.000 peticiones/día
  kv_reads: 100000,          // KV: 100.000 lecturas/día
  kv_writes: 1000,           // KV: 1.000 escrituras/día a claves distintas
  kv_lists: 1000,            // KV: 1.000 listados/día — el segundo cuello real (escalaciones)
  kv_deletes: 1000,          // KV: 1.000 borrados/día
  d1_rows_read: 5000000,     // D1: 5 millones de filas leídas/día
  d1_rows_written: 100000,   // D1: 100.000 filas escritas/día
};

// Consumo real de la infraestructura, leído de la API de analíticas de Cloudflare (no
// estimado por nosotros). Requiere que el token tenga «Account Analytics: Read»; si no
// lo tiene, se devuelve el motivo y el panel explica qué añadir en vez de mentir con
// ceros.
export async function cloudflareUsage(env) {
  const cfEnv = await withCfToken(env);
  const token = cfEnv.CF_API_TOKEN; const account = cfEnv.CF_ACCOUNT_ID;
  if (!token || !account) return { error: 'cloudflare_api_not_configured', limits: CF_FREE_LIMITS };
  const since = new Date(Date.now() - 86400000).toISOString();
  const query = `query($acc:String!,$since:Time!){viewer{accounts(filter:{accountTag:$acc}){
    workersInvocationsAdaptive(limit:100,filter:{datetime_geq:$since}){sum{requests errors}}
    kvOperationsAdaptiveGroups(limit:100,filter:{datetime_geq:$since}){sum{requests} dimensions{actionType}}
    d1AnalyticsAdaptiveGroups(limit:100,filter:{datetime_geq:$since}){sum{readQueries writeQueries rowsRead rowsWritten}}
  }}}`;
  let data;
  try {
    const response = await fetch('https://api.cloudflare.com/client/v4/graphql', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables: { acc: account, since } }),
      signal: AbortSignal.timeout(10000),
    });
    data = await response.json();
  } catch (_) { return { error: 'cloudflare_unreachable', limits: CF_FREE_LIMITS }; }
  const acc = data && data.data && data.data.viewer && data.data.viewer.accounts && data.data.viewer.accounts[0];
  if (!acc) {
    const why = (data && data.errors && data.errors[0] && String(data.errors[0].message).slice(0, 120)) || 'sin datos';
    console.log(JSON.stringify({ level: 'warn', code: 'cf_analytics_denied', why }));
    return { error: 'cloudflare_analytics_denied', why, limits: CF_FREE_LIMITS };
  }
  const sum = (rows, field) => (rows || []).reduce((t, r) => t + ((r.sum && r.sum[field]) || 0), 0);
  const kv = { read: 0, write: 0, delete: 0, list: 0 };
  for (const row of acc.kvOperationsAdaptiveGroups || []) {
    const k = String((row.dimensions && row.dimensions.actionType) || '').toLowerCase();
    if (k in kv) kv[k] += (row.sum && row.sum.requests) || 0;
  }
  const d1 = acc.d1AnalyticsAdaptiveGroups || [];
  return {
    ventana: '24 h',
    worker: { requests: sum(acc.workersInvocationsAdaptive, 'requests'), errors: sum(acc.workersInvocationsAdaptive, 'errors') },
    kv,
    d1: { rowsRead: sum(d1, 'rowsRead'), rowsWritten: sum(d1, 'rowsWritten') },
    limits: CF_FREE_LIMITS,
  };
}

async function twilioAuthTokenFor(env, tenant) {
  if (!tenant || !tenant.twilio_auth_token_enc) return null;
  try {
    const out = await decryptSecret(env, tenant.id, tenant.twilio_auth_token_enc);
    if (!out) return null;
    // Rotación perezosa: si descifró con la KEK antigua, se re-guarda con la actual.
    if (out.stale && env.DB) {
      try {
        const rewrapped = await encryptSecret(env, tenant.id, out.value);
        await env.DB.prepare('UPDATE tenants SET twilio_auth_token_enc=? WHERE id=?').bind(rewrapped, tenant.id).run();
        await invalidateTenantCache(env, [tenant]);
      } catch (_) { /* mejor stale que roto */ }
    }
    return out.value;
  } catch (error) {
    // Un token ilegible (KEK rotada sin re-guardar, fila corrupta) equivale a no tenerlo:
    // 403 + alerta, nunca un 500 mudo que Twilio reintenta y nadie ve.
    console.log(JSON.stringify({ level: 'error', code: 'tenant_token_undecryptable', tenant: tenant.slug }));
    return null;
  }
}

// Un tenant con subcuenta pero sin auth token descifrable = mensajes entrantes que no
// se atienden. Alerta al equipo de Velai con antirebote de 1 h.
async function alertTenantMisconfigured(env, tenant, accountSid) {
  if (!env.KV) return;
  const key = `alert:token:${tenant.id}`;
  try {
    if (await env.KV.get(key)) return;
    await env.KV.put(key, '1', { expirationTtl: 3600 });
  } catch (_) {}
  try {
    await sendTelegramText(env, `⚠️ <b>Velai</b>: mensajes entrantes de <code>${escapeHtml(accountSid)}</code> para <b>${escapeHtml(tenant.name)}</b> sin auth token configurado. El cliente no está siendo atendido.`);
  } catch (_) {}
}

// Tras la respuesta del modelo, el cierre del turno de Twilio es idéntico en el
// camino síncrono (TwiML) y en el asíncrono del calendario (Messages API): handoff,
// historial en D1 y captura de lead — factorizado para que no diverjan.
// El turno del USUARIO se guarda aquí, no antes: así el mensaje y su respuesta entran en
// el mismo batch y no queda un mensaje huérfano si el modelo falla a mitad.
async function settleTwilioReply(config, env, ctx, tenant, from, message, conv, rawReply, attachment = null) {
  let reply = await nayaSafeBookingReply(env, conv, message, String(rawReply || ''));
  const wantsHuman = WANTS_HUMAN.test(reply);
  reply = reply.replace(WANTS_HUMAN, '').trim();
  if (from.startsWith('instagram:')) reply = instagramText(reply);
  if (wantsHuman) {
    ctx.waitUntil(escalateToHuman(env, tenant, from, message, conv.id).catch((error) => {
      console.log(JSON.stringify({ level: 'error', code: 'handoff_alert_failed', tenant: tenant.slug, error: error.name }));
    }));
  }
  const turns = [{ role: 'user', content: message }];
  if (reply || attachment) turns.push(attachmentTurn(reply, attachment));
  const trail = [...conv.messages, ...turns].slice(-CONV_WINDOW);
  if (!await convAppend(env, conv, from.startsWith('instagram:') ? turns.filter(t => t.role === 'user') : turns)) {
    if (from.startsWith('instagram:')) throw new HttpError(503, 'conversation_storage_not_configured');
    return 'No he podido guardar este turno. Por favor, vuelve a escribirlo; tu inscripción no se ha registrado en este intento.';
  }
  // Messenger usa un PSID de hasta 25 dígitos, no un E.164: pasarlo por
  // normalizePhone lo descartaba a partir de 16 y hacía inalcanzable su captura.
  const contactId = from.startsWith('messenger:')
    ? (/^messenger:\d{5,25}$/.test(from) ? from.slice('messenger:'.length) : '')
    : from.startsWith('instagram:')
      ? (/^instagram:\d{5,30}$/.test(from) ? from.slice('instagram:'.length) : '')
      : normalizePhone(from.replace(/^whatsapp:/i, ''));
  if (contactId) {
    // Pedir hablar con una persona ES intención comercial suficiente: si nadie pudo
    // atender, el lead se fuerza en vez de esperar a que el resumen traiga sector o
    // necesidad. Es lo único que queda del handoff cuando no hay asesores.
    ctx.waitUntil(captureWhatsAppLead(config, env, ctx, tenant, from, contactId, trail, conv.id, {
      force: wantsHuman, currentLeadId: conv.leadId,
    }).catch((error) => {
      console.log(JSON.stringify({ level: 'error', code: 'wa_lead_capture_failed', tenant: tenant.slug, error: error.name }));
    }));
  }
  return reply;
}

// Respuesta saliente FUERA del webhook (camino asíncrono del calendario). Texto libre
// es legal aquí: la ventana de 24 h la abrió el mensaje entrante del usuario. From =
// el To del webhook (la dirección del tenant). Credenciales de la subcuenta si existe
// — regla de oro de deliver(): los recursos de una subcuenta se operan con SUS credenciales.
export async function sendTwilioText(env, tenant, fromAddress, toAddress, body, mediaUrls = []) {
  if (String(fromAddress).startsWith('instagram:') || String(toAddress).startsWith('instagram:')) {
    return sendInstagramText(env, tenant, fromAddress, toAddress, body, mediaUrls);
  }
  const sub = tenant && tenant.twilio_subaccount_sid;
  const sid = sub || env.TWILIO_ACCOUNT_SID;
  const token = sub ? await twilioAuthTokenFor(env, tenant) : env.TWILIO_AUTH_TOKEN;
  if (!sid || !token) return { skipped: true, error: 'not_configured' };
  const form = new URLSearchParams({ From: fromAddress, To: toAddress, Body: waBody(body) });
  for (const url of mediaUrls) form.append('MediaUrl', url);
  const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: 'POST',
    headers: { Authorization: `Basic ${btoa(`${sid}:${token}`)}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form,
    signal: AbortSignal.timeout(8000),
  });
  return response.ok ? { ok: true } : { error: `twilio_${response.status}` };
}

// Plantilla aprobada hacia una conversación existente (retomar con la ventana cerrada).
// Mismo molde que sendTwilioText —credenciales de la subcuenta, From = el número por el
// que escribió el cliente— pero con ContentSid + ContentVariables en vez de Body.
export async function sendTwilioTemplate(env, tenant, fromAddress, toAddress, contentSid, variables) {
  const sub = tenant && tenant.twilio_subaccount_sid;
  const sid = sub || env.TWILIO_ACCOUNT_SID;
  const token = sub ? await twilioAuthTokenFor(env, tenant) : env.TWILIO_AUTH_TOKEN;
  if (!sid || !token) return { skipped: true, error: 'not_configured' };
  let response;
  try {
    response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: 'POST',
      headers: { Authorization: `Basic ${btoa(`${sid}:${token}`)}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ From: fromAddress, To: toAddress, ContentSid: contentSid, ContentVariables: variables }),
      signal: AbortSignal.timeout(8000),
    });
  } catch (_) { return { error: 'twilio_unreachable' }; }
  return response.ok ? { ok: true } : { error: `twilio_${response.status}` };
}

export function twiml(text, mediaUrls = []) {
  const content = mediaUrls.length ? `<Body>${escapeHtml(waBody(text))}</Body>${mediaUrls.map((url) => `<Media>${escapeHtml(url)}</Media>`).join('')}` : escapeHtml(waBody(text));
  return new Response(`<?xml version="1.0" encoding="UTF-8"?><Response><Message>${content}</Message></Response>`, { headers: { 'Content-Type': 'text/xml; charset=utf-8' } });
}
export async function handleTwilio(request, env, ctx, config) {
  const startedAt = Date.now();
  const raw = await request.text();
  const params = new URLSearchParams(raw);
  const object = {}; params.forEach((value, key) => { object[key] = value; });
  const accountSid = clean(params.get('AccountSid'), 40);
  const to = clean(params.get('To'), 80);
  if (!accountSid || !to) throw new HttpError(400, 'invalid_twilio_payload');
  // Twilio solo manda `whatsapp:` o `messenger:`. Cualquier otra cosa (incluidas las
  // direcciones internas `web:` y `pending:`) se rechaza aquí: una dirección interna
  // no puede recibir tráfico ni gastar una consulta a D1, ni con el token del padre.
  if (!ADDRESS_RE.test(to)) throw new HttpError(400, 'invalid_twilio_payload');

  // ORDEN: la firma depende del auth token de la cuenta que envía, y con subcuentas
  // ese token vive cifrado en la fila del tenant. Primero el tenant (por To, que es
  // único) y después la firma. Sin tenant o sin token NO se valida y NO se pasa:
  // nunca hay camino "pasa igualmente".
  const tenant = await tenantByAddress(env, to);
  if (!tenant) {
    ctx.waitUntil(alertUnknownTenant(env, to));
    throw new HttpError(404, 'unknown_tenant');
  }
  // La cuenta padre (los números de Velai) firma con el token del entorno. Cada
  // subcuenta de cliente, con el suyo. El token global NO sirve de respaldo para un
  // AccountSid ajeno: eso convertiría un despiste de configuración en un bypass.
  const isParent = Boolean(env.TWILIO_ACCOUNT_SID) && accountSid === env.TWILIO_ACCOUNT_SID;
  if (!isParent && tenant.twilio_subaccount_sid && tenant.twilio_subaccount_sid !== accountSid) {
    throw new HttpError(403, 'account_tenant_mismatch');
  }
  const authToken = isParent ? env.TWILIO_AUTH_TOKEN : await twilioAuthTokenFor(env, tenant);
  if (!authToken) {
    ctx.waitUntil(alertTenantMisconfigured(env, tenant, accountSid));
    throw new HttpError(403, 'twilio_auth_token_missing');
  }
  if (!await validTwilioSignature(authToken, request.url, object, request.headers.get('X-Twilio-Signature') || '')) {
    throw new HttpError(403, 'invalid_twilio_signature');
  }
  // Red APAGADA en «Plan y módulos» (REDES-PLAN.md): la página sigue conectada pero no se
  // atiende. 200 con TwiML vacío —un error haría que Twilio reintentara— sin IA, sin
  // conversación y sin lead. Tras la firma: una petición sin firmar no sondea qué está apagado.
  const red = REDES.find((k) => to.startsWith(`${k}:`));
  if (red && !await redActiva(env, tenant, red)) {
    console.log(JSON.stringify({ level: 'info', code: 'channel_disabled', tenant: tenant.slug, kind: red }));
    return new Response(EMPTY_TWIML, { headers: { 'Content-Type': 'text/xml; charset=utf-8' } });
  }
  // Twilio reintenta el webhook si la respuesta tarda o falla: sin dedupe, el mismo
  // mensaje se procesaba (y se pagaba al modelo) DOS veces. La clave se escribe ANTES
  // de llamar al modelo: si el modelo falla se pierde esa respuesta, pero nunca se
  // cobra doble. Solo tras validar la firma: una petición sin firmar no puede
  // envenenar el sid de un mensaje legítimo. Fail-open si KV cae (como el rate limit).
  const messageSid = clean(params.get('MessageSid') || params.get('SmsMessageSid'), 40);
  if (env.KV && messageSid) {
    const dedupeKey = `dedupe:twilio:${tenant.id}:${messageSid}`;
    try {
      if (await env.KV.get(dedupeKey)) {
        console.log(JSON.stringify({ level: 'info', code: 'twilio_duplicate_ignored', tenant: tenant.slug }));
        return new Response(EMPTY_TWIML, { headers: { 'Content-Type': 'text/xml; charset=utf-8' } });
      }
      await env.KV.put(dedupeKey, '1', { expirationTtl: 86400 });
    } catch (_) { /* mejor riesgo de duplicado que webhook caído */ }
  }
  const from = clean(params.get('From'), 80);
  let message = clean(params.get('Body'), 2000);
  const hasInboundMedia = Number(params.get('NumMedia') || 0) > 0;
  const unsupportedMedia = !message;
  if (!from) throw new HttpError(400, 'invalid_twilio_payload');
  // Botón del recordatorio de cita (SPEC-CONFIRMACIONES F1): camino determinista
  // ANTES de Vai — ni modelo ni estado de conversación deciden aquí. Solo con el
  // formato exacto conf:/canc: + UUID; cualquier otro ButtonPayload sigue como texto.
  // Así entran los botones de retomar_conversacion (ret:si/ret:no): como un mensaje
  // normal del cliente (Body = el texto del botón) que abre su ventana de 24 h.
  const buttonMatch = /^(conf|canc):([0-9a-f-]{36})$/i.exec(clean(params.get('ButtonPayload'), 60));
  if (buttonMatch && UUID_RE.test(buttonMatch[2])) {
    return handleReminderButton(env, ctx, tenant, from, to, buttonMatch[1].toLowerCase(), buttonMatch[2], message);
  }
  if (unsupportedMedia) message = '[Archivo recibido sin texto]';

  return handleInboundMessaging(config, env, ctx, tenant, { from, to, message, hasInboundMedia, unsupportedMedia, startedAt,
    channel: from.startsWith('messenger:') ? 'messenger' : 'whatsapp' });
}

// Autenticación y transporte se resuelven antes: el historial, tools y handoff son comunes.
async function handleInboundMessaging(config, env, ctx, tenant, input, respond = (text, media = []) =>
  text || media.length ? twiml(text, media) : new Response(EMPTY_TWIML, { headers: { 'Content-Type': 'text/xml; charset=utf-8' } })) {
  const { from, to, message, hasInboundMedia, unsupportedMedia, startedAt, channel } = input;

  // Historial en D1 (migración 0021), namespaceado por tenant: dos clientes distintos con
  // el mismo usuario final no comparten conversación. Y por SESIÓN de 72 h, no por vida
  // del teléfono: el panel enseña conversaciones discretas en vez de un hilo infinito.
  if (!env.DB) throw new HttpError(503, 'conversation_storage_not_configured');
  // `to` es la dirección del tenant a la que escribió el cliente final: es por la que
  // hay que responder desde el panel, no por tenants.twilio_from (migración 0023).
  const conv = await convLoad(env, tenant, channel, from, to);
  // Instagram confirma el envío por Graph antes de mostrar la respuesta en el hilo.
  // Un rechazo o resultado incierto conserva el entrante y el recibo needs_review.
  const appendInbound = async turns => {
    const saved = await convAppend(env, conv, channel === 'instagram' ? turns.filter(t => t.role === 'user') : turns);
    if (!saved && channel === 'instagram') throw new HttpError(503, 'conversation_storage_not_configured');
    return saved;
  };
  if (channel === 'instagram') {
    const transportRespond = respond;
    respond = async (text, media = []) => {
      const outgoing = instagramText(text);
      const response = await transportRespond(outgoing, media);
      if (outgoing && !await convAppend(env, conv, [{ role: 'assistant', content: outgoing }])) {
        throw new HttpError(503, 'conversation_storage_not_configured');
      }
      return response;
    };
  }
  // El agregado histórico conserva su utilidad para informes, pero ya no mezcla
  // Messenger con WhatsApp: la fuente del lead y la conversación usan el canal real.
  if (conv.isNew) ctx.waitUntil(recordConversation(env, tenant, channel));
  const consentReply = await eventConsentReply(env, tenant, conv, channel, from, message);
  if (consentReply) {
    await appendInbound([{ role: 'user', content: message }, { role: 'assistant', content: consentReply }]);
    return respond(consentReply);
  }
  const history = [...conv.messages, { role: 'user', content: message }].slice(-CONV_WINDOW);
  // La cuenta atrás de la toma de control vence AQUÍ además de en el cron: el cron corre
  // cada 5 min, así que si la persona vuelve a escribir y el plazo ya pasó, la IA le
  // contesta en este mismo mensaje en vez de hacerle esperar otra ventana del cron.
  if (conv.state === 'esperando' && graceExpired(conv.stateAt)) {
    conv.state = 'bot';
    try {
      await env.DB.prepare("UPDATE conversations SET state='bot', state_at=? WHERE id=? AND state='esperando'").bind(new Date().toISOString(), conv.id).run();
      if (env.KV) await env.KV.delete(`pause:${tenant.id}:${from}`);
    } catch (_) { /* si falla, la guarda de abajo mantiene al bot callado: es el lado seguro */ }
    console.log(JSON.stringify({ level: 'info', code: 'takeover_expired', tenant: tenant.slug, via: 'mensaje' }));
  }
  // Conversación en manos de una persona (o esperando a que alguien la tome): el mensaje se
  // guarda pero NO se contesta ni se llama al modelo — dos voces es peor que ninguna.
  // La clave `pause:` se consulta EN PARALELO al estado a propósito: mientras las dos
  // convivan, el fallo posible es «el bot se queda callado», nunca «el bot habla por encima
  // de una persona», y de eso se sale con el botón Reanudar de siempre.
  const humanoAlMando = ['esperando', 'humano'].includes(conv.state);
  if (humanoAlMando || (env.KV && await env.KV.get(`pause:${tenant.id}:${from}`))) {
    await appendInbound([{ role: 'user', content: message }]);
    console.log(JSON.stringify({ level: 'info', code: 'bot_paused', tenant: tenant.slug, state: conv.state }));
    return respond('');
  }
  const paymentProofReply = await eventPaymentProofReply(env, tenant, conv, hasInboundMedia);
  if (paymentProofReply) {
    await appendInbound([{ role: 'user', content: message }, { role: 'assistant', content: paymentProofReply }]);
    return respond(paymentProofReply);
  }
  if (unsupportedMedia) {
    const reply = 'Todavía no puedo leer fotos, documentos ni notas de voz. Escríbeme tu consulta en texto y te ayudo.';
    await appendInbound([{ role: 'user', content: message }, { role: 'assistant', content: reply }]);
    return respond(reply);
  }
  const hayAsesor = await advisorAvailable(env, tenant);
  const cal = await tenantCalendar(env, tenant);
  const media = channel === 'instagram' ? [] : await tenantMedia(env, tenant, channel);
  if (!cal && !media.length) {
    const raw = await callAnthropic(env, { model: 'claude-sonnet-4-6', max_tokens: WA_MAX_TOKENS, system: systemWithHandoff(config, tenant, hayAsesor), messages: history }, { tenant, retries: 0, timeoutMs: 10000, closing: 'equipo', bodyLimit: WA_BODY_LIMIT });
    return respond(await settleTwilioReply(config, env, ctx, tenant, from, message, conv, raw));
  }
  const meta = { channel, conversationKey: from, defaultPhone: normalizePhone(from.replace(/^whatsapp:/i, '')) };
  const tools = [...(cal ? calendarTools(cal, Boolean(bookingOrigin(env))) : []), ...mediaTools(media.length > 0)];
  const executor = mediaExecutor(env, tenant, meta, conv, cal ? calendarExecutor(env, tenant, cal, meta) : null);
  let payload = { model: 'claude-sonnet-4-6', max_tokens: WA_TOOL_MAX_TOKENS, system: mediaSystem(cal ? calendarSystem(config, tenant, cal, hayAsesor) : systemWithHandoff(config, tenant, hayAsesor), media), messages: history };
  const waOpts = { tenant, retries: 0, timeoutMs: media.length ? 8000 : 10000, closing: cal ? 'cita' : 'equipo', bodyLimit: WA_BODY_LIMIT };
  let first = await callAnthropicRaw(env, { ...payload, tools }, waOpts);
  // Solo adjuntos: una segunda llamada síncrona acotada al presupuesto del webhook.
  // Si aparecen otras tools, continúa el mismo estado en el camino asíncrono.
  const uses = (first.content || []).filter((b) => b.type === 'tool_use');
  if (first.stop_reason === 'tool_use' && uses.length && uses.every((u) => u.name === 'enviar_archivo') && Date.now() - startedAt < 8500) {
    const results = [];
    for (const use of uses) {
      try { results.push({ type: 'tool_result', tool_use_id: use.id, content: await executor(use.name, use.input) }); }
      catch (_) { results.push({ type: 'tool_result', tool_use_id: use.id, content: '{"error":"herramienta_no_disponible"}', is_error: true }); }
    }
    payload = { ...payload, messages: [...history, { role: 'assistant', content: first.content }, { role: 'user', content: results }] };
    try { first = await callAnthropicRaw(env, { ...payload, tools }, { ...waOpts, timeoutMs: Math.max(500, Math.min(4000, 12000 - (Date.now() - startedAt))) }); }
    catch (_) { first = { stop_reason: 'end_turn', content: [{ type: 'text', text: meta.attachment ? `Te comparto ${meta.attachment.name}.` : 'No he podido consultar el archivo ahora mismo. Inténtalo de nuevo en un momento.' }] }; }
  }
  if (first.stop_reason !== 'tool_use') {
    const raw = settleReply(first, waOpts, contentText(first)) || (meta.attachment ? `Te comparto ${meta.attachment.name}.` : '¿En qué más puedo ayudarte?');
    const reply = await settleTwilioReply(config, env, ctx, tenant, from, message, conv, raw, meta.attachment);
    await noteMediaSent(env, tenant, meta.attachment);
    return respond(reply, meta.attachment ? [meta.attachment.url] : []);
  }
  const finishTools = (async () => {
    const raw = withManageLink(await runToolLoop(env, payload, tools, executor, { ...waOpts, timeoutMs: 5000 }, first)
      || (meta.attachment ? `Te comparto ${meta.attachment.name}.` : 'No he podido completar la consulta ahora mismo; el equipo te escribe enseguida.'), meta);
    if (!meta.attachment) {
      const reply = await settleTwilioReply(config, env, ctx, tenant, from, message, conv, raw);
      if (reply) {
        if (channel === 'instagram') { await respond(reply); return; }
        const sent = await sendTwilioText(env, tenant, to, from, reply);
        if (!sent.ok) {
          console.log(JSON.stringify({ level: 'error', code: 'calendar_reply_failed', tenant: tenant.slug, error: sent.error || 'skipped' }));
        }
      }
      return;
    }
    const outgoing = raw.replace(WANTS_HUMAN, '').trim();
    const sent = await sendTwilioText(env, tenant, to, from, outgoing, meta.attachment ? [meta.attachment.url] : []);
    if (!sent.ok) {
      console.log(JSON.stringify({ level: 'error', code: meta.attachment ? 'media_send_failed' : 'calendar_reply_failed', tenant: tenant.slug, error: sent.error || 'skipped' }));
      if (meta.attachment) {
        const fallback = 'No he podido adjuntar el archivo ahora mismo. El equipo puede ayudarte a conseguirlo.';
        const retried = await sendTwilioText(env, tenant, to, from, fallback);
        if (retried.ok) await settleTwilioReply(config, env, ctx, tenant, from, message, conv, fallback);
      }
      return;
    }
    await settleTwilioReply(config, env, ctx, tenant, from, message, conv, raw, meta.attachment);
    await noteMediaSent(env, tenant, meta.attachment);
  })();
  // El recibo de Instagram sólo se completa después de resolver también las tools.
  if (channel === 'instagram') await finishTools;
  else ctx.waitUntil(finishTools.catch((error) => console.log(JSON.stringify({ level: 'error', code: meta.attachment ? 'media_send_failed' : 'calendar_reply_failed', tenant: tenant.slug, error: error.name }))));
  return respond('');
}

export async function handleInstagramMessage(config, tenant, event, env, ctx) {
  if (!await redActiva(env, tenant, 'instagram')) return;
  const from = `instagram:${event.senderId}`, to = `instagram:${event.accountId}`;
  return handleInboundMessaging(config, env, ctx, tenant, {
    from, to, message: event.text || '[Archivo recibido sin texto]', channel: 'instagram',
    hasInboundMedia: event.hasMedia, unsupportedMedia: !event.text, startedAt: Date.now(),
  }, async (text, media = []) => {
    if (text) {
      const sent = await sendInstagramText(env, tenant, to, from, text, media);
      if (!sent.ok) throw new HttpError(502, sent.error);
    }
    return new Response(null, { status: 200 });
  });
}

export function decodeBase64Url(value) {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.length / 4) * 4, '=');
  return Uint8Array.from(atob(normalized), (char) => char.charCodeAt(0));
}

export function leadFilters(url) {
  const clauses = ['1=1']; const values = [];
  const status = clean(url.searchParams.get('status'), 20);
  if (status && STATUSES.has(status)) { clauses.push('l.status = ?'); values.push(status); }
  const source = clean(url.searchParams.get('source'), 80);
  if (source) { clauses.push('l.source = ?'); values.push(source); }
  const notification = clean(url.searchParams.get('notification'), 20);
  if (['pending', 'sent', 'failed', 'skipped'].includes(notification)) {
    clauses.push('EXISTS (SELECT 1 FROM lead_notifications nf WHERE nf.lead_id=l.id AND nf.status=?)');
    values.push(notification);
  }
  const tenant = clean(url.searchParams.get('tenant'), 40);
  if (tenant && UUID_RE.test(tenant)) { clauses.push('l.tenant_id = ?'); values.push(tenant); }
  const query = clean(url.searchParams.get('q'), 100);
  if (query) { clauses.push('(l.name LIKE ? OR l.whatsapp LIKE ? OR l.sector LIKE ? OR l.source LIKE ?)'); values.push(...Array(4).fill(`%${query}%`)); }
  const from = clean(url.searchParams.get('from'), 30);
  if (from) { clauses.push('l.created_at >= ?'); values.push(from); }
  const to = clean(url.searchParams.get('to'), 30);
  // Una fecha suelta (input type=date) debe incluir el día completo frente al ISO almacenado.
  if (to) { clauses.push('l.created_at <= ?'); values.push(/^\d{4}-\d{2}-\d{2}$/.test(to) ? `${to}T23:59:59.999Z` : to); }
  return { sql: clauses.join(' AND '), values };
}

// Filtros de la vista Conversaciones. Alias `c.` — el aislamiento por tenant NO se
// construye aquí, lo pone scopeClause(scope, 'c') en el endpoint.
export function convFilters(url) {
  const clauses = ['1=1']; const values = [];
  const channel = clean(url.searchParams.get('channel'), 20);
  // Instagram entra en la lista aunque el canal no exista aún: el panel pinta su chip a 0
  // y filtrar por él tiene que devolver VACÍO, no «todas» — que es lo que pasaba cuando el
  // parámetro se ignoraba en silencio.
  if (['web', 'whatsapp', 'messenger', 'instagram'].includes(channel)) { clauses.push('c.channel = ?'); values.push(channel); }
  const tenant = clean(url.searchParams.get('tenant'), 40);
  if (tenant && UUID_RE.test(tenant)) { clauses.push('c.tenant_id = ?'); values.push(tenant); }
  const from = clean(url.searchParams.get('from'), 30);
  if (from) { clauses.push('c.last_at >= ?'); values.push(from); }
  const to = clean(url.searchParams.get('to'), 30);
  // Una fecha suelta (input type=date) debe incluir el día completo frente al ISO almacenado.
  if (to) { clauses.push('c.last_at <= ?'); values.push(/^\d{4}-\d{2}-\d{2}$/.test(to) ? `${to}T23:59:59.999Z` : to); }
  // Buscador de la bandeja (rediseño 2026-08-27): por PERSONA (nombre del lead) o por
  // número/identificador. NO entra en el texto de los mensajes: eso obligaría a recorrer
  // conv_messages en cada tecla. El número se compara en crudo porque en D1 se guarda sin
  // espacios («whatsapp:+34622418807») y en el panel se lee con ellos.
  const q = clean(url.searchParams.get('q'), 60);
  if (q) {
    const like = (v) => `%${v.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    const bare = q.replace(/[^0-9a-zA-Z]/g, '');
    clauses.push(`(l.name LIKE ? ESCAPE '\\'${bare ? ` OR c.external_id LIKE ? ESCAPE '\\'` : ''})`);
    values.push(like(q));
    if (bare) values.push(like(bare));
  }
  const lead = clean(url.searchParams.get('lead'), 4);
  if (lead === 'si') clauses.push('c.lead_id IS NOT NULL');
  if (lead === 'no') clauses.push('c.lead_id IS NULL');
  // «Lo que el bot no supo contestar» — el filtro que convierte la lista en plan de
  // acción, y el germen de la pantalla de H2 §2.
  if (url.searchParams.get('sinResolver') === '1') clauses.push('c.unanswered > 0');
  // Las DEMOS son juego de rol comercial de Velai, no conversaciones del negocio: fuera
  // por defecto, o la tasa de captura y los recuentos del panel mienten.
  if (url.searchParams.get('demo') !== '1') clauses.push("c.demo = ''");
  return { sql: clauses.join(' AND '), values };
}

export function csvCell(value) {
  const text = String(value ?? '');
  // Prefijo ' contra inyección de fórmulas al abrir el CSV en Excel/Sheets.
  const guarded = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return `"${guarded.replace(/"/g, '""')}"`;
}

// Datos administrativos: nunca cacheables (ni en el navegador ni en proxies).
export const NO_STORE = { 'Cache-Control': 'no-store' };

// La serie del gráfico rellena los días vacíos con 0 EN EL SERVIDOR: si no, el
// gráfico comprime el eje y miente sobre la distribución.
export function fillSeries(rows, days) {
  const byDay = new Map(rows.map((r) => [r.d, r.n]));
  const out = [];
  const today = new Date();
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(today.getTime() - i * 86400000).toISOString().slice(0, 10);
    out.push({ d, n: byDay.get(d) || 0 });
  }
  return out;
}

// ── Aprovisionamiento de Twilio desde el panel (PR 6) ────────────────────────
// Cerrojo para la ventana entre la llamada a Twilio y el UPDATE en D1: dos clics
// simultáneos no deben crear dos subcuentas (en Twilio no se borran, se cierran).
async function provisionLock(env, tenantId, step) {
  if (!env.KV) return true;
  const key = `provision:${tenantId}:${step}`;
  try {
    if (await env.KV.get(key)) return false;
    await env.KV.put(key, '1', { expirationTtl: 60 });
  } catch (_) {}
  return true;
}

export const PANEL_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Cada alta y baja de usuario deja rastro con actor Y rol (SPEC-USUARIOS §B.2): un
// cliente tocando su acceso tiene que poder distinguirse de Velai haciéndolo.
// La puerta de Access (grupo «Clientes Velai») se reconstruye desde D1 tras CADA
// alta/baja: el include del grupo es sustitución completa. D1 primero, Cloudflare
// después — si el PUT falla, la fila ya está y el estado devuelto es 'pendiente' con
// log + alerta: el único estado incoherente tiene que verse, no adivinarse. Sin
// CF_API_TOKEN o sin grupo, 'manual' (la puerta se gestiona en el dashboard).
// No hay cerrojo: el PUT reescribe la lista COMPLETA leída tras la escritura propia,
// así que dos operaciones simultáneas convergen con la siguiente sincronización.
// Igual que la puerta de clientes, pero para el grupo «Admins Velai»: la lista se
// reconstruye desde env (raíz, SIEMPRE presentes — redundancia sobre la política
// «Equipo Velai» del dashboard, que el worker no toca) + admin_users. Un PUT fallido
// no pierde la fila: gate 'pendiente' + log + alerta.
export async function syncAdminGate(env, ctx) {
  const cfEnv = await withCfToken(env);
  if (!cloudflareConfigured(cfEnv) || !cfEnv.CF_ADMIN_GROUP_ID) return 'manual';
  try {
    const rows = (await env.DB.prepare('SELECT email FROM admin_users ORDER BY email').all()).results || [];
    const emails = [...new Set([...envAdmins(env), ...rows.map((r) => r.email)])];
    await syncAdminGroup(cfEnv, emails);
    return 'sincronizado';
  } catch (error) {
    console.log(JSON.stringify({ level: 'error', code: 'admin_policy_desync', error: String(error.message || error) }));
    ctx.waitUntil(sendTelegramText(env, '⚠️ <b>Velai</b>: la política de admins de Access no se pudo sincronizar tras un alta/baja de admin. La fila en D1 está bien; repetir la operación o revisar CF_API_TOKEN.').catch(() => {}));
    return 'pendiente';
  }
}

export async function syncPanelGate(env, ctx) {
  const cfEnv = await withCfToken(env);
  if (!cloudflareConfigured(cfEnv) || !cfEnv.CF_ACCESS_GROUP_ID) return 'manual';
  try {
    const rows = (await env.DB.prepare('SELECT email FROM tenant_users ORDER BY email').all()).results || [];
    await syncAccessGroup(cfEnv, rows.map((r) => r.email));
    return 'sincronizado';
  } catch (error) {
    console.log(JSON.stringify({ level: 'error', code: 'access_group_desync', error: String(error.message || error) }));
    ctx.waitUntil(sendTelegramText(env, '⚠️ <b>Velai</b>: el grupo de Access «Clientes Velai» no se pudo sincronizar tras un alta/baja de usuario. La fila en D1 está bien; repetir la operación o revisar CF_API_TOKEN.').catch(() => {}));
    return 'pendiente';
  }
}

export async function panelUserAudit(env, ctx, tenantId, actor, role, note) {
  await env.DB.prepare('INSERT INTO tenant_versions (tenant_id,actor_email,field,previous_value,note,created_at) VALUES (?,?,?,?,?,?)')
    .bind(tenantId, actor, 'users', null, `${note} (rol ${role})`, new Date().toISOString()).run();
  ctx.waitUntil(sendTelegramText(env, `👤 <b>${escapeHtml(actor)}</b> · ${escapeHtml(note)}`).catch(() => {}));
}

// Recibe el tenant entero (no solo el id): el aviso de Telegram DEBE decir de qué
// cliente es el paso — Juan recibió «token recuperado (adopción)» sin saber de quién.
async function provisionAudit(env, ctx, tenant, actor, note) {
  const now = new Date().toISOString();
  await env.DB.prepare('INSERT INTO tenant_versions (tenant_id,actor_email,field,previous_value,note,created_at) VALUES (?,?,?,?,?,?)')
    .bind(tenant.id, actor, 'provision', null, note, now).run();
  ctx.waitUntil(sendTelegramText(env, `🛠 <b>${escapeHtml(tenant.name)}</b> (${escapeHtml(tenant.slug)}) · ${escapeHtml(note)}\n<i>${escapeHtml(actor)}</i>`).catch(() => {}));
}

// Twilio respondió OK pero D1 no guardó: recurso huérfano con su token perdido.
// Es el único fallo que no se arregla solo — SID al log y alerta para reconciliar.
async function provisionOrphan(env, ctx, tenant, resource, sid, error) {
  console.log(JSON.stringify({ level: 'error', code: 'provision_orphan', tenant: tenant.slug, resource, sid, error: error.code || error.name }));
  ctx.waitUntil(sendTelegramText(env, `🚨 <b>Velai</b>: ${escapeHtml(resource)} <code>${escapeHtml(sid)}</code> creado en Twilio para <b>${escapeHtml(tenant.name)}</b> pero D1 no lo guardó. Reconciliar a mano.`).catch(() => {}));
  throw new HttpError(500, 'provision_orphan');
}

// TwilioError (y cualquier error tipado con status+code) no es HttpError: sin este
// duck-typing, TODO fallo de la API de Twilio salía al panel como «server_error» sin
// pista (así se perdió el fallo real del primer sender/sync de gogestion). Los 500
// auténticos registran además el mensaje real para no volver a diagnosticar a ciegas.
function errorResponseParts(error) {
  const typed = error instanceof HttpError || (Number.isInteger(error && error.status) && typeof (error && error.code) === 'string');
  const status = typed ? error.status : 500;
  const code = typed ? error.code : 'server_error';
  // El why solo aparece cuando existe: añadir la clave con undefined rompe el deepEqual
  // del contrato de esta función, que está fijado por test desde el arreglo de Twilio.
  const why = typed && error.why ? { why: error.why } : {};
  return { status, code, ...why, detail: { ...(status >= 500 ? { error: String((error && error.message) || error).slice(0, 200) } : {}), ...why } };
}

export async function handleProvision(request, env, ctx, tenantId, step, actor) {
  if (!env.DB) throw new HttpError(503, 'lead_storage_not_configured');
  const tenant = await env.DB.prepare('SELECT * FROM tenants WHERE id=?').bind(tenantId).first();
  if (!tenant) throw new HttpError(404, 'not_found');
  if (!step && request.method === 'GET') {
    return json({
      subaccount: { sid: tenant.twilio_subaccount_sid, hasToken: !!tenant.twilio_auth_token_enc },
      template: { sid: tenant.lead_template_sid, status: tenant.lead_template_status },
      sender: { sid: tenant.sender_sid, status: tenant.sender_status },
      provisioned_at: tenant.provisioned_at,
      // La API de Twilio no configura topes de gasto: el panel avisa hasta ponerlo a mano.
      warnings: tenant.twilio_subaccount_sid ? ['Configura el tope de gasto de la subcuenta en la consola de Twilio (la API no lo permite).'] : [],
    }, 200, NO_STORE);
  }
  if (!step || request.method !== 'POST') throw new HttpError(405, 'method_not_allowed');
  // Rate limit por actor: cada llamada crea recursos facturables.
  if (await rateLimited(env, actor, 'provision', 5)) throw new HttpError(429, 'rate_limited');
  if (!await provisionLock(env, tenantId, step)) throw new HttpError(409, 'provision_in_progress');
  // El cerrojo se libera SIEMPRE al terminar (éxito o fallo): un OTP mal escrito no
  // puede dejar "ese paso ya está en curso" durante un minuto sin nada en curso.
  try {
    return await runProvisionStep(request, env, ctx, tenant, tenantId, step, actor);
  } finally {
    if (env.KV) { try { await env.KV.delete(`provision:${tenantId}:${step}`); } catch (_) {} }
  }
}

// Perfil de negocio del sender a partir de la marca de la FICHA (una sola fuente para
// widget web y WhatsApp). El display name se relee y se reenvía intacto: la API lo exige
// en el cuerpo y cambiarlo dispara una revisión de Meta.
async function applySenderProfile(env, tenant, credentials) {
  const current = await fetchSender(credentials, tenant.sender_sid);
  const webs = [];
  try {
    const origins = JSON.parse(tenant.web_origins || '[]');
    const first = (Array.isArray(origins) ? origins : []).find((o) => /^https:\/\//.test(o) && !/^https:\/\/www\./.test(o)) || (Array.isArray(origins) ? origins[0] : null);
    if (first) webs.push({ website: first, label: 'Web' });
  } catch (_) { /* web_origins corrupto no bloquea el perfil */ }
  // MÍNIMO y saneado: reenviar el perfil entero del GET metía campos que la API de
  // escritura NO acepta y Twilio contestaba 63100 (validación) sin decir cuál — le pasó
  // al perfil de Diálogos. Solo van los campos que queremos, más el nombre intacto.
  const profile = { name: (current.profile && current.profile.name) || tenant.brand_name || tenant.name };
  const about = clean(tenant.brand_name || tenant.name, 139);
  if (about) profile.about = about;
  const description = clean(tenant.greeting || tenant.brand_name || tenant.name, 512);
  if (description) profile.description = description;
  // La imagen de WhatsApp puede ser distinta de la del widget (Juan, 2026-08-24): se
  // recorta en círculo y pide 640x640, así que muchos negocios quieren el isotipo aquí
  // y el logotipo completo en la web. Sin imagen propia, se usa la del widget.
  const waLogo = tenant.logo_wa_url || tenant.logo_url;
  if (waLogo && /^https:\/\//.test(waLogo)) profile.logo_url = waLogo;
  if (webs.length) profile.websites = webs;
  await updateSenderProfile(credentials, tenant.sender_sid, profile);
  return { logo: !!profile.logo_url, websites: webs.length, description: !!profile.description };
}

// Empuja la marca al perfil de WhatsApp y DEJA CONSTANCIA del resultado: sin este
// registro un fallo en segundo plano es invisible (Diálogos se quedó sin foto sin que
// nada lo dijera). Nunca lanza: el llamante decide si el fallo importa.
export async function pushSenderProfile(env, tenant) {
  const at = new Date().toISOString();
  const note = async (data) => { if (env.KV) { try { await env.KV.put(`waprof:${tenant.id}`, JSON.stringify({ at, ...data }), { expirationTtl: 30 * 86400 }); } catch (_) {} } };
  if (!tenant.sender_sid || !tenant.twilio_subaccount_sid) return { skipped: true, error: 'sender_required' };
  try {
    const token = await twilioAuthTokenFor(env, tenant);
    if (!token) { await note({ ok: false, error: 'twilio_auth_token_missing' }); return { error: 'twilio_auth_token_missing' }; }
    const applied = await applySenderProfile(env, tenant, { sid: tenant.twilio_subaccount_sid, token });
    console.log(JSON.stringify({ level: 'info', code: 'sender_profile_synced', tenant: tenant.slug }));
    await note({ ok: true, logo: applied.logo });
    return { ok: true, applied };
  } catch (error) {
    const detail = clean(String(error.message || error), 80);
    const why = clean(String(error.detail || ''), 160);   // el «message» de Twilio: qué campo falla
    console.log(JSON.stringify({ level: 'warn', code: 'sender_profile_sync_failed', tenant: tenant.slug, error: detail, why }));
    await note({ ok: false, error: detail, why });
    return { error: detail, why };
  }
}

// Crea en Twilio una plantilla NUEVA de un kind del REGISTRO (otra pareja de botones
// y/o otro texto) y la somete a Meta. Dos caminos, y el porqué:
//  · si el tenant ya tiene una plantilla APROBADA, la nueva entra como REVISIÓN
//    (revision_*, 0047): la aprobada sigue enviándose mientras Meta revisa, y el poll la
//    promueve al aprobarse — nunca hay un hueco sin confirmaciones ni recordatorios;
//  · si no la tiene (nunca creada, pendiente o rechazada), la nueva ocupa la fila
//    principal como antes (upsert pending) — no hay nada aprobado que preservar.
// Lo que no se pide se conserva: cambiar el texto mantiene los botones vigentes y
// cambiar los botones mantiene el texto. El nombre en Meta lleva sufijo de revisión:
// es único por WABA. La plantilla vieja queda en Twilio (histórico y rollback manual).
// Las credenciales se comprueban ANTES de tocar nada: sin subcuenta o sin token, el
// error sale limpio y no se aplicó nada.
export async function submitTemplateRevision(env, ctx, tenant, def, cambio, actor) {
  if (!tenant.twilio_subaccount_sid) throw new HttpError(400, 'subaccount_required');
  const token = await twilioAuthTokenFor(env, tenant);
  if (!token) throw new HttpError(400, 'twilio_auth_token_missing');
  const credentials = { sid: tenant.twilio_subaccount_sid, token };
  const actual = await tenantTemplate(env, tenant.id, def.kind);
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  let opcionesActuales = null;
  try { opcionesActuales = actual && actual.opciones ? JSON.parse(actual.opciones) : null; } catch (_) {}
  const pareja = cambio.pareja
    || (def.botones ? (def.botones.find((b) => b.id === (opcionesActuales && opcionesActuales.botones)) || def.botones.find((b) => b.id === def.botonesDefault) || null) : null);
  const texto = cambio.texto !== undefined ? cambio.texto : (actual && actual.texto) || null;
  const opcionesJson = pareja ? JSON.stringify({ botones: pareja.id, textos: { confirmar: pareja.confirmar, cancelar: pareja.cancelar } }) : null;
  const comoRevision = Boolean(actual && actual.sid && actual.status === 'approved');
  const { contentSid } = await createContentTemplate(credentials, def.content(tenant.slug, tenant.name, pareja, texto));
  try {
    await submitTemplateApproval(credentials, contentSid, nombreRevision(def, tenant.slug, nowMs), def.categoria);
    if (comoRevision) {
      await env.DB.prepare(`UPDATE tenant_templates SET revision_sid=?, revision_status='pending', revision_texto=?, revision_opciones=?,
        revision_motivo=NULL, revision_at=?, updated_at=? WHERE tenant_id=? AND kind=?`)
        .bind(contentSid, texto, opcionesJson, now, now, tenant.id, def.kind).run();
    } else {
      await env.DB.prepare(`INSERT INTO tenant_templates (tenant_id,kind,sid,status,opciones,categoria,texto,created_at,updated_at)
        VALUES (?,?,?,'pending',?,NULL,?,?,?)
        ON CONFLICT(tenant_id,kind) DO UPDATE SET sid=excluded.sid, status='pending', opciones=excluded.opciones, categoria=NULL,
          texto=excluded.texto, revision_sid=NULL, revision_status=NULL, revision_texto=NULL, revision_opciones=NULL, revision_motivo=NULL, revision_at=NULL,
          updated_at=excluded.updated_at`)
        .bind(tenant.id, def.kind, contentSid, opcionesJson, texto, now, now).run();
    }
  } catch (error) {
    if (error instanceof HttpError) throw error;
    await provisionOrphan(env, ctx, tenant, `plantilla ${def.kind} (${comoRevision ? 'revisión' : 'recreación'})`, contentSid, error);
  }
  const que = [cambio.pareja ? `botones «${pareja.confirmar}»/«${pareja.cancelar}»` : null, cambio.texto !== undefined ? 'texto nuevo' : null].filter(Boolean).join(' y ');
  await provisionAudit(env, ctx, tenant, actor,
    `plantilla ${def.approvalName(tenant.slug)} ${comoRevision ? 'en REVISIÓN (la aprobada sigue activa)' : 'RECREADA'} (${contentSid}) con ${que || 'los mismos datos'} — nueva revisión de Meta`);
  return { sid: contentSid, modo: comoRevision ? 'revision' : 'principal' };
}

// El camino de la aprobación de una solicitud de botones del cliente.
export async function recreateTemplateWithOptions(env, ctx, tenant, def, pareja, actor) {
  return (await submitTemplateRevision(env, ctx, tenant, def, { pareja }, actor)).sid;
}

async function runProvisionStep(request, env, ctx, tenant, tenantId, step, actor) {
  const now = new Date().toISOString();

  // Sincroniza los hostnames del widget de Turnstile con la allowlist real (entorno +
  // web_origins de TODOS los tenants activos, reconstruida desde D1). Es idempotente:
  // el mismo botón ES la reconciliación. No requiere subcuenta de Twilio.
  if (step === 'domains') {
    const cfEnv = await withCfToken(env);
    if (!cloudflareConfigured(cfEnv)) throw new HttpError(503, 'cloudflare_api_not_configured');
    // Turnstile admite MÁXIMO 10 dominios por widget (verificado: la API rechazó 12 con
    // "too many values") y cubre los subdominios de los listados automáticamente: se
    // sincronizan solo los apex — www.x.com se pliega en x.com sin perder cobertura.
    const apexes = [...new Set((await allowedOrigins(env)).map((o) => { try { return new URL(o).hostname.replace(/^www\./, ''); } catch (_) { return ''; } }).filter(Boolean))];
    // Y por lo mismo se pliega CUALQUIER subdominio, no solo www: citas.hirevai.com ya
    // viaja dentro de hirevai.com, y cada entrada redundante gastaba uno de los 10 huecos.
    const hosts = apexes.filter((h) => !apexes.some((otro) => otro !== h && h.endsWith(`.${otro}`)));
    if (hosts.length > 10) throw new HttpError(400, 'turnstile_domains_limit');
    try {
      await syncTurnstileDomains(cfEnv, hosts);
    } catch (error) {
      // El estado incoherente peligroso: D1 ya acepta el origen pero Turnstile no
      // emitiría token para ese hostname («No pude verificar que eres humano»).
      console.log(JSON.stringify({ level: 'error', code: 'turnstile_sync_failed', error: String(error.message || error) }));
      ctx.waitUntil(sendTelegramText(env, `⚠️ <b>Velai</b>: el PUT a Turnstile falló al sincronizar dominios para <b>${escapeHtml(tenant.name)}</b>. D1 acepta el origen pero Turnstile no emitirá token: reintentar «Sincronizar Turnstile» o revisar CF_API_TOKEN.`).catch(() => {}));
      throw new HttpError(502, 'turnstile_sync_failed');
    }
    await provisionAudit(env, ctx, tenant, actor, `Turnstile sincronizado desde D1: ${hosts.length} hostnames`);
    return json({ ok: true, hostnames: hosts.length }, 200, NO_STORE);
  }

  if (step === 'subaccount') {
    // CREAR-O-ADOPTAR (pedido de Juan, 2026-08-22, tras topar con la subcuenta vieja
    // de gogestion): (a) SID en la fila sin token → se recupera el token de Twilio y
    // se cifra, sin pegar nada a mano; (b) sin SID pero ya existe cliente-<slug> en
    // Twilio → se ADOPTA en vez de duplicar; (c) solo se crea si no hay nada.
    if (tenant.twilio_subaccount_sid && tenant.twilio_auth_token_enc) throw new HttpError(409, 'already_provisioned');
    if (!env.TWILIO_ACCOUNT_SID || !env.TWILIO_AUTH_TOKEN) throw new HttpError(503, 'twilio_not_configured');
    // La KEK se comprueba ANTES de gastar dinero: si no puede cifrar, no se crea nada
    // (una subcuenta no se borra, solo se cierra con eliminación a 30 días).
    try { await encryptSecret(env, tenantId, 'probe'); }
    catch (_) { throw new HttpError(503, 'kek_not_configured'); }
    if (tenant.twilio_subaccount_sid) {
      // (a) recuperar el token de la subcuenta ya anotada en la fila
      const found = await fetchSubaccount(env, tenant.twilio_subaccount_sid);
      if (!found || !found.authToken || found.status !== 'active') throw new HttpError(400, 'subaccount_unusable');
      const enc = await encryptSecret(env, tenantId, found.authToken);
      await env.DB.prepare('UPDATE tenants SET twilio_auth_token_enc=?, updated_at=? WHERE id=? AND twilio_auth_token_enc IS NULL')
        .bind(enc, now, tenantId).run();
      await invalidateTenantCache(env, [tenant]);
      await provisionAudit(env, ctx, tenant, actor, `token de la subcuenta ${found.sid} recuperado de Twilio y cifrado (adopción)`);
      return json({ ok: true, sid: found.sid, adopted: true }, 200, NO_STORE);
    }
    const existing = await findSubaccountByName(env, `cliente-${tenant.slug}`);
    if (existing && existing.authToken) {
      // (b) adoptar la subcuenta preexistente con ese nombre — cero duplicados
      const enc = await encryptSecret(env, tenantId, existing.authToken);
      const res = await env.DB.prepare('UPDATE tenants SET twilio_subaccount_sid=?, twilio_auth_token_enc=?, provisioned_at=?, updated_at=? WHERE id=? AND twilio_subaccount_sid IS NULL')
        .bind(existing.sid, enc, now, now, tenantId).run();
      if (!res.meta.changes) throw new HttpError(409, 'already_provisioned');
      await invalidateTenantCache(env, [tenant]);
      await provisionAudit(env, ctx, tenant, actor, `subcuenta preexistente ${existing.sid} (cliente-${tenant.slug}) adoptada con su token cifrado`);
      return json({ ok: true, sid: existing.sid, adopted: true }, 200, NO_STORE);
    }
    const created = await createSubaccount(env, `cliente-${tenant.slug}`);
    let encrypted = null;
    try { encrypted = await encryptSecret(env, tenantId, created.authToken); }
    catch (error) { await provisionOrphan(env, ctx, tenant, 'subcuenta', created.sid, error); }
    try {
      // La idempotencia la impone D1 (WHERE … IS NULL), no el cerrojo de KV: dos
      // peticiones simultáneas no pueden pisarse el SID/token la una a la otra.
      const res = await env.DB.prepare(`UPDATE tenants SET twilio_subaccount_sid=?, twilio_auth_token_enc=?,
        provisioned_at=?, updated_at=? WHERE id=? AND twilio_subaccount_sid IS NULL`)
        .bind(created.sid, encrypted, now, now, tenantId).run();
      if (!res.meta.changes) await provisionOrphan(env, ctx, tenant, 'subcuenta (carrera)', created.sid, new Error('already_provisioned'));
    } catch (error) {
      if (error instanceof HttpError) throw error;
      await provisionOrphan(env, ctx, tenant, 'subcuenta', created.sid, error);
    }
    await invalidateTenantCache(env, [tenant]);
    await provisionAudit(env, ctx, tenant, actor, `subcuenta ${created.sid} creada (token cifrado en el acto)`);
    return json({ ok: true, sid: created.sid }, 201, NO_STORE);
  }

  // Los pasos siguientes operan recursos DE la subcuenta: credenciales DE la subcuenta.
  if (!tenant.twilio_subaccount_sid) throw new HttpError(400, 'subaccount_required');
  const token = await twilioAuthTokenFor(env, tenant);
  if (!token) throw new HttpError(400, 'twilio_auth_token_missing');
  const credentials = { sid: tenant.twilio_subaccount_sid, token };

  // REENVIAR a aprobación una plantilla que ya existe en Twilio. Descubierto con gogestión
  // (2026-08-24): Twilio aceptó el submit —quedó su línea de auditoría— pero la WABA de Meta
  // tenía CERO plantillas, así que el `pending` de la fila era una espera que no iba a
  // resolverse jamás. Y el paso 2 lanza 409 si ya hay SID, con lo que el panel te dejaba
  // atascado justo cuando había que reintentar. Devuelve el crudo: si Twilio rechaza el
  // reenvío (duplicado, categoría, nombre), el motivo se ve en vez de deducirse.
  if (step === 'template/resubmit') {
    if (!tenant.lead_template_sid) throw new HttpError(400, 'template_required');
    let sent = null; let error = null;
    try {
      sent = await submitTemplateApproval(credentials, tenant.lead_template_sid, `nuevo_lead_${tenant.slug}`);
    } catch (e) {
      if (e instanceof HttpError) throw e;
      error = clean(e.message, 120);
    }
    if (!error) {
      await env.DB.prepare("UPDATE tenants SET lead_template_status='pending', updated_at=? WHERE id=?").bind(now, tenantId).run();
      await invalidateTenantCache(env, [tenant]);
    }
    await provisionAudit(env, ctx, tenant, actor,
      `plantilla ${tenant.lead_template_sid} REENVIADA a aprobación${error ? ` — Twilio la rechazó: ${error}` : ''}`);
    return json({ ok: !error, sid: tenant.lead_template_sid, error, raw: sent }, error ? 502 : 200, NO_STORE);
  }

  if (step === 'template') {
    if (tenant.lead_template_sid || tenant.lead_template_status) throw new HttpError(409, 'already_provisioned');
    // El cuerpo vive en el catálogo (aviso_lead): UNA sola fuente — la misma que
    // previsualiza el cliente en su vista de Plantillas.
    const { contentSid } = await createContentTemplate(credentials, templateKind('aviso_lead').content(tenant.slug, tenant.name));
    try {
      await submitTemplateApproval(credentials, contentSid, `nuevo_lead_${tenant.slug}`);
      const res = await env.DB.prepare("UPDATE tenants SET lead_template_sid=?, lead_template_status='pending', updated_at=? WHERE id=? AND lead_template_sid IS NULL")
        .bind(contentSid, now, tenantId).run();
      if (!res.meta.changes) await provisionOrphan(env, ctx, tenant, 'plantilla (carrera)', contentSid, new Error('already_provisioned'));
    } catch (error) {
      if (error instanceof HttpError) throw error;
      await provisionOrphan(env, ctx, tenant, 'plantilla', contentSid, error);
    }
    await provisionAudit(env, ctx, tenant, actor, `plantilla nuevo_lead_${tenant.slug} (${contentSid}) enviada a aprobación Utility`);
    await invalidateTenantCache(env, [tenant]);
    return json({ ok: true, sid: contentSid, status: 'pending' }, 201, NO_STORE);
  }

  // Plantillas del CATÁLOGO (worker/plantillas.js), genérico por kind: crear en Twilio,
  // someter a aprobación y fila en tenant_templates. El cron (pollTemplateApprovals) la
  // vigila igual de genérico — la plantilla nº 3 es solo una entrada nueva del catálogo.
  const plantillaStep = /^plantillas\/([a-z0-9_]{1,40})$/.exec(step);
  if (plantillaStep) {
    const def = templateKind(plantillaStep[1]);
    if (!def) throw new HttpError(404, 'unknown_template_kind');
    // Las entradas legacy-columnas (aviso_lead) NO se crean por aquí aunque tengan
    // content (lo tienen para la preview y para el paso `template` del
    // aprovisionamiento, que sigue siendo su alta): la puerta es la fuente.
    if (def.fuente !== 'registro' || typeof def.content !== 'function') throw new HttpError(400, 'template_kind_not_creatable');
    // Opciones del diálogo de alta (SPEC-CONFIRMACIONES, evolución 2026-09-01): pareja
    // de botones curada y antelación. El body es OPCIONAL — el alta sin opciones (el
    // flujo anterior y cualquier llamador viejo) sigue valiendo con los defaults del
    // catálogo. La VALIDACIÓN se hace ANTES de tocar Twilio: una pareja desconocida o
    // una antelación fuera de la lista curada es 400 — jamás texto arbitrario a Meta.
    let body = {};
    if ((request.headers.get('Content-Type') || '').includes('application/json')) {
      body = await readJson(request, 6000);
    }
    const opciones = templateOptions(def, body);
    if (opciones.error) throw new HttpError(400, opciones.error);
    // Texto personalizado desde el mismo diálogo de alta (SPEC-NOTIFICACION-CITA): pasa
    // la MISMA puerta que el editor (validarTexto). El defecto se guarda como NULL.
    let texto = null;
    if (body.texto !== undefined) {
      if (!textoEditable(def) || typeof body.texto !== 'string' || body.texto.length > 2000) throw new HttpError(400, 'invalid_texto');
      const v = validarTexto(def, body.texto);
      if (v.errores.length) throw new HttpError(400, v.errores[0].code, v.errores[0].clave);
      texto = v.texto === def.texto.defecto ? null : v.texto;
    }
    const existing = await tenantTemplate(env, tenantId, def.kind);
    if (existing && (existing.sid || existing.status)) throw new HttpError(409, 'already_provisioned');
    const { contentSid } = await createContentTemplate(credentials, def.content(tenant.slug, tenant.name, opciones.pareja, texto));
    // Lo elegido se persiste (0031): para enseñarlo y para recrear tras un rechazo.
    const opcionesJson = opciones.pareja
      ? JSON.stringify({ botones: opciones.pareja.id, textos: { confirmar: opciones.pareja.confirmar, cancelar: opciones.pareja.cancelar } })
      : null;
    try {
      await submitTemplateApproval(credentials, contentSid, def.approvalName(tenant.slug), def.categoria);
      // La idempotencia la impone D1 (la PK tenant_id+kind), no el cerrojo de KV: dos
      // clics simultáneos no crean dos filas — el segundo es un orphan visible.
      let res;
      try {
        res = await env.DB.prepare(`INSERT INTO tenant_templates (tenant_id,kind,sid,status,opciones,texto,created_at,updated_at)
          VALUES (?,?,?,'pending',?,?,?,?) ON CONFLICT(tenant_id,kind) DO NOTHING`)
          .bind(tenantId, def.kind, contentSid, opcionesJson, texto, now, now).run();
      } catch (e) {
        // Worker desplegado antes de aplicar la 0031: la columna opciones no existe
        // aún. La plantilla YA vive en Twilio — perderla por una columna sería un
        // orphan evitable: se registra sin opciones y el resto sigue idéntico.
        if (!/no such column/i.test(String(e.message || e))) throw e;
        res = await env.DB.prepare(`INSERT INTO tenant_templates (tenant_id,kind,sid,status,created_at,updated_at)
          VALUES (?,?,?,'pending',?,?) ON CONFLICT(tenant_id,kind) DO NOTHING`)
          .bind(tenantId, def.kind, contentSid, now, now).run();
      }
      if (!res.meta.changes) await provisionOrphan(env, ctx, tenant, `plantilla ${def.kind} (carrera)`, contentSid, new Error('already_provisioned'));
    } catch (error) {
      if (error instanceof HttpError) throw error;
      await provisionOrphan(env, ctx, tenant, `plantilla ${def.kind}`, contentSid, error);
    }
    // La antelación es config del ADDON (tenants.reminder_hours), no de la plantilla:
    // se guarda la elegida (o el default) en el mismo alta, y cambiarla después no
    // exige nueva aprobación. Best-effort: un fallo aquí no invalida la plantilla.
    if (opciones.antelacion) {
      try {
        await env.DB.prepare('UPDATE tenants SET reminder_hours=?, updated_at=? WHERE id=?')
          .bind(String(opciones.antelacion), now, tenantId).run();
        await invalidateTenantCache(env, [tenant]);
      } catch (error) {
        console.log(JSON.stringify({ level: 'warn', code: 'reminder_hours_not_saved', tenant: tenant.slug, error: clean(String(error.message || error), 60) }));
      }
    }
    await provisionAudit(env, ctx, tenant, actor, `plantilla ${def.approvalName(tenant.slug)} (${contentSid}) enviada a aprobación ${def.categoria}`
      + `${opciones.pareja ? ` — botones «${opciones.pareja.confirmar}»/«${opciones.pareja.cancelar}»` : ''}${opciones.antelacion ? `, antelación ${opciones.antelacion} h` : ''}`);
    return json({ ok: true, kind: def.kind, sid: contentSid, status: 'pending', ...(opciones.pareja ? { botones: opciones.pareja.id } : {}), ...(opciones.antelacion ? { antelacion: opciones.antelacion } : {}) }, 201, NO_STORE);
  }

  // Perfil de negocio del sender: la MISMA marca de la ficha (logo, descripción, web)
  // pasa a ser la foto y los datos que ve el cliente final en WhatsApp. Un solo sitio de
  // configuración para todos los canales (pedido de Juan, 2026-08-22).
  if (step === 'sender/profile') {
    if (!tenant.sender_sid) throw new HttpError(400, 'sender_required');
    if (!tenant.logo_url && !tenant.brand_name) throw new HttpError(400, 'brand_empty');
    const applied = await applySenderProfile(env, tenant, credentials);
    await provisionAudit(env, ctx, tenant, actor, `perfil de WhatsApp actualizado con la marca de la ficha${applied.logo ? ' (con foto)' : ' (sin foto: falta el logo)'}`);
    return json({ ok: true, applied }, 200, NO_STORE);
  }

  // Comprobar la plantilla AHORA, sin esperar al cron de 5 min, y con el crudo de Twilio
  // delante: es la única forma de distinguir «Meta va lenta» de «lo estamos leyendo mal».
  // Si Twilio ya dice approved/rejected, se aplica aquí mismo en vez de esperar otra vuelta.
  if (step === 'template/check') {
    if (!tenant.lead_template_sid) throw new HttpError(400, 'template_required');
    const approval = await fetchApprovalStatus(credentials, tenant.lead_template_sid);
    let applied = false;
    if ((approval.status === 'approved' || approval.status === 'rejected') && approval.status !== tenant.lead_template_status) {
      await env.DB.prepare('UPDATE tenants SET lead_template_status=?, updated_at=? WHERE id=?').bind(approval.status, now, tenantId).run();
      await invalidateTenantCache(env, [tenant]);
      await provisionAudit(env, ctx, tenant, actor, `plantilla ${approval.status} según Twilio${approval.reason ? ` (${clean(approval.reason, 120)})` : ''}`);
      applied = true;
    }
    return json({ ok: true, status: approval.status, reason: approval.reason, applied,
      stored: tenant.lead_template_status, sid: tenant.lead_template_sid, raw: approval.raw }, 200, NO_STORE);
  }

  if (step === 'sender/sync') {
    // Reconciliación de LECTURA (SPEC-CONEXIONES PR2): tras el Self Sign-up del
    // cliente en la consola, el worker lee el sender de la subcuenta y rellena la
    // fila solo. Idempotente y NO destructivo: channel_address y twilio_from no se
    // pisan si ya tienen valor — channel_address es UNIQUE y enruta TODOS los
    // webhooks del cliente; pisarlo por una lectura dejaría al tenant sin atender.
    const senders = await listWhatsAppSenders(credentials);
    if (!senders.length) throw new HttpError(404, 'sender_not_found');
    if (senders.length > 1) throw new HttpError(409, 'multiple_senders'); // decidir a mano, no adivinar
    const s = senders[0];
    const phone = s.senderId;
    await assertPlanChannelLimit(env, tenantId, tenant.plan ?? 'profesional', { addChannel: { kind: 'whatsapp', address: phone } }, tenant);
    const proposed = { waba_id: s.wabaId, sender_sid: s.senderSid, sender_status: s.status, twilio_from: phone, channel_address: phone };
    const sets = []; const args = [];
    for (const [col, val] of Object.entries(proposed)) {
      if (!val) continue;
      if ((col === 'channel_address' || col === 'twilio_from') && tenant[col]) continue; // ya puesto: se informa, no se pisa
      sets.push(`${col}=?`); args.push(val);
    }
    // Tolerante A PROPÓSITO (incidente gogestion, 2026-08-24): si el número enruta a
    // OTRO cliente, o alguien guardó la ficha a la vez, este paso NO aborta. Lo que
    // viene justo después —reparar el webhook— también es necesario para recibir
    // mensajes. El fallo del registro se devuelve al panel para que explique qué
    // falta resolver antes de dar la sincronización por completada.
    // El cupo del plan sí corta antes (arriba): configurar de más es otra cosa.
    const revision = crypto.randomUUID();
    let channelRegistered = false;
    let channelError = null;
    try {
      await assertChannelFree(env, phone, tenantId);
      // El CAS y el enrutado comparten transacción: un downgrade concurrente nunca
      // puede dejar un segundo canal configurado después de comprobar el límite.
      let updated;
      try { [updated] = await env.DB.batch([
        env.DB.prepare(`UPDATE tenants SET ${[...sets, 'plan_revision=?', 'updated_at=?'].join(',')} WHERE id=? AND updated_at=? AND plan_revision=?`)
          .bind(...args, revision, now, tenantId, tenant.updated_at, tenant.plan_revision ?? ''),
        ...primaryChannelStatements(env, tenantId, null, phone, revision),
      ]); } catch (error) { throw tenantWriteError(error); }
      if (!updated.meta.changes) throw new HttpError(409, 'stale_tenant');
      channelRegistered = true;
      await invalidateTenantCache(env, [tenant]);
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      channelError = error.code;
      console.log(JSON.stringify({ level: 'error', code: 'sender_channel_not_registered', tenant: tenant.slug, error: error.code }));
    }
    // El Self Sign-up deja el webhook en el default de Twilio: sender verde y bot
    // mudo. Si no apunta al worker, se repara AQUÍ y se informa del resultado.
    let webhookOk = s.webhookUrl === WORKER_PUBLIC_URL;
    let webhookFixed = false;
    if (!webhookOk) {
      try { await updateSenderWebhook(credentials, s.senderSid, WORKER_PUBLIC_URL); webhookOk = true; webhookFixed = true; }
      catch (error) { console.log(JSON.stringify({ level: 'error', code: 'sender_webhook_fix_failed', tenant: tenant.slug, error: clean(error.message, 60) })); }
    }
    await provisionAudit(env, ctx, tenant, actor, `sender ${channelRegistered && webhookOk ? 'sincronizado' : 'con sincronización incompleta'} desde Twilio (${s.senderSid}, ${s.status})${webhookFixed ? ' + webhook reparado' : ''}${channelRegistered ? ` + canal ${phone} enrutado` : ` + canal sin registrar (${channelError})`}${webhookOk ? '' : ' + webhook pendiente de reparar'}`);
    return json({
      ok: true, applied: channelRegistered ? sets.length : 0, sender: { senderSid: s.senderSid, senderId: s.senderId, status: s.status, wabaId: s.wabaId },
      conflicts: ['channel_address', 'twilio_from'].filter((c) => tenant[c] && tenant[c] !== phone).map((c) => ({ field: c, current: tenant[c], fromTwilio: phone })),
      webhookOk, webhookFixed, channelRegistered, channelError,
    }, 200, NO_STORE);
  }

  if (step === 'sender') {
    if (tenant.sender_sid) throw new HttpError(409, 'already_provisioned');
    if (!tenant.waba_id) throw new HttpError(400, 'waba_required');
    const body = await readJson(request, 2000);
    // El orden de estas tres guardas es la corrección, no un detalle:
    //  1) el cupo del plan es local y no gasta una llamada a Twilio para nada;
    //  2) «¿ya existe el sender?» va ANTES de mirar el teléfono, porque puede estar YA
    //     en Twilio y no en la ficha —lo que deja el Self Sign-up hecho por el cliente
    //     en la consola, y `tenant.sender_sid` no lo sabe—. Validando primero el
    //     número, a quien está en ese caso se le manda a corregir el formato, que es
    //     justo el camino equivocado: lo que necesita es «Sincronizar desde Twilio».
    //     Le pasó a zoe el 2026-09-21 y costó dos vueltas averiguarlo.
    //  3) solo entonces el teléfono, distinguiendo vacío de ambiguo.
    // Para el cupo basta el kind: canalesOcupados cuenta tipos, no direcciones.
    await assertPlanChannelLimit(env, tenantId, tenant.plan ?? 'profesional', { addChannel: { kind: 'whatsapp' } }, tenant);
    if ((await listWhatsAppSenders(credentials)).length) throw new HttpError(409, 'sender_sin_sincronizar');
    const phone = senderPhone(body.phone);
    if (!phone) throw new HttpError(400, clean(body.phone, 60) ? 'invalid_phone' : 'phone_requerido');
    const created = await createWhatsAppSender(credentials, { phone, wabaId: tenant.waba_id, callbackUrl: WORKER_PUBLIC_URL });
    try {
      const res = await env.DB.prepare('UPDATE tenants SET sender_sid=?, sender_status=?, updated_at=? WHERE id=? AND sender_sid IS NULL')
        .bind(created.senderSid, created.status || 'CREATING', now, tenantId).run();
      if (!res.meta.changes) await provisionOrphan(env, ctx, tenant, 'sender (carrera)', created.senderSid, new Error('already_provisioned'));
    } catch (error) {
      if (error instanceof HttpError) throw error;
      await provisionOrphan(env, ctx, tenant, 'sender', created.senderSid, error);
    }
    await provisionAudit(env, ctx, tenant, actor, `sender whatsapp:${phone} creado (${created.senderSid})`);
    await invalidateTenantCache(env, [tenant]);
    return json({ ok: true, sid: created.senderSid, status: created.status }, 201, NO_STORE);
  }

  if (step === 'sender/verify') {
    if (!tenant.sender_sid) throw new HttpError(400, 'sender_required');
    if (tenant.sender_status === 'ONLINE') throw new HttpError(409, 'already_provisioned');
    const body = await readJson(request, 2000);
    const code = clean(body.code, 10);
    if (!/^\d{4,8}$/.test(code)) throw new HttpError(400, 'invalid_code');
    const result = await verifySender(credentials, tenant.sender_sid, code);
    await env.DB.prepare('UPDATE tenants SET sender_status=?, updated_at=? WHERE id=?').bind(result.status || 'VERIFYING', now, tenantId).run();
    await provisionAudit(env, ctx, tenant, actor, `OTP del sender enviado (estado ${result.status})`);
    await invalidateTenantCache(env, [tenant]);
    return json({ ok: true, status: result.status }, 200, NO_STORE);
  }

  throw new HttpError(404, 'not_found');
}

// ── Identidad → alcance: adminIdentity/resolveScope/scopeClause/assertOwnTenant y
// la lista blanca clienteAllowed viven en worker/middleware.js desde la migración a
// Hono — son la cadena de middlewares de /api/admin/*, no helpers de un handler.

// El equivalente en función de la cadena de middlewares (mwAdminCors → mwAdminIdentity
// → mwResolveScope → adminRouter). Se conserva por el export `testing`: es la vía de los
// tests para ejercer identidad+scope+router de una pieza sin montar la app entera.
async function handleAdmin(request, env, ctx, path, url, config) {
  adminCorsGuard(request, env);
  const identity = await adminIdentity(request, env);
  if (!env.DB) throw new HttpError(503, 'lead_storage_not_configured');
  if (await rateLimited(env, String(identity).toLowerCase(), 'admin', 120)) throw new HttpError(429, 'rate_limited');
  let scope;
  try {
    scope = await resolveScope(env, identity);
  } catch (e) {
    if (e instanceof HttpError && e.code === 'not_authorized') ctx.waitUntil(recordAuthFailure(env, identity));
    throw e;
  }
  return adminRouter(request, env, ctx, path, url, config, scope);
}


// ── Callback OAuth de Google Calendar (SPEC-CALENDARIO §1.2) ─────────────────
// Vive SOLO en el hostname del panel: Access delante (el admin llega con su cookie)
// y el worker valida el JWT igual que el resto del panel. El state en KV es de un
// solo uso (leer-y-borrar) y va atado al tenant y al actor que inició la conexión.
export async function handleCalendarCallback(request, env, ctx, url) {
  const actor = await adminIdentity(request, env);
  const scope = await resolveScope(env, actor);
  return calendarCallbackFor(env, ctx, url, actor, scope);
}

// Separada de la identidad (JWT de Access) para que los tests cubran la lógica
// del state/intercambio sin montar un JWKS real.
async function calendarCallbackFor(env, ctx, url, actor, scope = { role: 'velai' }) {
  if (!env.DB || !env.KV) throw new HttpError(503, 'calendar_not_configured');
  const state = clean(url.searchParams.get('state'), 40);
  let stored = null;
  if (state) { try { stored = await env.KV.get(`calstate:${state}`, 'json'); } catch (_) {} }
  if (!stored || !stored.tenantId) throw new HttpError(403, 'invalid_oauth_state');
  await env.KV.delete(`calstate:${state}`); // un solo uso, también si algo falla después
  // Autoservicio: un cliente solo puede cerrar la conexión de SU tenant, aunque
  // consiga un state ajeno (el state ya está consumido llegados aquí).
  if (scope.role !== 'velai' && stored.tenantId !== scope.tenantId) throw new HttpError(403, 'not_authorized');
  const back = (result) => new Response(null, { status: 302, headers: { Location: `${adminOrigin(env)}/#calendar=${result}` } });
  // Como el resto de fallos de este flujo: esto vuelve del navegador del usuario, así
  // que se redirige al panel. Un 403 en JSON aquí sería una pantalla en crudo.
  try { await assertTenantModulo(env, stored.tenantId, 'calendario'); } catch (_) { return back('sin_modulo'); }
  const code = clean(url.searchParams.get('code'), 512);
  if (!code) return back('denegado'); // el usuario canceló en la pantalla de Google
  let tokens;
  try {
    tokens = await exchangeGoogleCode(env, code, `${adminOrigin(env)}/oauth/calendar/callback`);
  } catch (_) { return back('error_intercambio'); }
  // Sin refresh_token la conexión muere en 1 h. Google solo lo da con prompt=consent
  // (ya va en la URL): si aun así falta, mejor error claro que conexión zombi.
  if (!tokens.refresh_token) return back('error_sin_refresh');
  const enc = await encryptSecret(env, `calendar:${stored.tenantId}`, tokens.refresh_token);
  let email = null;
  try {
    const payload = JSON.parse(new TextDecoder().decode(decodeBase64Url(tokens.id_token.split('.')[1])));
    email = clean(payload.email, 200);
  } catch (_) { /* sin email no pasa nada: es solo informativo en el panel */ }
  const now = new Date().toISOString();
  // Reconectar conserva la config (calendar_id, horario…): solo rotan los tokens.
  await env.DB.prepare(`INSERT INTO tenant_calendars (tenant_id,provider,refresh_token_enc,account_email,calendar_id,timezone,slot_minutes,business_hours,status,last_error,connected_by,connected_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(tenant_id) DO UPDATE SET provider=excluded.provider, refresh_token_enc=excluded.refresh_token_enc, account_email=excluded.account_email, status='connected', last_error=NULL, updated_at=excluded.updated_at`)
    .bind(stored.tenantId, 'google', enc, email, 'primary', 'Europe/Madrid', 30, null, 'connected', null, actor, now, now).run();
  if (env.KV && tokens.access_token) {
    try { await env.KV.put(`caltoken:${stored.tenantId}`, tokens.access_token, { expirationTtl: Math.max(60, (Number(tokens.expires_in) || 3600) - 60) }); } catch (_) {}
  }
  try { await env.KV.delete(`calcfg:${stored.tenantId}`); } catch (_) {}
  // Auditoría SIN tokens: solo que se conectó, quién y cuándo.
  ctx.waitUntil(env.DB.prepare('INSERT INTO tenant_versions (tenant_id,actor_email,field,previous_value,note,created_at) VALUES (?,?,?,?,?,?)')
    .bind(stored.tenantId, actor, 'calendar', null, 'conectado google', now).run().catch(() => {}));
  console.log(JSON.stringify({ level: 'info', code: 'calendar_connected', tenant: stored.tenantId, provider: 'google' }));
  // El tenantId viaja en el hash para que el panel reabra SU calendario al volver.
  return back(`ok:${stored.tenantId}`);
}

// Re-inserta en D1 los leads encolados en KV durante una caída (idempotente por
// request_id). Si el aviso directo ya salió en el fallback, marca los canales como
// enviados para no duplicar el ping al equipo.
async function drainQueuedLeads(env) {
  if (!env.KV) return;
  let list;
  try { list = await env.KV.list({ prefix: 'leadq:', limit: 25 }); } catch (_) { return; }
  for (const entry of list.keys) {
    const input = await env.KV.get(entry.name, 'json');
    if (!input) {
      // KV may return a cached negative read while list already exposes the key.
      // Preserve the only backup for a later read; never log keys containing contacts.
      console.log(JSON.stringify({ level: 'warn', code: 'lead_queue_entry_missing' }));
      continue;
    }
    try {
      const result = await persistLead(env, input);
      // Solo los canales que entregaron durante el fallback se marcan 'sent';
      // compat con colas antiguas que solo traían el booleano `notified`.
      const channels = Array.isArray(input.notifiedChannels) ? input.notifiedChannels
        : (input.notified ? ['telegram', 'whatsapp'] : []);
      if (result.created && channels.length) {
        const now = new Date().toISOString();
        await env.DB.batch(channels.map((ch) => env.DB
          .prepare("UPDATE lead_notifications SET status='sent',attempts=1,sent_at=?,updated_at=? WHERE lead_id=? AND channel=?")
          .bind(now, now, result.id, ch)));
      }
      await env.KV.delete(entry.name);
    } catch (_) { /* D1 sigue caída: se reintenta en el siguiente cron */ }
  }
}

// El sistema avisa cuándo un cliente quedó listo, en vez de tener que entrar a mirar:
// sondea las plantillas pendientes de aprobación y los senders que aún no están ONLINE.
async function pollProvisioning(env) {
  // La plantilla LEGACY de leads entra también al backfill de categoría real: con sid
  // y lead_template_category NULL se sondea aunque esté approved (así gogestion queda
  // bien sin tocar nada a mano). Pre-0032 la columna no existe: cae a la consulta previa.
  let rows;
  try {
    rows = (await env.DB.prepare(`SELECT * FROM tenants
      WHERE (lead_template_status = 'pending' AND lead_template_sid IS NOT NULL)
         OR (lead_template_sid IS NOT NULL AND lead_template_category IS NULL)
         OR (sender_sid IS NOT NULL AND (sender_status IS NULL OR sender_status != 'ONLINE'))
      ORDER BY updated_at ASC LIMIT 10`).all()).results;
  } catch (_) {
    rows = (await env.DB.prepare(`SELECT * FROM tenants
      WHERE (lead_template_status = 'pending' AND lead_template_sid IS NOT NULL)
         OR (sender_sid IS NOT NULL AND (sender_status IS NULL OR sender_status != 'ONLINE'))
      ORDER BY updated_at ASC LIMIT 10`).all()).results;
  }
  for (const tenant of rows) {
    try {
      const token = await twilioAuthTokenFor(env, tenant);
      if (!token || !tenant.twilio_subaccount_sid) continue;
      const credentials = { sid: tenant.twilio_subaccount_sid, token };
      const now = new Date().toISOString();
      const sinCategoria = Boolean(tenant.lead_template_sid) && !tenant.lead_template_category;
      if (tenant.lead_template_sid && (tenant.lead_template_status === 'pending' || sinCategoria)) {
        const approval = await fetchApprovalStatus(credentials, tenant.lead_template_sid);
        // 'unknown' = Twilio contestó pero sin el estado donde lo buscamos. Sin este log la
        // fila se queda 'pending' eternamente y parece que Meta va lenta.
        if (!['approved', 'rejected', 'pending', 'received'].includes(approval.status)) {
          console.log(JSON.stringify({ level: 'warn', code: 'template_status_unknown', tenant: tenant.slug,
            status: approval.status, keys: Object.keys(approval.raw || {}).slice(0, 8).join(',') }));
        }
        // Categoría real a la fila SIEMPRE que Twilio la traiga (backfill autocurativo);
        // en try/catch propio: pre-0032 la columna falta y el resto debe seguir.
        if (approval.categoria && approval.categoria !== tenant.lead_template_category) {
          try {
            await env.DB.prepare('UPDATE tenants SET lead_template_category=?, updated_at=? WHERE id=?')
              .bind(approval.categoria, now, tenant.id).run();
            await invalidateTenantCache(env, [tenant]);
            console.log(JSON.stringify({ level: 'info', code: 'lead_template_category_synced', tenant: tenant.slug, categoria: approval.categoria }));
          } catch (_) {}
        }
        // El ciclo de aprobación solo se aplica a las PENDIENTES: una fila approved que
        // entró por el backfill no cambia de estado ni re-avisa por Telegram.
        if (tenant.lead_template_status === 'pending' && approval.status === 'approved') {
          await env.DB.prepare("UPDATE tenants SET lead_template_status='approved', updated_at=? WHERE id=?").bind(now, tenant.id).run();
          await invalidateTenantCache(env, [tenant]);
          await sendTelegramText(env, `✅ <b>Velai</b>: la plantilla de <b>${escapeHtml(tenant.name)}</b> ya está aprobada — los avisos salen por la suya.`);
        } else if (tenant.lead_template_status === 'pending' && approval.status === 'rejected') {
          await env.DB.prepare("UPDATE tenants SET lead_template_status='rejected', updated_at=? WHERE id=?").bind(now, tenant.id).run();
          await invalidateTenantCache(env, [tenant]);
          await sendTelegramText(env, `❌ <b>Velai</b>: Meta rechazó la plantilla de <b>${escapeHtml(tenant.name)}</b>${approval.reason ? `: ${escapeHtml(approval.reason)}` : ''}.`);
        }
      }
      if (tenant.sender_sid && tenant.sender_status !== 'ONLINE') {
        const sender = await fetchSenderStatus(credentials, tenant.sender_sid);
        if (sender.status && sender.status !== tenant.sender_status) {
          await env.DB.prepare('UPDATE tenants SET sender_status=?, updated_at=? WHERE id=?').bind(sender.status, now, tenant.id).run();
          await invalidateTenantCache(env, [tenant]);
          if (sender.status === 'ONLINE') await sendTelegramText(env, `✅ <b>Velai</b>: el sender de WhatsApp de <b>${escapeHtml(tenant.name)}</b> está ONLINE.`);
        }
      }
    } catch (error) {
      // Antes este catch era MUDO: un sondeo roto dejaba las plantillas 'pending' para
      // siempre sin dejar rastro en ninguna parte (2026-08-24). Se sigue al siguiente
      // tenant — el cron reintenta en 5 min — pero ya no en silencio.
      console.log(JSON.stringify({ level: 'error', code: 'provision_poll_failed', tenant: tenant.slug,
        error: clean(error.message, 80) }));
    }
  }
}

// Plantillas del CATÁLOGO pendientes de aprobación (tenant_templates, 0030): genérico
// por kind — la plantilla nº 3 solo añade su entrada en worker/plantillas.js y este
// sondeo la vigila sin tocarlo. Mismo ciclo que la plantilla de leads (que sigue en sus
// columnas históricas y la sondea pollProvisioning: unificarla es un paso aparte).
async function pollTemplateApprovals(env) {
  let rows = [];
  // Entran las pendientes Y las que tienen sid con categoría NULL aunque ya estén
  // approved: backfill AUTOCURATIVO de la categoría real (cazada de Juan: la de lead
  // de gogestion es Marketing en Twilio y el panel pintaba la intención del catálogo).
  // Si la columna categoria aún no existe (0032 sin aplicar), cae a la consulta previa.
  try {
    rows = (await env.DB.prepare(`SELECT tt.kind, tt.sid, tt.status AS template_status, tt.categoria, t.id, t.slug, t.name, t.twilio_subaccount_sid, t.twilio_auth_token_enc
      FROM tenant_templates tt JOIN tenants t ON t.id = tt.tenant_id
      WHERE (tt.status = 'pending' AND tt.sid IS NOT NULL) OR (tt.sid IS NOT NULL AND tt.categoria IS NULL)
      ORDER BY tt.updated_at ASC LIMIT 10`).all()).results || [];
  } catch (_) {
    try {
      rows = (await env.DB.prepare(`SELECT tt.kind, tt.sid, tt.status AS template_status, t.id, t.slug, t.name, t.twilio_subaccount_sid, t.twilio_auth_token_enc
        FROM tenant_templates tt JOIN tenants t ON t.id = tt.tenant_id
        WHERE tt.status = 'pending' AND tt.sid IS NOT NULL
        ORDER BY tt.updated_at ASC LIMIT 10`).all()).results || [];
    } catch (_) { return; } // tabla aún sin migrar: el cron no revienta
  }
  for (const row of rows) {
    try {
      const token = await twilioAuthTokenFor(env, row);
      if (!token || !row.twilio_subaccount_sid) continue;
      const approval = await fetchApprovalStatus({ sid: row.twilio_subaccount_sid, token }, row.sid);
      if (!['approved', 'rejected', 'pending', 'received'].includes(approval.status)) {
        console.log(JSON.stringify({ level: 'warn', code: 'template_status_unknown', tenant: row.slug, kind: row.kind,
          status: approval.status, keys: Object.keys(approval.raw || {}).slice(0, 8).join(',') }));
      }
      const now = new Date().toISOString();
      // La categoría se persiste SIEMPRE que Twilio la traiga y difiera de la guardada
      // — también en filas ya resueltas (ese es el backfill). Nunca lanza hacia fuera:
      // pre-0032 la columna no existe y el resto del sondeo debe seguir.
      if (approval.categoria && approval.categoria !== row.categoria) {
        try {
          await env.DB.prepare('UPDATE tenant_templates SET categoria=?, updated_at=? WHERE tenant_id=? AND kind=?')
            .bind(approval.categoria, now, row.id, row.kind).run();
          console.log(JSON.stringify({ level: 'info', code: 'template_category_synced', tenant: row.slug, kind: row.kind, categoria: approval.categoria }));
        } catch (_) {}
      }
      // El ciclo de aprobación solo toca filas PENDIENTES: una fila ya resuelta que
      // entró por el backfill de categoría no cambia de estado ni re-avisa.
      if (row.template_status !== 'pending') continue;
      if (approval.status !== 'approved' && approval.status !== 'rejected') continue;
      await env.DB.prepare('UPDATE tenant_templates SET status=?, updated_at=? WHERE tenant_id=? AND kind=?')
        .bind(approval.status, now, row.id, row.kind).run();
      await sendTelegramText(env, approval.status === 'approved'
        ? `✅ <b>Velai</b>: la plantilla <b>${escapeHtml(row.kind)}</b> de <b>${escapeHtml(row.name)}</b> ya está aprobada${approval.categoria ? ` (categoría ${escapeHtml(approval.categoria)})` : ''}.`
        : `❌ <b>Velai</b>: Meta rechazó la plantilla <b>${escapeHtml(row.kind)}</b> de <b>${escapeHtml(row.name)}</b>${approval.reason ? `: ${escapeHtml(approval.reason)}` : ''}.`);
    } catch (error) {
      // Nunca en silencio (lección del catch mudo de pollProvisioning, 2026-08-24).
      console.log(JSON.stringify({ level: 'error', code: 'template_poll_failed', tenant: row.slug, kind: row.kind,
        error: clean(error.message, 80) }));
    }
  }
  await pollTemplateRevisions(env);
}

// REVISIONES en curso (0047): texto o botones nuevos de una plantilla ya aprobada. La
// aprobada sigue enviándose hasta que Meta resuelva; al aprobarse, la revisión la
// sustituye ENTERA (sid + texto + opciones van juntos: quien envía numera las variables
// a partir del texto) y la categoría se vuelve a leer. Rechazada: la activa no cambia y
// el motivo queda para el panel del cliente.
async function pollTemplateRevisions(env) {
  let rows = [];
  try {
    rows = (await env.DB.prepare(`SELECT tt.kind, tt.revision_sid, t.id, t.slug, t.name, t.twilio_subaccount_sid, t.twilio_auth_token_enc
      FROM tenant_templates tt JOIN tenants t ON t.id = tt.tenant_id
      WHERE tt.revision_status = 'pending' AND tt.revision_sid IS NOT NULL
      ORDER BY tt.revision_at ASC LIMIT 5`).all()).results || [];
  } catch (_) { return; } // 0047 sin aplicar
  for (const row of rows) {
    try {
      const token = await twilioAuthTokenFor(env, row);
      if (!token || !row.twilio_subaccount_sid) continue;
      const approval = await fetchApprovalStatus({ sid: row.twilio_subaccount_sid, token }, row.revision_sid);
      if (approval.status !== 'approved' && approval.status !== 'rejected') continue;
      const now = new Date().toISOString();
      if (approval.status === 'approved') {
        await env.DB.prepare(`UPDATE tenant_templates SET sid=revision_sid, status='approved', texto=revision_texto,
          opciones=COALESCE(revision_opciones, opciones), categoria=?, revision_sid=NULL, revision_status=NULL, revision_texto=NULL,
          revision_opciones=NULL, revision_motivo=NULL, revision_at=NULL, updated_at=? WHERE tenant_id=? AND kind=? AND revision_sid=?`)
          .bind(approval.categoria || null, now, row.id, row.kind, row.revision_sid).run();
      } else {
        await env.DB.prepare(`UPDATE tenant_templates SET revision_status='rejected', revision_motivo=?, updated_at=?
          WHERE tenant_id=? AND kind=? AND revision_sid=?`)
          .bind(approval.reason ? clean(String(approval.reason), 300) : null, now, row.id, row.kind, row.revision_sid).run();
      }
      console.log(JSON.stringify({ level: 'info', code: 'template_revision_resolved', tenant: row.slug, kind: row.kind, status: approval.status }));
      await sendTelegramText(env, approval.status === 'approved'
        ? `✅ <b>Velai</b>: el texto nuevo de <b>${escapeHtml(row.kind)}</b> de <b>${escapeHtml(row.name)}</b> ya está aprobado y en uso.`
        : `❌ <b>Velai</b>: Meta rechazó el texto nuevo de <b>${escapeHtml(row.kind)}</b> de <b>${escapeHtml(row.name)}</b>${approval.reason ? `: ${escapeHtml(approval.reason)}` : ''}. Sigue en uso el aprobado.`);
    } catch (error) {
      console.log(JSON.stringify({ level: 'error', code: 'template_revision_poll_failed', tenant: row.slug, kind: row.kind, error: clean(error.message, 80) }));
    }
  }
}

// ── Informe semanal al canal del cliente (H1 §2, migración 0022) ─────────────
// El hueco más grande del análisis competitivo: NI UN SOLO proveedor español o
// latinoamericano manda un resumen periódico automático, y los pocos que lo mandan (solo
// Intercom fuera del mercado hispano) lo mandan por CORREO. Va por Telegram porque es
// donde el dueño YA está y porque no tiene ventana de 24 h: por WhatsApp haría falta una
// plantilla aprobada por Meta, que es un bloque aparte y comparte maquinaria con las
// plantillas de la bandeja (docs/IMPLEMENTADO.md).
const WEEKLY_REPORT_HOUR = 7;    // UTC
const WEEKLY_REPORT_BATCH = 5;   // clientes por tick: el plan gratuito de D1 da 50 consultas por invocación
const WEEKLY_REPORT_TRIES = 3;

// El lunes desde las 07:00 UTC y durante 24 h. NO es un instante único a propósito: lo
// manda el cron de 5 minutos QUE YA EXISTE, así que un fallo puntual se reintenta en el
// tick siguiente en vez de esperar una semana, y no hace falta un segundo trigger ni
// ramificar por event.cron. Fuera de la ventana esta función no toca D1.
// Los crons de Cloudflare son UTC: son las 09:00 en horario de verano y las 08:00 en
// invierno. Se acepta el desfase de una hora; no merece lógica de husos.
function reportPeriod(now) {
  const d = new Date(now);
  const hour = d.getUTCHours(); const day = d.getUTCDay();   // 0 = domingo, 1 = lunes
  if (!((day === 1 && hour >= WEEKLY_REPORT_HOUR) || (day === 2 && hour < WEEKLY_REPORT_HOUR))) return null;
  // Lunes 00:00 UTC de la semana EN CURSO; la semana informada es la ANTERIOR.
  const monday = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  monday.setUTCDate(monday.getUTCDate() - ((day === 0 ? 7 : day) - 1));
  return {
    end: monday.toISOString(),
    start: new Date(monday.getTime() - 7 * 86400000).toISOString(),
    prev: new Date(monday.getTime() - 14 * 86400000).toISOString(),
    key: new Date(monday.getTime() - 7 * 86400000).toISOString().slice(0, 10),
  };
}

const dm = (iso) => iso.slice(0, 10).split('-').reverse().slice(0, 2).join('/');

// «14 (▲ 3 más que la semana anterior)». Sin comparación cuando no es comparable — un
// «▼ 100%» calculado contra una semana sin datos registrados es una mentira, y es
// exactamente lo que pasa las dos primeras semanas del historial.
function reportMetric(label, value, previous, comparable) {
  const n = Number(value) || 0;
  if (!comparable) return `${label}: <b>${n}</b>`;
  const diff = n - (Number(previous) || 0);
  if (!diff) return `${label}: <b>${n}</b> <i>(igual que la semana anterior)</i>`;
  return `${label}: <b>${n}</b> <i>(${diff > 0 ? '▲' : '▼'} ${Math.abs(diff)} ${diff > 0 ? 'más' : 'menos'} que la semana anterior)</i>`;
}

export function weeklyReportText(tenant, st, period, comparable) {
  const head = `📊 <b>TU SEMANA EN VELAI — ${escapeHtml(String(tenant.name || '').toUpperCase())}</b>\ndel ${dm(period.start)} al ${dm(new Date(new Date(period.end).getTime() - 86400000).toISOString())}\n\n`;
  // Una semana en blanco NO se disfraza de informe con cuatro ceros: se dice, y se
  // aprovecha para lo que este panel hace mejor que nadie — comprobar la entrega.
  if (!st.convs && !st.leads) {
    return head + 'Esta semana no ha entrado ninguna conversación.\n\n'
      + 'Si esperabas mensajes, merece la pena abrir el panel y mirar <b>Canales</b>: comprueba de verdad si tus avisos pueden salir (destinatarios, número, plantilla) y te dice qué falta.';
  }
  const lines = [
    reportMetric('💬 Conversaciones', st.convs, st.prevConvs, comparable),
    reportMetric('🎯 Leads', st.leads, st.prevLeads, comparable),
    reportMetric('📅 Citas', st.citas, st.prevCitas, comparable),
  ];
  if (st.unans) lines.push(`❓ Preguntas que no supe contestar: <b>${st.unans}</b>`);
  let text = head + lines.join('\n');
  if (st.unans) {
    text += `\n\n<i>Están en el panel, en Conversaciones → «Solo con preguntas sin respuesta». Arreglar tres o cuatro al mes es lo que más sube la tasa de resolución.</i>`;
  }
  return text;
}

// Un solo GROUP BY por tabla para TODO el lote, no cuatro consultas por cliente: con seis
// clientes eso serían 48 consultas y el plan gratuito de D1 corta en 50 por invocación.
export async function weeklyStats(env, ids, period) {
  const holes = ids.map(() => '?').join(',');
  const blank = () => ({ convs: 0, unans: 0, prevConvs: 0, leads: 0, prevLeads: 0, citas: 0, prevCitas: 0 });
  const out = new Map(ids.map((id) => [id, blank()]));
  const [conv, leads, citas] = await env.DB.batch([
    // demo = '': las demos son juego de rol comercial de Velai, no conversaciones del negocio.
    env.DB.prepare(`SELECT tenant_id,
        SUM(CASE WHEN last_at >= ? THEN 1 ELSE 0 END) AS convs,
        SUM(CASE WHEN last_at >= ? THEN unanswered ELSE 0 END) AS unans,
        SUM(CASE WHEN last_at < ? THEN 1 ELSE 0 END) AS prev_convs
      FROM conversations WHERE demo = '' AND last_at >= ? AND last_at < ? AND tenant_id IN (${holes})
      GROUP BY tenant_id`).bind(period.start, period.start, period.start, period.prev, period.end, ...ids),
    env.DB.prepare(`SELECT tenant_id,
        SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS leads,
        SUM(CASE WHEN created_at < ? THEN 1 ELSE 0 END) AS prev_leads
      FROM leads WHERE created_at >= ? AND created_at < ? AND tenant_id IN (${holes})
      GROUP BY tenant_id`).bind(period.start, period.start, period.prev, period.end, ...ids),
    env.DB.prepare(`SELECT tenant_id,
        SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS citas,
        SUM(CASE WHEN created_at < ? THEN 1 ELSE 0 END) AS prev_citas
      FROM appointments WHERE status = 'confirmed' AND created_at >= ? AND created_at < ? AND tenant_id IN (${holes})
      GROUP BY tenant_id`).bind(period.start, period.start, period.prev, period.end, ...ids),
  ]);
  for (const r of conv.results || []) Object.assign(out.get(r.tenant_id) || blank(), { convs: r.convs, unans: r.unans, prevConvs: r.prev_convs });
  for (const r of leads.results || []) Object.assign(out.get(r.tenant_id) || blank(), { leads: r.leads, prevLeads: r.prev_leads });
  for (const r of citas.results || []) Object.assign(out.get(r.tenant_id) || blank(), { citas: r.citas, prevCitas: r.prev_citas });
  return out;
}

async function sendWeeklyReports(env, now) {
  const period = reportPeriod(now);
  if (!period) return;
  // Los que faltan, de pocos en pocos. Una fila 'sent'/'skipped' o con los intentos
  // agotados ya no vuelve: la idempotencia vive en la tabla, no en la hora del cron.
  const pending = (await env.DB.prepare(`
    SELECT t.id, t.slug, t.name, t.telegram_chat_id, t.telegram_bot_token_enc FROM tenants t
    WHERE t.active = 1 AND t.weekly_report = 1
      AND NOT EXISTS (SELECT 1 FROM tenant_reports r WHERE r.tenant_id = t.id AND r.period_start = ?
                        AND (r.status IN ('sent','skipped') OR r.attempts >= ?))
    ORDER BY t.slug LIMIT ?`).bind(period.key, WEEKLY_REPORT_TRIES, WEEKLY_REPORT_BATCH).all()).results;
  if (!pending.length) return;
  const stats = await weeklyStats(env, pending.map((t) => t.id), period);
  // La comparación necesita que la semana anterior ESTUVIERA registrada. El historial de
  // conversaciones arrancó el 2026-08-26 (migración 0021): antes de eso el «anterior» es
  // cero por no haber existido, no por no haber pasado nada.
  const comparable = period.prev.slice(0, 10) >= CONV_TRACKING_SINCE;
  for (const tenant of pending) {
    // Reserva ANTES de enviar: un segundo tick del cron no puede mandar el mismo informe
    // dos veces. changes = 0 significa que otro tick se lo llevó o que agotó los intentos.
    const claim = await env.DB.prepare(`INSERT INTO tenant_reports (tenant_id,period_start,status,attempts,sent_at)
      VALUES (?,?,'sending',1,?)
      ON CONFLICT(tenant_id,period_start) DO UPDATE SET status='sending', attempts=attempts+1, sent_at=excluded.sent_at
        WHERE tenant_reports.attempts < ? AND tenant_reports.status NOT IN ('sent','skipped')`)
      .bind(tenant.id, period.key, new Date().toISOString(), WEEKLY_REPORT_TRIES).run();
    if (!claim.meta || !claim.meta.changes) continue;
    let status = 'sent'; let detail = null;
    if (!tenant.telegram_chat_id) {
      // Skip VISIBLE con su motivo, como la entrega dual de leads: un cliente sin
      // Telegram vinculado no es un silencio, es una tarea pendiente.
      status = 'skipped'; detail = 'telegram_not_configured';
    } else {
      const st = stats.get(tenant.id) || { convs: 0, leads: 0, citas: 0, unans: 0 };
      const botToken = await tenantTelegramToken(env, tenant);
      const outcome = await sendTelegramText(env, weeklyReportText(tenant, st, period, comparable),
        tenant.telegram_chat_id, { allowFallback: false, botToken });
      if (!outcome.ok) { status = 'failed'; detail = clean(outcome.error || 'telegram_failed', 60); }
    }
    await env.DB.prepare('UPDATE tenant_reports SET status=?, detail=?, sent_at=? WHERE tenant_id=? AND period_start=?')
      .bind(status, detail, new Date().toISOString(), tenant.id, period.key).run();
    console.log(JSON.stringify({ level: status === 'failed' ? 'error' : 'info', code: 'weekly_report', tenant: tenant.slug, period: period.key, status, detail }));
  }
}

// «Si pasados 5 min nadie toma el control, la IA retoma diciendo que no hay asesores
// disponibles» (Juan, 2026-08-26). Este camino cubre el caso en que el cliente final se
// queda CALLADO; si vuelve a escribir, handleTwilio lo resuelve en ese mismo mensaje sin
// esperar al cron. El cron corre cada 5 min, así que el plazo real está entre 5 y 10: no se
// disimula, se compensa con el otro camino.
const NO_ADVISOR_TEXT = 'Perdona la espera: al final no ha podido entrar nadie del equipo ahora mismo. Sigo yo y te ayudo con lo que pueda. Si quieres, déjame tu teléfono y les paso tu caso para que te escriban en cuanto puedan.';
// Aviso a mitad de cola. Existe para que no haya silencio: un chat mudo diez minutos se
// lee como abandono, y es justo cuando la gente cierra la pestaña.
const QUEUE_WAIT_TEXT = 'Sigo buscando a alguien del equipo, están terminando otra conversación. Gracias por esperar — en cuanto se libere alguien te escribe aquí mismo.';

// Atiende la cola: avisa a mitad y solo se rinde al final. En el canal WEB el mensaje no se
// envía a ningún proveedor — se guarda y el widget lo recoge en su sondeo.
async function expireTakeovers(env) {
  const cutoff = new Date(Date.now() - TAKEOVER_GRACE_MIN * 60000).toISOString();
  // LIMIT bajo a propósito: el cron ya gasta consultas en la cola de leads y los avisos, y
  // el plan gratuito de D1 corta en 50 por invocación.
  const rows = (await env.DB.prepare(`SELECT id, tenant_id, external_id, channel, inbox_address, demo, msgs, state_at, queue_pings
    FROM conversations WHERE state='esperando' AND state_at <= ? LIMIT 5`).bind(cutoff).all()).results || [];
  for (const c of rows) {
    const esperados = waitedMin(c.state_at);
    const seRinde = esperados >= QUEUE_MAX_MIN;
    // A mitad de cola solo se avisa UNA vez: sin queue_pings el cron repetiría el mismo
    // mensaje cada 5 minutos hasta agotar la espera.
    if (!seRinde && Number(c.queue_pings) > 0) continue;
    const texto = seRinde ? NO_ADVISOR_TEXT : QUEUE_WAIT_TEXT;
    // ORDEN CRÍTICO: el mensaje se GUARDA antes de cambiar el estado. El widget del canal web
    // deja de preguntar en cuanto ve 'bot', así que al revés —como estaba— su sondeo podía
    // caer en el hueco entre el UPDATE y el guardado y el aviso de los 15 minutos se
    // escribía cuando ya no había nadie escuchando. Es exactamente lo que vio Juan: el de
    // los 10 llegó y el de los 15 no.
    await convAppend(env, { id: c.id, tenant: c.tenant_id, channel: c.channel, externalId: c.external_id,
      inbox: c.inbox_address, demo: c.demo || '', msgs: c.msgs, isNew: false },
    [{ role: 'assistant', content: texto }]);
    if (seRinde) {
      // Se libera SIEMPRE, aunque el envío por Twilio falle después: dejarla en 'esperando'
      // la congelaría y el bot no volvería a contestarle nunca.
      await env.DB.prepare("UPDATE conversations SET state='bot', state_at=? WHERE id=? AND state='esperando'")
        .bind(new Date().toISOString(), c.id).run();
      if (env.KV) { try { await env.KV.delete(`pause:${c.tenant_id}:${c.external_id}`); } catch (_) {} }
      console.log(JSON.stringify({ level: 'info', code: 'takeover_expired', via: 'cron', channel: c.channel, waited: Math.round(esperados) }));
    } else {
      await env.DB.prepare('UPDATE conversations SET queue_pings=queue_pings+1 WHERE id=?').bind(c.id).run();
      console.log(JSON.stringify({ level: 'info', code: 'queue_ping', channel: c.channel, waited: Math.round(esperados) }));
    }
    // En web el guardado YA es la entrega: el widget lo recoge en su sondeo. Solo los canales
    // de Twilio necesitan salida, y su fallo no puede deshacer nada de lo anterior.
    if (c.channel === 'web' || !c.inbox_address) continue;
    const tenant = await env.DB.prepare('SELECT * FROM tenants WHERE id=?').bind(c.tenant_id).first();
    if (!tenant) continue;
    const sent = await sendTwilioText(env, tenant, c.inbox_address, c.external_id, texto);
    if (!sent.ok) {
      console.log(JSON.stringify({ level: 'error', code: 'queue_notice_failed', tenant: tenant.slug, error: clean(sent.error || 'skipped', 40) }));
    }
  }
}

const MINUTE_CRON = '* * * * *';

// Seguimiento comercial tras silencio. Solo WhatsApp: en web no hay un navegador
// necesariamente abierto y fuera del canal no existe una entrega fiable. La ventana se
// limita a 23 h para no rozar el cierre de texto libre de Meta. Cada conversación se
// reclama antes de enviar y solo puede producir una salida correcta.
const FOLLOWUP_CLOSED_RE = /(?:hasta pronto|cuando quieras[, ]+aqu[ií]|aqu[ií] estar[eé]|(?:conversaci[oó]n|solicitud).{0,40}cerrad)/i;
export async function processConversationFollowups(env, now = new Date().toISOString()) {
  const rows = (await env.DB.prepare(`
    SELECT c.id,c.tenant_id,c.external_id,c.inbox_address,c.demo,c.msgs,c.last_at,
           t.slug,t.team_whatsapp,t.followup_message,
           (SELECT m.text FROM conv_messages m WHERE m.conversation_id=c.id ORDER BY m.id DESC LIMIT 1) AS last_text
    FROM conversations c JOIN tenants t ON t.id=c.tenant_id
    WHERE t.active=1 AND t.followup_enabled=1 AND t.followup_enabled_at IS NOT NULL
      AND t.followup_message IS NOT NULL AND c.channel='whatsapp' AND c.state='bot'
      AND c.lead_id IS NOT NULL AND c.inbox_address IS NOT NULL
      AND c.followup_sent_at IS NULL AND COALESCE(c.followup_attempts,0)<3
      AND c.last_inbound_at IS NOT NULL
      AND datetime(c.last_at, printf('+%d minutes',t.followup_delay_minutes)) <= datetime(?)
      AND datetime(c.last_inbound_at) >= datetime(?,'-23 hours')
      AND datetime(c.last_inbound_at) >= datetime(t.followup_enabled_at)
      AND (SELECT m.role FROM conv_messages m WHERE m.conversation_id=c.id ORDER BY m.id DESC LIMIT 1)='assistant'
      AND NOT EXISTS (SELECT 1 FROM event_reservations r WHERE r.tenant_id=c.tenant_id AND r.conversation_id=c.id)
      AND NOT EXISTS (SELECT 1 FROM contact_consents cc WHERE cc.tenant_id=c.tenant_id
        AND cc.contact=c.external_id AND cc.status='withdrawn')
    ORDER BY c.last_at ASC LIMIT 10`).bind(now, now).all()).results || [];
  let sent = 0;
  for (const c of rows) {
    const team = String(c.team_whatsapp || '').split(',').map((v) => v.trim()).filter(Boolean);
    if (c.demo || team.includes(c.external_id) || FOLLOWUP_CLOSED_RE.test(String(c.last_text || ''))) continue;
    if (c.tenant_id === NAYA_TENANT_ID) {
      const history = (await env.DB.prepare('SELECT role,text FROM conv_messages WHERE conversation_id=? ORDER BY id').bind(c.id).all()).results || [];
      if (!nayaFollowupPending(history)) continue;
    }
    const claimedAt = new Date().toISOString();
    const claim = await env.DB.prepare(`UPDATE conversations
      SET followup_sent_at=?,followup_attempts=COALESCE(followup_attempts,0)+1
      WHERE id=? AND followup_sent_at IS NULL AND last_at=?`).bind(claimedAt, c.id, c.last_at).run();
    if (!claim.meta || !claim.meta.changes) continue;
    try {
      const tenant = await env.DB.prepare('SELECT * FROM tenants WHERE id=?').bind(c.tenant_id).first();
      if (!tenant) throw new Error('tenant_missing');
      const delivered = await sendTwilioText(env, tenant, c.inbox_address, c.external_id, c.followup_message);
      if (!delivered.ok) throw new Error(delivered.error || 'twilio_failed');
      await convAppend(env, {
        id: c.id, tenant: c.tenant_id, channel: 'whatsapp', externalId: c.external_id,
        inbox: c.inbox_address, demo: '', msgs: c.msgs, isNew: false,
      }, [{ role: 'assistant', content: c.followup_message }]);
      sent++;
      console.log(JSON.stringify({ level: 'info', code: 'conversation_followup_sent', tenant: c.slug }));
    } catch (error) {
      await env.DB.prepare('UPDATE conversations SET followup_sent_at=NULL WHERE id=? AND followup_sent_at=?')
        .bind(c.id, claimedAt).run();
      console.log(JSON.stringify({ level: 'error', code: 'conversation_followup_failed', tenant: c.slug, error: clean(String(error.message || error), 60) }));
    }
  }
  return { candidates: rows.length, sent };
}

async function scheduled(env, cron) {
  if (!env.DB) return;
  const now = new Date().toISOString();
  // El reloj de CADA MINUTO solo atiende la cola de espera: es lo único que necesita
  // precisión de minuto. Lo demás no puede correr cada minuto porque drainQueuedLeads hace
  // un LISTADO de KV por tick (1.000/día en el plan gratuito) y porque multiplicaría por
  // cinco los reintentos a Twilio y a Telegram.
  if (cron === MINUTE_CRON) {
    try { await expireTakeovers(env); } catch (error) {
      console.log(JSON.stringify({ level: 'error', code: 'takeover_expiry_failed', error: clean(String(error.message || error), 80) }));
    }
    return;
  }
  try { await purgeMedia(env, now); } catch (error) { console.log(JSON.stringify({ level: 'error', code: 'media_purge_failed', error: error.name })); }
  await drainQueuedLeads(env);
  try { await pollProvisioning(env); } catch (_) {}
  try { await pollTemplateApprovals(env); } catch (error) {
    console.log(JSON.stringify({ level: 'error', code: 'template_poll_failed', error: clean(String(error.message || error), 80) }));
  }
  // Confirmaciones (F1): sembrar y entregar recordatorios de cita. Nunca lanza hacia
  // fuera: un fallo aquí no puede impedir que se entreguen los avisos de leads.
  try { await processReminders(env); } catch (error) {
    console.log(JSON.stringify({ level: 'error', code: 'reminders_cron_failed', error: clean(String(error.message || error), 80) }));
  }
  try { await processConversationFollowups(env, now); } catch (error) {
    console.log(JSON.stringify({ level: 'error', code: 'conversation_followups_cron_failed', error: clean(String(error.message || error), 80) }));
  }
  if (bookingOrigin(env)) {
    try {
      await env.DB.batch([
        env.DB.prepare('DELETE FROM booking_rate_limits WHERE key IN (SELECT key FROM booking_rate_limits WHERE expires_at<? LIMIT 500)').bind(Date.now()-86400000),
        env.DB.prepare("DELETE FROM booking_claims WHERE id IN (SELECT id FROM booking_claims WHERE (state='hold' AND expires_at<?) OR (state='booked' AND busy_until<?) LIMIT 100)").bind(new Date(Date.now()-86400000).toISOString(),new Date(Date.now()-86400000).toISOString()),
      ]);
    } catch (_) { console.log(JSON.stringify({level:'warn',code:'booking_cleanup_unavailable'})); }
  }
  try { await processBookingNotifications(env); } catch (_) { console.log(JSON.stringify({level:'warn',code:'booking_notifications_unavailable'})); }
  // Dos consultas con ORDER BY: lo entregable (pending/failed) tiene prioridad y las
  // filas 'skipped' perpetuas no pueden acaparar la ventana del cron (inanición).
  // Red por si el reloj de cada minuto no llegara a dispararse: es idempotente, así que
  // repetirlo no cuesta nada y sin esto un fallo del otro trigger congelaría la cola.
  try { await expireTakeovers(env); } catch (error) {
    console.log(JSON.stringify({ level: 'error', code: 'takeover_expiry_failed', error: clean(String(error.message || error), 80) }));
  }
  // El informe semanal vive aquí y no en un trigger propio: así un fallo se reintenta en
  // el tick siguiente en vez de esperar una semana. Fuera de la ventana del lunes, sale
  // sin tocar D1. Nunca lanza: no puede impedir que se entreguen los avisos de leads.
  try { await sendWeeklyReports(env, now); } catch (error) {
    console.log(JSON.stringify({ level: 'error', code: 'weekly_report_failed', error: clean(String(error.message || error), 80) }));
  }
  const due = (await env.DB.prepare(`
    SELECT lead_id FROM lead_notifications
    WHERE status IN ('pending','failed') AND attempts < 5
      AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
    GROUP BY lead_id ORDER BY MIN(updated_at) ASC LIMIT 20`).bind(now).all()).results;
  const idle = (await env.DB.prepare(`
    SELECT lead_id FROM lead_notifications
    WHERE status = 'skipped' AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
    GROUP BY lead_id ORDER BY MIN(updated_at) ASC LIMIT 5`).bind(now).all()).results;
  for (const row of [...due, ...idle]) await processNotifications(env, row.lead_id);
  // Purga acotada: una acumulación grande no debe chocar con los límites por sentencia de D1.
  await env.DB.prepare('DELETE FROM leads WHERE id IN (SELECT id FROM leads WHERE expires_at <= ? LIMIT 500)').bind(now).run();
  // Transcripciones (migración 0021): retención propia y MÁS CORTA que la de los leads —
  // una transcripción es más sensible que una ficha. LIMIT bajo porque cada fila arrastra
  // sus mensajes por ON DELETE CASCADE: 100 conversaciones pueden ser miles de filas.
  try {
    await env.DB.prepare('DELETE FROM conversations WHERE id IN (SELECT id FROM conversations WHERE expires_at <= ? LIMIT 100)').bind(now).run();
    await purgeInstagramReceipts(env, convRetentionDays(env));
  } catch (error) {
    console.log(JSON.stringify({ level: 'error', code: 'conv_purge_failed', error: clean(String(error.message || error), 80) }));
  }
}

// ── Sub-app admin: los dominios migrados a worker/routes/*.js ────────────────
// El scope aquí NO se resuelve: llega puesto en el contexto — en producción lo pone
// mwResolveScope; en los tests, la inyección de abajo. Así el barrido adversario de
// test/aislamiento.test.js ejerce EXACTAMENTE el mismo despacho que producción.
const COMPAT_INJECT = new WeakMap();

function buildAdminApp() {
  const admin = new Hono();
  admin.use('/api/admin/*', async (c, next) => {
    // Inyección de scope/config para las llamadas directas de los tests
    // (testing.adminRouter): producción nunca tiene entrada en el WeakMap.
    const inj = COMPAT_INJECT.get(c.req.raw);
    if (inj) { c.set('scope', inj.scope); c.set('config', inj.config); }
    await next();
  });
  // La lista blanca del rol cliente, ANTES de cualquier handler (403 sin tocar datos).
  admin.use('/api/admin/*', workspaceGate);
  admin.use('/api/admin/*', clienteGate);
  admin.use('/api/admin/*', moduloGate);
  admin.route('/', rutasConfig);
  admin.route('/', rutasFinanzas);
  admin.route('/', rutasGestion);
  admin.route('/', rutasFiscal);
  admin.route('/', rutasLeads);
  admin.route('/', rutasConversaciones);
  admin.route('/', rutasConexiones);
  admin.route('/', createInstagramRoutes());
  admin.route('/', rutasBiblioteca);
  admin.route('/', rutasCalendario);
  admin.route('/', rutasEditorial);
  admin.route('/', rutasSolicitudes);
  admin.route('/', rutasEventos);
  admin.route('/', rutasTenants);
  return admin;
}
const adminApp = buildAdminApp();
// Ruta admin sin handler = 404 'not_found' LANZADO, como el final del monolito: el
// catch central de producción lo formatea y los tests lo reciben como HttpError.
adminApp.notFound(() => { throw new HttpError(404, 'not_found'); });
// Los errores SALEN como excepción (no como Response): el catch central de la app de
// producción los formatea, y los tests que llaman testing.adminRouter los reciben
// tal cual (assert.rejects con e.status / e.code, como siempre).
adminApp.onError((error) => { throw error; });

// El contrato histórico del router admin, ahora como despachador hacia los dominios
// de worker/routes/. Los tests lo invocan directo con el scope ya resuelto — misma
// firma y semántica que el monolito que sustituye.
async function adminRouter(request, env, ctx, path, url, config, scope) {
  const mobileTarget = previewTarget(path, request.method, scope);
  if (mobileTarget) {
    path = mobileTarget;
    env = readOnlyEnv(env);
  }
  // El destino se construye con el `path` del contrato (los tests a veces pasan una
  // `url` que no coincide) y con el search de `url`, que es de donde los handlers
  // leen los query params.
  const destino = new URL(request.url);
  destino.pathname = path;
  destino.search = url ? url.search : '';
  const req = new Request(destino, request);
  COMPAT_INJECT.set(req, { scope, config });
  return adminApp.fetch(req, env, ctx);
}

// ── Ensamblaje del worker (Hono 4) ───────────────────────────────────────────
// El router if/else de antes es ahora una app de Hono: las rutas públicas viven en
// worker/routes/publico.js y todo /api/admin/* pasa OBLIGATORIAMENTE por la cadena
// de middlewares de worker/middleware.js (host → CORS → identidad → scope). La
// conducta —orden de guardas, códigos, cuerpos— es la misma; los tests la fijan.

// El catch central de siempre, como onError de Hono: todos los errores salen como
// {ok:false, error:"<código>"} (+ why si el tercero dio un motivo), se loguean con
// código/status/cf-ray — nunca con PII — y llevan CORS público si el Origin está
// en la allowlist (si no, el navegador ni deja leer el cuerpo del error).
async function errorAlCuerpo(error, c) {
  const { status, code, detail, why } = errorResponseParts(error);
  console.log(JSON.stringify({ level: status >= 500 ? 'error' : 'warn', code, status, path: c.req.path, ...detail, requestId: c.req.raw.headers.get('cf-ray') || crypto.randomUUID() }));
  return json({ ok: false, error: code, ...(why ? { why } : {}) }, status, (await publicCors(c.req.raw, c.env).catch(() => null)) || {});
}

function buildApp(config) {
  const app = new Hono();
  // La config (prompts SYSTEM/DEMOS/GUARDRAILS del entrypoint) viaja en el contexto:
  // los handlers la leen con c.get('config') igual que antes la recibían por parámetro.
  app.use('*', async (c, next) => { c.set('config', config); await next(); });
  app.use('*', async (c, next) => {
    if (bookingHost(c.env) && new URL(c.req.url).hostname === bookingHost(c.env)) return reserva.fetch(c.req.raw, c.env, c.executionCtx);
    await next();
  });
  // Perímetro admin: la cadena entera se aplica a TODO /api/admin/* — un endpoint
  // nuevo no puede registrarse fuera de ella (esa es la mejora de fondo).
  app.use('/api/admin/*', mwAdminHost, mwAdminCors, mwAdminIdentity, mwResolveScope);
  app.all('/api/admin/*', (c) => adminRouter(c.req.raw, c.env, c.executionCtx, c.req.path, new URL(c.req.url), c.get('config'), c.get('scope')));
  app.route('/', publico);
  // El 404 se LANZA (no se responde) para que pase por errorAlCuerpo como cualquier
  // otro error: mismo cuerpo, mismo log, mismo CORS.
  app.all('*', () => { throw new HttpError(404, 'not_found'); });
  app.onError(errorAlCuerpo);
  return app;
}

export function createWorker(config) {
  const app = buildApp(config);
  return {
    async fetch(request, env, ctx) {
      // La barra final se normaliza ANTES de enrutar (Hono distingue /chat de /chat/
      // y el router viejo no): /chat/ sigue siendo /chat, como siempre.
      const url = new URL(request.url);
      const path = url.pathname.replace(/\/$/, '') || '/';
      if (path !== url.pathname) { url.pathname = path; request = new Request(url, request); }
      return app.fetch(request, env, ctx);
    },
    async scheduled(event, env, ctx) { ctx.waitUntil(scheduled(env, event && event.cron)); },
  };
}

export const testing = { withManageLink, confirmationTemplateVariables, pollTemplateRevisions, senderPhone, PLANES, MODULOS, modulosDe, canalesOcupados, assertPlanChannelLimit, scheduled, MINUTE_CRON, processReminders, reminderHoursFor, reminderTemplateVariables, samePhone, tenantTemplate, pollTemplateApprovals, REMINDER_KIND, waitedMin, QUEUE_MAX_MIN, QUEUE_WAIT_TEXT, canAttend, velaiTenantId, handleChatPoll, handleEventIntake, eventIntakeToken, VISITOR_AWAY_MS, expireTakeovers, NO_ADVISOR_TEXT, graceExpired, systemWithHandoff, HANDOFF_ON, HANDOFF_OFF, supportWindows, withinSupportHours, advisorAvailable, CONV_STATES, TAKEOVER_GRACE_MIN, settleReply, TRUNCATED_CLOSING, trimToSentence, waBody, replyWindow, reportPeriod, reportMetric, weeklyReportText, weeklyStats, sendWeeklyReports, convLoad, convAppend, convLinkLead, convFilters, convRetentionDays, UNANSWERED_RE, CONV_WINDOW, cloudflareUsage, CF_FREE_LIMITS, recordConversation, aiCost, recordAiUsage, rateLimited, memLimited, applySenderProfile, pushSenderProfile, clean, persistLead, leadAlertStatus, captureWhatsAppLead, leadFromSummary, leadCaptureDone, activeTenantEvent, captureEventInterest, eventClosingState, eventReservationPricing, eventPaymentProofReply, eventConsentReply, notificationText, errorResponseParts, tenantByAddress, syncPrimaryChannel, assertChannelFree, normalizePhone, extractPhone, extractPhoneFromMessages, safeUtm, publicCors, validTwilioSignature, callAnthropic, callAnthropicRaw, runToolLoop, calendarExecutor, calendarSystem, tenantCalendar, validCalendarDate, availableSlots, handleCalendarCallback, calendarCallbackFor, sendTwilioText, timingSafeEqual, telegramBotUsername, telegramSetWebhook, telegramWebhookInfo, handleTelegramWebhook, sendTelegramText, tenantTelegramToken, telegramThreadFor, registerTelegramTopic, csvCell, expiryDate, leadFilters, isDemoKey, templateVar, leadTemplateVariables, readJson, deliver, drainQueuedLeads, verifyTurnstile, systemFor, validateTenant, invalidateTenantCache, tenantWriteError, assertNotActivePending, tenantChannelSummary, channelsForScope, routingChannelState, handleProvision, pollProvisioning, fillSeries, resolveScope, scopeClause, assertOwnTenant, clienteAllowed, adminRouter, recordAuthFailure, handleAdmin, handleWidgetBoot, allowedOrigins, envOrigins, syncPanelGate, envAdmins, syncAdminGate, getSetting, setSetting, withCfToken };
