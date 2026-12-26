// Registro interno: no emite documentos fiscales ni transmite a Hacienda.
import { Hono } from 'hono';
import { listSources, selectionFields, selectionRequest, selection, lotOf, lotStatement, publicAnnex } from '../paqueteria-facturacion.js';
import { routeAnnexPdf } from '../paqueteria-anexo-pdf.js';
import { originalPdf } from '../factura-original-pdf.js';
import { empresaDeCatalogo } from '../catalogos-financieros.js';
import { DOC_MAX_BYTES, sha256Hex } from '../gestion-financiera.js';
import { esSocio, partesAdmin } from '../middleware.js';
import { HttpError, json, NO_STORE, readJson } from '../app.js';
import { fail, choice, textField, uuid, integer, versionOf, day, canonical, digest, FIELDS, MONEDAS,
  normalizeInvoice, calculateLines, fromRow, scopeOf, summarize, invoiceIssues, csvSafe, moneyText } from '../fiscal.js';
import { ejercicioDe, numeroDe, SECUENCIA_MAX, reservarNumero, insertarNumerado, errorNumeracion } from '../facturas-numeracion.js';

export const fiscal = new Hono();
const ROOT = '/api/admin/gestion';
const SELECT = `SELECT f.*, (SELECT COUNT(*) FROM g_documentos d WHERE d.tipo='factura' AND d.objeto_id=f.id) + (SELECT COUNT(*) FROM g_facturas_original_nativo n WHERE n.factura_id=f.id) AS documentos_count,
  (SELECT COUNT(*) FROM g_documentos d WHERE d.tipo='factura' AND d.objeto_id=f.id AND d.clase='factura') + (SELECT COUNT(*) FROM g_facturas_original_nativo n WHERE n.factura_id=f.id) AS originales_count, EXISTS(SELECT 1 FROM g_facturas_original_nativo n WHERE n.factura_id=f.id) AS original_nativo, EXISTS(SELECT 1 FROM g_paqueteria_factura_lotes p WHERE p.factura_id=f.id) AS paqueteria_borrador,
  COALESCE((SELECT p.incluye_detalle FROM g_paqueteria_factura_lotes p WHERE p.factura_id=f.id),0) AS paqueteria_detalle, EXISTS(SELECT 1 FROM g_paqueteria_factura_cancelaciones x WHERE x.factura_id=f.id) AS paqueteria_cancelado, EXISTS(SELECT 1 FROM g_paqueteria_factura_preparaciones p WHERE p.factura_id=f.id) AS paqueteria_preparado, EXISTS(SELECT 1 FROM g_paqueteria_factura_finalizaciones x WHERE x.factura_id=f.id) AS paqueteria_finalizado, (SELECT l.snapshot_sha256 FROM g_paqueteria_factura_lotes l WHERE l.factura_id=f.id) AS paqueteria_sha256 FROM g_facturas f`;
