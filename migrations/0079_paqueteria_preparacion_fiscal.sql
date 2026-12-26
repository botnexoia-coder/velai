-- Clasificación fiscal explícita de un borrador de paquetería. Emisión solo por
-- el flujo nativo de 0076 con sus salvaguardas y autorización existentes.
CREATE TABLE g_paqueteria_factura_preparaciones (
 factura_id TEXT PRIMARY KEY REFERENCES g_paqueteria_factura_lotes(factura_id),
 version_origen INTEGER NOT NULL, entidad_version INTEGER NOT NULL, tercero_version INTEGER NOT NULL,
 datos_json TEXT NOT NULL CHECK(json_valid(datos_json)),
 snapshot_sha256 TEXT NOT NULL CHECK(length(snapshot_sha256)=64),
 anexo_pdf_base64 TEXT, anexo_pdf_sha256 TEXT,
 actor TEXT NOT NULL, fecha TEXT NOT NULL,
 CHECK((anexo_pdf_base64 IS NULL AND anexo_pdf_sha256 IS NULL) OR (length(anexo_pdf_base64) BETWEEN 1 AND 180000 AND length(anexo_pdf_sha256)=64))
);
CREATE TABLE g_paqueteria_factura_finalizaciones (
 factura_id TEXT PRIMARY KEY REFERENCES g_paqueteria_factura_lotes(factura_id),
 numero TEXT NOT NULL, original_sha256 TEXT NOT NULL, anexo_pdf_sha256 TEXT,
 actor TEXT NOT NULL, fecha TEXT NOT NULL
);
CREATE TRIGGER g_paq_preparacion_guard BEFORE INSERT ON g_paqueteria_factura_preparaciones BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM g_facturas f JOIN g_paqueteria_factura_lotes l ON l.factura_id=f.id
 JOIN g_entidades e ON e.id=l.entidad_id JOIN g_terceros t ON t.id=l.tercero_id
 WHERE f.id=NEW.factura_id AND f.estado='borrador' AND f.origen='borrador' AND f.numero IS NULL AND f.version=NEW.version_origen
 AND l.snapshot_sha256=NEW.snapshot_sha256 AND e.version=NEW.entidad_version AND t.version=NEW.tercero_version
 AND e.tipo='sociedad' AND e.estado='activa' AND length(trim(COALESCE(e.nif,'')))>0 AND length(trim(COALESCE(e.direccion,'')))>0
 AND t.rol IN ('cliente','ambos') AND f.contraparte_nombre=t.nombre AND f.contraparte_nif IS t.nif AND f.contraparte_direccion IS t.direccion
 AND length(trim(COALESCE(t.nif,'')))>0 AND length(trim(COALESCE(t.direccion,'')))>0
 AND f.base=json_extract(NEW.datos_json,'$.base') AND json_extract(NEW.datos_json,'$.serie')='F'
 AND json_extract(NEW.datos_json,'$.fecha_operacion')>=(SELECT MAX(json_extract(x.value,'$.fecha')) FROM json_each(l.snapshot_json,'$.fuentes') x)
 AND json_extract(NEW.datos_json,'$.total')=f.base+json_extract(NEW.datos_json,'$.iva')
 AND json_array_length(f.lineas_json)=json_array_length(NEW.datos_json,'$.lineas') AND json_array_length(f.lineas_json) BETWEEN 1 AND 3
 AND json_extract(NEW.datos_json,'$.iva')=(SELECT SUM(json_extract(x.value,'$.iva')) FROM json_each(NEW.datos_json,'$.lineas') x)
 AND NOT EXISTS(SELECT 1 FROM json_each(NEW.datos_json,'$.lineas') x WHERE json_extract(x.value,'$.iva') IS NOT CAST((json_extract(x.value,'$.base')*json_extract(x.value,'$.iva_bp')+5000)/10000 AS INTEGER) OR json_extract(x.value,'$.total') IS NOT json_extract(x.value,'$.base')+json_extract(x.value,'$.iva'))
 AND NOT EXISTS (SELECT 1 FROM json_each(f.lineas_json) a JOIN json_each(NEW.datos_json,'$.lineas') b ON a.key=b.key
  WHERE json_extract(a.value,'$.descripcion') IS NOT json_extract(b.value,'$.descripcion') OR json_extract(a.value,'$.cantidad') IS NOT json_extract(b.value,'$.cantidad')
   OR json_extract(a.value,'$.precio_unitario') IS NOT json_extract(b.value,'$.precio_unitario') OR json_extract(a.value,'$.base') IS NOT json_extract(b.value,'$.base')
   OR json_extract(a.value,'$.descuento') IS NOT json_extract(b.value,'$.descuento') OR json_extract(b.value,'$.retencion_bp') IS NOT 0
   OR COALESCE(json_extract(b.value,'$.iva_bp'),-1) NOT IN (400,1000,2100))
 AND (l.incluye_detalle=0 AND NEW.anexo_pdf_base64 IS NULL OR l.incluye_detalle=1 AND NEW.anexo_pdf_base64 IS NOT NULL)
 AND NOT EXISTS(SELECT 1 FROM g_paqueteria_factura_cancelaciones c WHERE c.factura_id=f.id))
 THEN RAISE(ABORT,'paqueteria_preparacion_invalida') END;
