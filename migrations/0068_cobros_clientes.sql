-- Cobros de servicio Velai. Ningún cliente entra en cobros por migrar.
-- No se modifica tenants.active ni se generan facturas/movimientos bancarios.
CREATE TABLE cobros_perfiles (
  tenant_id TEXT PRIMARY KEY REFERENCES tenants(id),
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  dia INTEGER NOT NULL CHECK(dia BETWEEN 1 AND 31),
  antelacion INTEGER NOT NULL CHECK(antelacion IN (2,3)),
  corte_automatico INTEGER NOT NULL CHECK(corte_automatico IN (0,1)),
  whatsapp INTEGER NOT NULL CHECK(whatsapp IN (0,1)),
  importe INTEGER CHECK(importe IS NULL OR importe > 0),
  moneda TEXT NOT NULL CHECK(moneda IN ('EUR','COP','USD')),
  instrucciones TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);
CREATE TABLE cobros_ciclos (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES cobros_perfiles(tenant_id),
  vencimiento TEXT NOT NULL,
  importe INTEGER,
  moneda TEXT NOT NULL,
  pagado_en TEXT,
  pago_id TEXT UNIQUE,
  referencia TEXT,
  registrado_por TEXT,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX cobros_un_pendiente ON cobros_ciclos(tenant_id) WHERE pagado_en IS NULL;
CREATE INDEX cobros_historial ON cobros_ciclos(tenant_id,vencimiento);
-- La versión se reclama dentro del MISMO batch que la cuota y la auditoría.
CREATE TABLE cobros_operaciones (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, version INTEGER NOT NULL
);
CREATE TRIGGER cobros_version BEFORE INSERT ON cobros_operaciones
WHEN COALESCE((SELECT version FROM cobros_perfiles WHERE tenant_id=NEW.tenant_id),0) != NEW.version
BEGIN SELECT RAISE(ABORT,'cobros_version_conflict'); END;
CREATE TABLE cobros_avisos (
  id TEXT PRIMARY KEY,
  ciclo_id TEXT NOT NULL REFERENCES cobros_ciclos(id),
  vencimiento TEXT NOT NULL,
  fase TEXT NOT NULL CHECK(fase IN ('previo','vence_hoy','vencido','corte')),
  destino TEXT NOT NULL,
  estado TEXT NOT NULL CHECK(estado IN ('pendiente','bloqueado','en_proceso','aceptado','entregado','fallido','revisar','cancelado')),
  mensaje TEXT NOT NULL,
  proveedor_id TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(ciclo_id,vencimiento,fase,destino)
);
-- El número sigue recibiendo aunque el bot esté suspendido. Este namespace usa
-- los recibos existentes del historial y deduplica también dos entradas simultáneas.
CREATE UNIQUE INDEX cobros_entrante_unico ON conv_messages(client_message_id)
  WHERE role='user' AND client_message_id GLOB 'billing:twilio:*';
