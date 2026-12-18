-- Opciones explícitas de transferencia, sólo para borradores internos.
CREATE TABLE g_factura_cuentas_cobro (
  entidad_id TEXT NOT NULL REFERENCES g_entidades(id),
  uso TEXT NOT NULL CHECK(uso IN ('principal','prestamo')),
  cuenta_id TEXT NOT NULL REFERENCES g_cuentas(id),
  iban TEXT NOT NULL,
  activa INTEGER NOT NULL CHECK(activa IN (0,1)),
  version INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY(entidad_id,uso),
  UNIQUE(entidad_id,cuenta_id)
);
ALTER TABLE g_facturas ADD COLUMN cuenta_cobro_json TEXT;
ALTER TABLE g_facturas ADD COLUMN pago_transferencia INTEGER NOT NULL DEFAULT 0 CHECK(pago_transferencia IN (0,1));
