// Perímetro del panel como ESTRUCTURA, no como disciplina (migración a Hono 4).
//
// Antes, cada petición admin pasaba por handleAdmin —una función que había que
// acordarse de llamar— y el aislamiento vivía en que cada handler del monolito
// recordara su puerta. Ahora la cadena identidad → scope → clienteAllowed son
// middlewares de Hono aplicados a TODO /api/admin/*: un endpoint nuevo nace ya
// detrás de ellas, no puede registrarse fuera del perímetro.
//
// Orden (el mismo que tenía handleAdmin, verificado por tests):
//   mwAdminHost      solo el hostname de ADMIN_ORIGIN (en workers.dev, 404)
//   mwAdminCors      el Origin de una escritura debe ser el propio panel
//   mwAdminIdentity  JWT de Cloudflare Access verificado (firma JWKS, iss, aud, exp)
//   mwResolveScope   identidad → alcance (quién eres → qué filas ves) + rate limit
//   clienteGate      lista blanca de rutas del rol cliente (403 ANTES de tocar datos)
//
// Lo que NO vive aquí: scopeClause/assertOwnTenant se aplican DENTRO de cada
// consulta — el middleware sabe QUIÉN pregunta, pero solo el handler sabe qué
// SQL construye. Esa mitad la vigila scripts/check-aislamiento.mjs.
import { MODULOS, modulosDe, esPlan } from './planes.js';
import { templateKind } from './plantillas.js';
import { HttpError, clean, rateLimited, sendTelegramText, escapeHtml, decodeBase64Url } from './app.js';
import { panelTermsAcceptance } from './panel-terms.js';

// Sin fallback silencioso: si ADMIN_ORIGIN falta o es inválida, las rutas de admin
// fallan con 503 explícito — pero las rutas públicas del router no deben verse afectadas,
// por eso estas funciones devuelven null en vez de lanzar.
export function adminOrigin(env) {
  try { return new URL(env.ADMIN_ORIGIN).origin; } catch (_) { return null; }
}

export function adminHost(env) {
  const origin = adminOrigin(env);
  return origin ? new URL(origin).hostname : null;
}

export function adminCorsGuard(request, env) {
  const expected = adminOrigin(env);
  if (!expected) throw new HttpError(503, 'admin_misconfigured');
  const origin = request.headers.get('Origin');
  // Comparar orígenes normalizados: una barra final en la variable no debe romper las escrituras.
  if (origin && origin !== expected) throw new HttpError(403, 'invalid_admin_origin');
}

// Caché del JWKS de Access en memoria del isolate (10 min): evita un fetch externo
// por cada petición del panel. Ante un kid desconocido (rotación) se refresca una vez.
let jwksCache = { keys: null, fetchedAt: 0 };
async function accessKeys(issuer, forceRefresh = false) {
  if (forceRefresh || !jwksCache.keys || Date.now() - jwksCache.fetchedAt > 600000) {
    const jwks = await (await fetch(`${issuer}/cdn-cgi/access/certs`, { signal: AbortSignal.timeout(5000) })).json();
    jwksCache = { keys: jwks.keys || [], fetchedAt: Date.now() };
  }
  return jwksCache.keys;
}

let jwksLastForcedRefresh = 0;

