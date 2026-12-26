import {useState} from 'react';
import {Link} from 'react-router';
import {MOBILE_PREVIEW} from '../../mobilePreview';
import {Card, ErrorBox, FormModal, GestionGate, Modal, Money, Notice, fecha, opt, str, useGestion, useGuardar, type Field} from './shared';
import {agrupar,centimos,clienteInforme,lineasFactura,resumenJornadas,type Jornada,type Cifra} from './paqueteria-model';
import './paqueteria.css';

const mesActual=()=>new Date().toLocaleDateString('sv-SE',{timeZone:'Europe/Madrid'}).slice(0,7);
const hoyMadrid=()=>new Date().toLocaleDateString('sv-SE',{timeZone:'Europe/Madrid'});
const decimal=(v?:number|null)=>v==null?'':(v/100).toFixed(2);
const EMPTY:Jornada[]=[];
type CatalogItem={id:string;nombre:string;rol?:string;estado?:string};
type Report= {tipo:'interno';mes:string;items:Jornada[]}|{tipo:'cliente';mes:string;documento:NonNullable<ReturnType<typeof clienteInforme>>};

function CifraVista({value}:{value:Cifra}) {
 return <><Money value={value.unknown&&!value.known?null:value.known}/>{value.unknown>0?<small className="paq-unknown">{value.unknown} por confirmar{value.known?' · suma conocida':''}</small>:null}</>;
}
const saldo=(a:number|null,b:number|null)=>a===null||b===null?null:a-b;
function Reporte({report,close}:{report:Report;close:()=>void}) {
 const interno=report.tipo==='interno';
 // Cliente: only the allowlisted object, not the original rows, reaches this component.
 const totals=interno?resumenJornadas(report.items):report.documento.totales;
 return <Modal title={interno?'Informe mensual interno':'Informe mensual para cliente'} close={close}>
 <style media="print">{`@page { size:A4 landscape; margin:10mm; }`}</style>
 <div className="paq-print-actions"><button type="button" className="btn" onClick={()=>window.print()}>Imprimir / Guardar PDF</button><span>Informe operativo, no emite factura ni registra pagos.</span></div>
 <article className="paq-sheet" aria-label="Informe de paquetería para imprimir">
 <header><img src="/formatos/velai-logo.png" alt="Velai"/><div><strong>INFORME DE PAQUETERÍA</strong><small>{interno?'USO INTERNO · CONFIDENCIAL':'RESUMEN DE SERVICIOS'}</small></div></header>
 <h2>{interno?'Control mensual':'Servicios prestados'}</h2><p className="paq-report-period">Periodo · {report.mes}{!interno?<> · Cliente: <strong>{report.documento.empresa}</strong></>:null}</p>
 <table><thead><tr><th>Fecha</th>{interno?<><th>Empresa</th><th>Conductor</th></>:null}<th>Ruta</th><th>Modalidad / tarifa</th><th>Paquetes</th><th>Generado</th><th>Facturado</th><th>Cobrado</th>{interno?<><th>Coste</th><th>Pagado</th></>:null}</tr></thead><tbody>
 {interno?report.items.map(r=><tr key={r.id}><td>{fecha(r.fecha)}</td><td>{r.empresa}</td><td>{r.conductor}</td><td>{r.ruta||'—'}</td><td>{r.modalidad==='paquete'?'Por paquete':'Por jornada'}<br/><Money value={r.tarifa}/></td><td>{r.paquetes??'—'}</td><td><Money value={r.generado}/></td><td><Money value={r.facturado}/></td><td><Money value={r.cobrado}/></td><td><Money value={r.coste}/></td><td><Money value={r.pagado}/></td></tr>):report.documento.filas.map((r,i)=><tr key={i}><td>{fecha(r.fecha)}</td><td>{r.ruta||'—'}</td><td>{r.modalidad==='paquete'?'Por paquete':'Por jornada'}<br/><Money value={r.tarifa}/></td><td>{r.paquetes??'—'}</td><td><Money value={r.generado}/></td><td><Money value={r.facturado}/></td><td><Money value={r.cobrado}/></td></tr>)}
 </tbody></table>
 <div className="paq-report-totals">{[['Generado',totals.generado],['Facturado',totals.facturado],['Por facturar',totals.porFacturar],['Cobrado confirmado',totals.cobrado],['Por cobrar (confirmado)',totals.porCobrar]].map(([label,n])=><div key={String(label)}><span>{String(label)}</span><strong><CifraVista value={n as Cifra}/></strong></div>)}
 {interno?(()=>{const n=resumenJornadas(report.items);return <>{[['Coste conductor',n.coste],['Pagado a conductor',n.pagado],['Pendiente conductor',n.pendiente],['Margen antes de otros costes',n.margen]].map(([label,value])=><div key={String(label)}><span>{String(label)}</span><strong><CifraVista value={value as Cifra}/></strong></div>)}</>})():null}</div>
 <footer> Documento informativo sin validez fiscal; los importes por confirmar no se asumen como cero. No sustituye una factura, un recibo ni la conciliación bancaria.{interno?' El margen no incluye combustible, impuestos ni otros costes.':''}</footer>
 </article></Modal>;
}

