-- Catálogo de planificación; no habilita emisión ni escribe en contadores fiscales.
CREATE TABLE g_factura_series_borrador (
  entidad_id TEXT NOT NULL REFERENCES g_entidades(id),
  prefijo TEXT NOT NULL CHECK(length(prefijo) BETWEEN 1 AND 10 AND prefijo GLOB '[A-Z]*' AND prefijo NOT GLOB '*[^A-Z0-9]*' AND prefijo NOT IN ('F','R','PR','ALQ','VEH')),
  nombre TEXT NOT NULL CHECK(length(trim(nombre)) BETWEEN 1 AND 90),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (entidad_id,prefijo)
);
ALTER TABLE g_facturas ADD COLUMN serie_borrador TEXT CHECK (
  serie_borrador IS NULL OR (tipo='emitida' AND estado='borrador' AND origen='borrador' AND numero IS NULL)
);
CREATE INDEX g_facturas_serie_original_idx ON g_facturas(entidad_id,substr(fecha_emision,1,4))
  WHERE tipo='emitida' AND origen='externa' AND numero IS NOT NULL;