END;
CREATE TRIGGER g_paq_preparacion_apply AFTER INSERT ON g_paqueteria_factura_preparaciones BEGIN
 UPDATE g_facturas SET serie_borrador=json_extract(NEW.datos_json,'$.serie'),fecha_operacion=json_extract(NEW.datos_json,'$.fecha_operacion'),
 tratamiento_fiscal='general',nota_fiscal=json_extract(NEW.datos_json,'$.revision'),lineas_json=json_extract(NEW.datos_json,'$.lineas'),
 iva=json_extract(NEW.datos_json,'$.iva'),total=json_extract(NEW.datos_json,'$.total'),version=version+1,updated_by=NEW.actor,updated_at=NEW.fecha
 WHERE id=NEW.factura_id;
END;
CREATE TRIGGER g_paq_preparacion_no_update BEFORE UPDATE ON g_paqueteria_factura_preparaciones BEGIN SELECT RAISE(ABORT,'paqueteria_borrador_protegido'); END;
CREATE TRIGGER g_paq_preparacion_no_delete BEFORE DELETE ON g_paqueteria_factura_preparaciones BEGIN SELECT RAISE(ABORT,'paqueteria_borrador_protegido'); END;
-- Para modificar factura vinculada: identidad, base, referencias y datos de
-- creación siempre inmutables. Solo preparación, cancelación, original nativo
-- o revisión posterior pueden cambiar exactamente su subconjunto de campos.
DROP TRIGGER g_paq_borrador_no_update;
CREATE TRIGGER g_paq_borrador_identidad BEFORE UPDATE ON g_facturas
 WHEN EXISTS(SELECT 1 FROM g_paqueteria_factura_lotes WHERE factura_id=OLD.id) AND (
 NEW.id IS NOT OLD.id OR NEW.entidad_id IS NOT OLD.entidad_id OR NEW.negocio IS NOT OLD.negocio OR NEW.tipo IS NOT OLD.tipo OR NEW.clase IS NOT OLD.clase
 OR NEW.contraparte_nombre IS NOT OLD.contraparte_nombre OR NEW.contraparte_nif IS NOT OLD.contraparte_nif OR NEW.contraparte_direccion IS NOT OLD.contraparte_direccion
 OR NEW.moneda IS NOT OLD.moneda OR NEW.compra_id IS NOT OLD.compra_id OR NEW.vehiculo_id IS NOT OLD.vehiculo_id OR NEW.nota IS NOT OLD.nota
 OR NEW.base IS NOT OLD.base OR NEW.retencion IS NOT OLD.retencion OR NEW.fecha_recepcion IS NOT OLD.fecha_recepcion
 OR NEW.correccion_de IS NOT OLD.correccion_de OR NEW.motivo_correccion IS NOT OLD.motivo_correccion OR NEW.rectifica_id IS NOT OLD.rectifica_id
 OR NEW.root_id IS NOT OLD.root_id OR NEW.request_hash IS NOT OLD.request_hash OR NEW.created_by IS NOT OLD.created_by OR NEW.created_at IS NOT OLD.created_at
 OR NEW.cuenta_cobro_json IS NOT OLD.cuenta_cobro_json OR NEW.pago_transferencia IS NOT OLD.pago_transferencia OR NEW.version<>OLD.version+1)
 BEGIN SELECT RAISE(ABORT,'paqueteria_borrador_protegido'); END;