function JornadaForm({item,mes,close}:{item?:Jornada;mes:string;close:()=>void}) {
 const save=useGuardar(),empresas=useGestion<{items:CatalogItem[]}>('terceros'),conductores=useGestion<{items:CatalogItem[];mas?:boolean}>('conductores');
 const [empresa,setEmpresa]=useState(item?.tercero_id||''),[conductor,setConductor]=useState(item?.conductor_id||''),[modalidad,setModalidad]=useState<Jornada['modalidad']>(item?.modalidad??'jornada');
 const campos:Field[]=[
  {name:'fecha',label:'Fecha de jornada',type:'date',value:item?.fecha||(mes===mesActual()?hoyMadrid():mes+'-01'),required:true},
  {name:'ruta',label:'Ruta / zona',value:item?.ruta},
  {name:'tarifa',label:'Tarifa (€) · por jornada o paquete',value:decimal(item?.tarifa)},
  {name:'facturado',label:'Facturado (€) · solo si ya consta factura',value:decimal(item?.facturado??0),required:true},
  {name:'cobrado',label:'Cobrado confirmado (€) · vacío si no sabemos',value:decimal(item?.cobrado)},
  {name:'coste',label:'Coste del conductor (€) · vacío si no sabemos',value:decimal(item?.coste)},
  {name:'pagado',label:'Pagado al conductor (€) · 0 si consta pendiente',value:decimal(item?.pagado)},
  {name:'nota',label:'Nota interna (no aparece en informe cliente)',value:item?.nota,type:'textarea'},
 ];
 return <FormModal title={item?'Editar jornada':'Nueva jornada'} close={close} fields={campos} submit={async(d,id)=>{
  const raw={fecha:str(d,'fecha'),ruta:opt(d,'ruta'),tercero_id:empresa||null,empresa:empresa?null:opt(d,'empresa'),conductor_id:conductor||null,conductor:conductor?null:opt(d,'conductor'),modalidad,tarifa:centimos(str(d,'tarifa')),paquetes:str(d,'paquetes')?Number(str(d,'paquetes')):null,facturado:centimos(str(d,'facturado')),cobrado:centimos(str(d,'cobrado')),coste:centimos(str(d,'coste')),pagado:centimos(str(d,'pagado')),nota:opt(d,'nota')};
  if(raw.facturado===null)throw new Error('Confirma el importe facturado; si no se ha facturado, introduce 0.');
  if(!empresa&&!raw.empresa||!conductor&&!raw.conductor)throw new Error('Indica la empresa y el conductor.');
  await save.mutateAsync({path:item?'paqueteria/'+encodeURIComponent(item.id):'paqueteria',method:item?'PATCH':'POST',body:{...raw,...(item?{version:item.version,operacion_id:id}:{id})}});
 }}><div className="g-fields"><label>Modalidad de cobro<select name="modalidad" value={modalidad} onChange={e=>setModalidad(e.target.value as Jornada['modalidad'])}><option value="jornada">Por jornada</option><option value="paquete">Por paquete entregado</option></select></label><label>Número real de paquetes<input name="paquetes" type="number" step="1" min="0" max="1000000" required={modalidad==='paquete'} defaultValue={item?.paquetes??''}/></label><label>Empresa cliente<select aria-label="Empresa cliente" value={empresa} onChange={e=>setEmpresa(e.target.value)}><option value="">Escribir nombre sin crear ficha</option>{item?.tercero_id&&!empresas.data?.items.some(e=>e.id===item.tercero_id)?<option value={item.tercero_id}>{item.empresa}</option>:null}{empresas.data?.items.filter(e=>e.rol!=='proveedor'||e.id===item?.tercero_id).map(e=><option key={e.id} value={e.id}>{e.nombre}</option>)}</select></label>
 {!empresa?<label>Nombre empresa<input name="empresa" defaultValue={item?.empresa??''} maxLength={160} required/></label>:null}
 <label>Conductor<select aria-label="Conductor" value={conductor} onChange={e=>setConductor(e.target.value)}><option value="">Escribir nombre sin crear ficha</option>{item?.conductor_id&&!conductores.data?.items.some(e=>e.id===item.conductor_id)?<option value={item.conductor_id}>{item.conductor}</option>:null}{conductores.data?.items.map(c=><option key={c.id} value={c.id}>{c.nombre}{c.estado==='inactivo'?' (inactivo)':''}</option>)}</select></label>
 {!conductor?<label>Nombre conductor<input name="conductor" defaultValue={item?.conductor??''} maxLength={120} required/></label>:null}</div>
 <ErrorBox error={empresas.error||conductores.error}/><Notice>Selecciona una ficha existente cuando corresponda. Escribir un nombre no crea personas, empresas, facturas, ingresos, asientos ni pagos. El importe generado se calcula al guardar: tarifa por jornada o tarifa × paquetes entregados. Los demás importes son hechos confirmados; deja en blanco lo desconocido.</Notice>
 </FormModal>;
}
function Archivar({row,close}:{row:Jornada;close:()=>void}) {
 const save=useGuardar();
 return <FormModal title={row.archivada?'Restaurar jornada':'Archivar jornada'} close={close} fields={[]} label={row.archivada?'Restaurar':'Archivar'} submit={async(_,id)=>save.mutateAsync({path:'paqueteria/'+encodeURIComponent(row.id),method:'PATCH',body:{version:row.version,operacion_id:id,archivada:row.archivada?0:1}})}>
 <p>{fecha(row.fecha)} · {row.empresa} · {row.conductor}</p><Notice>{row.archivada?'Volverá a aparecer en los informes y totales.':'Se excluirá del cálculo y de los informes; conserva historial y puede restaurarse.'}</Notice></FormModal>;
}
function Grafico({rows}:{rows:Jornada[]}) {
 const grupos=agrupar(rows,'conductor'),max=Math.max(1,...grupos.flatMap(g=>[g.resumen.generado.known,g.resumen.coste.known]));
 return <div className="paq-bars" aria-label="Gráfico por conductor: generado y coste"><div className="paq-legend"><span>Generado</span><span>Coste conductor</span></div>{grupos.map(g=><div className="paq-bar-row" key={g.clave}><strong>{g.nombre}</strong><div><span className="paq-bar" style={{width:100*g.resumen.generado.known/max+'%'}}/><CifraVista value={g.resumen.generado}/></div><div><span className="paq-bar coste" style={{width:100*g.resumen.coste.known/max+'%'}}/><CifraVista value={g.resumen.coste}/></div></div>)}</div>;
}

