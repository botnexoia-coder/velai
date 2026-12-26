-- Reservas inmutables de fuentes para borrador fiscal. No emiten, numeran ni cobran.
-- La cancelación explícita de un borrador no emitido conserva el histórico y
-- libera las fuentes en la misma transacción; no borra el borrador fiscal.
CREATE TABLE g_paqueteria_factura_lotes (
 factura_id TEXT PRIMARY KEY REFERENCES g_facturas(id),
 entidad_id TEXT NOT NULL REFERENCES g_entidades(id),
 entidad_version INTEGER NOT NULL,
 tercero_id TEXT NOT NULL REFERENCES g_terceros(id),
 tercero_version INTEGER NOT NULL,
 desde TEXT NOT NULL, hasta TEXT NOT NULL CHECK(hasta>=desde AND substr(desde,1,7)=substr(hasta,1,7)),
 incluye_detalle INTEGER NOT NULL CHECK(incluye_detalle IN (0,1)),
 snapshot_json TEXT NOT NULL CHECK(json_valid(snapshot_json)),
 snapshot_sha256 TEXT NOT NULL CHECK(length(snapshot_sha256)=64),
 request_hash TEXT NOT NULL CHECK(length(request_hash)=64),
 created_by TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE g_paqueteria_factura_fuentes (
 jornada_id TEXT NOT NULL REFERENCES g_paqueteria_jornadas(id),
 factura_id TEXT NOT NULL REFERENCES g_paqueteria_factura_lotes(factura_id),
 jornada_version INTEGER NOT NULL,
 released_at TEXT,
 PRIMARY KEY(factura_id,jornada_id)
);
CREATE UNIQUE INDEX idx_paq_fuente_activa ON g_paqueteria_factura_fuentes(jornada_id) WHERE released_at IS NULL;
CREATE TABLE g_paqueteria_factura_cancelaciones (
 factura_id TEXT PRIMARY KEY REFERENCES g_paqueteria_factura_lotes(factura_id),
 version_origen INTEGER NOT NULL, motivo TEXT NOT NULL CHECK(length(trim(motivo))>=5),
 actor TEXT NOT NULL, fecha TEXT NOT NULL
);
CREATE INDEX idx_paq_factura_fuentes ON g_paqueteria_factura_fuentes(factura_id);
CREATE TRIGGER g_paq_factura_lote_guard BEFORE INSERT ON g_paqueteria_factura_lotes BEGIN
 SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM g_facturas f JOIN g_entidades e ON e.id=f.entidad_id
   JOIN g_terceros t ON t.id=NEW.tercero_id WHERE f.id=NEW.factura_id AND f.entidad_id=NEW.entidad_id AND e.version=NEW.entidad_version
    AND e.tipo='sociedad' AND e.estado='activa' AND length(trim(COALESCE(e.nif,'')))>0 AND length(trim(COALESCE(e.direccion,'')))>0 AND t.version=NEW.tercero_version AND t.rol IN ('cliente','ambos')
    AND f.contraparte_nombre=t.nombre AND f.contraparte_nif IS t.nif AND f.contraparte_direccion IS t.direccion
    AND f.tipo='emitida' AND f.estado='borrador' AND f.origen='borrador' AND f.numero IS NULL AND f.clase='ordinaria'
    AND f.moneda='EUR' AND f.negocio='velai' AND f.tratamiento_fiscal='pendiente' AND f.IVA=0 AND f.retencion=0
    AND f.fecha_emision IS NULL AND f.serie_borrador IS NULL AND f.fecha_operacion IS NULL
    AND f.base=json_extract(NEW.snapshot_json,'$.base_provisional') AND f.total=f.base
    AND NOT EXISTS (SELECT 1 FROM json_each(f.lineas_json) l WHERE json_extract(l.value,'$.iva_bp') IS NOT NULL))
  THEN RAISE(ABORT,'paqueteria_seleccion_desactualizada') END;
 -- Revalidar en la transacción cada fuente, su versión, rango y datos congelados.
 SELECT CASE WHEN json_array_length(NEW.snapshot_json,'$.fuentes')<1 OR EXISTS(
   SELECT 1 FROM json_each(NEW.snapshot_json,'$.fuentes') x WHERE NOT EXISTS(
     SELECT 1 FROM g_paqueteria_jornadas j WHERE j.id=json_extract(x.value,'$.id') AND j.version=json_extract(x.value,'$.version')
       AND j.tercero_id=NEW.tercero_id AND j.fecha BETWEEN NEW.desde AND NEW.hasta AND j.archivada=0 AND j.facturado=0
       AND j.tarifa IS NOT NULL AND j.generado>0 AND (j.modalidad='jornada' OR j.paquetes>0)
       AND j.fecha=json_extract(x.value,'$.fecha') AND j.ruta IS json_extract(x.value,'$.ruta')
       AND j.modalidad=json_extract(x.value,'$.modalidad') AND j.tarifa=json_extract(x.value,'$.tarifa')
       AND j.paquetes IS json_extract(x.value,'$.paquetes') AND j.generado=json_extract(x.value,'$.subtotal')
       AND NOT EXISTS (SELECT 1 FROM g_paqueteria_factura_fuentes p WHERE p.jornada_id=j.id AND p.released_at IS NULL)
    )) THEN RAISE(ABORT,'paqueteria_seleccion_desactualizada') END;
