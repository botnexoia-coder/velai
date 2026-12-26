// Integración en modo borrador únicamente. Selección/importe siempre del servidor.
import { fail, uuid, day, versionOf, digest, canonical, calculateLines } from './fiscal.js';
const baseQuery=`SELECT j.id,j.version,j.fecha,j.ruta,j.modalidad,j.tarifa,j.paquetes,j.generado,j.facturado,j.cobrado,j.archivada,
 p.factura_id AS borrador_factura_id FROM g_paqueteria_jornadas j LEFT JOIN g_paqueteria_factura_fuentes p ON p.jornada_id=j.id AND p.released_at IS NULL`;
const madridDay=()=>new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Madrid'}).format(new Date());
export const selectionFields=['entidad_id','tercero_id','desde','hasta','fuentes','incluye_detalle'];
function period(b){const desde=day(b.desde,true),hasta=day(b.hasta,true);if(desde>hasta||Date.parse(hasta)-Date.parse(desde)>366*86400000||hasta>madridDay())fail('paqueteria_periodo_invalido');return {desde,hasta};}
async function refs(db,b){
 const entidad_id=uuid(b.entidad_id),tercero_id=uuid(b.tercero_id),{desde,hasta}=period(b);
 const emisor=await db.prepare('SELECT id,nombre,tipo,version FROM g_entidades WHERE id=?').bind(entidad_id).first();
 if(!emisor||emisor.tipo!=='sociedad')fail('paqueteria_emisor_invalido');
 const cliente=await db.prepare('SELECT id,nombre,nif,direccion,rol,version FROM g_terceros WHERE id=?').bind(tercero_id).first();
 if(!cliente||!['cliente','ambos'].includes(cliente.rol))fail('paqueteria_cliente_invalido');
 return {entidad_id,tercero_id,desde,hasta,emisor,cliente};
}
function eligibility(r){if(r.borrador_factura_id)return 'reservada';if(r.archivada)return 'archivada';if(r.facturado>0)return 'facturada';if(!r.tarifa||!r.generado||r.modalidad==='paquete'&&!r.paquetes)return 'datos_pendientes';return 'pendiente';}
export async function listSources(db,b){
 const scope=await refs(db,b);const {desde,hasta,tercero_id}=scope;
 const rows=(await db.prepare(`${baseQuery} WHERE j.tercero_id=? AND j.fecha BETWEEN ? AND ? ORDER BY j.fecha,j.id LIMIT 2001`).bind(tercero_id,desde,hasta).all()).results;
 if(rows.length>2000)fail('demasiadas_jornadas',409);
 return {cliente:{id:scope.cliente.id,nombre:scope.cliente.nombre,nif:scope.cliente.nif,direccion:scope.cliente.direccion},items:rows.map(r=>({...r,estado:eligibility(r)}))};
}
export function selectionRequest(b){
 const entidad_id=uuid(b.entidad_id),tercero_id=uuid(b.tercero_id),{desde,hasta}=period(b);
 if(typeof b.incluye_detalle!=='boolean'||!Array.isArray(b.fuentes)||b.fuentes.length<1||b.fuentes.length>100)fail('paqueteria_seleccion_invalida');
 const fuentes=b.fuentes.map(x=>{if(!x||typeof x!=='object'||Array.isArray(x)||Object.keys(x).sort().join(',')!=='id,version')fail('paqueteria_seleccion_invalida');return {id:uuid(x.id),version:versionOf(x.version)}}).sort((a,b)=>a.id.localeCompare(b.id));
 if(new Set(fuentes.map(f=>f.id)).size!==fuentes.length)fail('paqueteria_seleccion_invalida');
 return {entidad_id,tercero_id,desde,hasta,fuentes,incluye_detalle:b.incluye_detalle};
}
export async function selection(db,b){
 const request=selectionRequest(b),scope=await refs(db,request),{desde,hasta,tercero_id,fuentes}=request;
 // A single read of the selected IDs avoids D1 query/bind limits.
 const found=(await db.prepare(`${baseQuery} WHERE j.id IN (SELECT value FROM json_each(?)) AND j.tercero_id=? AND j.fecha BETWEEN ? AND ?`).bind(JSON.stringify(fuentes.map(f=>f.id)),tercero_id,desde,hasta).all()).results;
 const byId=new Map(found.map(r=>[r.id,r])),rows=fuentes.map(f=>byId.get(f.id));
 if(rows.some((r,i)=>!r||r.version!==fuentes[i].version||eligibility(r)!=='pendiente'))fail('paqueteria_seleccion_desactualizada',409);
 const fuentesSnapshot=rows.map(r=>({id:r.id,version:r.version,fecha:r.fecha,ruta:r.ruta,modalidad:r.modalidad,tarifa:r.tarifa,paquetes:r.paquetes,cantidad:r.modalidad==='jornada'?1:r.paquetes,subtotal:r.generado})).sort((a,b)=>a.fecha.localeCompare(b.fecha)||a.id.localeCompare(b.id));
 const map=new Map();for(const r of fuentesSnapshot){const key=r.modalidad+':'+r.tarifa;const group=map.get(key)||{modalidad:r.modalidad,tarifa:r.tarifa,cantidad:0,subtotal:0,fechas:new Set()};group.cantidad+=r.cantidad;group.subtotal+=r.subtotal;group.fechas.add(r.fecha);map.set(key,group);}
 const grupos=[...map.values()].sort((a,b)=>a.modalidad.localeCompare(b.modalidad)||a.tarifa-b.tarifa).map(g=>({...g,fechas:[...g.fechas]}));
 const lineas=grupos.map(g=>({descripcion:g.modalidad==='jornada'?'Servicios de reparto por jornada':'Servicios de reparto por paquete entregado',cantidad:String(g.cantidad),precio_unitario:g.tarifa,descuento:0,iva_bp:null,retencion_bp:0}));
 const computed=calculateLines(lineas);
 if(computed.base!==fuentesSnapshot.reduce((n,r)=>n+r.subtotal,0))fail('paqueteria_importe_incoherente',409);
 const snapshot={entidad_id:scope.entidad_id,entidad_version:scope.emisor.version,tercero_id:scope.tercero_id,tercero_version:scope.cliente.version,cliente:{nombre:scope.cliente.nombre,nif:scope.cliente.nif,direccion:scope.cliente.direccion},desde,hasta,moneda:'EUR',incluye_detalle:request.incluye_detalle,fuentes:fuentesSnapshot,grupos,base_provisional:computed.base};
 return {request,scope,snapshot,seleccion_hash:await digest(snapshot),lineas:computed.lineas};
}
export async function lotOf(db,id){return db.prepare('SELECT l.*, EXISTS(SELECT 1 FROM g_paqueteria_factura_cancelaciones c WHERE c.factura_id=l.factura_id) AS cancelado FROM g_paqueteria_factura_lotes l WHERE l.factura_id=?').bind(id).first()}
export async function lotStatement(db,id,s,request_hash,actor,now){
 return db.prepare('INSERT INTO g_paqueteria_factura_lotes(factura_id,entidad_id,entidad_version,tercero_id,tercero_version,desde,hasta,incluye_detalle,snapshot_json,snapshot_sha256,request_hash,created_by,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').bind(id,s.scope.entidad_id,s.scope.emisor.version,s.scope.tercero_id,s.scope.cliente.version,s.scope.desde,s.scope.hasta,+s.request.incluye_detalle,canonical(s.snapshot),s.seleccion_hash,request_hash,actor,now);
}
export function publicAnnex(lot){const s=JSON.parse(lot.snapshot_json);return {factura_id:lot.factura_id,cancelado:!!lot.cancelado,sha256:lot.snapshot_sha256,cliente:s.cliente.nombre,desde:s.desde,hasta:s.hasta,moneda:s.moneda,incluye_detalle:s.incluye_detalle,base_provisional:s.base_provisional,grupos:s.grupos,fuentes:s.incluye_detalle?s.fuentes.map(({fecha,ruta,modalidad,tarifa,paquetes,cantidad,subtotal})=>({fecha,ruta,modalidad,tarifa,paquetes,cantidad,subtotal})):[]};}