CREATE TRIGGER g_paq_borrador_transiciones BEFORE UPDATE ON g_facturas
 WHEN EXISTS(SELECT 1 FROM g_paqueteria_factura_lotes WHERE factura_id=OLD.id) AND NOT (
 -- Cancelación: solo versión y actor/fecha cambian.
 (EXISTS(SELECT 1 FROM g_paqueteria_factura_cancelaciones c WHERE c.factura_id=OLD.id AND c.version_origen=OLD.version AND NEW.updated_by=c.actor AND NEW.updated_at=c.fecha)
  AND NEW.estado IS OLD.estado AND NEW.origen IS OLD.origen AND NEW.numero IS OLD.numero AND NEW.fecha_emision IS OLD.fecha_emision AND NEW.fecha_operacion IS OLD.fecha_operacion
  AND NEW.serie_borrador IS OLD.serie_borrador AND NEW.proveedor_emision IS OLD.proveedor_emision AND NEW.external_key IS OLD.external_key
  AND NEW.tratamiento_fiscal IS OLD.tratamiento_fiscal AND NEW.nota_fiscal IS OLD.nota_fiscal AND NEW.iva IS OLD.iva AND NEW.total IS OLD.total AND NEW.lineas_json IS OLD.lineas_json
  AND NEW.iva_deducible IS OLD.iva_deducible AND NEW.revision IS OLD.revision AND NEW.snapshot_json IS OLD.snapshot_json)
 OR
 -- Preparación: los campos fiscales coinciden con la revisión escrita en la misma transacción.
 (EXISTS(SELECT 1 FROM g_paqueteria_factura_preparaciones p WHERE p.factura_id=OLD.id AND p.version_origen=OLD.version AND NEW.updated_by=p.actor AND NEW.updated_at=p.fecha
  AND NEW.serie_borrador=json_extract(p.datos_json,'$.serie') AND NEW.fecha_operacion=json_extract(p.datos_json,'$.fecha_operacion') AND NEW.nota_fiscal=json_extract(p.datos_json,'$.revision')
  AND NEW.iva=json_extract(p.datos_json,'$.iva') AND NEW.total=json_extract(p.datos_json,'$.total') AND NEW.lineas_json=json_extract(p.datos_json,'$.lineas'))
  AND OLD.estado='borrador' AND NEW.estado IS OLD.estado AND NEW.origen IS OLD.origen AND NEW.numero IS OLD.numero AND NEW.fecha_emision IS OLD.fecha_emision
  AND NEW.proveedor_emision IS OLD.proveedor_emision AND NEW.external_key IS OLD.external_key AND NEW.tratamiento_fiscal='general'
  AND NEW.iva_deducible IS OLD.iva_deducible AND NEW.revision IS OLD.revision AND NEW.snapshot_json IS OLD.snapshot_json)
 OR
 -- Registro nativo: existe el PDF original inmutable de 0076 dentro de la transacción.
 (EXISTS(SELECT 1 FROM g_facturas_original_nativo n WHERE n.factura_id=OLD.id AND n.version_origen=OLD.version AND n.numero=NEW.numero AND n.fecha_emision=NEW.fecha_emision AND n.fecha_operacion=NEW.fecha_operacion AND n.external_key=NEW.external_key AND n.actor=NEW.updated_by AND n.created_at=NEW.updated_at)
  AND OLD.estado='borrador' AND NEW.estado='registrada' AND NEW.origen='externa' AND NEW.serie_borrador IS NULL AND NEW.proveedor_emision='VELAI · emisión interna transitoria'
  AND NEW.fecha_operacion IS OLD.fecha_operacion AND NEW.tratamiento_fiscal IS OLD.tratamiento_fiscal AND NEW.nota_fiscal IS OLD.nota_fiscal
  AND NEW.iva IS OLD.iva AND NEW.total IS OLD.total AND NEW.lineas_json IS OLD.lineas_json AND NEW.iva_deducible IS OLD.iva_deducible AND NEW.revision IS OLD.revision AND NEW.snapshot_json IS OLD.snapshot_json)
 OR
 -- Revisión contable del original nativo; no edita lo emitido.
 (OLD.estado='registrada' AND NEW.estado='validada' AND EXISTS(SELECT 1 FROM g_paqueteria_factura_finalizaciones n WHERE n.factura_id=OLD.id)
  AND NEW.origen IS OLD.origen AND NEW.numero IS OLD.numero AND NEW.fecha_emision IS OLD.fecha_emision AND NEW.fecha_operacion IS OLD.fecha_operacion
  AND NEW.proveedor_emision IS OLD.proveedor_emision AND NEW.external_key IS OLD.external_key AND NEW.serie_borrador IS OLD.serie_borrador
  AND NEW.tratamiento_fiscal IS OLD.tratamiento_fiscal AND NEW.nota_fiscal IS OLD.nota_fiscal AND NEW.iva IS OLD.iva AND NEW.total IS OLD.total AND NEW.lineas_json IS OLD.lineas_json
  AND NEW.iva_deducible=0 AND length(trim(COALESCE(NEW.revision,'')))>0 AND NEW.snapshot_json IS NOT NULL)
 ) BEGIN SELECT RAISE(ABORT,'paqueteria_borrador_protegido'); END;
