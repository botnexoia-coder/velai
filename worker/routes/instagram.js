// Conexión explícita por administrador; nunca devuelve secretos al panel.
import { Hono } from 'hono';
import { partesAdmin } from '../middleware.js';
import { encryptSecret } from '../crypto.js';
import { instagramEnabled, instagramProfile, subscribeInstagram, IG_ID } from '../instagram.js';
import { HttpError, json, NO_STORE, readJson, UUID_RE, assertChannelFree, invalidateTenantCache } from '../app.js';
import { assertPlanChannelLimit } from '../tenant-planes.js';

// Factoría declarada: evita inicialización circular al compartir los helpers del motor.
export function createInstagramRoutes() {
  const instagram = new Hono();

  async function tenantFor(c) {
    const { env, scope } = partesAdmin(c);
    if (scope.role !== 'velai') throw new HttpError(403, 'not_authorized');
    const id = c.req.param('id');
    if (!UUID_RE.test(id)) throw new HttpError(404, 'not_found');
    const row = await env.DB.prepare('SELECT id,slug,active,plan,channel_address,web_origins FROM tenants WHERE id=?').bind(id).first();
    if (!row) throw new HttpError(404, 'not_found');
    return row;
  }

  instagram.get('/api/admin/tenants/:id/instagram', async c => {
    const tenant = await tenantFor(c), { env } = partesAdmin(c);
    let connection = null;
    try { connection = await env.DB.prepare('SELECT account_id,username,enabled,updated_at FROM tenant_instagram WHERE tenant_id=?').bind(tenant.id).first(); }
    catch (_) { return json({ available: false, reason: 'migration_required', connected: false }, 200, NO_STORE); }
    const available = instagramEnabled(env, tenant);
    const pending = await env.DB.prepare("SELECT COUNT(*) AS n FROM instagram_inbound_events WHERE tenant_id=? AND (state='needs_review' OR (state='processing' AND created_at<?))")
      .bind(tenant.id, new Date(Date.now() - 300000).toISOString()).first();
    return json({ available, connected: Boolean(available && connection?.enabled),
      reason: available ? null : 'configuration_required', connection,
      review_required: pending?.n || 0, webhook: '/instagram/webhook' }, 200, NO_STORE);
  });

  instagram.post('/api/admin/tenants/:id/instagram', async c => {
    const tenant = await tenantFor(c), { env, request, actor } = partesAdmin(c);
    if (!instagramEnabled(env, tenant)) throw new HttpError(409, 'instagram_not_configured');
    const body = await readJson(request, 4000);
    const accountId = String(body.account_id || ''), token = String(body.access_token || '');
    if (!IG_ID.test(accountId) || token.length < 20 || token.length > 3000 || /\s/.test(token)) throw new HttpError(400, 'invalid_instagram_credentials');
    const address = `instagram:${accountId}`;
    await assertPlanChannelLimit(env, tenant.id, tenant.plan, { addChannel: { kind: 'instagram', address } }, tenant);
    await assertChannelFree(env, address, tenant.id);
    let profile;
    try { profile = await instagramProfile(token); }
    catch (_) { throw new HttpError(502, 'instagram_unreachable'); }
    if (!profile || profile.accountId !== accountId) throw new HttpError(400, 'instagram_account_mismatch');
    // Cifrar antes de suscribir: si falta la KEK, no se cambia nada en Meta.
    let encrypted;
    try { encrypted = await encryptSecret(env, `instagram:${tenant.id}:${accountId}`, token); }
    catch (_) { throw new HttpError(503, 'instagram_encryption_unavailable'); }
    let subscribed;
    try { subscribed = await subscribeInstagram(accountId, token); }
    catch (_) { throw new HttpError(502, 'instagram_subscription_unknown'); }
    if (!subscribed) throw new HttpError(400, 'instagram_subscription_failed');
    const now = new Date().toISOString();
    try {
      await env.DB.batch([
        env.DB.prepare(`INSERT INTO tenant_instagram(tenant_id,account_id,username,access_token_enc,enabled,updated_at) VALUES(?,?,?,?,1,?)
          ON CONFLICT(tenant_id) DO UPDATE SET account_id=excluded.account_id,username=excluded.username,access_token_enc=excluded.access_token_enc,enabled=1,updated_at=excluded.updated_at`)
          .bind(tenant.id, accountId, profile.username, encrypted, now),
        env.DB.prepare("DELETE FROM tenant_channels WHERE tenant_id=? AND kind='instagram'").bind(tenant.id),
        env.DB.prepare("INSERT INTO tenant_channels(address,tenant_id,kind,created_at) VALUES(?,?,'instagram',?)").bind(address, tenant.id, now),
        env.DB.prepare('INSERT INTO tenant_versions(tenant_id,actor_email,field,previous_value,note,created_at) VALUES(?,?,?,?,?,?)')
          .bind(tenant.id, actor, 'config', null, `Instagram conectado: ${accountId}`, now),
      ]);
    } catch (error) {
      if (/UNIQUE/.test(String(error.message))) throw new HttpError(409, 'address_taken');
      throw new HttpError(503, 'instagram_storage_failed');
    }
    await invalidateTenantCache(env, [tenant, { channel_address: address }]);
    return json({ ok: true, account_id: accountId, username: profile.username }, 201, NO_STORE);
  });

  instagram.delete('/api/admin/tenants/:id/instagram', async c => {
    const tenant = await tenantFor(c), { env, actor } = partesAdmin(c);
    const row = await env.DB.prepare('SELECT account_id FROM tenant_instagram WHERE tenant_id=?').bind(tenant.id).first();
    if (!row) throw new HttpError(404, 'not_found');
    await env.DB.batch([
      env.DB.prepare('DELETE FROM tenant_instagram WHERE tenant_id=?').bind(tenant.id),
      env.DB.prepare("DELETE FROM tenant_channels WHERE tenant_id=? AND kind='instagram'").bind(tenant.id),
      env.DB.prepare('INSERT INTO tenant_versions(tenant_id,actor_email,field,previous_value,note,created_at) VALUES(?,?,?,?,?,?)')
        .bind(tenant.id, actor, 'config', null, `Instagram desconectado: ${row.account_id}`, new Date().toISOString()),
    ]);
    await invalidateTenantCache(env, [tenant, { channel_address: `instagram:${row.account_id}` }]);
    return json({ ok: true, providerSubscriptionRetained: true }, 200, NO_STORE);
  });
  return instagram;
}