export function Paqueteria(){if(MOBILE_PREVIEW)return <Notice>Paquetería solo está disponible para los socios de VELAI en el panel privado.</Notice>;return <GestionGate><PanelPaqueteria/></GestionGate>;}
export function PanelPaqueteria(){
 const [mes,setMes]=useState(mesActual),[mostrarArchivadas,setMostrarArchivadas]=useState(false),[cliente,setCliente]=useState(''),[edit,setEdit]=useState<Jornada|'nueva'|null>(null),[archivar,setArchivar]=useState<Jornada|null>(null),[report,setReport]=useState<Report|null>(null);
 const q=useGestion<{items:Jornada[]}>(`paqueteria?mes=${encodeURIComponent(mes)}&archivadas=${mostrarArchivadas?'1':'0'}`,!!mes);
 const rows=q.data?.items||EMPTY,active=rows.filter(r=>!r.archivada),resumen=resumenJornadas(rows),empresas=agrupar(rows,'empresa'),conductores=agrupar(rows,'conductor');
 const kpis:[string,Cifra][]=[['Generado',resumen.generado],['Facturado',resumen.facturado],['Por facturar (incl. reservadas)',resumen.porFacturar],['Reservado en borrador',resumen.reservado],['Sin borrador pendiente',resumen.sinBorrador],['Cobrado confirmado',resumen.cobrado],['Por cobrar (base facturada confirmada)',resumen.porCobrar],['Coste conductor',resumen.coste],['Pagado conductor',resumen.pagado],['Pendiente conductor',resumen.pendiente],['Margen antes de otros costes',resumen.margen]];
 const clienteDoc=clienteInforme(rows,cliente),propuesta=lineasFactura(rows,cliente);
 return <div className="paq"><header className="g-header"><div><p className="paq-eyebrow">ADMINISTRACIÓN · VELAI</p><h1>Paquetería</h1><p>Jornadas, empresas, conductores y liquidación operativa.</p></div><button className="btn" onClick={()=>setEdit('nueva')} disabled={!mes}>＋ Nueva jornada</button></header>
 <div className="paq-toolbar"><label>Mes<input type="month" min="2000-01" max="2100-12" value={mes} onChange={e=>{setMes(e.target.value);setCliente('')}}/></label><span>{resumen.jornadas} jornadas activas</span><label className="paq-check"><input type="checkbox" checked={mostrarArchivadas} onChange={e=>setMostrarArchivadas(e.target.checked)}/> Mostrar archivadas</label></div>
 <ErrorBox error={q.error}/>{q.isPending?<p role="status">Cargando jornadas…</p>:q.data?<><section className="paq-kpis" aria-label="Resumen del mes">{kpis.map(([label,value],i)=><div className={label==='Margen antes de otros costes'?'paq-kpi destaque':'paq-kpi'} key={label}><span>{label}</span><strong><CifraVista value={value}/></strong></div>)}</section>
 <Notice>Control informativo separado de Finanzas y Facturación. El margen considera ingresos generados menos coste de conductor, antes de combustible, IVA u otros costes. Sin movimientos automáticos.</Notice>
 <div className="paq-grid"><Card title="Por empresa"><div className="g-table"><table><thead><tr><th>Empresa / jornadas</th><th>Generado</th><th>Facturado</th><th>Cobrado</th></tr></thead><tbody>{empresas.map(g=><tr key={g.clave}><td>{g.nombre}<small>{g.resumen.jornadas} jornadas</small></td><td><CifraVista value={g.resumen.generado}/></td><td><CifraVista value={g.resumen.facturado}/></td><td><CifraVista value={g.resumen.cobrado}/></td></tr>)}</tbody></table>{!empresas.length?<p className="g-empty">Sin jornadas del mes.</p>:null}</div></Card>
 <Card title="Generado vs. coste por conductor"><Grafico rows={rows}/>{!conductores.length?<p className="g-empty">Sin jornadas del mes.</p>:null}</Card></div>
 <Card title="Liquidación por conductor"><div className="g-table"><table><thead><tr><th>Conductor</th><th>Jornadas</th><th>Generado</th><th>Coste</th><th>Pagado</th><th>Pendiente</th><th>Margen</th></tr></thead><tbody>{conductores.map(g=><tr key={g.clave}><td>{g.nombre}</td><td>{g.resumen.jornadas}</td><td><CifraVista value={g.resumen.generado}/></td><td><CifraVista value={g.resumen.coste}/></td><td><CifraVista value={g.resumen.pagado}/></td><td><CifraVista value={g.resumen.pendiente}/></td><td><CifraVista value={g.resumen.margen}/></td></tr>)}</tbody></table></div></Card>
 <Card title="Jornadas"><div className="g-table paq-table"><table><thead><tr><th>Fecha / ruta</th><th>Empresa</th><th>Conductor</th><th>Modalidad / tarifa</th><th>Paquetes</th><th>Generado</th><th>Facturado</th><th>Cobrado</th><th>Coste</th><th>Pagado</th><th>Pendiente</th><th>Acciones</th></tr></thead><tbody>{rows.map(r=><tr key={r.id} className={r.archivada?'paq-archived':''}><td>{fecha(r.fecha)}<small>{r.ruta||'Sin zona'}{r.archivada?' · Archivada':''}</small></td><td>{r.empresa}</td><td>{r.conductor}</td><td>{r.modalidad==='paquete'?'Paquete':'Jornada'}<small><Money value={r.tarifa}/></small></td><td>{r.paquetes??'—'}</td><td><Money value={r.generado}/></td><td><Money value={r.facturado}/>{r.borrador_factura_id?<small><Link to={'/facturacion?factura='+encodeURIComponent(r.borrador_factura_id)}>Reservada en borrador</Link></small>:r.factura_vinculada_id?<small><Link to={'/facturacion?factura='+encodeURIComponent(r.factura_vinculada_id)}>Factura vinculada (base)</Link></small>:null}</td><td><Money value={r.cobrado}/></td><td><Money value={r.coste}/></td><td><Money value={r.pagado}/></td><td><Money value={saldo(r.coste,r.pagado)}/></td><td><div className="g-inline"><button className="btn alt" onClick={()=>setEdit(r)}>Editar</button><button className="btn alt" disabled={!!r.borrador_factura_id||!!r.factura_vinculada_id} onClick={()=>setArchivar(r)}>{r.archivada?'Restaurar':'Archivar'}</button></div></td></tr>)}</tbody></table>{!rows.length?<p className="g-empty">Registra la primera jornada de este mes.</p>:null}</div></Card>
 <Card title="Informes mensuales"><div className="paq-report-buttons"><div><strong>Interno · confidencial</strong><p>Incluye todas las empresas, costes y liquidaciones.</p><button className="btn alt" disabled={!active.length||q.isFetching} onClick={()=>setReport({tipo:'interno',mes,items:active})}>Vista previa / PDF interno</button></div><div><strong>Para cliente</strong><p>Solo la empresa seleccionada. No incluye costes, pagos a conductores ni notas internas.</p><label>Selecciona empresa<select value={cliente} onChange={e=>setCliente(e.target.value)}><option value="">Selecciona un cliente</option>{empresas.map(g=><option key={g.clave} value={g.clave}>{g.nombre}{g.clave.startsWith('nombre:')?' · sin ficha':''}</option>)}</select></label><button className="btn alt" disabled={!clienteDoc||q.isFetching} onClick={()=>{if(clienteDoc)setReport({tipo:'cliente',mes,documento:clienteDoc})}}>Vista previa / PDF cliente</button></div></div></Card>
 {propuesta?<Card title="Previsualización de líneas de factura"><Notice>Propuesta operativa sin numeración, impuestos ni emisión. Solo incluye jornadas no facturadas con tarifa e importe conocidos; {propuesta.excluidas} excluidas por estar facturadas, tener importe cero o datos pendientes. Para seleccionar jornadas y reservarlas en un borrador real usa Facturación → Borrador de paquetería. No incluye fuentes ya reservadas.</Notice><div className="g-table"><table><thead><tr><th>Concepto</th><th>Cantidad</th><th>Tarifa</th><th>Importe</th></tr></thead><tbody>{propuesta.lineas.map((l,i)=><tr key={i}><td>{l.descripcion}</td><td>{l.cantidad}</td><td><Money value={l.tarifa}/></td><td><Money value={l.total}/></td></tr>)}</tbody></table><p><strong>Total de la propuesta: <Money value={propuesta.total}/></strong></p></div></Card>:null}
 </>:null}
 {edit?<JornadaForm item={edit==='nueva'?undefined:edit} mes={mes} close={()=>setEdit(null)}/>:null}{archivar?<Archivar row={archivar} close={()=>setArchivar(null)}/>:null}{report?<Reporte report={report} close={()=>setReport(null)}/>:null}
 </div>;
}
