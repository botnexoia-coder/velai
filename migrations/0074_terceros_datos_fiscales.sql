-- El catálogo externo conserva su vínculo histórico por nombre. Los datos se copian
-- sólo al seleccionar expresamente una empresa en una factura nueva o editable.
ALTER TABLE g_terceros ADD COLUMN rol TEXT NOT NULL DEFAULT 'sin_clasificar'
  CHECK(rol IN ('cliente','proveedor','ambos','sin_clasificar'));
ALTER TABLE g_terceros ADD COLUMN nif TEXT CHECK(nif IS NULL OR length(nif) BETWEEN 1 AND 50);
ALTER TABLE g_terceros ADD COLUMN direccion TEXT CHECK(direccion IS NULL OR length(direccion) BETWEEN 1 AND 500);
ALTER TABLE g_terceros ADD COLUMN version INTEGER NOT NULL DEFAULT 1 CHECK(version>=1);
CREATE UNIQUE INDEX g_terceros_nif ON g_terceros(nif) WHERE nif IS NOT NULL;
ALTER TABLE g_terceros ADD COLUMN contacto_nombre TEXT CHECK(contacto_nombre IS NULL OR length(contacto_nombre) BETWEEN 1 AND 120);
ALTER TABLE g_terceros ADD COLUMN contacto_telefono TEXT CHECK(contacto_telefono IS NULL OR length(contacto_telefono) BETWEEN 1 AND 32);
