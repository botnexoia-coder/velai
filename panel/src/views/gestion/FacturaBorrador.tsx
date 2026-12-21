import { useState } from 'react';
import { MOBILE_PREVIEW } from '../../mobilePreview';
import { ErrorBox, FormModal, Modal, Money, Notice, str, useGestion, useGuardar } from './shared';
import { fechaMadrid } from './FacturaPrueba';
import type { Factura } from './Facturacion';
import './factura-prueba.css';

type Series = { prefijo:string; nombre:string; clase:'ordinaria'|'rectificativa'|'prueba'; estado:'prevista'|'propuesta'|'prueba'|'configurada'; siguiente:string|null };
export type EmisorBorrador = { nombre:string; nif:string|null; direccion:string|null };
export function useSeriesFactura(entidadId:string, ejercicio:string, enabled=true) {
 return useGestion<{items:Series[]}>(`series-factura?${new URLSearchParams({entidad_id:entidadId,ejercicio})}`,enabled&&!!entidadId&&/^(20\d\d|2100)$/.test(ejercicio));
}
const estadoLabels={prevista:'Prevista',propuesta:'Propuesta para asesoría',prueba:'Solo pruebas',configurada:'Configurada para borradores'} as const;
function AñadirSerie({entidadId,close,added}:{entidadId:string;close:()=>void;added:(serie:string)=>void}){
 const save=useGuardar();
 return <FormModal title="Añadir nueva serie" close={close} label="Guardar serie" fields={[
  {name:'prefijo',label:'Prefijo de la serie',required:true,help:'De 1 a 10 letras y números; empieza por una letra. Ejemplo: B.'},
  {name:'nombre',label:'Nombre de la serie',required:true,help:'Identifica el uso, por ejemplo «Otros servicios».'},
 ]} submit={async d=>{
  const result=await save.mutateAsync({path:'series-factura',body:{entidad_id:entidadId,prefijo:str(d,'prefijo'),nombre:str(d,'nombre')}}) as {item:Series};
  added(result.item.prefijo);
 }}><Notice>Se añade una opción al catálogo de este emisor. No habilita la emisión fiscal ni cambia los números existentes.</Notice></FormModal>;
}
export function SeriesPanel({entidadId}:{entidadId:string}){
 const [year,setYear]=useState(fechaMadrid().slice(0,4)),[add,setAdd]=useState(false);
 const query=useSeriesFactura(entidadId,year);
 return <section aria-label="Series y consecutivos" className="fiscal-series-panel">
  <div className="fiscal-series-head"><label>Ejercicio de las series<input type="number" min={2000} max={2100} value={year} onChange={e=>setYear(e.target.value)}/></label>
  <button type="button" className="btn alt" disabled={MOBILE_PREVIEW} onClick={()=>setAdd(true)}>Añadir nueva serie</button></div>
  <ErrorBox error={query.error}/>
  {query.isFetching?<p role="status">Consultando series…</p>:null}
  <div className="fiscal-series-list"><table><caption className="fiscal-sr-only">Series del emisor para el ejercicio elegido</caption><thead><tr><th>Serie</th><th>Uso</th><th>Próximo orientativo</th></tr></thead><tbody>
  {query.data?.items?.map(s=><tr key={s.prefijo}><td><strong>{s.prefijo}</strong></td><td>{s.nombre}<small>{estadoLabels[s.estado]}</small></td><td>{s.siguiente??'Límite alcanzado'}</td></tr>)}
  </tbody></table></div>
  <p className="fiscal-help">El próximo número se basa en los registros de este emisor y año. Si se factura fuera de VELAI, confirma el consecutivo en ese sistema. Guardar o imprimir un borrador no lo reserva.</p>
  {add?<AñadirSerie entidadId={entidadId} close={()=>setAdd(false)} added={()=>{setAdd(false);void query.refetch();}}/>:null}
 </section>;
}
export function SelectorSerie({entidadId,ejercicio,clase,value,onChange}:{entidadId:string;ejercicio:string;clase:Factura['clase'];value:string;onChange:(value:string)=>void}){
 const query=useSeriesFactura(entidadId,ejercicio);const [add,setAdd]=useState(false);
 const series=query.data?.items?.filter(s=>s.clase===clase)??[];
 const next=series.find(s=>s.prefijo===value)?.siguiente;
 return <section aria-label="Serie prevista del borrador" className="fiscal-series-controls">
  <div className="g-fields"><label>Serie prevista<select value={value} onChange={e=>onChange(e.target.value)}>
   <option value="">Sin serie seleccionada</option>
   {value&&!series.some(s=>s.prefijo===value)?<option value={value}>{value} · serie seleccionada</option>:null}
   {series.map(s=><option key={s.prefijo} value={s.prefijo}>{s.prefijo} · {s.nombre}{s.estado==='propuesta'?' (propuesta)':''}</option>)}
  </select></label><div><span className="fiscal-help">Próximo orientativo · {ejercicio}</span><strong className="fiscal-series-next">{next??'No asignado'}</strong></div></div>
  <button className="btn alt" type="button" disabled={MOBILE_PREVIEW} onClick={()=>setAdd(true)}>Añadir nueva serie</button>
  <p className="fiscal-help">Se guarda la serie elegida, no el número. El consecutivo depende de la fecha de emisión efectiva.</p><ErrorBox error={query.error}/>
  {add?<AñadirSerie entidadId={entidadId} close={()=>setAdd(false)} added={prefijo=>{setAdd(false);if(clase==='ordinaria')onChange(prefijo);void query.refetch();}}/>:null}
 </section>;
}
function uiDate(value:string|null){return value?.split('-').reverse().join('/')||'Pendiente';}
export function VistaBorrador({factura:f,emisor:e,close}:{factura:Factura;emisor:EmisorBorrador|undefined;close:()=>void}){
 const year=(f.fecha_emision||fechaMadrid()).slice(0,4);
 const query=useSeriesFactura(f.entidad_id,year,!!f.serie_borrador);
 const s=query.data?.items?.find(s=>s.prefijo===f.serie_borrador&&s.clase===f.clase);
 const issuer=e??{nombre:'Pendiente',nif:null,direccion:null};
 const taxes=[...new Set(f.lineas.map(l=>l.iva_bp))];
 return <Modal title="Vista previa del borrador" close={close}>
  <div className="invoice-trial-actions"><button type="button" className="btn" onClick={()=>window.print()}>Imprimir / Guardar PDF</button><span>No guarda, no emite ni reserva numeración.</span></div>
  <ErrorBox error={query.error}/>
  <article className="invoice-trial-sheet invoice-draft-sheet" aria-label="Borrador de factura para imprimir">
   <span className="invoice-trial-print-mark">BORRADOR / SIN VALIDEZ FISCAL · NO EMITIDO</span>
   <header className="invoice-trial-header"><img src="/formatos/velai-logo.png" alt="Velai" width="192" height="80"/><div><strong>BORRADOR / SIN VALIDEZ FISCAL</strong><span>NO EMITIDO</span></div></header>
   <h2>Vista previa de factura</h2>
   <div className="invoice-trial-number"><div><span>NÚMERO DE MUESTRA · NO RESERVADO</span><strong>{s?.siguiente??'Por asignar'}</strong></div><div><span>FECHA PREVISTA · NO EMITIDA</span><strong>{uiDate(f.fecha_emision)}</strong></div></div>
   <div className="invoice-trial-parties"><section><h3>EMISOR</h3><strong>{issuer.nombre}</strong><p>NIF: {issuer.nif||'Pendiente'}</p><p>{issuer.direccion||'Domicilio pendiente'}</p></section><section><h3>CLIENTE</h3><strong>{f.contraparte_nombre||'Pendiente'}</strong><p>NIF: {f.contraparte_nif||'Pendiente'}</p><p>{f.contraparte_direccion||'Domicilio pendiente'}</p></section></div>
   {f.fecha_operacion?<p className="invoice-trial-operation">Fecha de operación: {uiDate(f.fecha_operacion)}</p>:null}
   <div className="invoice-trial-table-wrap"><table><thead><tr><th>CONCEPTO</th><th>UD.</th><th>{f.tratamiento_fiscal==='rebu'?'PRECIO FINAL':'PRECIO UNITARIO'}</th><th>DTO.</th><th>IMPORTE</th></tr></thead><tbody>{f.lineas.map((l,i)=><tr key={i}><td>{l.descripcion}</td><td>{l.cantidad}</td><td><Money value={l.precio_unitario} moneda={f.moneda}/></td><td><Money value={l.descuento} moneda={f.moneda}/></td><td><Money value={l.base} moneda={f.moneda}/></td></tr>)}</tbody></table></div>
   <div className="invoice-trial-totals">{f.tratamiento_fiscal==='rebu'?<p>REBU: IVA incluido; cuota no desglosada.</p>:<><div><span>Base imponible</span><strong><Money value={f.base} moneda={f.moneda}/></strong></div>{taxes.map(rate=><div key={String(rate)}><span>{rate===null?'IVA pendiente':`IVA (${rate/100} %)`}</span><strong>{rate===null?'Por revisar':<Money value={f.lineas.filter(l=>l.iva_bp===rate).reduce((n,l)=>n+l.iva,0)} moneda={f.moneda}/>}</strong></div>)}</>}{f.retencion!==0?<div><span>Retención</span><strong><Money value={-f.retencion} moneda={f.moneda}/></strong></div>:null}<div className="invoice-trial-total"><span>{f.tratamiento_fiscal!=='rebu'&&taxes.includes(null)?'TOTAL PROVISIONAL':'TOTAL'}</span><strong><Money value={f.total} moneda={f.moneda}/></strong></div></div>
   {f.cuenta_cobro?<div className="invoice-trial-operation"><strong>Transferencia prevista:</strong> {f.cuenta_cobro.nombre} · {f.cuenta_cobro.iban.match(/.{1,4}/g)?.join(' ')}</div>:null}
   <footer>Documento para revisión. No acredita emisión ni solicita el pago. No consume ningún consecutivo fiscal.</footer>
  </article>
 </Modal>;
}
