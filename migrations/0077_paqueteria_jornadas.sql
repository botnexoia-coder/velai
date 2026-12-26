-- Control operativo e informes privados. No genera facturas ni partidas contables.
-- Importes en céntimos de EUR; NULL significa que falta confirmar, no cero.
CREATE TABLE g_paqueteria_jornadas (
 id TEXT PRIMARY KEY,
 fecha TEXT NOT NULL CHECK (length(fecha)=10 AND date(fecha,'+0 days') IS NOT NULL AND date(fecha,'+0 days')=fecha),
 tercero_id TEXT REFERENCES g_terceros(id),
 empresa TEXT NOT NULL CHECK(length(trim(empresa)) BETWEEN 1 AND 160),
 empresa_clave TEXT NOT NULL,
 conductor_id TEXT REFERENCES g_conductores(id),
 conductor TEXT NOT NULL CHECK(length(trim(conductor)) BETWEEN 1 AND 120),
 conductor_clave TEXT NOT NULL,
 ruta TEXT CHECK(ruta IS NULL OR length(ruta)<=160),
 modalidad TEXT NOT NULL CHECK(modalidad IN ('jornada','paquete')),
 tarifa INTEGER CHECK(tarifa IS NULL OR (typeof(tarifa)='integer' AND tarifa BETWEEN 0 AND 1000000000)),
 paquetes INTEGER CHECK(paquetes IS NULL OR (typeof(paquetes)='integer' AND paquetes BETWEEN 0 AND 1000000)),
 generado INTEGER CHECK(generado IS NULL OR (typeof(generado)='integer' AND generado BETWEEN 0 AND 1000000000)),
 facturado INTEGER NOT NULL DEFAULT 0 CHECK(typeof(facturado)='integer' AND facturado BETWEEN 0 AND 1000000000),
 cobrado INTEGER CHECK(cobrado IS NULL OR (typeof(cobrado)='integer' AND cobrado BETWEEN 0 AND 1000000000)),
 coste INTEGER CHECK(coste IS NULL OR (typeof(coste)='integer' AND coste BETWEEN 0 AND 1000000000)),
 pagado INTEGER CHECK(pagado IS NULL OR (typeof(pagado)='integer' AND pagado BETWEEN 0 AND 1000000000)),
 nota TEXT CHECK(nota IS NULL OR length(nota)<=500),
 archivada INTEGER NOT NULL DEFAULT 0 CHECK(archivada IN (0,1)),
 version INTEGER NOT NULL DEFAULT 1 CHECK(version>=1),
 created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 CHECK(modalidad<>'paquete' OR paquetes IS NOT NULL),
 CHECK((tarifa IS NULL AND generado IS NULL) OR (tarifa IS NOT NULL AND generado IS NOT NULL AND generado=tarifa*CASE WHEN modalidad='jornada' THEN 1 ELSE paquetes END)),
 CHECK(generado IS NULL OR (facturado<=generado AND (cobrado IS NULL OR cobrado<=generado))),
 CHECK(coste IS NULL OR pagado IS NULL OR pagado<=coste)
);
CREATE INDEX idx_paqueteria_mes ON g_paqueteria_jornadas(fecha,archivada,id);
CREATE INDEX idx_paqueteria_cliente ON g_paqueteria_jornadas(empresa_clave,fecha);
CREATE INDEX idx_paqueteria_conductor ON g_paqueteria_jornadas(conductor_clave,fecha);
CREATE TRIGGER g_paqueteria_version BEFORE UPDATE ON g_paqueteria_jornadas
 WHEN NEW.version<>OLD.version+1 BEGIN SELECT RAISE(ABORT,'version_conflicto'); END;