END;
-- El trigger adopta todas las fuentes en la misma inserción del lote, no tras una
-- segunda llamada HTTP. Una PK en conflicto revierte el borrador/auditoría/lote.
CREATE TRIGGER g_paq_factura_adoptar_fuentes AFTER INSERT ON g_paqueteria_factura_lotes BEGIN
 INSERT INTO g_paqueteria_factura_fuentes(jornada_id,factura_id,jornada_version)
 SELECT json_extract(x.value,'$.id'),NEW.factura_id,json_extract(x.value,'$.version') FROM json_each(NEW.snapshot_json,'$.fuentes') x;
END;
CREATE TRIGGER g_paq_factura_lote_no_update BEFORE UPDATE ON g_paqueteria_factura_lotes BEGIN SELECT RAISE(ABORT,'paqueteria_borrador_protegido'); END;
CREATE TRIGGER g_paq_factura_lote_no_delete BEFORE DELETE ON g_paqueteria_factura_lotes BEGIN SELECT RAISE(ABORT,'paqueteria_borrador_protegido'); END;
CREATE TRIGGER g_paq_fuente_insert_guard BEFORE INSERT ON g_paqueteria_factura_fuentes BEGIN
 SELECT CASE WHEN NEW.released_at IS NOT NULL OR NOT EXISTS(SELECT 1 FROM g_paqueteria_factura_lotes l,
 json_each(l.snapshot_json,'$.fuentes') x WHERE l.factura_id=NEW.factura_id AND json_extract(x.value,'$.id')=NEW.jornada_id
 AND json_extract(x.value,'$.version')=NEW.jornada_version)
 OR EXISTS(SELECT 1 FROM g_paqueteria_factura_cancelaciones c WHERE c.factura_id=NEW.factura_id)
 THEN RAISE(ABORT,'paqueteria_borrador_protegido') END;
END;
CREATE TRIGGER g_paq_fuente_no_update BEFORE UPDATE ON g_paqueteria_factura_fuentes
 WHEN OLD.released_at IS NOT NULL OR NEW.released_at IS NULL OR NEW.jornada_id<>OLD.jornada_id
 OR NEW.factura_id<>OLD.factura_id OR NEW.jornada_version<>OLD.jornada_version OR NOT EXISTS(
 SELECT 1 FROM g_paqueteria_factura_cancelaciones c WHERE c.factura_id=OLD.factura_id AND c.fecha=NEW.released_at)
 BEGIN SELECT RAISE(ABORT,'paqueteria_borrador_protegido'); END;
CREATE TRIGGER g_paq_fuente_no_delete BEFORE DELETE ON g_paqueteria_factura_fuentes BEGIN SELECT RAISE(ABORT,'paqueteria_borrador_protegido'); END;
CREATE TRIGGER g_paq_borrador_no_update BEFORE UPDATE ON g_facturas
 WHEN EXISTS(SELECT 1 FROM g_paqueteria_factura_lotes WHERE factura_id=OLD.id) AND NOT (
 EXISTS (SELECT 1 FROM g_paqueteria_factura_cancelaciones c WHERE c.factura_id=OLD.id AND c.version_origen=OLD.version
 AND NEW.version=OLD.version+1 AND NEW.updated_by=c.actor AND NEW.updated_at=c.fecha)
 AND NEW.id IS OLD.id AND NEW.entidad_id IS OLD.entidad_id AND NEW.negocio IS OLD.negocio
 AND NEW.tipo IS OLD.tipo AND NEW.estado IS OLD.estado AND NEW.origen IS OLD.origen AND NEW.clase IS OLD.clase
 AND NEW.tratamiento_fiscal IS OLD.tratamiento_fiscal AND NEW.nota_fiscal IS OLD.nota_fiscal AND NEW.numero IS OLD.numero
 AND NEW.contraparte_nombre IS OLD.contraparte_nombre AND NEW.contraparte_nif IS OLD.contraparte_nif AND NEW.contraparte_direccion IS OLD.contraparte_direccion
 AND NEW.fecha_operacion IS OLD.fecha_operacion AND NEW.fecha_emision IS OLD.fecha_emision AND NEW.fecha_recepcion IS OLD.fecha_recepcion
 AND NEW.moneda IS OLD.moneda AND NEW.compra_id IS OLD.compra_id AND NEW.vehiculo_id IS OLD.vehiculo_id
 AND NEW.proveedor_emision IS OLD.proveedor_emision AND NEW.nota IS OLD.nota AND NEW.base IS OLD.base AND NEW.iva IS OLD.iva
 AND NEW.retencion IS OLD.retencion AND NEW.total IS OLD.total AND NEW.iva_deducible IS OLD.iva_deducible AND NEW.lineas_json IS OLD.lineas_json
 AND NEW.snapshot_json IS OLD.snapshot_json AND NEW.revision IS OLD.revision AND NEW.correccion_de IS OLD.correccion_de
 AND NEW.motivo_correccion IS OLD.motivo_correccion AND NEW.rectifica_id IS OLD.rectifica_id AND NEW.root_id IS OLD.root_id
 AND NEW.external_key IS OLD.external_key AND NEW.request_hash IS OLD.request_hash AND NEW.created_by IS OLD.created_by AND NEW.created_at IS OLD.created_at
 AND NEW.serie_borrador IS OLD.serie_borrador AND NEW.cuenta_cobro_json IS OLD.cuenta_cobro_json AND NEW.pago_transferencia IS OLD.pago_transferencia)
 BEGIN SELECT RAISE(ABORT,'paqueteria_borrador_protegido'); END;