export async function adminIdentity(request, env) {
  const token = request.headers.get('Cf-Access-Jwt-Assertion');
  if (!token || !env.TEAM_DOMAIN || !env.POLICY_AUD) throw new HttpError(401, 'admin_unauthorized');
  const parts = token.split('.');
  if (parts.length !== 3) throw new HttpError(401, 'admin_unauthorized');
  // Datos del atacante: base64/JSON inválidos son 401, no un 500 del catch genérico.
  let header, payload;
  try {
    header = JSON.parse(new TextDecoder().decode(decodeBase64Url(parts[0])));
    payload = JSON.parse(new TextDecoder().decode(decodeBase64Url(parts[1])));
  } catch (_) { throw new HttpError(401, 'admin_unauthorized'); }
  if (header.alg !== 'RS256') throw new HttpError(401, 'admin_unauthorized');
  const issuer = env.TEAM_DOMAIN.replace(/\/$/, '');
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  // exp ausente o no numérico debe rechazar: NaN <= Date.now() es false y colaría.
  if (payload.iss !== issuer || !aud.includes(env.POLICY_AUD) || !Number.isFinite(payload.exp) || payload.exp * 1000 <= Date.now()) throw new HttpError(401, 'admin_unauthorized');
  let jwk = (await accessKeys(issuer)).find((item) => item.kid === header.kid);
  if (!jwk && Date.now() - jwksLastForcedRefresh > 30000) {
    // Antirebote: un kid inventado no puede forzar un fetch al JWKS por petición.
    jwksLastForcedRefresh = Date.now();
    jwk = (await accessKeys(issuer, true)).find((item) => item.kid === header.kid);
  }
  if (!jwk) throw new HttpError(401, 'admin_unauthorized');
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, decodeBase64Url(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  if (!valid) throw new HttpError(401, 'admin_unauthorized');
  return clean(payload.email, 200) || 'admin';
}

// ── Identidad → alcance (SPEC-HANDOFF §B) ────────────────────────────────────
// Access dice QUIÉN eres; esto dice QUÉ puedes ver. Sin coincidencia no se entra:
// que Access te deje pasar no te autoriza a ver leads de nadie. Los admins van en
// ADMIN_EMAILS (var), nunca en la tabla: una fila borrada no deja a Velai fuera.
// Admins raíz: los del entorno, indestructibles (ninguna operación del panel los toca).
export function envAdmins(env) {
  return clean(env.ADMIN_EMAILS, 500).split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
}

// fin_socios gestiona beneficiarios del reparto; nunca concede acceso al libro.
export function envSocios(env) {
  return [...new Set(String(env.SOCIOS_EMAILS || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean))];
}

// Permisos finos sobre áreas cerradas del panel (migración 0040). Se resuelven UNA vez,
// al resolver el alcance, y viajan en el scope: así las guardas de cada handler siguen
// siendo síncronas y no tocan D1 — test/finanzas.test.js exige que un no-socio reciba
// 403 SIN una sola consulta, y ese barrido es lo que impide que la puerta número
// dieciocho se escriba distinta.
export const PERMISOS = ['finanzas'];

export async function permisosDe(env, email) {
  // En try/catch como admin_users (0009): si la tabla aún no está migrada el panel no
  // se cae — simplemente no hay permisos concedidos y manda el entorno.
  try {
    const rows = (await env.DB.prepare('SELECT permiso FROM admin_permisos WHERE lower(email) = ?')
      .bind(String(email).toLowerCase()).all()).results || [];
    return [...new Set(rows.map((r) => r.permiso).filter((p) => PERMISOS.includes(p)))];
  } catch (_) { return []; }
}

// Dos orígenes, a propósito: SOCIOS_EMAILS es la raíz (sobrevive a cualquier borrado de
// D1) y admin_permisos es lo que la cuenta raíz concede y revoca desde el panel.
export function esSocio(env, scope) {
  return scope.role === 'velai' && (
    envSocios(env).includes(String(scope.email || '').toLowerCase())
    || (scope.permisos || []).includes('finanzas'));
}

export async function resolveScope(env, email) {
  const who = String(email).toLowerCase();
  // Raíz = todos los permisos, sin fila que lo diga: es la cuenta que los concede.
  if (envAdmins(env).includes(who)) return { role: 'velai', tenantId: null, email, raiz: true, permisos: PERMISOS, modulos: MODULOS };
  // Admins gestionados desde el panel (admin_users, migración 0009). En try/catch:
  // si la tabla aún no existe, el panel no se cae — simplemente no hay admins de D1.
  try {
    const admin = await env.DB.prepare('SELECT email FROM admin_users WHERE lower(email) = ?').bind(who).first();
    if (admin) return { role: 'velai', tenantId: null, email, raiz: false, permisos: await permisosDe(env, who), modulos: MODULOS };
  } catch (_) {}
  const row = await env.DB.prepare('SELECT tenant_id, role FROM tenant_users WHERE lower(email) = ?')
    .bind(who).first();
  if (!row) throw new HttpError(403, 'not_authorized');
  let plan = null; let modulos = [];
  // Ante un despliegue sin migrar, solo se cierran las áreas contratables.
  try {
    const [tenant, overrides] = await env.DB.batch([
      env.DB.prepare('SELECT plan FROM tenants WHERE id=?').bind(row.tenant_id),
      env.DB.prepare('SELECT modulo,estado FROM tenant_modulos WHERE tenant_id=?').bind(row.tenant_id),
    ]);
    plan = tenant.results?.[0]?.plan ?? null;
    modulos = modulosDe(plan, overrides.results || []);
  } catch (_) {}
  return { role: 'cliente', tenantId: row.tenant_id, email, plan, modulos };
}

// Único punto de paso del aislamiento (NO NEGOCIABLE): con tenantId la condición
// filtra; con null (Velai) se anula. Ningún endpoint construye SQL de leads —ni de
// conversaciones— sin esto. El alias es parámetro para que las tablas nuevas usen ESTA
// función en vez de escribirse su propio filtro: un segundo punto de paso es un agujero.
export function scopeClause(scope, alias = 'l') {
  return scope.tenantId
    ? { sql: ` AND ${alias}.tenant_id = ?`, args: [scope.tenantId] }
    : { sql: '', args: [] };
}

// La OTRA mitad del aislamiento. scopeClause filtra listados; esto cierra los recursos
// direccionados por su id en la ruta (/tenants/:id/...), donde no hay listado que filtrar
// y la única defensa es comprobar que ese id es el tuyo ANTES de leer la fila.
// Ajeno = 404 y nunca 403: un 403 confirmaría que el tenant existe.
// Estaba escrita a mano en nueve sitios; ahora tiene nombre para que check-aislamiento.mjs
// pueda exigirla y para que la puerta número diez no se escriba distinta.
export function assertOwnTenant(scope, tenantId) {
  if (scope.role !== 'velai' && scope.tenantId !== tenantId) throw new HttpError(404, 'not_found');
  return tenantId;
}

// Rutas que el rol cliente SÍ puede usar. Todo lo demás — tenants, provisioning,
// preview, versiones, retry, borrado RGPD — es 403 ANTES de tocar datos.
// OJO: test/aislamiento.test.js LEE el código fuente de esta función (toString) para
// exigir que cada ruta abierta tenga su caso en el barrido adversario. Mantén el
// formato de cada línea: `if (path === '...') ...` o `if (/regex/.test(path) ...`.
export function clienteAllowed(path, method) {
  if (path === '/api/admin/terms' && method === 'GET') return true;
  if (path === '/api/admin/terms/accept' && method === 'POST') return true;
  if (path === '/api/admin/notificaciones' && method === 'GET') return true;
  if (path === '/api/admin/notificaciones/leidas' && method === 'POST') return true;
  if (path === '/api/admin/cobros/mio' && method === 'GET') return true;
  if (path === '/api/admin/leads' && method === 'GET') return true;
  if (path === '/api/admin/leads/export.csv' && method === 'GET') return true;
  if (path === '/api/admin/appointments' && method === 'GET') return true;
  if (/^\/api\/admin\/tenants\/[0-9a-f-]+\/editorial$/i.test(path) && ['GET', 'POST'].includes(method)) return true;
  if (/^\/api\/admin\/tenants\/[0-9a-f-]+\/editorial\/[0-9a-f-]+$/i.test(path) && ['PATCH', 'DELETE'].includes(method)) return true;
  if (path === '/api/admin/events' && method === 'GET') return true;
  if (/^\/api\/admin\/events\/reservations\/[0-9a-f-]+$/i.test(path) && method === 'PATCH') return true;
  if (/^\/api\/admin\/events\/codes\/[0-9a-f-]+$/i.test(path) && method === 'PATCH') return true;
  // Sus plantillas, en su espacio (solo lectura): el handler devuelve SOLO su fila
  // (el id sale del scope) y sin sids. La gestión sigue siendo solo de Velai.
  if (path === '/api/admin/plantillas' && method === 'GET') return true;
  // Sus SOLICITUDES de cambio: crear (validada contra el catálogo, tenant del scope,
  // 1 pendiente por tipo) y ver las suyas. Aprobar/rechazar sigue siendo solo-Velai.
  if (path === '/api/admin/solicitudes' && ['GET', 'POST'].includes(method)) return true;
  // El TEXTO de sus plantillas de citas (SPEC-NOTIFICACION-CITA): el handler exige que el
  // :id sea el suyo (ajeno = 404), valida contra el catálogo y el resto lo revisa Meta.
  if (/^\/api\/admin\/tenants\/[0-9a-f-]+\/plantillas\/[a-z0-9_-]+$/i.test(path) && method === 'POST') return true;
  // Calendario en autoservicio: el cliente conecta y gestiona SU calendario. El
  // handler exige que el :id sea el suyo (ajeno = 404, nunca 403).
  if (/^\/api\/admin\/tenants\/[0-9a-f-]+\/calendar$/i.test(path) && ['GET', 'PATCH', 'DELETE'].includes(method)) return true;
  if (/^\/api\/admin\/tenants\/[0-9a-f-]+\/calendar\/connect$/i.test(path) && method === 'POST') return true;
  if (/^\/api\/admin\/tenants\/[0-9a-f-]+\/booking$/i.test(path) && ['GET', 'PATCH'].includes(method)) return true;
  // El logo del centro de SU QR de reservas: el handler exige que el :id sea el suyo.
  if (/^\/api\/admin\/tenants\/[0-9a-f-]+\/booking\/qr-logo$/i.test(path) && ['GET', 'POST', 'DELETE'].includes(method)) return true;
  if (/^\/api\/admin\/tenants\/[0-9a-f-]+\/services$/i.test(path) && ['GET', 'POST'].includes(method)) return true;
  if (/^\/api\/admin\/tenants\/[0-9a-f-]+\/media$/i.test(path) && ['GET', 'POST'].includes(method)) return true;
  if (/^\/api\/admin\/tenants\/[0-9a-f-]+\/media\/[0-9a-f-]+$/i.test(path) && ['PATCH', 'DELETE'].includes(method)) return true;
  if (/^\/api\/admin\/tenants\/[0-9a-f-]+\/services\/[0-9a-f-]+$/i.test(path) && ['PATCH', 'DELETE'].includes(method)) return true;
  // Telegram en autoservicio (SPEC-CONEXIONES PR1): mismo molde que el calendario.
  if (/^\/api\/admin\/tenants\/[0-9a-f-]+\/telegram$/i.test(path) && ['GET', 'DELETE'].includes(method)) return true;
  if (/^\/api\/admin\/tenants\/[0-9a-f-]+\/telegram\/link$/i.test(path) && method === 'POST') return true;
  if (/^\/api\/admin\/tenants\/[0-9a-f-]+\/telegram\/bot$/i.test(path) && ['POST', 'DELETE'].includes(method)) return true;
  if (/^\/api\/admin\/tenants\/[0-9a-f-]+\/whatsapp$/i.test(path) && method === 'GET') return true;
  // Sus canales, en su espacio. El handler colapsa los estados de diagnóstico y exige que
  // el :id sea el suyo. La vista GLOBAL de canales sigue siendo solo de Velai: lleva
  // números y nombres de otros clientes.
  if (/^\/api\/admin\/tenants\/[0-9a-f-]+\/channels$/i.test(path) && method === 'GET') return true;
  if (/^\/api\/admin\/tenants\/[0-9a-f-]+\/notify$/i.test(path) && method === 'PATCH') return true;
  // Probar SU informe semanal en SU grupo: el handler exige que el :id sea el suyo.
  if (/^\/api\/admin\/tenants\/[0-9a-f-]+\/report\/test$/i.test(path) && method === 'POST') return true;
  // Su logo es SU marca: el cliente lo sube desde Conexiones (el handler exige que el
  // :id sea el suyo — ajeno = 404) y de paso se aplica a su foto de WhatsApp.
  if (/^\/api\/admin\/tenants\/[0-9a-f-]+\/logo$/i.test(path) && method === 'POST') return true;
  // Aplicar a WhatsApp el logo que YA está guardado: volver a subir la misma imagen no
  // tiene sentido (Juan, 2026-08-24). Idempotente y con guarda own-only en el handler.
  if (/^\/api\/admin\/tenants\/[0-9a-f-]+\/logo\/apply$/i.test(path) && method === 'POST') return true;
  if (/^\/api\/admin\/tenants\/[0-9a-f-]+\/telegram\/topics$/i.test(path) && method === 'POST') return true;
  if (/^\/api\/admin\/tenants\/[0-9a-f-]+\/telegram\/topics\/\d+$/i.test(path) && ['PATCH', 'DELETE'].includes(method)) return true;
  if (path === '/api/admin/stats' && method === 'GET') return true;
  // Su saldo de IA: el handler lo fuerza a su propio tenant y no devuelve coste.
  if (path === '/api/admin/ai-balance' && method === 'GET') return true;
  if (path === '/api/admin/me' && method === 'GET') return true;
  if (path === '/api/admin/escalations' && method === 'GET') return true;
  // Sus conversaciones, en su espacio: el scope las filtra por tenant y el detalle exige
  // que la conversación sea suya (ajena = 404, nunca 403).
  if (path === '/api/admin/conversations' && method === 'GET') return true;
  if (path === '/api/admin/conversations/export.csv' && method === 'GET') return true;
  if (/^\/api\/admin\/conversations\/[0-9a-f-]+$/i.test(path) && method === 'GET') return true;
  // Su bandeja y sus respuestas: el scope filtra y el handler exige que la conversación
  // sea suya (ajena = 404).
  if (path === '/api/admin/inbox' && method === 'GET') return true;
  if (path === '/api/admin/alerts' && method === 'GET') return true;
  // Su disponibilidad y el control de SUS conversaciones (el handler exige que sean suyas).
  if (path === '/api/admin/availability' && ['GET', 'PATCH'].includes(method)) return true;
  if (/^\/api\/admin\/conversations\/[0-9a-f-]+\/(takeover|release)$/i.test(path) && method === 'POST') return true;
  if (/^\/api\/admin\/conversations\/[0-9a-f-]+\/reply$/i.test(path) && method === 'POST') return true;
  // Retomar con la plantilla aprobada (ventana cerrada): mismas puertas que reply.
  if (/^\/api\/admin\/conversations\/[0-9a-f-]+\/reengage$/i.test(path) && method === 'POST') return true;
  if (path === '/api/admin/escalations/resume' && method === 'POST') return true;
  if (/^\/api\/admin\/leads\/[0-9a-f-]+$/i.test(path) && (method === 'GET' || method === 'PATCH')) return true;
  if (/^\/api\/admin\/leads\/[0-9a-f-]+\/notes$/i.test(path) && method === 'POST') return true;
  return false;
}

// La interfaz no es la barrera: hasta aceptar la versión vigente, la API solo deja
// consultar la identidad, leer el documento y registrar la aceptación. Así una
// llamada manual no puede saltarse el paso obligatorio. En la vista previa móvil no
// existe una cuenta real ni se escriben datos, por lo que la puerta no aplica.
export async function panelTermsGate(c, next) {
  if (c.env.MOBILE_PREVIEW_READ_ONLY) return next();
  const path = c.req.path, method = c.req.method;
  if ((path === '/api/admin/me' && method === 'GET')
    || (path === '/api/admin/terms' && method === 'GET')
    || (path === '/api/admin/terms/accept' && method === 'POST')) return next();
  const scope = c.get('scope');
  // Las llamadas directas de tests inyectan este valor; producción consulta D1.
  if (scope?.termsAccepted === true) return next();
  if (scope?.termsAccepted === false) throw new HttpError(428, 'terms_acceptance_required');
  try {
    const status = await panelTermsAcceptance(c.env, scope?.email);
    if (!status.accepted) throw new HttpError(428, 'terms_acceptance_required');
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(503, 'terms_storage_unavailable');
  }
  await next();
}

// Con la política de Access en OTP-para-cualquier-correo (SPEC-USUARIOS §B.1), el 403
// de resolveScope pasa a ser la única cerradura. Tres compensaciones: registrar cada
// intento CON el correo (excepción deliberada a la regla de no-PII en logs — sin el
// correo no hay forense), alertar a la 3ª en una hora, y rate limit por correo.
export async function recordAuthFailure(env, email) {
  const who = String(email || '').toLowerCase().slice(0, 200);
  console.log(JSON.stringify({ level: 'warn', code: 'not_authorized', email: who }));
  if (!env.KV) return;
  try {
    const key = `authfail:${who}`;
    const attempts = Number(await env.KV.get(key) || 0) + 1;
    await env.KV.put(key, String(attempts), { expirationTtl: 3600 });
    // Solo en el tercer intento: ni al primero (ruido de altas a medias) ni en cada
    // uno posterior (el contador sigue subiendo pero la alerta ya salió esta hora).
    if (attempts === 3) {
      await sendTelegramText(env, `🔐 <b>Velai</b>: el correo <code>${escapeHtml(who)}</code> pasó Access pero acumula ${attempts} intentos sin autorización en la última hora.`);
    }
  } catch (_) {}
}

// ── Middlewares de Hono (la cadena de handleAdmin, hecha estructura) ──────────

// El panel y su API solo existen en el hostname de Access; en workers.dev el
// JWT seguiría siendo el guardián, pero no hay motivo para exponer la ruta.
export async function mwAdminHost(c, next) {
  const host = adminHost(c.env);
  if (!host) throw new HttpError(503, 'admin_misconfigured');
  if (new URL(c.req.url).hostname !== host) throw new HttpError(404, 'not_found');
  await next();
}

export async function mwAdminCors(c, next) {
  adminCorsGuard(c.req.raw, c.env);
  await next();
}

export async function mwAdminIdentity(c, next) {
  c.set('identity', await adminIdentity(c.req.raw, c.env));
  await next();
}

export async function mwResolveScope(c, next) {
  const identity = c.get('identity');
  if (!c.env.DB) throw new HttpError(503, 'lead_storage_not_configured');
  if (await rateLimited(c.env, String(identity).toLowerCase(), 'admin', 120)) throw new HttpError(429, 'rate_limited');
  let scope;
  try {
    scope = await resolveScope(c.env, identity);
  } catch (e) {
    if (e instanceof HttpError && e.code === 'not_authorized') c.executionCtx.waitUntil(recordAuthFailure(c.env, identity));
    throw e;
  }
  c.set('scope', scope);
  await next();
}

// Los tenants de la casa nunca son un «espacio»: ya son Velai, y marcarlos convertiría
// el selector en un segundo camino hacia lo que el admin ve sin cabecera.
export function slugsCasa(env) {
  return new Set(['velai', 'velai-messenger', clean(env.DEFAULT_TENANT_SLUG, 40) || 'velai']);
}
// Alias heredado: hasta la migración 0058 el panel guardaba `naya` en sessionStorage.
const WORKSPACE_ALIAS = { naya: 'colegiale-sevilla' };
const WORKSPACE_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;

// Opciones del selector Espacio: Velai y los clientes activos con espacio_velai=1
// (migración 0058), por nombre. El id es el slug real; el panel no tiene lista fija.
export async function espaciosVelai(env) {
  const casa = [...slugsCasa(env)];
  const rows = (await env.DB.prepare(`SELECT slug, name FROM tenants WHERE active=1 AND espacio_velai=1
    AND slug NOT IN (${casa.map(() => '?').join(',')}) ORDER BY name COLLATE NOCASE, slug`).bind(...casa).all()).results || [];
  return [{ id: 'velai', label: 'Velai · Admin' }, ...rows.map((r) => ({ id: r.slug, label: r.name || r.slug }))];
}

// El espacio es una restricción de la identidad administrativa ya verificada.
// Nunca resuelve otro correo, concede un permiso ni acepta un UUID de otro cliente.
// Qué clientes son espacio y si Velai atiende dentro lo decide la ficha del cliente
// (espacio_velai / espacio_atender): un slug ausente, inactivo o sin espacio = 403.
export async function workspaceGate(c, next) {
  const original = c.get('scope'), choice = c.req.raw.headers.get('X-Velai-Workspace');
  const admin = original.role === 'velai', preview = Boolean(c.env.MOBILE_PREVIEW_READ_ONLY);
  if (choice !== null && !admin) throw new HttpError(403, 'not_authorized');
  if (choice !== null && choice !== 'velai' && !WORKSPACE_RE.test(choice)) throw new HttpError(400, 'workspace_invalido');
  if (choice !== null && preview) throw new HttpError(400, 'workspace_preview_unavailable');
  const slug = choice === null || choice === 'velai' ? null : (WORKSPACE_ALIAS[choice] || choice);
  const workspace = { current: 'velai', canSwitch: admin && !preview, canAttend: !preview };
  if (slug) {
    if (slugsCasa(c.env).has(slug)) throw new HttpError(403, 'workspace_unavailable');
    let tenant, overrides;
    try {
      tenant = await c.env.DB.prepare('SELECT id,slug,name,plan,active,espacio_velai,espacio_atender FROM tenants WHERE slug=?').bind(slug).first();
      if (!tenant || Number(tenant.active) !== 1 || Number(tenant.espacio_velai) !== 1 || !esPlan(tenant.plan)) throw new HttpError(403, 'workspace_unavailable');
      overrides = (await c.env.DB.prepare('SELECT modulo,estado FROM tenant_modulos WHERE tenant_id=?').bind(tenant.id).all()).results;
      if (!Array.isArray(overrides)) throw new HttpError(503, 'workspace_unavailable');
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw new HttpError(503, 'workspace_unavailable');
    }
    const attend = Number(tenant.espacio_atender) === 1;
    // La disponibilidad es por persona Y tenant (agent_presence): con atención habilitada
    // queda acotada sola al tenant del espacio, que pasa a ser el scope.tenantId de abajo.
    if (!attend && c.req.path === '/api/admin/availability' && c.req.method === 'PATCH') throw new HttpError(403, 'espacio_sin_atencion');
    Object.assign(workspace, { current: tenant.slug, label: tenant.name || tenant.slug, canAttend: !preview && attend });
    // Actor y limitación de atención originales; no transportar raíz/finanzas al
    // espacio de cliente. Sin header la resolución ordinaria los conserva intactos.
    c.set('scope', { role:'cliente',tenantId:tenant.id,email:original.email,plan:tenant.plan,
      modulos:modulosDe(tenant.plan,overrides),permisos:[],raiz:false,workspaceAdmin:true,workspaceAttend:attend });
  }
  c.set('workspace', workspace);
  await next();
}

// La lista blanca del rol cliente, ANTES de que ningún handler toque datos. Vive en
// el sub-app admin (no en la cadena de identidad) para que el barrido de
// test/aislamiento.test.js —que inyecta el scope sin pasar por Access— la ejerza igual.
export async function clienteGate(c, next) {
  const scope = c.get('scope');
  if (scope.role !== 'velai' && !clienteAllowed(c.req.path, c.req.method)) throw new HttpError(403, 'not_authorized');
  await next();
}

// Lo que todo handler admin necesita del contexto de Hono, con los MISMOS nombres
// que tenían dentro del monolito: la migración de cada bloque es copiar el cuerpo.
export function partesAdmin(c) {
  const scope = c.get('scope');
  return {
    request: c.req.raw,
    env: c.env,
    ctx: c.executionCtx,
    url: new URL(c.req.url),
    config: c.get('config'),
    scope,
    actor: scope.email,
  };
}

// Mismo perímetro en producción y en el barrido adversario. Ajeno sigue siendo 404.
export const RUTA_MODULO = [
  [/^\/api\/admin\/appointments(?:\/|$)/, 'calendario'],
  [/^\/api\/admin\/tenants\/[^/]+\/editorial(?:\/|$)/, 'calendario'],
  [/^\/api\/admin\/tenants\/[^/]+\/calendar(?:\/|$)/, 'calendario'],
  // El texto de una plantilla exige el módulo que declara SU kind en el catálogo (las de
  // citas, Calendario; retomar_conversacion, ninguno). Un kind desconocido conserva la
  // puerta de siempre y el handler responde 404.
  [/^\/api\/admin\/tenants\/[^/]+\/plantillas(?:\/([^/]*))?(?:\/|$)/, (m) => {
    const def = templateKind(m[1]);
    return def ? def.modulo || null : 'calendario';
  }],
  [/^\/api\/admin\/tenants\/[^/]+\/(?:booking|services|reminders)(?:\/|$)/, 'citas'],
  [/^\/api\/admin\/events(?:\/|$)/, 'eventos'],
];
export async function moduloGate(c, next) {
  const scope = c.get('scope');
  if (scope.role !== 'velai') {
    let modulo = null;
    for (const [ruta, mod] of RUTA_MODULO) {
      const m = ruta.exec(c.req.path);
      if (m) { modulo = typeof mod === 'function' ? mod(m) : mod; break; }
    }
    if (modulo) {
      const tenantId = /^\/api\/admin\/tenants\/([^/]+)/.exec(c.req.path)?.[1];
      if (tenantId) assertOwnTenant(scope, tenantId);
      if (!scope.modulos?.includes(modulo)) throw new HttpError(403, 'modulo_no_contratado');
    }
  }
  await next();
}