CREATE TRIGGER g_paq_original_nativo_guard BEFORE INSERT ON g_facturas_original_nativo
 WHEN EXISTS(SELECT 1 FROM g_paqueteria_factura_lotes WHERE factura_id=NEW.factura_id) AND NOT EXISTS(
 SELECT 1 FROM g_paqueteria_factura_preparaciones p JOIN g_paqueteria_factura_lotes l ON p.factura_id=l.factura_id
 JOIN g_terceros t ON t.id=l.tercero_id WHERE p.factura_id=NEW.factura_id AND p.version_origen+1=NEW.version_origen
 AND p.entidad_version=NEW.version_emisor AND p.tercero_version=t.version AND NEW.prefijo='F'
 AND NOT EXISTS(SELECT 1 FROM g_paqueteria_factura_cancelaciones c WHERE c.factura_id=p.factura_id)
 AND NOT EXISTS(SELECT 1 FROM g_paqueteria_factura_fuentes v JOIN g_paqueteria_jornadas j ON j.id=v.jornada_id
 WHERE v.factura_id=p.factura_id AND (v.released_at IS NOT NULL OR j.facturado<>0 OR j.archivada<>0)))
 BEGIN SELECT RAISE(ABORT,'paqueteria_preparacion_invalida'); END;
-- Solo al existir físicamente original nativo se registra la proyección facturada.
-- No altera cobrado, pagos o caja. Se ejecuta dentro del INSERT original.
DROP TRIGGER g_paq_fuente_version_protegida;
CREATE TRIGGER g_paq_fuente_version_protegida BEFORE UPDATE ON g_paqueteria_jornadas
 WHEN EXISTS(SELECT 1 FROM g_paqueteria_factura_fuentes WHERE jornada_id=OLD.id AND released_at IS NULL) AND (
 NEW.fecha IS NOT OLD.fecha OR NEW.tercero_id IS NOT OLD.tercero_id OR NEW.empresa IS NOT OLD.empresa OR NEW.empresa_clave IS NOT OLD.empresa_clave
 OR NEW.ruta IS NOT OLD.ruta OR NEW.modalidad IS NOT OLD.modalidad OR NEW.tarifa IS NOT OLD.tarifa OR NEW.paquetes IS NOT OLD.paquetes OR NEW.generado IS NOT OLD.generado OR NEW.archivada IS NOT OLD.archivada
 OR (NEW.facturado IS NOT OLD.facturado AND NOT (OLD.facturado=0 AND EXISTS(
 SELECT 1 FROM g_paqueteria_factura_fuentes v JOIN g_paqueteria_factura_finalizaciones fin ON v.factura_id=fin.factura_id
 JOIN g_paqueteria_factura_lotes l ON l.factura_id=fin.factura_id,json_each(l.snapshot_json,'$.fuentes') x
 WHERE v.jornada_id=OLD.id AND v.released_at IS NULL AND json_extract(x.value,'$.id')=OLD.id AND NEW.facturado=json_extract(x.value,'$.subtotal')
 AND NEW.cobrado IS OLD.cobrado AND NEW.version=OLD.version+1 AND NEW.updated_at=fin.fecha))))
 BEGIN SELECT RAISE(ABORT,'paqueteria_jornada_reservada'); END;
