-- Lecturas de la campanita, privadas por cliente Y usuario. Sin avisos sembrados.
CREATE TABLE panel_notificaciones_leidas (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  notificacion_id TEXT NOT NULL,
  leida_en TEXT NOT NULL,
  PRIMARY KEY(tenant_id,email,notificacion_id)
);
CREATE INDEX notificaciones_leads_fecha ON leads(tenant_id,created_at DESC);
CREATE INDEX notificaciones_conversaciones_fecha ON conversations(tenant_id,started_at DESC);
CREATE INDEX notificaciones_citas_fecha ON appointments(tenant_id,created_at DESC);
CREATE INDEX notificaciones_editorial_fecha ON tenant_editorial(tenant_id,created_at DESC);
