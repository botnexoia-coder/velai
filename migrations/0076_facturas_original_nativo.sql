-- Original interno transitorio: PDF pequeño y datos congelados en la misma
-- transacción D1. No contiene registros SIF, QR ni transmisión AEAT.
CREATE TABLE g_facturas_original_nativo (
 factura_id TEXT PRIMARY KEY REFERENCES g_facturas(id),
 entidad_id TEXT NOT NULL REFERENCES g_entidades(id),
 version_origen INTEGER NOT NULL,
 version_emisor INTEGER NOT NULL,
 prefijo TEXT NOT NULL CHECK(prefijo IN ('ALQ','F')),
 ejercicio INTEGER NOT NULL,
 secuencia INTEGER NOT NULL CHECK(secuencia BETWEEN 1 AND 999999),
 numero TEXT NOT NULL,
 fecha_emision TEXT NOT NULL,
 fecha_operacion TEXT NOT NULL,
 external_key TEXT NOT NULL UNIQUE,
 pdf_base64 TEXT NOT NULL CHECK(length(pdf_base64) BETWEEN 1 AND 131072),
 pdf_sha256 TEXT NOT NULL,
 snapshot_json TEXT NOT NULL,
 actor TEXT NOT NULL,
 created_at TEXT NOT NULL,
 UNIQUE(entidad_id,prefijo,ejercicio,secuencia),
 CHECK(numero=prefijo||'-'||ejercicio||'-'||printf('%03d',secuencia)),
 CHECK(substr(fecha_emision,1,4)=CAST(ejercicio AS TEXT) AND fecha_operacion<=fecha_emision),
 CHECK(fecha_emision<'2028-10-06')
);
-- Todas las facturas definitivas de esa serie (incluidas las externas) cuentan.
-- La comprobación de candidato en SQL, no la lectura previa en JS, serializa los
-- escritores; un candidato obsoleto aborta y no consume numeración.
CREATE TRIGGER g_original_nativo_guard BEFORE INSERT ON g_facturas_original_nativo
BEGIN
 SELECT CASE WHEN NOT EXISTS (
   SELECT 1 FROM g_facturas f JOIN g_entidades e ON e.id=f.entidad_id
   WHERE f.id=NEW.factura_id AND f.entidad_id=NEW.entidad_id AND f.version=NEW.version_origen
    AND f.origen='borrador' AND f.estado='borrador' AND f.numero IS NULL
    AND f.tipo='emitida' AND f.clase='ordinaria' AND f.serie_borrador=NEW.prefijo
    AND f.moneda='EUR' AND f.tratamiento_fiscal='general'
    AND e.tipo='sociedad' AND e.estado='activa' AND e.version=NEW.version_emisor
    AND (f.pago_transferencia=0 OR EXISTS(SELECT 1 FROM g_factura_cuentas_cobro c
       WHERE c.entidad_id=f.entidad_id AND c.activa=1 AND c.version=json_extract(f.cuenta_cobro_json,'$.version')
       AND c.uso=json_extract(f.cuenta_cobro_json,'$.uso') AND c.iban=json_extract(f.cuenta_cobro_json,'$.iban')))
 ) THEN RAISE(ABORT,'version_desactualizada') END;
 SELECT CASE WHEN NEW.secuencia<>1+MAX(
  COALESCE((SELECT MAX(CAST(substr(trim(numero),length(NEW.prefijo)+7) AS INTEGER)) FROM g_facturas
   WHERE entidad_id=NEW.entidad_id AND tipo='emitida' AND origen='externa'
    AND substr(fecha_emision,1,4)=CAST(NEW.ejercicio AS TEXT)
    AND upper(substr(trim(numero),1,length(NEW.prefijo)+6))=NEW.prefijo||'-'||NEW.ejercicio||'-'
    AND length(substr(trim(numero),length(NEW.prefijo)+7))>=3
    AND substr(trim(numero),length(NEW.prefijo)+7) NOT GLOB '*[^0-9]*'),0),
  COALESCE((SELECT ultimo FROM g_factura_contadores WHERE entidad_id=NEW.entidad_id AND familia=NEW.prefijo AND ejercicio=NEW.ejercicio),0)
 ) THEN RAISE(ABORT,'secuencia_desactualizada') END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM g_facturas WHERE entidad_id=NEW.entidad_id AND tipo='emitida' AND origen='externa'
  AND upper(substr(trim(numero),1,length(NEW.prefijo)+6))=NEW.prefijo||'-'||NEW.ejercicio||'-' AND fecha_emision>NEW.fecha_emision)
 THEN RAISE(ABORT,'serie_fecha_incompatible') END;
