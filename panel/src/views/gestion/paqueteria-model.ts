export interface Jornada {
 id:string;fecha:string;tercero_id:string|null;empresa:string;empresa_clave:string;
 conductor_id:string|null;conductor:string;conductor_clave:string;ruta:string|null;
 modalidad:'jornada'|'paquete';tarifa:number|null;paquetes:number|null;
 generado:number|null;facturado:number;cobrado:number|null;coste:number|null;pagado:number|null;
 nota:string|null;archivada:number;version:number;borrador_factura_id?:string|null;factura_vinculada_id?:string|null;
}
export interface Cifra {known:number;unknown:number}
const sum=(rows:Jornada[],f:(r:Jornada)=>number|null):Cifra=>rows.reduce((s,r)=>{const n=f(r);return n===null?{...s,unknown:s.unknown+1}:{...s,known:s.known+n}}, {known:0,unknown:0});
export function resumenJornadas(all:Jornada[]) {
 const rows=all.filter(r=>!r.archivada);
 return {jornadas:rows.length,generado:sum(rows,r=>r.generado),facturado:sum(rows,r=>r.facturado),
  porFacturar:sum(rows,r=>r.generado===null?null:r.generado-r.facturado),reservado:sum(rows.filter(r=>r.borrador_factura_id),r=>r.generado),sinBorrador:sum(rows.filter(r=>!r.borrador_factura_id),r=>r.generado===null?null:r.generado-r.facturado),cobrado:sum(rows,r=>r.cobrado),
  porCobrar:sum(rows.filter(r=>r.facturado>0),r=>r.cobrado===null?null:Math.max(0,r.facturado-r.cobrado)),
  coste:sum(rows,r=>r.coste),pagado:sum(rows,r=>r.pagado),
  pendiente:sum(rows,r=>r.coste===null||r.pagado===null?null:r.coste-r.pagado),
  margen:sum(rows,r=>r.generado===null||r.coste===null?null:r.generado-r.coste)};
}
export function agrupar(rows:Jornada[],por:'empresa'|'conductor') {
 const grupos=new Map<string,{clave:string;nombre:string;rows:Jornada[]}>();
 for(const r of rows.filter(r=>!r.archivada)){
  const clave=por==='empresa'?r.empresa_clave:r.conductor_clave,nombre=r[por];
  const g=grupos.get(clave)||{clave,nombre,rows:[]};g.rows.push(r);grupos.set(clave,g);
 }
 return [...grupos.values()].sort((a,b)=>a.nombre.localeCompare(b.nombre,'es')||a.clave.localeCompare(b.clave)).map(g=>({...g,resumen:resumenJornadas(g.rows)}));
}
export function clienteInforme(rows:Jornada[],clave:string) {
 // Return an explicit allowlist; never transport driver identity, costs, internal notes,
 // record IDs or other customers to the customer-print component.
 const grupo=agrupar(rows,'empresa').find(g=>g.clave===clave);
 if(!grupo) return null;
 return {empresa:grupo.nombre,filas:grupo.rows.map(r=>({fecha:r.fecha,ruta:r.ruta,modalidad:r.modalidad,tarifa:r.tarifa,paquetes:r.paquetes,generado:r.generado,facturado:r.facturado,cobrado:r.cobrado})),
  totales:{generado:grupo.resumen.generado,facturado:grupo.resumen.facturado,cobrado:grupo.resumen.cobrado,porFacturar:grupo.resumen.porFacturar,porCobrar:grupo.resumen.porCobrar}};
}
export function centimos(raw:string):number|null {
 const v=raw.trim(); if(!v)return null;
 if(!/^\d{1,8}(?:[.,]\d{1,2})?$/.test(v))throw new Error('Introduce un importe en EUR sin separadores de miles, con dos decimales como máximo.');
 const [n,d='']=v.split(/[.,]/);const value=Number(n)*100+Number(d.padEnd(2,'0'));
 if(value>1000000000)throw new Error('El importe supera el límite permitido.');
 return value;
}

/** Draft proposal only. No invoice, tax, journal or payment record is created here. */
export function lineasFactura(rows:Jornada[],clave:string) {
 const grupo=agrupar(rows,'empresa').find(g=>g.clave===clave);
 if(!grupo)return null;
 const candidatos=grupo.rows.filter(r=>r.tarifa!==null&&r.generado!==null&&r.generado>0&&r.facturado===0&&r.archivada===0&&!r.borrador_factura_id);
 const map=new Map<string,{modalidad:Jornada['modalidad'];tarifa:number;cantidad:number;fechas:Set<string>;total:number}>();
 for(const r of candidatos){
  const tarifa=r.tarifa!,k=r.modalidad+':'+tarifa;
  const item=map.get(k)||{modalidad:r.modalidad,tarifa,cantidad:0,fechas:new Set(),total:0};
  item.cantidad+=r.modalidad==='paquete'?r.paquetes!:1;
  item.total+=r.generado!;item.fechas.add(r.fecha);map.set(k,item);
 }
 const euro=(n:number)=>new Intl.NumberFormat('es-ES',{style:'currency',currency:'EUR'}).format(n/100);
 const lineas=[...map.values()].map(g=>{const fechas=[...g.fechas].sort();
  const dias=fechas.map(d=>new Intl.DateTimeFormat('es-ES',{day:'numeric',month:'short',timeZone:'UTC'}).format(new Date(d+'T00:00:00Z'))).join(', ');
  return {modalidad:g.modalidad,tarifa:g.tarifa,cantidad:g.cantidad,fechas,total:g.total,
   descripcion:(g.modalidad==='jornada'?'Servicio de reparto por jornada':'Paquetes entregados · tarifa '+euro(g.tarifa)+'/ud')+' ('+dias+')'};
 });
 return {empresa:grupo.nombre,lineas,excluidas:grupo.rows.length-candidatos.length,total:lineas.reduce((n,g)=>n+g.total,0)};
}
