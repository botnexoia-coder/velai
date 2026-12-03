-- Corte manual independiente del calendario mensual. Sin altas ni cortes iniciales.
CREATE TABLE cobros_servicio (
  tenant_id TEXT PRIMARY KEY REFERENCES tenants(id),
  suspendido INTEGER NOT NULL CHECK(suspendido IN (0,1)),
  motivo TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL
);
CREATE TABLE cobros_servicio_operaciones (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, version INTEGER NOT NULL
);
CREATE TRIGGER cobros_servicio_version BEFORE INSERT ON cobros_servicio_operaciones
WHEN COALESCE((SELECT version FROM cobros_servicio WHERE tenant_id=NEW.tenant_id),0) != NEW.version
BEGIN SELECT RAISE(ABORT,'cobros_version_conflict'); END;