END;
CREATE TRIGGER g_original_nativo_registro AFTER INSERT ON g_facturas_original_nativo
BEGIN
 UPDATE g_facturas SET estado='registrada',origen='externa',numero=NEW.numero,fecha_emision=NEW.fecha_emision,
  fecha_operacion=NEW.fecha_operacion,proveedor_emision='VELAI · emisión interna transitoria',external_key=NEW.external_key,
  serie_borrador=NULL,version=version+1,updated_by=NEW.actor,updated_at=NEW.created_at
 WHERE id=NEW.factura_id;
END;
CREATE TRIGGER g_original_nativo_no_update BEFORE UPDATE ON g_facturas_original_nativo BEGIN SELECT RAISE(ABORT,'factura_inmutable'); END;
CREATE TRIGGER g_original_nativo_no_delete BEFORE DELETE ON g_facturas_original_nativo BEGIN SELECT RAISE(ABORT,'factura_inmutable'); END;
-- Registro emitido: solo revisión contable posterior (no modificar datos emitidos).
CREATE TRIGGER g_factura_nativa_inmutable BEFORE UPDATE ON g_facturas
WHEN OLD.estado='registrada' AND EXISTS(SELECT 1 FROM g_facturas_original_nativo WHERE factura_id=OLD.id)
 AND (NEW.estado<>'validada' OR NEW.numero IS NOT OLD.numero OR NEW.fecha_emision IS NOT OLD.fecha_emision
 OR NEW.fecha_operacion IS NOT OLD.fecha_operacion OR NEW.entidad_id IS NOT OLD.entidad_id
 OR NEW.lineas_json IS NOT OLD.lineas_json OR NEW.contraparte_nombre IS NOT OLD.contraparte_nombre
 OR NEW.contraparte_nif IS NOT OLD.contraparte_nif OR NEW.contraparte_direccion IS NOT OLD.contraparte_direccion
 OR NEW.cuenta_cobro_json IS NOT OLD.cuenta_cobro_json OR NEW.total IS NOT OLD.total OR NEW.base IS NOT OLD.base
 OR NEW.iva IS NOT OLD.iva OR NEW.retencion IS NOT OLD.retencion OR NEW.origen IS NOT OLD.origen
 OR NEW.tipo IS NOT OLD.tipo OR NEW.clase IS NOT OLD.clase OR NEW.moneda IS NOT OLD.moneda
 OR NEW.tratamiento_fiscal IS NOT OLD.tratamiento_fiscal OR NEW.external_key IS NOT OLD.external_key)
BEGIN SELECT RAISE(ABORT,'factura_inmutable'); END;
CREATE TRIGGER g_entidad_nativa_identidad BEFORE UPDATE OF nif,tipo ON g_entidades
WHEN (UPPER(TRIM(COALESCE(NEW.nif,'')))<>UPPER(TRIM(COALESCE(OLD.nif,''))) OR NEW.tipo<>OLD.tipo)
 AND EXISTS(SELECT 1 FROM g_facturas_original_nativo WHERE entidad_id=OLD.id)
BEGIN SELECT RAISE(ABORT,'entidad_con_historico_fiscal'); END;
