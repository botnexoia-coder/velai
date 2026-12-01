-- Credenciales por cliente, aisladas también por AAD al cifrar; nunca texto plano.
CREATE TABLE tenant_instagram (
  tenant_id TEXT PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL UNIQUE,
  username TEXT NOT NULL DEFAULT '',
  access_token_enc TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
  updated_at TEXT NOT NULL
);

-- Recibos de transporte, sin cuerpos ni tokens. Los inciertos no se reenvían solos.
CREATE TABLE instagram_inbound_events (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  inbound_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('processing','processed','needs_review')),
  created_at TEXT NOT NULL,
  PRIMARY KEY(tenant_id,account_id,message_id)
);
CREATE INDEX instagram_inbound_window ON instagram_inbound_events(tenant_id,account_id,sender_id,inbound_at);