CREATE TRIGGER g_paq_original_nativo_link AFTER INSERT ON g_facturas_original_nativo WHEN EXISTS(SELECT 1 FROM g_paqueteria_factura_lotes WHERE factura_id=NEW.factura_id) BEGIN
 INSERT INTO g_paqueteria_factura_finalizaciones(factura_id,numero,original_sha256,anexo_pdf_sha256,actor,fecha)
 SELECT NEW.factura_id,NEW.numero,NEW.pdf_sha256,p.anexo_pdf_sha256,NEW.actor,NEW.created_at FROM g_paqueteria_factura_preparaciones p WHERE p.factura_id=NEW.factura_id;
 UPDATE g_paqueteria_jornadas SET facturado=(SELECT json_extract(x.value,'$.subtotal') FROM g_paqueteria_factura_lotes l,json_each(l.snapshot_json,'$.fuentes') x WHERE l.factura_id=NEW.factura_id AND json_extract(x.value,'$.id')=g_paqueteria_jornadas.id),version=version+1,updated_at=NEW.created_at
 WHERE id IN (SELECT jornada_id FROM g_paqueteria_factura_fuentes WHERE factura_id=NEW.factura_id AND released_at IS NULL);
END;
CREATE TRIGGER g_paq_finalizacion_no_update BEFORE UPDATE ON g_paqueteria_factura_finalizaciones BEGIN SELECT RAISE(ABORT,'paqueteria_borrador_protegido'); END;
CREATE TRIGGER g_paq_finalizacion_no_delete BEFORE DELETE ON g_paqueteria_factura_finalizaciones BEGIN SELECT RAISE(ABORT,'paqueteria_borrador_protegido'); END;
CREATE TRIGGER g_paq_finalizacion_guard BEFORE INSERT ON g_paqueteria_factura_finalizaciones BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM g_facturas_original_nativo n JOIN g_paqueteria_factura_preparaciones p ON p.factura_id=n.factura_id
 WHERE n.factura_id=NEW.factura_id AND n.numero=NEW.numero AND n.pdf_sha256=NEW.original_sha256 AND p.anexo_pdf_sha256 IS NEW.anexo_pdf_sha256
 AND n.actor=NEW.actor AND n.created_at=NEW.fecha AND NOT EXISTS(SELECT 1 FROM g_paqueteria_factura_cancelaciones c WHERE c.factura_id=n.factura_id))
 THEN RAISE(ABORT,'paqueteria_preparacion_invalida') END;
END;