const FILTER = 'f.entidad_id=? AND f.moneda=? AND COALESCE(f.fecha_operacion,f.fecha_emision) BETWEEN ? AND ?';
const normalizeError = (e) => {
  for (const code of ['periodo_cerrado', 'periodo_ya_cerrado', 'cierre_desactualizado', 'factura_inmutable', 'cierre_inmutable', 'paqueteria_borrador_protegido', 'paqueteria_seleccion_desactualizada','paqueteria_cancelacion_no_admitida','paqueteria_preparacion_invalida']) if (e.message.includes(code)) throw new HttpError(409, code);
  if (/UNIQUE constraint failed.*external_key/.test(e.message)) throw new HttpError(409, 'factura_externa_duplicada');
  if (/UNIQUE constraint failed.*correccion_de/.test(e.message)) throw new HttpError(409, 'correccion_ya_existe');
  throw e;
};
async function bodyOf(req, allowed) {
  const b = await readJson(req, 160000);
  if (!b || typeof b !== 'object' || Array.isArray(b)) fail('cuerpo_invalido');
  if (Object.keys(b).some((k) => !allowed.includes(k))) fail('campo_no_editable');
  return b;
}
async function entity(db, id) {
  const result = await db.prepare('SELECT * FROM g_entidades WHERE id=?').bind(id).first();
  if (!result) fail('entidad_desconocida', 404);
  return result;
}
async function invoice(db, id) {
  const result = await db.prepare(`${SELECT} WHERE f.id=?`).bind(uuid(id)).first();
  if (!result) fail('factura_no_encontrada', 404);
  return result;
}
async function linkedRecords(db, item, existing = null, validateRole = true) {
  await entity(db, item.entidad_id);
  await validateDraftSeries(db,item);
  const changedParty=!existing||existing.tipo!==item.tipo||existing.contraparte_nombre?.toLocaleLowerCase('es')!==item.contraparte_nombre?.toLocaleLowerCase('es');
  await empresaDeCatalogo(db,item.contraparte_nombre,validateRole&&changedParty?(item.tipo==='emitida'?'cliente':'proveedor'):null);
  if (item.compra_id) {
    const purchase = await db.prepare('SELECT entidad_id,moneda,vehiculo_id FROM g_compras WHERE id=?').bind(item.compra_id).first();
    if (!purchase || item.tipo !== 'recibida' || purchase.entidad_id !== item.entidad_id || purchase.moneda !== item.moneda) fail('compra_incompatible');
    if (purchase.vehiculo_id && item.vehiculo_id && purchase.vehiculo_id !== item.vehiculo_id) fail('vehiculo_incompatible');
  }
  // Vehículo (0063): relación adicional a la compra, en la misma moneda.
  if (item.vehiculo_id) {
    const vehicle = await db.prepare('SELECT id,moneda FROM g_vehiculos WHERE id=?').bind(item.vehiculo_id).first();
    if (!vehicle || vehicle.moneda !== item.moneda) fail('vehiculo_incompatible');
  }
  if (item.rectifica_id) {
    const ref = await invoice(db, item.rectifica_id);
    if (ref.entidad_id !== item.entidad_id || ref.tipo !== item.tipo || ref.moneda !== item.moneda || ref.estado !== 'validada') fail('rectificacion_incompatible');
  }
}
function audit(db, tipo, objeto, actor, now, detail, conditional = false) {
  const values = [crypto.randomUUID(), tipo, objeto, actor, now, canonical(detail)];
  return db.prepare(`INSERT INTO g_fiscal_eventos (id,tipo,objeto_id,actor,fecha,detalle_json) ${conditional ? 'SELECT ?,?,?,?,?,? WHERE changes()>0' : 'VALUES (?,?,?,?,?,?)'}`).bind(...values);
}
async function externalKey(item) {
  if (item.origen !== 'externa' || !item.numero || !item.fecha_emision || (item.tipo === 'recibida' && !item.contraparte_nif)) return null;
  return digest([item.entidad_id, item.tipo, item.tipo === 'recibida' ? item.contraparte_nif.toUpperCase().replace(/\s/g, '') : '', item.numero.trim().toUpperCase(), item.fecha_emision.slice(0, 4)]);
}
const WRITE_FIELDS = FIELDS.filter((k) => k !== 'lineas');
function valuesOf(item) { return { ...Object.fromEntries(WRITE_FIELDS.map((k) => [k, item[k] ?? null])), base: item.base, iva: item.iva, retencion: item.retencion, total: item.total, lineas_json: JSON.stringify(item.lineas) }; }
async function create(db, b, actor, correction = null, extras = null) {
  const id = uuid(b.id), item = normalizeInvoice(b), pick=cuentaChoice(b.cuenta_cobro,item), transfer=modoTransferencia(b.pago_transferencia,item,!!pick), request_hash = await digest({ ...item, ...(pick?{cuenta_cobro:pick}:{}), ...(transfer?{pago_transferencia:true}:{}), correccion_de: correction?.id ?? null, motivo_correccion: b.motivo ?? null });
  const previous = await db.prepare('SELECT * FROM g_facturas WHERE id=?').bind(id).first();
  if (previous) {
    if (previous.request_hash !== request_hash) fail('id_reutilizado', 409);
    if(extras)await extras.verify(id);
    return { item: detalle(await invoice(db, id)), status: 200 };
  }
  await linkedRecords(db, item, correction);
  if (correction) assertSameIdentity(correction, item);
  const bank=await resolveCuenta(db,item,pick);
  const now = new Date().toISOString(), record = { id, ...valuesOf(item), cuenta_cobro_json:bank?canonical(bank):null, pago_transferencia:+transfer, iva_deducible: 0, root_id: correction?.root_id ?? id,
    correccion_de: correction?.id ?? null, motivo_correccion: correction ? textField(b.motivo, 2000, true) : null,
    external_key: await externalKey(item), request_hash, created_by: actor, updated_by: actor, created_at: now, updated_at: now };
  const keys = Object.keys(record);
  try {
    await db.batch([
      db.prepare(`INSERT INTO g_facturas (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).bind(...Object.values(record)),
      audit(db, correction ? 'factura_correccion' : 'factura_alta', id, actor, now, { estado: item.estado, correccion_de: correction?.id ?? null }),
      ...(extras?await extras.statements(id,now):[]),
    ]);
  } catch (e) {
    // Un POST concurrente idéntico devuelve el mismo recurso. Nunca repite la caja.
    const concurrent = await db.prepare('SELECT * FROM g_facturas WHERE id=?').bind(id).first();
    if (concurrent) {
      if (concurrent.request_hash !== request_hash) fail('id_reutilizado', 409);
      if(extras)await extras.verify(id);
      return { item: detalle(await invoice(db, id)), status: 200 };
    }
    normalizeError(e);
  }
  return { item: detalle(await invoice(db, id)), status: 201 };
}
function assertSameIdentity(old, next) {
  for (const key of ['entidad_id', 'moneda', 'tipo', 'numero', 'contraparte_nif', 'fecha_emision', 'fecha_operacion', 'origen', 'clase', 'rectifica_id']) {
    if ((old[key] ?? null) !== (next[key] ?? null)) fail('correccion_cambia_identidad');
  }
}
async function rangeRows(db, s) {
  const size = await db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(length(f.lineas_json)+length(COALESCE(f.snapshot_json,''))),0) AS bytes FROM g_facturas f WHERE ${FILTER}`)
    .bind(s.entidad_id, s.moneda, s.desde, s.hasta).first();
  if (size.n > 5000 || size.bytes > 8 * 1024 * 1024) fail('demasiadas_facturas_dividir_periodo', 409);
  const rows = (await db.prepare(`${SELECT} WHERE ${FILTER} ORDER BY COALESCE(f.fecha_operacion,f.fecha_emision),f.created_at,f.id LIMIT 5001`)
    .bind(s.entidad_id, s.moneda, s.desde, s.hasta).all()).results;
  if (rows.length > 5000) fail('demasiadas_facturas_dividir_periodo', 409);
  return rows.map(fromRow);
}
const cuentaUsos=['principal','prestamo'];
const cuentaLabel={principal:'Cuenta VELAI',prestamo:'Cuenta del préstamo'};
function ibanNormal(v) {
  if(typeof v!=='string'||v.length>42) fail('iban_invalido');
  const iban=v.toUpperCase().replace(/ +/g,'');
  // Las cuentas de esta configuración son españolas: ES + 22 dígitos.
  if(!/^ES[0-9]{22}$/.test(iban)) fail('iban_invalido');
  let rem=0;
  for(const c of iban.slice(4)+iban.slice(0,4))
    rem=(rem*(c>='A'?100:10)+(c>='A'?c.charCodeAt(0)-55:Number(c)))%97;
  if(rem!==1||/^ES[0-9]{2}0{20}$/.test(iban)) fail('iban_invalido');
  return iban;
}
const cuentaSnapshot = row => row?.cuenta_cobro_json ? JSON.parse(row.cuenta_cobro_json) : null;
function detalle(row) {return {...fromRow(row),cuenta_cobro:cuentaSnapshot(row)};}
function modoTransferencia(v,item,hasBank=false) {
  if(v!=null&&typeof v!=='boolean') fail('cuenta_cobro_incompatible');
  if(v===false&&hasBank) fail('cuenta_cobro_incompatible');
  const flag=v??hasBank;
  if(flag&&(item.tipo!=='emitida'||item.origen!=='borrador'||item.estado!=='borrador'||item.moneda!=='EUR'||item.numero)) fail('cuenta_cobro_incompatible');
  return flag;
}
function cuentaChoice(raw,item) {
  if(raw==null) return null;
  if(item.tipo!=='emitida'||item.origen!=='borrador'||item.estado!=='borrador'||item.moneda!=='EUR'||item.numero) fail('cuenta_cobro_incompatible');
  if(typeof raw!=='object'||Array.isArray(raw)||Object.keys(raw).some(k=>!['uso','version'].includes(k))) fail('cuenta_cobro_incompatible');
  return {uso:choice(raw.uso,cuentaUsos,'uso'),version:versionOf(raw.version)};
}
// Una cuenta común ya registrada como destino de un préstamo desembolsado puede
// figurar como alternativa manual de una sociedad, sin reasignar su titularidad
// contable, duplicar la cuenta ni habilitar movimientos. La principal sigue aislada.
async function cuentasComunesPrestamo(db,id) {
  return (await db.prepare(`SELECT q.id FROM g_cuentas q JOIN g_entidades owner ON owner.id=q.entidad_id
    JOIN g_entidades issuer ON issuer.id=?
    WHERE issuer.tipo='sociedad' AND owner.tipo='promotores' AND q.moneda='EUR'
      AND EXISTS(SELECT 1 FROM g_prestamos p WHERE p.cuenta_id=q.id AND p.fecha_abono IS NOT NULL)`)
    .bind(id).all()).results.map(q=>q.id);
}
async function cuentaCompatible(db,id,uso,qid) {
  const own=await db.prepare("SELECT id FROM g_cuentas WHERE id=? AND entidad_id=? AND moneda='EUR'").bind(qid,id).first();
  if(own) return {comun:false};
  if(uso==='prestamo'&&(await cuentasComunesPrestamo(db,id)).includes(qid)) return {comun:true};
  return null;
}
async function resolveCuenta(db,item,pick,old=null) {
  if(!pick) return null;
  const saved=cuentaSnapshot(old);
  if(saved&&saved.uso===pick.uso&&saved.version===pick.version&&old.entidad_id===item.entidad_id) return saved;
  const cfg=await db.prepare(`SELECT c.* FROM g_factura_cuentas_cobro c
    WHERE c.entidad_id=? AND c.uso=? AND c.activa=1`).bind(item.entidad_id,pick.uso).first();
  const compatible=cfg&&await cuentaCompatible(db,item.entidad_id,pick.uso,cfg.cuenta_id);
  if(!compatible||cfg.version!==pick.version) fail('cuenta_cobro_no_disponible',409);
  return {...pick,iban:ibanNormal(cfg.iban),nombre:compatible.comun?'Cuenta del préstamo · cuenta común de promotores':cuentaLabel[pick.uso]};
}
fiscal.get(`${ROOT}/cuentas-cobro-factura`,async c=>{
  const {env,scope,url}=partesAdmin(c);
  if(!esSocio(env,scope)) fail('not_authorized',403);
  const id=textField(url.searchParams.get('entidad_id'),100,true);
  await entity(env.DB,id);
  const comunes=await cuentasComunesPrestamo(env.DB,id);
  const rows=(await env.DB.prepare(`SELECT c.uso,c.cuenta_id,c.version,c.activa,substr(c.iban,-4) AS ultimos4,
    CASE WHEN q.entidad_id=c.entidad_id AND q.moneda='EUR' THEN 1 ELSE 0 END AS compatible
    FROM g_factura_cuentas_cobro c JOIN g_cuentas q ON q.id=c.cuenta_id WHERE c.entidad_id=?`).bind(id).all()).results;
  return json({items:cuentaUsos.map(uso=>{
    const row=rows.find(r=>r.uso===uso);
    const compatible=!!(row&&(row.compatible||(uso==='prestamo'&&comunes.includes(row.cuenta_id))));
    return {uso,nombre:cuentaLabel[uso],cuenta_id:row?.cuenta_id??null,version:row?.version??0,ultimos4:compatible?row.ultimos4:null,disponible:!!(compatible&&row.activa)};
  }),cuentas_prestamo_comun:comunes},200,NO_STORE);
});
fiscal.put(`${ROOT}/cuentas-cobro-factura`,async c=>{
  const {env,scope,request,actor}=partesAdmin(c);
  if(!esSocio(env,scope)) fail('not_authorized',403);
  const b=await bodyOf(request,['entidad_id','uso','cuenta_id','iban','activa','version']);
  const id=textField(b.entidad_id,100,true),uso=choice(b.uso,cuentaUsos,'uso'),qid=uuid(b.cuenta_id);
  const e=await entity(env.DB,id);
  if(e.tipo==='promotores') fail('cuenta_cobro_incompatible');
  const q=await cuentaCompatible(env.DB,id,uso,qid);
  if(!q||typeof b.activa!=='boolean') fail('cuenta_cobro_incompatible');
  const old=await env.DB.prepare('SELECT * FROM g_factura_cuentas_cobro WHERE entidad_id=? AND uso=?').bind(id,uso).first();
  if(b.version!==(old?.version??0)) fail('version_desactualizada',409);
  const iban=b.iban==null&&old?.cuenta_id===qid?old.iban:ibanNormal(b.iban);
  const now=new Date().toISOString();
  const stmt=old?
    env.DB.prepare('UPDATE OR IGNORE g_factura_cuentas_cobro SET cuenta_id=?,iban=?,activa=?,version=version+1 WHERE entidad_id=? AND uso=? AND version=?').bind(qid,iban,+b.activa,id,uso,old.version):
    env.DB.prepare('INSERT OR IGNORE INTO g_factura_cuentas_cobro(entidad_id,uso,cuenta_id,iban,activa) VALUES(?,?,?,?,?)').bind(id,uso,qid,iban,+b.activa);
  const result=await env.DB.batch([stmt,audit(env.DB,'cuenta_cobro_configurada',id,actor,now,{uso,cuenta_id:qid,activa:b.activa},true)]);
  if(!result[0].meta.changes) fail('cuenta_cobro_conflicto',409);
  return json({ok:true},200,NO_STORE);
});
function queryScope(url) { return scopeOf(Object.fromEntries(url.searchParams)); }

// Catálogo de planificación independiente de la emisión bloqueada. ALQ/VEH son
// propuestas de uso; verlas o guardarlas en un borrador no las activa fiscalmente.
const SERIES_BASE = [
  { prefijo:'F', nombre:'Facturas ordinarias · software y servicios', clase:'ordinaria', estado:'prevista' },
  { prefijo:'ALQ', nombre:'Alquileres', clase:'ordinaria', estado:'propuesta' },
  { prefijo:'VEH', nombre:'Venta de vehículos', clase:'ordinaria', estado:'propuesta' },
  { prefijo:'R', nombre:'Facturas rectificativas', clase:'rectificativa', estado:'prevista' },
  { prefijo:'PR', nombre:'Pruebas internas', clase:'prueba', estado:'prueba' },
];
async function seriesOf(db,id) {
  const local=(await db.prepare('SELECT prefijo,nombre FROM g_factura_series_borrador WHERE entidad_id=? ORDER BY prefijo').bind(id).all()).results;
  return [...SERIES_BASE,...local.map(row=>({...row,clase:'ordinaria',estado:'configurada'}))];
}
async function validateDraftSeries(db,item){
  if (!item.serie_borrador) return;
  const found=(await seriesOf(db,item.entidad_id)).find(row=>row.prefijo===item.serie_borrador);
  if (!found || found.clase!==item.clase) fail('serie_borrador_invalida');
}
function yearOf(v){
  if (typeof v!=='string' || !/^\d{4}$/.test(v) || +v<2000 || +v>2100) fail('ejercicio_invalido');
  return Number(v);
}
async function candidatesOf(db,id,year,series) {
  const counters=(await db.prepare('SELECT familia,ultimo FROM g_factura_contadores WHERE entidad_id=? AND ejercicio=?').bind(id,year).all()).results;
  const start=new Map(counters.map(r=>[r.familia,r.ultimo]));
  // Sólo lectura orientativa. Documentos no registrados no cuentan. No se asigna
  // nada a partir de este máximo, ni se altera la ruta de emisión o el contador.
  const recorded=(await db.prepare(`SELECT prefijo, MAX(CAST(consecutivo AS INTEGER)) AS ultimo FROM (
      SELECT substr(n,1,instr(n,'-')-1) AS prefijo,
        substr(n,instr(n,'-')+1,4) AS ejercicio,
        substr(n,instr(n,'-')+5,1) AS guion,
        substr(n,instr(n,'-')+6) AS consecutivo FROM (
          SELECT upper(trim(numero)) AS n FROM g_facturas
          WHERE entidad_id=? AND tipo='emitida' AND origen='externa' AND numero IS NOT NULL AND substr(fecha_emision,1,4)=?
        )
    ) WHERE ejercicio=? AND guion='-' AND length(consecutivo)>=3 AND consecutivo NOT GLOB '*[^0-9]*'
    GROUP BY prefijo`).bind(id,String(year),String(year)).all()).results;
  for (const row of recorded) if (row.prefijo!=='PR') start.set(row.prefijo,Math.max(start.get(row.prefijo)??0,row.ultimo));
  return series.map(row=>{
    const seq=(start.get(row.prefijo)??0)+1;
    return {...row,siguiente:seq<=SECUENCIA_MAX?(row.prefijo==='PR'?numeroDe('PR',year,seq):`${row.prefijo}-${year}-${String(seq).padStart(3,'0')}`):null};
  });
}
fiscal.get(`${ROOT}/series-factura`,async c=>{
  const {env,scope,url}=partesAdmin(c);
  if(!esSocio(env,scope)) fail('not_authorized',403);
  const id=textField(url.searchParams.get('entidad_id'),100,true),year=yearOf(url.searchParams.get('ejercicio'));
  await entity(env.DB,id);
  return json({ejercicio:year,items:await candidatesOf(env.DB,id,year,await seriesOf(env.DB,id)),orientativo:true},200,NO_STORE);
});
fiscal.post(`${ROOT}/series-factura`,async c=>{
  const {env,scope,request,actor}=partesAdmin(c);
  if(!esSocio(env,scope)) fail('not_authorized',403);
  const b=await bodyOf(request,['entidad_id','prefijo','nombre']);
  const id=textField(b.entidad_id,100,true),prefijo=textField(b.prefijo,10,true).toUpperCase(),nombre=textField(b.nombre,90,true);
  if(!/^[A-Z][A-Z0-9]{0,9}$/.test(prefijo)) fail('prefijo_invalido');
  if(SERIES_BASE.some(item=>item.prefijo===prefijo)) fail('prefijo_reservado',409);
  await entity(env.DB,id);
  const now=new Date().toISOString();
  const out=await env.DB.batch([
    env.DB.prepare('INSERT INTO g_factura_series_borrador(entidad_id,prefijo,nombre,created_by,created_at) VALUES (?,?,?,?,?) ON CONFLICT(entidad_id,prefijo) DO NOTHING').bind(id,prefijo,nombre,actor,now),
    audit(env.DB,'serie_borrador_alta',id,actor,now,{prefijo,nombre},true)
  ]);
  if(!out[0].meta.changes) fail('serie_ya_existe',409);
  return json({item:{prefijo,nombre,clase:'ordinaria',estado:'configurada'}},201,NO_STORE);
});
fiscal.post(`${ROOT}/borradores-factura/vista-previa`,async c=>{
  const {env,scope,request}=partesAdmin(c);
  if(!esSocio(env,scope)) fail('not_authorized',403);
  const b=await bodyOf(request,[...FIELDS,'cuenta_cobro','pago_transferencia','borrador_id','borrador_version']);
  if(b.origen!=='borrador'||b.tipo!=='emitida'||b.estado!=='borrador'||b.numero!=null) fail('vista_solo_borrador');
  const item=normalizeInvoice(b);
  // Una vista previa tampoco reescribe una ficha antigua ya archivada.
  await linkedRecords(env.DB,item,null,false);
  const e=await entity(env.DB,item.entidad_id);
  const old=b.borrador_id?await invoice(env.DB,b.borrador_id):null;
  if(old&&old.version!==b.borrador_version) fail('version_desactualizada',409);
  const pick=cuentaChoice(b.cuenta_cobro,item), transfer=modoTransferencia(b.pago_transferencia,item,!!pick);
  const bank=await resolveCuenta(env.DB,item,pick,old);
  return json({item:{...item,cuenta_cobro:bank,pago_transferencia:+transfer},emisor:{nombre:e.nombre,nif:e.nif,direccion:e.direccion}},200,NO_STORE);
});

// Paquetería: nuevo flujo exclusivamente de borrador, sin numeración/caja/emisión.
const PAQ=`${ROOT}/paqueteria/facturacion`;
fiscal.get(`${PAQ}/jornadas`,async c=>{
  const {env,scope,url}=partesAdmin(c);if(!esSocio(env,scope))fail('not_authorized',403);
  return json(await listSources(env.DB,Object.fromEntries(url.searchParams),env.FACTURACION_INTERNA_ENTIDAD),200,NO_STORE);
});
fiscal.post(`${PAQ}/vista-previa`,async c=>{
  const {env,scope,request}=partesAdmin(c);if(!esSocio(env,scope))fail('not_authorized',403);
  const s=await selection(env.DB,await bodyOf(request,selectionFields),env.FACTURACION_INTERNA_ENTIDAD);
  return json({seleccion_hash:s.seleccion_hash,base_provisional:s.snapshot.base_provisional,lineas:s.lineas,grupos:s.snapshot.grupos,fuentes:s.snapshot.fuentes.map(({id,version,fecha,ruta,modalidad,tarifa,paquetes,cantidad,subtotal})=>({id,version,fecha,ruta,modalidad,tarifa,paquetes,cantidad,subtotal})),cliente:s.snapshot.cliente},200,NO_STORE);
});
fiscal.post(`${PAQ}/borradores`,async c=>{
  const {env,scope,actor,request}=partesAdmin(c);if(!esSocio(env,scope))fail('not_authorized',403);
  const b=await bodyOf(request,['id',...selectionFields,'seleccion_hash','confirmado','tarifa_base_confirmada']);
  if(b.confirmado!==true||b.tarifa_base_confirmada!==true)fail('paqueteria_confirmacion_requerida');
  const id=uuid(b.id),req=selectionRequest(b);
  if(typeof b.seleccion_hash!=='string'||!/^[a-f0-9]{64}$/.test(b.seleccion_hash))fail('paqueteria_seleccion_invalida');
  const hash=await digest({req,seleccion_hash:b.seleccion_hash,confirmado:true,tarifa_base_confirmada:true});
  const verify=async id=>{const prev=await lotOf(env.DB,id);if(!prev||prev.request_hash!==hash)fail('id_reutilizado',409);return prev;};
  const prior=await lotOf(env.DB,id);if(prior){await verify(id);return json({item:detalle(await invoice(env.DB,id)),anexo:publicAnnex(prior)},200,NO_STORE);}
  // Un UUID ocupado por una factura ordinaria nunca se adopta como lote.
  if(await env.DB.prepare('SELECT id FROM g_facturas WHERE id=?').bind(id).first()){const replay=await verify(id);return json({item:detalle(await invoice(env.DB,id)),anexo:publicAnnex(replay)},200,NO_STORE)}
  let sel;try{sel=await selection(env.DB,req,env.FACTURACION_INTERNA_ENTIDAD)}catch(e){const replay=await lotOf(env.DB,id);if(replay){await verify(id);return json({item:detalle(await invoice(env.DB,id)),anexo:publicAnnex(replay)},200,NO_STORE)}throw e;}
  if(sel.seleccion_hash!==b.seleccion_hash)fail('paqueteria_seleccion_desactualizada',409);
  const cliente=sel.scope.cliente;
  const invoiceBody={id,entidad_id:req.entidad_id,negocio:'velai',tipo:'emitida',estado:'borrador',origen:'borrador',clase:'ordinaria',tratamiento_fiscal:'pendiente',numero:null,fecha_emision:null,fecha_operacion:null,moneda:'EUR',contraparte_nombre:cliente.nombre,contraparte_nif:cliente.nif,contraparte_direccion:cliente.direccion,lineas:sel.lineas,serie_borrador:null};
  const result=await create(env.DB,invoiceBody,actor,null,{verify,statements:async(id,now)=>[await lotStatement(env.DB,id,sel,hash,actor,now),audit(env.DB,'paqueteria_borrador_reservado',id,actor,now,{fuentes:req.fuentes,seleccion_hash:sel.seleccion_hash,tarifa_base_confirmada:true,detalle:req.incluye_detalle})]});
  return json({item:result.item,anexo:publicAnnex(await verify(id))},result.status,NO_STORE);
});
fiscal.post(`${PAQ}/borradores/:id/cancelar`,async c=>{
  const {env,scope,actor,request}=partesAdmin(c);if(!esSocio(env,scope))fail('not_authorized',403);
  const id=uuid(c.req.param('id')),b=await bodyOf(request,['version','motivo','confirmado']);
  if(b.confirmado!==true)fail('paqueteria_confirmacion_requerida');const version=versionOf(b.version),motivo=textField(b.motivo,2000,true);
  if(motivo.length<5)fail('motivo_insuficiente');
  const replay=()=>env.DB.prepare('SELECT version_origen,motivo FROM g_paqueteria_factura_cancelaciones WHERE factura_id=?').bind(id).first();
  const respond=async prior=>{if(prior.version_origen!==version||prior.motivo!==motivo)fail('paqueteria_borrador_protegido',409);return json({item:detalle(await invoice(env.DB,id)),anexo:publicAnnex(await lotOf(env.DB,id))},200,NO_STORE)};
  const prior=await replay();if(prior)return respond(prior);const lot=await lotOf(env.DB,id);if(!lot)fail('paqueteria_borrador_no_encontrado',404);
  const now=new Date().toISOString();try{await env.DB.batch([
    env.DB.prepare('INSERT INTO g_paqueteria_factura_cancelaciones(factura_id,version_origen,motivo,actor,fecha) VALUES(?,?,?,?,?)').bind(id,version,motivo,actor,now),
    audit(env.DB,'paqueteria_borrador_cancelado',id,actor,now,{version_origen:version,motivo,seleccion_hash:lot.snapshot_sha256})]);
  }catch(e){const previous=await replay();if(previous)return respond(previous);normalizeError(e)}
  return respond(await replay());
});
fiscal.post(`${PAQ}/borradores/:id/preparar-fiscal`,async c=>{
  const {env,scope,actor,request}=partesAdmin(c);if(!esSocio(env,scope))fail('not_authorized',403);
  const id=uuid(c.req.param('id')),b=await bodyOf(request,['version','serie','fecha_operacion','iva_bp','revision','confirmado','retencion_cero_confirmada','seleccion_hash']);
  if(b.confirmado!==true||b.retencion_cero_confirmada!==true)fail('paqueteria_confirmacion_requerida');
  const version=versionOf(b.version),fecha_operacion=day(b.fecha_operacion,true),revision=textField(b.revision,500,true);
  if(revision.length<5||b.serie!=='F'||fecha_operacion>madridDay(new Date())||!Array.isArray(b.iva_bp)||b.iva_bp.some(x=>![400,1000,2100].includes(x)))fail('paqueteria_preparacion_invalida',409);
  const lot=await lotOf(env.DB,id),old=await invoice(env.DB,id);if(!lot||lot.cancelado||old.entidad_id!==env.FACTURACION_INTERNA_ENTIDAD||b.seleccion_hash!==lot.snapshot_sha256)fail('paqueteria_preparacion_invalida',409);
  const snapshot=JSON.parse(lot.snapshot_json),issuer=await entity(env.DB,old.entidad_id),cliente=await env.DB.prepare('SELECT * FROM g_terceros WHERE id=?').bind(lot.tercero_id).first();
  if(issuer.tipo!=='sociedad'||issuer.estado!=='activa'||issuer.version!==lot.entidad_version||!issuer.nombre?.trim()||/en constituci[oó]n/i.test(issuer.nombre)||!issuer.nif?.trim()||!issuer.direccion?.trim()||!cliente||cliente.version!==lot.tercero_version||!cliente.nif?.trim()||!cliente.direccion?.trim()||cliente.nombre!==old.contraparte_nombre||cliente.nif!==old.contraparte_nif||cliente.direccion!==old.contraparte_direccion)fail('entidad_fiscal_incompleta',409);
  if(fecha_operacion<snapshot.fuentes.at(-1).fecha)fail('paqueteria_preparacion_invalida',409);
  const before=fromRow(old);if(b.iva_bp.length!==before.lineas.length||before.lineas.length>3)fail('paqueteria_preparacion_invalida',409);
  const computed=calculateLines(before.lineas.map((l,i)=>({...l,iva_bp:b.iva_bp[i],retencion_bp:0})),'ordinaria');
  if(computed.base!==snapshot.base_provisional)fail('paqueteria_preparacion_invalida',409);
  const datos={...computed,serie:'F',fecha_operacion,revision},raw=canonical(datos),replay=()=>env.DB.prepare('SELECT * FROM g_paqueteria_factura_preparaciones WHERE factura_id=?').bind(id).first();
  const respond=async p=>{if(p.version_origen!==version||p.datos_json!==raw)fail('paqueteria_borrador_protegido',409);return json({item:detalle(await invoice(env.DB,id)),anexo_sha256:p.anexo_pdf_sha256},200,NO_STORE)};
  const prior=await replay();if(prior)return respond(prior);
  if(old.version!==version||old.estado!=='borrador'||old.origen!=='borrador'||old.numero)fail('paqueteria_preparacion_invalida',409);
  // Layout preflight using a maximal sample number; never returned or persisted.
  originalPdf({emisor:issuer,factura:{...before,...computed,nota_fiscal:revision},numero:'F-'+madridDay(new Date()).slice(0,4)+'-999999',fecha_emision:madridDay(new Date()),fecha_operacion,iban:null});
  const pdf=lot.incluye_detalle?routeAnnexPdf(snapshot,lot.snapshot_sha256):null,sha=pdf?await sha256Hex(new TextEncoder().encode(pdf)):null,now=new Date().toISOString();
  try{await env.DB.batch([
    env.DB.prepare('INSERT INTO g_paqueteria_factura_preparaciones(factura_id,version_origen,entidad_version,tercero_version,datos_json,snapshot_sha256,anexo_pdf_base64,anexo_pdf_sha256,actor,fecha) VALUES(?,?,?,?,?,?,?,?,?,?)').bind(id,version,issuer.version,cliente.version,raw,lot.snapshot_sha256,pdf?btoa(pdf):null,sha,actor,now),
    audit(env.DB,'paqueteria_borrador_preparado_fiscal',id,actor,now,{version_origen:version,seleccion_hash:lot.snapshot_sha256,anexo_pdf_sha256:sha,fecha_operacion,serie:'F',revision,iva_bp:b.iva_bp,retencion_cero_confirmada:true})]);
  }catch(e){const previous=await replay();if(previous)return respond(previous);normalizeError(e)}
  return respond(await replay());
});
fiscal.get(`${PAQ}/borradores/:id/anexo-pdf`,async c=>{
 const {env,scope}=partesAdmin(c);if(!esSocio(env,scope))fail('not_authorized',403);const id=uuid(c.req.param('id'));
 const row=await env.DB.prepare('SELECT p.anexo_pdf_base64,p.anexo_pdf_sha256,fin.numero FROM g_paqueteria_factura_preparaciones p JOIN g_paqueteria_factura_finalizaciones fin ON fin.factura_id=p.factura_id WHERE p.factura_id=?').bind(id).first();
 if(!row?.anexo_pdf_base64)fail('paqueteria_borrador_no_encontrado',404);const bytes=Uint8Array.from(atob(row.anexo_pdf_base64),x=>x.charCodeAt(0));if(await sha256Hex(bytes)!==row.anexo_pdf_sha256)fail('original_pdf_no_disponible',409);
 return new Response(bytes,{headers:{...NO_STORE,'Content-Type':'application/pdf','Content-Disposition':`attachment; filename="anexo-rutas-${row.numero}.pdf"`,'X-Content-Type-Options':'nosniff'}});
});
fiscal.get(`${PAQ}/borradores/:id/anexo`,async c=>{
  const {env,scope}=partesAdmin(c);if(!esSocio(env,scope))fail('not_authorized',403);const lot=await lotOf(env.DB,uuid(c.req.param('id')));if(!lot)fail('paqueteria_borrador_no_encontrado',404);
  return json({anexo:publicAnnex(lot)},200,NO_STORE);
});

fiscal.get(`${ROOT}/facturas`, async (c) => {
  const { env, scope, url } = partesAdmin(c);
  if (!esSocio(env, scope)) throw new HttpError(403, 'not_authorized');
  const id = textField(url.searchParams.get('entidad_id'), 100, true), currency = choice(url.searchParams.get('moneda'), MONEDAS, 'moneda');
  await entity(env.DB, id);
  const clauses = ['f.entidad_id=?', 'f.moneda=?'], args = [id, currency];
  for (const key of ['desde', 'hasta']) if (url.searchParams.has(key)) { clauses.push(`COALESCE(f.fecha_operacion,f.fecha_emision) ${key === 'desde' ? '>=' : '<='} ?`); args.push(day(url.searchParams.get(key), true)); }
  if (url.searchParams.get('desde') && url.searchParams.get('hasta') && url.searchParams.get('desde') > url.searchParams.get('hasta')) fail('periodo_invalido');
  if (url.searchParams.has('estado')) { clauses.push('f.estado=?'); args.push(choice(url.searchParams.get('estado'), ['borrador', 'registrada', 'validada'], 'estado')); }
  if (url.searchParams.has('tipo')) { clauses.push('f.tipo=?'); args.push(choice(url.searchParams.get('tipo'), ['recibida', 'emitida'], 'tipo')); }
  if (url.searchParams.has('cursor')) { clauses.push('f.id>?'); args.push(uuid(url.searchParams.get('cursor'))); }
  const rows = (await env.DB.prepare(`${SELECT} WHERE ${clauses.join(' AND ')} ORDER BY f.id LIMIT 101`).bind(...args).all()).results;
  const more = rows.length > 100; if (more) rows.pop();
  return json({ items: rows.map(fromRow), nextCursor: more ? rows.at(-1).id : null }, 200, NO_STORE);
});
fiscal.get(`${ROOT}/facturas/:id`, async (c) => {
  const { env, scope } = partesAdmin(c);
  if (!esSocio(env, scope)) throw new HttpError(403, 'not_authorized');
  const item=detalle(await invoice(env.DB,c.req.param('id')));
  return json({ item:{...item,emision_nativa_disponible:(!item.paqueteria_borrador||(item.paqueteria_preparado&&!item.paqueteria_cancelado&&item.estado==='borrador'&&item.lineas.length<=3))&&nativeEnabled(env)&&item.entidad_id===env.FACTURACION_INTERNA_ENTIDAD} },200,NO_STORE);
});
fiscal.post(`${ROOT}/facturas`, async (c) => {
  const { env, scope, actor, request } = partesAdmin(c);
  if (!esSocio(env, scope)) throw new HttpError(403, 'not_authorized');
  const result = await create(env.DB, await bodyOf(request, ['id', ...FIELDS,'cuenta_cobro','pago_transferencia']), actor);
  return json({ item: result.item }, result.status, NO_STORE);
});
fiscal.patch(`${ROOT}/facturas/:id`, async (c) => {
  const { env, scope, actor, request } = partesAdmin(c);
  if (!esSocio(env, scope)) throw new HttpError(403, 'not_authorized');
  const old = await invoice(env.DB, c.req.param('id')), b = await bodyOf(request, ['version', ...FIELDS,'cuenta_cobro','pago_transferencia']);
  if(old.paqueteria_borrador)fail('paqueteria_borrador_protegido',409);
  if (old.estado === 'validada'||old.original_nativo) fail('factura_inmutable', 409);
  if (old.version !== versionOf(b.version)) fail('version_desactualizada', 409);
  const next = normalizeInvoice({ ...fromRow(old), ...b });
  await linkedRecords(env.DB, next, old);
  if (old.correccion_de) assertSameIdentity(old, next);
  // El original confirmado fuera de Velai nunca vuelve a borrador ni cambia
  // de identidad por la edición ordinaria. Su PDF y auditoría se conservan.
  const registeredOriginal = await env.DB.prepare("SELECT id FROM g_fiscal_eventos WHERE objeto_id=? AND tipo='factura_original_registrado' LIMIT 1").bind(old.id).first();
  if (registeredOriginal) {
    if (next.estado!=='registrada') fail('original_identidad_inmutable',409);
    for (const key of ['entidad_id','moneda','tipo','numero','contraparte_nif','fecha_emision','fecha_operacion','origen','clase','rectifica_id'])
      if ((old[key]??null)!==(next[key]??null)) fail('original_identidad_inmutable',409);
  }
  const saved=cuentaSnapshot(old), pick=Object.hasOwn(b,'cuenta_cobro')?b.cuenta_cobro:saved?{uso:saved.uso,version:saved.version}:null;
  const transfer=modoTransferencia(b.pago_transferencia??(Object.hasOwn(b,'cuenta_cobro')?undefined:!!old.pago_transferencia),next,!!pick);
  const bank=await resolveCuenta(env.DB,next,cuentaChoice(pick,next),old);
  const now = new Date().toISOString(), fields = { ...valuesOf(next), cuenta_cobro_json:bank?canonical(bank):null, pago_transferencia:+transfer, external_key: await externalKey(next), updated_at: now, updated_by: actor };
  try {
    const results = await env.DB.batch([
      env.DB.prepare(`UPDATE g_facturas SET ${Object.keys(fields).map((k) => `${k}=?`).join(',')},version=version+1 WHERE id=? AND version=?`).bind(...Object.values(fields), old.id, old.version),
      audit(env.DB, 'factura_edicion', old.id, actor, now, { version_anterior: old.version, campos: Object.keys(b).filter((k) => k !== 'version') }, true),
    ]);
    if (!results[0].meta.changes) fail('version_desactualizada', 409);
  } catch (e) { normalizeError(e); }
  return json({ item: detalle(await invoice(env.DB, old.id)) }, 200, NO_STORE);
});
// Registrar el documento que ya se expidió fuera del panel. No genera ni numera
// una factura, no valida su tratamiento fiscal y no registra ningún cobro.
// La evidencia se adjunta previamente al MISMO borrador por /documentos, con
// almacenamiento privado y deduplicación; no hay una segunda factura interna.
fiscal.post(`${ROOT}/facturas/:id/registrar-original`, async (c) => {
  const { env, scope, actor, request } = partesAdmin(c);
  if (!esSocio(env, scope)) throw new HttpError(403, 'not_authorized');
  const old = await invoice(env.DB, c.req.param('id'));
  if(old.paqueteria_borrador)fail('paqueteria_borrador_protegido',409);
  const b = await bodyOf(request, ['version','documento_id','numero','fecha_emision','fecha_operacion','proveedor_emision','confirmado']);
  if (b.confirmado !== true) fail('original_confirmacion_requerida');
  const version = versionOf(b.version), documento_id = uuid(b.documento_id), numero = textField(b.numero,100,true);
  if (/^PR-\d{4}-\d+$/i.test(numero)) fail('original_numero_prueba');
  const fecha_emision = day(b.fecha_emision,true), fecha_operacion = day(b.fecha_operacion,true);
  const hoy = new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Madrid'}).format(new Date());
  if (fecha_emision > hoy || fecha_operacion > fecha_emision) fail('original_fecha_invalida');
  const proveedor_emision = textField(b.proveedor_emision,100,true);
  const hash = await digest({version,documento_id,numero,fecha_emision,fecha_operacion,proveedor_emision});
  const registered = async () => env.DB.prepare("SELECT id FROM g_fiscal_eventos WHERE objeto_id=? AND tipo='factura_original_registrado' AND json_extract(detalle_json,'$.huella')=? LIMIT 1").bind(old.id,hash).first();
  if (await registered()) return json({item:detalle(await invoice(env.DB,old.id))},200,NO_STORE);
  if (old.version!==version) fail('version_desactualizada',409);
  if (old.origen!=='borrador'||old.estado!=='borrador'||old.tipo!=='emitida'||old.numero) fail('original_solo_borrador',409);
  const issuer = await entity(env.DB,old.entidad_id);
  if (issuer.tipo==='promotores'||!issuer.nombre?.trim()||!issuer.nif?.trim()||!issuer.direccion?.trim()) fail('entidad_fiscal_incompleta',409);
  if (!old.contraparte_nombre||!old.contraparte_nif||!old.contraparte_direccion) fail('original_externo_incompleto',409);
  const document = await env.DB.prepare("SELECT id,key,sha256,bytes FROM g_documentos WHERE id=? AND tipo='factura' AND objeto_id=? AND clase='factura' AND mime='application/pdf'").bind(documento_id,old.id).first();
  if (!document||document.bytes<1||document.bytes>DOC_MAX_BYTES) fail('original_pdf_requerido',409);
  if (!env.FINANCE_DOCS) fail('documentos_no_configurados',503);
  let content;
  try { const file=await env.FINANCE_DOCS.get(document.key); if(file) content = new Uint8Array(await file.arrayBuffer()); } catch { fail('original_pdf_no_disponible',503); }
  if (!content||content.byteLength!==document.bytes||await sha256Hex(content)!==document.sha256) fail('original_pdf_no_disponible',409);
  const key = await externalKey({...old,origen:'externa',numero,fecha_emision}),now=new Date().toISOString();
  try {
    const result = await env.DB.batch([
      env.DB.prepare(`UPDATE g_facturas SET estado='registrada',origen='externa',numero=?,fecha_emision=?,fecha_operacion=?,proveedor_emision=?,external_key=?,serie_borrador=NULL,cuenta_cobro_json=NULL,pago_transferencia=0,version=version+1,updated_by=?,updated_at=?
        WHERE id=? AND version=? AND estado='borrador' AND origen='borrador' AND tipo='emitida' AND numero IS NULL
        AND EXISTS(SELECT 1 FROM g_entidades e WHERE e.id=g_facturas.entidad_id AND e.version=?)
        AND EXISTS(SELECT 1 FROM g_documentos d WHERE d.id=? AND d.tipo='factura' AND d.objeto_id=g_facturas.id AND d.clase='factura' AND d.mime='application/pdf' AND d.sha256=? AND d.key=?)
        AND NOT EXISTS(SELECT 1 FROM g_documentos d JOIN g_facturas f ON f.id=d.objeto_id WHERE d.tipo='factura' AND d.clase='factura' AND d.sha256=? AND f.entidad_id=g_facturas.entidad_id AND f.id<>g_facturas.id AND f.origen='externa' AND f.numero IS NOT NULL)`)
        .bind(numero,fecha_emision,fecha_operacion,proveedor_emision,key,actor,now,old.id,version,issuer.version,documento_id,document.sha256,document.key,document.sha256),
      audit(env.DB,'factura_original_registrado',old.id,actor,now,{huella:hash,version_anterior:version,documento_id,sha256:document.sha256,numero,fecha_emision,fecha_operacion,proveedor_emision,emision_externa_confirmada:true},true),
    ]);
    if (!result[0].meta.changes) {
      if(await registered()) return json({item:detalle(await invoice(env.DB,old.id))},200,NO_STORE);
      fail('original_conflicto',409);
    }
  } catch (e) {
    if(await registered()) return json({item:detalle(await invoice(env.DB,old.id))},200,NO_STORE);
    normalizeError(e);
  }
  return json({item:detalle(await invoice(env.DB,old.id))},200,NO_STORE);
});
fiscal.post(`${ROOT}/facturas/:id/validar`, async (c) => {
  const { env, scope, actor, request } = partesAdmin(c);
  if (!esSocio(env, scope)) throw new HttpError(403, 'not_authorized');
  const old = await invoice(env.DB, c.req.param('id')), b = await bodyOf(request, ['version', 'iva_deducible', 'revision']);
  if(old.paqueteria_borrador&&!old.paqueteria_finalizado)fail('paqueteria_borrador_protegido',409);
  if (old.estado === 'validada') fail('factura_inmutable', 409);
  if (old.version !== versionOf(b.version)) fail('version_desactualizada', 409);
  const issuer = await entity(env.DB, old.entidad_id), item = fromRow(old);
  if (issuer.tipo === 'promotores' || issuer.estado !== 'activa' || !issuer.nif?.trim() || !issuer.direccion?.trim()) fail('entidad_fiscal_incompleta', 409);
  if (old.estado !== 'registrada' || old.origen !== 'externa' || !old.numero || !old.fecha_emision || !old.contraparte_nif || !old.contraparte_nombre || !old.contraparte_direccion) fail('original_externo_incompleto', 409);
  if (!old.originales_count) fail('original_pendiente', 409);
  if (old.clase === 'rectificativa' && !old.rectifica_id) fail('referencia_rectificativa_pendiente', 409);
  if (old.tratamiento_fiscal === 'pendiente') fail('tratamiento_fiscal_pendiente', 409);
  if (['inversion', 'rebu'].includes(old.tratamiento_fiscal)) fail('regimen_requiere_asesoria', 409);
  if (old.tratamiento_fiscal === 'general' && item.lineas.some((l) => l.iva_bp === null)) fail('tipo_iva_pendiente', 409);
  if (['exento', 'no_sujeto'].includes(old.tratamiento_fiscal) && (!old.nota_fiscal || item.lineas.some((l) => l.iva !== 0 || (l.iva_bp !== null && l.iva_bp !== 0)))) fail('fundamento_fiscal_pendiente', 409);
  const iva_deducible = integer(b.iva_deducible ?? 0, Math.min(old.iva, 0), Math.max(old.iva, 0));
  if (old.tipo === 'emitida' && iva_deducible !== 0) fail('deduccion_solo_recibidas');
  const revision = textField(b.revision, 2000, true), now = new Date().toISOString();
  const documents = (await env.DB.prepare("SELECT id,sha256,nombre,clase FROM g_documentos WHERE tipo='factura' AND objeto_id=? ORDER BY id").bind(old.id).all()).results;
  const native = old.original_nativo ? await env.DB.prepare('SELECT snapshot_json,pdf_sha256 FROM g_facturas_original_nativo WHERE factura_id=?').bind(old.id).first() : null;
  const paqFinal=old.paqueteria_finalizado?await env.DB.prepare('SELECT original_sha256,anexo_pdf_sha256 FROM g_paqueteria_factura_finalizaciones WHERE factura_id=?').bind(old.id).first():null;
  const snapshot = { ...(paqFinal?{paqueteria_anexo_sha256:paqFinal.anexo_pdf_sha256,paqueteria_snapshot_sha256:old.paqueteria_sha256}:{}), entidad: native?JSON.parse(native.snapshot_json).emisor:{ id: issuer.id, nombre: issuer.nombre, nif: issuer.nif, direccion: issuer.direccion, tipo: issuer.tipo }, ...(native?{original_nativo_sha256:native.pdf_sha256}:{}), factura: { ...item, snapshot: null, estado: 'validada', iva_deducible, revision, version: old.version + 1 }, documentos: documents, revisada_por: actor, revisada_en: now };
  try {
    const result = await env.DB.batch([
      env.DB.prepare(`UPDATE g_facturas SET estado='validada',iva_deducible=?,revision=?,snapshot_json=?,version=version+1,updated_by=?,updated_at=?
        WHERE id=? AND version=? AND EXISTS(SELECT 1 FROM g_entidades e WHERE e.id=g_facturas.entidad_id AND e.version=? AND e.estado='activa')`)
        .bind(iva_deducible, revision, canonical(snapshot), actor, now, old.id, old.version, issuer.version),
      audit(env.DB, 'factura_validada', old.id, actor, now, { version_anterior: old.version, iva_deducible, revision }, true),
    ]);
    if (!result[0].meta.changes) fail('version_desactualizada', 409);
  } catch (e) { normalizeError(e); }
  return json({ item: fromRow(await invoice(env.DB, old.id)) }, 200, NO_STORE);
});
fiscal.post(`${ROOT}/facturas/:id/corregir`, async (c) => {
  const { env, scope, actor, request } = partesAdmin(c);
  if (!esSocio(env, scope)) throw new HttpError(403, 'not_authorized');
  const old = await invoice(env.DB, c.req.param('id')), b = await bodyOf(request, ['id', 'version', 'motivo', ...FIELDS]);
  if (old.estado !== 'validada') fail('corregir_solo_validada', 409);
  if (old.version !== versionOf(b.version)) fail('version_desactualizada', 409);
  textField(b.motivo, 2000, true);
  if(old.original_nativo) fail('factura_inmutable',409);
  const { snapshot, documentos_count, pago_transferencia, ...data } = fromRow(old);
  const result = await create(env.DB, { ...data, ...b, estado: 'registrada' }, actor, old);
  return json({ item: result.item, aviso: 'Corrección del registro interno; no emite una factura rectificativa. La revisión anterior sigue en cifras hasta validar esta corrección.' }, result.status, NO_STORE);
});
// Emisión interna transitoria: no es un sistema SIF adaptado ni comercializable.
// La configuración se deja apagada por defecto. El usuario confirma fiscalidad y
// ámbito interno; la fecha civil real nunca viene del navegador.
export const madridDay = now => new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Madrid'}).format(now);
const nativeEnabled = (env,now=new Date()) => env.FACTURACION_INTERNA_TRANSITORIA==='uso-propio-revisado' && typeof env.FACTURACION_INTERNA_ENTIDAD==='string' && env.FACTURACION_INTERNA_ENTIDAD.length>0 && madridDay(now)<'2028-10-06';
const nativeOriginal = (db,id)=>db.prepare('SELECT * FROM g_facturas_original_nativo WHERE factura_id=?').bind(id).first();
fiscal.post(`${ROOT}/facturas/:id/emitir`, async (c) => {
  const { env, scope, actor, request } = partesAdmin(c);
  if (!esSocio(env, scope)) throw new HttpError(403, 'not_authorized');
  if (!nativeEnabled(env)) fail('emision_fiscal_no_configurada',409);
  const id=uuid(c.req.param('id')),b=await bodyOf(request,['version','confirmado','paqueteria_sha256']);
  if(b.confirmado!==true)fail('emision_confirmacion_requerida');
  const version=versionOf(b.version);
  const respond=async row=>json({item:detalle(await invoice(env.DB,id)),original:{numero:row.numero,sha256:row.pdf_sha256}},200,NO_STORE);
  const linked=await lotOf(env.DB,id);const linkedPrep=linked?await env.DB.prepare('SELECT anexo_pdf_sha256 FROM g_paqueteria_factura_preparaciones WHERE factura_id=?').bind(id).first():null;
  if(linked&&(linked.cancelado||b.paqueteria_sha256!==linked.snapshot_sha256))fail('paqueteria_borrador_protegido',409);
  if(!linked&&b.paqueteria_sha256!==undefined)fail('campo_no_editable');
  const previous=await nativeOriginal(env.DB,id);
  if(previous){if(previous.entidad_id!==env.FACTURACION_INTERNA_ENTIDAD)fail('emision_fiscal_no_configurada',409);if(previous.version_origen!==version)fail('version_desactualizada',409);return respond(previous);}
  const old=await invoice(env.DB,id),issuer=await entity(env.DB,old.entidad_id),f=fromRow(old);
  if(old.paqueteria_borrador&&(!old.paqueteria_preparado||old.paqueteria_cancelado))fail('paqueteria_borrador_protegido',409);
  if(old.entidad_id!==env.FACTURACION_INTERNA_ENTIDAD)fail('emision_fiscal_no_configurada',409);
  if(old.version!==version)fail('version_desactualizada',409);
  if(old.origen!=='borrador'||old.estado!=='borrador'||old.tipo!=='emitida'||old.numero||old.clase!=='ordinaria'||!['ALQ','F'].includes(old.serie_borrador)||old.moneda!=='EUR'||old.correccion_de) fail('emision_no_admitida',409);
  if(issuer.tipo!=='sociedad'||issuer.estado!=='activa'||!issuer.nombre?.trim()||!issuer.nif?.trim()||!issuer.direccion?.trim()||/en constituci[oó]n/i.test(issuer.nombre))fail('entidad_fiscal_incompleta',409);
  if(!old.contraparte_nombre||!old.contraparte_nif||!old.contraparte_direccion)fail('original_externo_incompleto',409);
  if(old.tratamiento_fiscal!=='general'||f.lineas.length>3||f.lineas.some(l=>![400,1000,2100].includes(l.iva_bp)||l.retencion_bp!==0)||f.total<=0)fail('emision_no_admitida',409);
  const bank=cuentaSnapshot(old);
  if(old.pago_transferencia&&!bank?.iban)fail('cuenta_cobro_no_disponible',409);
  if(bank){
    const cfg=await env.DB.prepare('SELECT * FROM g_factura_cuentas_cobro WHERE entidad_id=? AND uso=? AND activa=1').bind(old.entidad_id,bank.uso).first();
    if(!cfg||cfg.version!==bank.version||cfg.iban!==bank.iban||!await cuentaCompatible(env.DB,old.entidad_id,bank.uso,cfg.cuenta_id))fail('cuenta_cobro_no_disponible',409);
    ibanNormal(bank.iban);
  }
  const operacion=day(old.fecha_operacion,true);
  for(let attempt=0;attempt<5;attempt++){
    const current=new Date(),hoy=madridDay(current),now=current.toISOString();
    if(!nativeEnabled(env,current))fail('emision_fiscal_no_configurada',409);
    if(operacion>hoy)fail('original_fecha_invalida');
    const ejercicio=ejercicioDe(hoy),prefijo=old.serie_borrador;
    const candidate=(await candidatesOf(env.DB,old.entidad_id,ejercicio,[{prefijo}]))[0]?.siguiente;
    if(!candidate)fail('secuencia_agotada',409);
    const secuencia=Number(candidate.split('-').at(-1));
    const emisor={id:issuer.id,nombre:issuer.nombre,nif:issuer.nif,direccion:issuer.direccion,tipo:issuer.tipo};
    const payload={emisor,factura:{...f,fecha_emision:hoy,fecha_operacion:operacion,numero:candidate,serie_borrador:null},numero:candidate,fecha_emision:hoy,fecha_operacion:operacion,iban:bank?.iban??null};
    const pdf=originalPdf(payload),sha=await sha256Hex(new TextEncoder().encode(pdf));
    const key=await externalKey({...old,origen:'externa',numero:candidate,fecha_emision:hoy});
    try{
      await env.DB.batch([
        env.DB.prepare(`INSERT INTO g_facturas_original_nativo (factura_id,entidad_id,version_origen,version_emisor,prefijo,ejercicio,secuencia,numero,fecha_emision,fecha_operacion,external_key,pdf_base64,pdf_sha256,snapshot_json,actor,created_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(id,old.entidad_id,version,issuer.version,prefijo,ejercicio,secuencia,candidate,hoy,operacion,key,btoa(pdf),sha,canonical(payload),actor,now),
        audit(env.DB,'factura_emitida_interna',id,actor,now,{numero:candidate,fecha_emision:hoy,fecha_operacion:operacion,pdf_sha256:sha,uso_propio_confirmado:true,version_borrador:version,...(linked?{paqueteria_snapshot_sha256:linked.snapshot_sha256,paqueteria_anexo_sha256:linkedPrep?.anexo_pdf_sha256??null}: {})})
      ]);
      return respond(await nativeOriginal(env.DB,id));
    }catch(error){
      const replay=await nativeOriginal(env.DB,id);
      if(replay&&replay.version_origen===version)return respond(replay);
      if(/secuencia_desactualizada|UNIQUE constraint failed.*external_key/.test(error.message))continue;
      if(error.message.includes('serie_fecha_incompatible'))fail('serie_fecha_incompatible',409);
      if(error.message.includes('version_desactualizada'))fail('version_desactualizada',409);
      normalizeError(error);
    }
  }
  fail('secuencia_desactualizada',409);
});
fiscal.get(`${ROOT}/facturas/:id/original-pdf`,async c=>{
 const {env,scope}=partesAdmin(c);
 if(!esSocio(env,scope))fail('not_authorized',403);
 const row=await nativeOriginal(env.DB,uuid(c.req.param('id')));
 if(!row)fail('original_pendiente',404);
 const bytes=Uint8Array.from(atob(row.pdf_base64),x=>x.charCodeAt(0));
 if(await sha256Hex(bytes)!==row.pdf_sha256)fail('original_pdf_no_disponible',503);
 return new Response(bytes,{headers:{...NO_STORE,'Content-Type':'application/pdf','Content-Disposition':`attachment; filename="${row.numero}.pdf"`,'X-Content-Type-Options':'nosniff'}});
});
// Muestra numerada PR de un borrador de venta: copia congelada de entidad + factura en
// la versión indicada. Sin validez fiscal (admite entidad incompleta y sin originales),
// no modifica g_facturas ni la caja y no comparte contador con F/R.
const MARCA_PRUEBA = 'PRUEBA · SIN VALIDEZ FISCAL';
const SELECT_PRUEBA = 'SELECT * FROM g_facturas_prueba WHERE id=?';
function pruebaItem(row) {
  const { snapshot_json, request_hash, ...item } = row;
  return { ...item, marca: MARCA_PRUEBA, snapshot: JSON.parse(snapshot_json) };
}
fiscal.post(`${ROOT}/facturas/:id/pruebas`, async (c) => {
  const { env, scope, actor, request } = partesAdmin(c);
  if (!esSocio(env, scope)) throw new HttpError(403, 'not_authorized');
  const facturaId = uuid(c.req.param('id')), b = await bodyOf(request, ['id', 'version', 'fecha_emision']);
  const id = uuid(b.id), version = versionOf(b.version), fecha_emision = day(b.fecha_emision, true), ejercicio = ejercicioDe(fecha_emision);
  const request_hash = await digest({ factura_id: facturaId, version, fecha_emision });
  // Reintento: manda la copia guardada aunque el borrador o la entidad cambiaran después.
  const previa = await env.DB.prepare(SELECT_PRUEBA).bind(id).first();
  if (previa) {
    if (previa.factura_id !== facturaId || previa.request_hash !== request_hash) fail('id_reutilizado', 409);
    return json({ item: pruebaItem(previa) }, 200, NO_STORE);
  }
  const old = await invoice(env.DB, facturaId);
  if(old.paqueteria_borrador)fail('paqueteria_borrador_protegido',409);
  if (old.origen !== 'borrador' || old.tipo !== 'emitida') fail('prueba_solo_borrador_emitida', 409);
  if (old.version !== version) fail('version_desactualizada', 409);
  const issuer = await entity(env.DB, old.entidad_id), now = new Date().toISOString();
  const numeracion = { entidad_id: old.entidad_id, familia: 'PR', ejercicio };
  const snapshot = { entidad: { nombre: issuer.nombre, nif: issuer.nif, direccion: issuer.direccion }, factura: fromRow(old),
    fecha_emision, validez_fiscal: 'ninguna', marca: MARCA_PRUEBA, generado_por: actor, generado_en: now };
  const raw = canonical(snapshot), sha = await digest(raw);
  try {
    const results = await env.DB.batch([
      reservarNumero(env.DB, { ...numeracion, now }),
      insertarNumerado(env.DB, 'g_facturas_prueba', ['id', 'factura_id', 'fecha_emision', 'version_origen', 'snapshot_json', 'sha256', 'request_hash', 'created_by', 'created_at'],
        [id, old.id, fecha_emision, version, raw, sha, request_hash, actor, now], numeracion),
      audit(env.DB, 'factura_prueba', id, actor, now, { factura_id: old.id, version, fecha_emision, ejercicio }, true),
    ]);
    // El SELECT del documento lee el contador reservado en la misma transacción: una
    // reserva sin documento no es posible por construcción; si ocurriera, se dice.
    if (!results[1].meta.changes) throw new HttpError(500, 'numeracion_inconsistente');
  } catch (e) {
    // Un POST concurrente idéntico devuelve el mismo recurso; su batch se revirtió entero.
    const concurrent = await env.DB.prepare(SELECT_PRUEBA).bind(id).first();
    if (concurrent) {
      if (concurrent.request_hash !== request_hash) fail('id_reutilizado', 409);
      return json({ item: pruebaItem(concurrent) }, 200, NO_STORE);
    }
    errorNumeracion(e);
  }
  return json({ item: pruebaItem(await env.DB.prepare(SELECT_PRUEBA).bind(id).first()) }, 201, NO_STORE);
});
fiscal.get(`${ROOT}/facturas/:id/pruebas`, async (c) => {
  const { env, scope } = partesAdmin(c);
  if (!esSocio(env, scope)) throw new HttpError(403, 'not_authorized');
  const old = await invoice(env.DB, c.req.param('id'));
  // Acotada: un borrador tiene pocas muestras; si hay más de 100, se dice.
  const rows = (await env.DB.prepare('SELECT * FROM g_facturas_prueba WHERE factura_id=? ORDER BY created_at DESC, id LIMIT 101').bind(old.id).all()).results;
  const mas = rows.length > 100; if (mas) rows.pop();
  return json({ items: rows.map(pruebaItem), mas, limite: 100 }, 200, NO_STORE);
});
// Reimpresión: siempre la copia guardada, nunca el borrador actual. Leer no reserva.
fiscal.get(`${ROOT}/facturas-prueba/:id`, async (c) => {
  const { env, scope } = partesAdmin(c);
  if (!esSocio(env, scope)) throw new HttpError(403, 'not_authorized');
  const row = await env.DB.prepare(SELECT_PRUEBA).bind(uuid(c.req.param('id'))).first();
  if (!row) fail('prueba_no_encontrada', 404);
  return json({ item: pruebaItem(row) }, 200, NO_STORE);
});

fiscal.get(`${ROOT}/fiscal/resumen`, async (c) => {
  const { env, scope, url } = partesAdmin(c);
  if (!esSocio(env, scope)) throw new HttpError(403, 'not_authorized');
  const s = queryScope(url); await entity(env.DB, s.entidad_id);
  const items = await rangeRows(env.DB, s), result = summarize(items, s);
  const noDate = await env.DB.prepare('SELECT COUNT(*) AS n FROM g_facturas WHERE entidad_id=? AND moneda=? AND fecha_operacion IS NULL AND fecha_emision IS NULL').bind(s.entidad_id, s.moneda).first();
  return json({ ...result, sin_fecha: noDate.n }, 200, NO_STORE);
});
fiscal.get(`${ROOT}/fiscal/export.csv`, async (c) => {
  const { env, scope, url } = partesAdmin(c);
  if (!esSocio(env, scope)) throw new HttpError(403, 'not_authorized');
  const s = queryScope(url); const e = await entity(env.DB, s.entidad_id), items = await rangeRows(env.DB, s);
  if (items.reduce((sum, f) => sum + f.lineas.length, 0) > 10000) fail('demasiadas_lineas_dividir_periodo', 409);
  const replaced = new Set(items.filter((i) => i.estado === 'validada' && i.correccion_de).map((i) => i.correccion_de));
  const keys = ['registro', 'entidad_id', 'entidad_nombre', 'entidad_nif', 'moneda', 'id', 'tipo', 'negocio', 'estado', 'incluida_en_totales', 'numero_externo', 'fecha_emision', 'fecha_operacion', 'fecha_recepcion', 'contraparte_nombre', 'contraparte_nif', 'contraparte_direccion', 'tratamiento_fiscal', 'nota_fiscal', 'linea', 'descripcion', 'cantidad', 'precio_unitario', 'descuento', 'base', 'iva_bp', 'iva', 'retencion_bp', 'retencion', 'total', 'iva_deducible_factura', 'compra_id', 'proveedor_emision', 'correccion_de', 'rectifica_id', 'version', 'documentos', 'revision', 'incidencias'];
  // Sólo columnas numéricas generadas/validadas aquí pueden conservar el signo -
  // como número; usar el escape antifórmula de texto convertiría abonos en texto.
  const numeric = new Set(['linea', 'cantidad', 'precio_unitario', 'descuento', 'base', 'iva_bp', 'iva', 'retencion_bp', 'retencion', 'total', 'iva_deducible_factura', 'version', 'documentos']);
  const rows = [];
  for (const f of items) {
    const included = f.estado === 'validada' && !replaced.has(f.id), frozenEntity = f.snapshot?.entidad ?? e;
    f.lineas.forEach((l, index) => {
      const row = { registro: f.paqueteria_cancelado?'HISTORICO_CANCELADO':included ? 'LIBRO_INTERNO' : 'INCIDENCIA', entidad_id: f.entidad_id, entidad_nombre: frozenEntity.nombre, entidad_nif: frozenEntity.nif,
        moneda: f.moneda, id: f.id, tipo: f.tipo, negocio: f.negocio, estado: f.paqueteria_cancelado?'cancelado':f.estado, incluida_en_totales: included ? 'SI' : 'NO', numero_externo: f.numero,
        fecha_emision: f.fecha_emision, fecha_operacion: f.fecha_operacion, fecha_recepcion: f.fecha_recepcion, contraparte_nombre: f.contraparte_nombre, contraparte_nif: f.contraparte_nif,
        contraparte_direccion: f.contraparte_direccion, tratamiento_fiscal: f.tratamiento_fiscal, nota_fiscal: f.nota_fiscal,
        linea: index + 1, descripcion: l.descripcion, cantidad: l.cantidad, precio_unitario: moneyText(l.precio_unitario, f.moneda), descuento: moneyText(l.descuento, f.moneda),
        base: included ? moneyText(l.base, f.moneda) : '', iva_bp: l.iva_bp, iva: included ? moneyText(l.iva, f.moneda) : '', retencion_bp: l.retencion_bp,
        retencion: included ? moneyText(l.retencion, f.moneda) : '', total: included ? moneyText(l.total, f.moneda) : '',
        iva_deducible_factura: included && index === 0 ? moneyText(f.iva_deducible, f.moneda) : '', compra_id: f.compra_id, proveedor_emision: f.proveedor_emision,
        correccion_de: f.correccion_de, rectifica_id: f.rectifica_id, version: f.version, documentos: f.documentos_count, revision: f.revision,
        incidencias: [...invoiceIssues(f), ...(replaced.has(f.id) ? ['revision_sustituida'] : [])].join('|') };
      rows.push(keys.map((key) => numeric.has(key) && /^-?\d+(?:\.\d+)?$/.test(String(row[key])) ? `"${row[key]}"` : csvSafe(row[key])).join(','));
    });
  }
  const undated = await env.DB.prepare('SELECT COUNT(*) AS n FROM g_facturas WHERE entidad_id=? AND moneda=? AND fecha_emision IS NULL AND fecha_operacion IS NULL AND NOT EXISTS (SELECT 1 FROM g_paqueteria_factura_cancelaciones c WHERE c.factura_id=g_facturas.id)').bind(s.entidad_id, s.moneda).first();
  if (undated.n) {
    const notice = { registro: 'AVISO_SIN_FECHA', entidad_id: e.id, entidad_nombre: e.nombre, entidad_nif: e.nif, moneda: s.moneda, incluida_en_totales: 'NO',
      incidencias: `${undated.n} registros sin fecha no asignados al periodo; completar la fecha y repetir la exportacion.` };
    rows.push(keys.map((key) => csvSafe(notice[key])).join(','));
  }
  const csv = '\uFEFF' + [keys.join(','), ...rows].join('\r\n');
  return new Response(csv, { headers: { ...NO_STORE, 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="velai-libro-interno-${s.desde}-${s.hasta}.csv"`, 'X-Content-Type-Options': 'nosniff' } });
});
fiscal.get(`${ROOT}/cierres`, async (c) => {
  const { env, scope, url } = partesAdmin(c);
  if (!esSocio(env, scope)) throw new HttpError(403, 'not_authorized');
  const id = textField(url.searchParams.get('entidad_id'), 100, true), currency = choice(url.searchParams.get('moneda'), MONEDAS, 'moneda');
  await entity(env.DB, id);
  const cursor = url.searchParams.get('cursor');
  const rows = (await env.DB.prepare(`SELECT * FROM g_fiscal_cierres WHERE entidad_id=? AND moneda=? ${cursor ? 'AND id>?' : ''} ORDER BY id LIMIT 101`).bind(id, currency, ...(cursor ? [uuid(cursor)] : [])).all()).results;
  const more = rows.length > 100; if (more) rows.pop();
  return json({ items: rows.map(({ request_hash, snapshot_json, ...r }) => ({ ...r, snapshot: JSON.parse(snapshot_json) })), nextCursor: more ? rows.at(-1).id : null }, 200, NO_STORE);
});
fiscal.post(`${ROOT}/cierres`, async (c) => {
  const { env, scope, actor, request } = partesAdmin(c);
  if (!esSocio(env, scope)) throw new HttpError(403, 'not_authorized');
  const b = await bodyOf(request, ['id', 'entidad_id', 'moneda', 'desde', 'hasta', 'nota', 'aceptar_pendientes']);
  const id = uuid(b.id), s = scopeOf(b), nota = textField(b.nota, 2000), hash = await digest({ ...s, nota, aceptar_pendientes: b.aceptar_pendientes === true });
  const prior = await env.DB.prepare('SELECT * FROM g_fiscal_cierres WHERE id=?').bind(id).first();
  if (prior) {
    if (prior.request_hash !== hash) fail('id_reutilizado', 409);
    const { request_hash, snapshot_json, ...item } = prior;
    return json({ item: { ...item, snapshot: JSON.parse(snapshot_json) } }, 200, NO_STORE);
  }
  const e = await entity(env.DB, s.entidad_id);
  if (e.tipo === 'promotores' || e.estado !== 'activa' || !e.nif || !e.direccion) fail('entidad_fiscal_incompleta', 409);
  const items = await rangeRows(env.DB, s), summary = summarize(items, s);
  const undated = await env.DB.prepare('SELECT COUNT(*) AS n FROM g_facturas WHERE entidad_id=? AND moneda=? AND fecha_emision IS NULL AND fecha_operacion IS NULL AND NOT EXISTS (SELECT 1 FROM g_paqueteria_factura_cancelaciones c WHERE c.factura_id=g_facturas.id)').bind(s.entidad_id, s.moneda).first();
  if ((summary.incidencias.length || undated.n) && b.aceptar_pendientes !== true) fail('cierre_con_pendientes', 409);
  const now = new Date().toISOString(), snapshot = { entidad: { id: e.id, nombre: e.nombre, nif: e.nif, direccion: e.direccion }, ...summary, sin_fecha: undated.n, facturas: items, generado_por: actor, generado_en: now }, raw = canonical(snapshot), sha = await digest(raw);
  if (new TextEncoder().encode(raw).length > 1024 * 1024) fail('snapshot_grande_dividir_periodo', 409);
  try {
    await env.DB.batch([
      env.DB.prepare('INSERT INTO g_fiscal_cierres (id,entidad_id,moneda,desde,hasta,snapshot_json,sha256,request_hash,nota,created_by,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)').bind(id, s.entidad_id, s.moneda, s.desde, s.hasta, raw, sha, hash, nota, actor, now),
      audit(env.DB, 'periodo_cerrado', id, actor, now, { ...s, sha256: sha, pendientes: summary.incidencias.length, sin_fecha: undated.n }),
    ]);
  } catch (err) {
    const concurrent = await env.DB.prepare('SELECT * FROM g_fiscal_cierres WHERE id=?').bind(id).first();
    if (concurrent && concurrent.request_hash === hash) {
      const { request_hash, snapshot_json, ...item } = concurrent;
      return json({ item: { ...item, snapshot: JSON.parse(snapshot_json) } }, 200, NO_STORE);
    }
    normalizeError(err);
  }
  return json({ item: { id, ...s, estado: 'cerrado', version: 1, sha256: sha, snapshot, created_by: actor, created_at: now, nota } }, 201, NO_STORE);
});
fiscal.post(`${ROOT}/cierres/:id/reabrir`, async (c) => {
  const { env, scope, actor, request } = partesAdmin(c);
  if (!esSocio(env, scope)) throw new HttpError(403, 'not_authorized');
  const id = uuid(c.req.param('id')), b = await bodyOf(request, ['version', 'motivo']), version = versionOf(b.version), motivo = textField(b.motivo, 2000, true);
  if (motivo.length < 5) fail('motivo_insuficiente');
  const now = new Date().toISOString();
  try {
    const results = await env.DB.batch([
      env.DB.prepare("UPDATE g_fiscal_cierres SET estado='reabierto',version=version+1,reabierto_por=?,reabierto_en=?,motivo_reapertura=? WHERE id=? AND version=? AND estado='cerrado'").bind(actor, now, motivo, id, version),
      audit(env.DB, 'periodo_reabierto', id, actor, now, { motivo, version_anterior: version }, true),
    ]);
    if (!results[0].meta.changes) fail('version_desactualizada', 409);
  } catch (err) { normalizeError(err); }
  const { request_hash, snapshot_json, ...item } = await env.DB.prepare('SELECT * FROM g_fiscal_cierres WHERE id=?').bind(id).first();
  return json({ item: { ...item, snapshot: JSON.parse(snapshot_json) } }, 200, NO_STORE);
});