CREATE TRIGGER g_paq_borrador_no_prueba BEFORE INSERT ON g_facturas_prueba
 WHEN EXISTS(SELECT 1 FROM g_paqueteria_factura_lotes WHERE factura_id=NEW.factura_id)
 BEGIN SELECT RAISE(ABORT,'paqueteria_borrador_protegido'); END;
CREATE TRIGGER g_paq_fuente_version_protegida BEFORE UPDATE ON g_paqueteria_jornadas
 WHEN EXISTS(SELECT 1 FROM g_paqueteria_factura_fuentes WHERE jornada_id=OLD.id AND released_at IS NULL) AND
 (NEW.fecha IS NOT OLD.fecha OR NEW.tercero_id IS NOT OLD.tercero_id OR NEW.empresa IS NOT OLD.empresa
 OR NEW.empresa_clave IS NOT OLD.empresa_clave OR NEW.ruta IS NOT OLD.ruta OR NEW.modalidad IS NOT OLD.modalidad
 OR NEW.tarifa IS NOT OLD.tarifa OR NEW.paquetes IS NOT OLD.paquetes OR NEW.generado IS NOT OLD.generado
 OR NEW.facturado IS NOT OLD.facturado OR NEW.archivada IS NOT OLD.archivada)
 BEGIN SELECT RAISE(ABORT,'paqueteria_jornada_reservada'); END;

CREATE TRIGGER g_paq_cancelar_guard BEFORE INSERT ON g_paqueteria_factura_cancelaciones BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM g_facturas f JOIN g_paqueteria_factura_lotes l ON l.factura_id=f.id WHERE f.id=NEW.factura_id
 AND f.version=NEW.version_origen AND f.estado='borrador' AND f.origen='borrador' AND f.numero IS NULL
 AND NOT EXISTS(SELECT 1 FROM g_facturas_original_nativo n WHERE n.factura_id=f.id)
 AND NOT EXISTS(SELECT 1 FROM g_documentos d WHERE d.tipo='factura' AND d.objeto_id=f.id AND d.clase='factura')
 AND NOT EXISTS(SELECT 1 FROM g_fiscal_eventos a WHERE a.objeto_id=f.id AND a.tipo IN ('factura_original_registrado','factura_emitida_interna')))
 THEN RAISE(ABORT,'paqueteria_cancelacion_no_admitida') END;
END;
CREATE TRIGGER g_paq_cancelar_apply AFTER INSERT ON g_paqueteria_factura_cancelaciones BEGIN
 UPDATE g_facturas SET version=version+1,updated_by=NEW.actor,updated_at=NEW.fecha WHERE id=NEW.factura_id;
 UPDATE g_paqueteria_factura_fuentes SET released_at=NEW.fecha WHERE factura_id=NEW.factura_id AND released_at IS NULL;
END;
CREATE TRIGGER g_paq_cancelar_no_update BEFORE UPDATE ON g_paqueteria_factura_cancelaciones BEGIN SELECT RAISE(ABORT,'paqueteria_borrador_protegido'); END;
CREATE TRIGGER g_paq_cancelar_no_delete BEFORE DELETE ON g_paqueteria_factura_cancelaciones BEGIN SELECT RAISE(ABORT,'paqueteria_borrador_protegido'); END;
