import { useState } from 'react';
import { useQuery,useQueryClient } from '@tanstack/react-query';
import { Link,Navigate } from 'react-router';
import { api,apiPost } from '../api/client';
import { useMe } from '../hooks/queries';
import { MOBILE_PREVIEW } from '../mobilePreview';
import { Card,ErrorBox,Modal,Notice } from './gestion/shared';
import { AvisoCobro } from '../components/CobroNotice';
import './cobros.css';

type Perfil={enabled:number;dia:number;antelacion:number;corte_automatico:number;whatsapp:number;importe:number|null;moneda:string;instrucciones:string;version:number};
type Ciclo={id:string;vencimiento:string;importe:number|null;moneda:string;pagado_en:string|null;referencia?:string;corte_diferido?:string|null;aviso_web_id?:string|null;aviso_web_texto?:string|null;aviso_web_publicado_en?:string|null};
type Aviso={id:string;vencimiento:string;fase:string;estado:string;error:string|null;destino:string;updated_at:string};
export type Cobro={tenant_id:string;nombre:string;perfil:Perfil|null;ciclo:Ciclo|null;historial:Ciclo[];estado:string;corte:string|null;suspendido:boolean;fase:string|null;mensaje:string|null;automatizacion:boolean;destinatarios?:string[];avisos?:Aviso[];servicio?:{suspendido:number;version?:number;motivo?:string;updated_at?:string;updated_by?:string}|null;suspension_origen?:'manual'|'automatico'|null};
type Listado={items:Cobro[];automatizacion:boolean;whatsapp_bloqueo:string|null};
const fecha=(s:string|null|undefined)=>s?s.split('T')[0]!.split('-').reverse().join('/'):'Por configurar';
const hoy=()=>new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Madrid',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
const moverFecha=(s:string,dias:number)=>{const d=new Date(`${s}T12:00:00Z`);d.setUTCDate(d.getUTCDate()+dias);return d.toISOString().slice(0,10);};
const estados:Record<string,string>={sin_gestion:'Validación mensual apagada',al_dia:'Al día',proximo:'Próximo vencimiento',vencido:'Pago vencido',suspendido:'Servicio suspendido'};
const avisos:Record<string,string>={pendiente:'Pendiente',bloqueado:'Bloqueado',en_proceso:'En proceso · no reenviar',aceptado:'Aceptado por WhatsApp · entrega pendiente',entregado:'Entregado',fallido:'Fallido · revisar',revisar:'Resultado incierto · revisar',cancelado:'Cancelado'};
const bloqueos:Record<string,string>={plantilla_pendiente:'Falta crear la plantilla de cobro en el emisor Velai.',plantilla_no_aprobada:'La plantilla de cobro necesita aprobación Utility de Meta.',emisor_no_configurado:'El emisor de cobros de Velai aún no está configurado.',sin_destinatarios:'El cliente no tiene números receptores válidos.'};

function Cuota({value,moneda}:{value:number|null|undefined;moneda:string}){return <span className="g-money">{value==null?'Por confirmar':new Intl.NumberFormat('es-ES',{style:'currency',currency:moneda}).format(value/100)}</span>;}

export function Cobros(){
 const {data:me}=useMe();
 if(!me)return <p role="status">Cargando cobros…</p>;
 if(MOBILE_PREVIEW||me.role!=='velai'||!me.socio)return <Navigate to="/" replace/>;
 return <GestionCobros/>;
}
function GestionCobros(){
 const q=useQuery({queryKey:['cobros'],queryFn:()=>api<Listado>('/api/admin/cobros'),refetchInterval:60000});
 const [seleccion,setSeleccion]=useState<string|null>(null),[filtro,setFiltro]=useState('todos');
 const [editar,setEditar]=useState(false),[pago,setPago]=useState(false);
 const [control,setControl]=useState<'mensual'|'servicio'|null>(null),[preview,setPreview]=useState(false);
 const [avisoWeb,setAvisoWeb]=useState(false);
 const item=q.data?.items.find(x=>x.tenant_id===seleccion);
 const rows=(q.data?.items||[]).filter(x=>filtro==='todos'||x.estado===filtro);
 return <div className="gestion cobros"><header className="cobros-header"><div><span className="cobros-eyebrow">Administración · Velai</span><h1>Cobros de clientes</h1><p>Cuotas, fechas de pago y continuidad del servicio.</p></div><span className="cobros-timezone">Europe/Madrid · 5 días de margen</span></header>
 <ErrorBox error={q.error}/>
 {q.data&&!q.data.automatizacion?<Notice>Los avisos por WhatsApp y los cortes están pausados globalmente. Puedes preparar las cuotas y consultar sus fechas. El corte manual estará disponible al activar el módulo.</Notice>:null}
 {q.data?.whatsapp_bloqueo?<Notice>{bloqueos[q.data.whatsapp_bloqueo]||q.data.whatsapp_bloqueo} <Link to="/plantillas">Revisar plantillas</Link></Notice>:null}
 <div className="cobros-metricas">{['proximo','vencido','suspendido'].map(e=><button key={e} onClick={()=>setFiltro(e)} aria-pressed={filtro===e}><strong>{q.data?.items.filter(x=>x.estado===e).length||0}</strong><span>{estados[e]}</span></button>)}</div>
 <Card title="Calendario de pagos" action={<label>Mostrar<select aria-label="Filtrar cobros" value={filtro} onChange={e=>setFiltro(e.target.value)}><option value="todos">Todos los clientes</option>{Object.entries(estados).map(([v,l])=><option key={v} value={v}>{l}</option>)}</select></label>}>
 <div className="g-table"><table><thead><tr><th>Cliente</th><th>Cuota</th><th>Fecha de pago</th><th>Corte previsto</th><th>Validación mensual</th><th>Estado</th><th>Acción</th></tr></thead><tbody>{rows.map(x=><tr key={x.tenant_id}><td><strong>{x.nombre}</strong><small>{x.destinatarios?.length||0} receptores de avisos</small></td><td>{x.ciclo?<Cuota value={x.ciclo.importe} moneda={x.ciclo.moneda}/>:<span>Por configurar</span>}</td><td>{fecha(x.ciclo?.vencimiento)}</td><td>{fecha(x.corte)}</td><td>{x.perfil?.enabled?'Encendida':'Apagada'}</td><td><span className={`cobro-estado ${x.estado}`}>{estados[x.estado]}</span>{x.suspension_origen==='manual'?<small>Corte manual</small>:null}</td><td><button className="btn alt btnsm" onClick={()=>{setSeleccion(x.tenant_id);setEditar(false);setPago(false);setControl(null);setPreview(false);}}>Ver cobro de {x.nombre}</button></td></tr>)}</tbody></table>{q.isPending?<p role="status">Cargando cuotas…</p>:!rows.length?<p>No hay clientes con este estado.</p>:null}</div></Card>
 {item?<Card title={item.nombre} action={<button className="btn alt" onClick={()=>setSeleccion(null)}>Cerrar detalle</button>}>
 <div className="cobros-acciones"><button className="btn" onClick={()=>setEditar(true)}>Configurar cobro</button>{item.ciclo?<button className="btn alt" onClick={()=>setPago(true)}>Registrar cuota completa pagada</button>:null}<button className="btn alt" onClick={()=>setPreview(true)}>Ver aviso del cliente</button>{item.perfil&&item.ciclo&&item.ciclo.vencimiento<hoy()?<button className="btn alt" disabled={!item.automatizacion||Boolean(item.servicio?.suspendido)} onClick={()=>setAvisoWeb(true)}>Avisar en web y dar plazo</button>:null}</div>
 {item.ciclo?.aviso_web_id?<Notice>Aviso publicado en la web. El vencimiento sigue siendo el {fecha(item.ciclo.vencimiento)} y el corte previsto es el {fecha(item.corte||item.ciclo.corte_diferido)} a las 00:00 de Madrid. Se mostrará al cliente en sus próximos accesos; no confirma que ya lo haya leído.</Notice>:null}
 <div className="cobros-controles"><div><h3>Validación mensual</h3><p>Al apagarla se pausan los avisos y el corte automático. Se conservan las cuotas y los pagos.</p><button className="btn alt" role="switch" aria-checked={Boolean(item.perfil?.enabled)} aria-label={`Validación mensual de ${item.nombre}`} disabled={!item.perfil} onClick={()=>setControl('mensual')}>{item.perfil?.enabled?'Encendida · apagar':'Apagada · encender'}</button>{!item.perfil?<small>Configura primero la fecha y la cuota.</small>:null}</div><div><h3>Servicio del cliente</h3><p>El corte manual es independiente de la validación mensual y se mantiene hasta levantarlo.</p><button className={`btn ${item.servicio?.suspendido?'alt':'cobros-cortar'}`} disabled={!item.automatizacion&&!item.servicio?.suspendido} onClick={()=>setControl('servicio')}>{item.servicio?.suspendido?'Levantar corte manual':'Cortar servicio manualmente'}</button>{item.servicio?.suspendido?<small>Motivo interno: {item.servicio.motivo} · {item.servicio.updated_by}</small>:null}</div></div>
 {item.mensaje?<div className={`cobros-resumen ${item.suspendido?'cobros-urgente':''}`}><h3>{estados[item.estado]}</h3><p>{item.mensaje}</p></div>:null}
 <p>Receptores de WhatsApp: {item.destinatarios?.join(', ').replaceAll('whatsapp:','')||'Sin números asignados. Configúralos en la ficha del cliente.'}</p>
 <Historial item={item}/>
 <h3>Avisos de WhatsApp</h3>{!item.avisos?.length?<p>Aún no hay avisos registrados.</p>:<ul className="cobros-avisos">{item.avisos.map(a=><li key={a.id}><strong>{a.fase.replaceAll('_',' ')} · {fecha(a.vencimiento)} · {a.destino.replace('whatsapp:','')}</strong><span>{avisos[a.estado]||a.estado}</span>{a.error?<small>{bloqueos[a.error]||a.error}</small>:null}</li>)}</ul>}
 </Card>:null}
 {editar&&item?<EditarCobro key={item.tenant_id} item={item} close={()=>setEditar(false)}/>:null}
 {pago&&item?.ciclo?<PagoCobro key={item.ciclo.id} item={item} close={()=>setPago(false)}/>:null}
 {control&&item?<ControlCobro key={`${item.tenant_id}:${control}`} tipo={control} item={item} close={()=>setControl(null)}/>:null}
 {avisoWeb&&item?.ciclo?<AvisoWebCobro key={item.ciclo.id} item={item} close={()=>setAvisoWeb(false)} publicado={()=>{setAvisoWeb(false);setPreview(true);}}/>:null}
 {preview&&item?(item.mensaje?<AvisoCobro key={`preview:${item.tenant_id}`} item={item} preview onDismiss={()=>setPreview(false)}/>:<Modal title={`Vista del cliente · ${item.nombre}`} close={()=>setPreview(false)}><p>El cliente no verá ningún popup: no tiene avisos pendientes.</p></Modal>):null}
 </div>;
}
function Historial({item}:{item:Cobro}){return <><h3>Historial de cuotas</h3><div className="g-table"><table><thead><tr><th>Vencimiento</th><th>Cuota</th><th>Pago confirmado</th></tr></thead><tbody>{item.historial.map(c=><tr key={c.id}><td>{fecha(c.vencimiento)}</td><td><Cuota value={c.importe} moneda={c.moneda}/></td><td>{c.pagado_en?fecha(c.pagado_en):'Pendiente'}</td></tr>)}</tbody></table></div></>;}
function EditarCobro({item,close}:{item:Cobro;close:()=>void}){
 const p=item.perfil,qc=useQueryClient(),[id]=useState(()=>crypto.randomUUID());
 const [busy,setBusy]=useState(false),[error,setError]=useState<unknown>(null),[dirty,setDirty]=useState(false);
 const [due,setDue]=useState(item.ciclo?.vencimiento||hoy()),[enabled,setEnabled]=useState(Boolean(p?.enabled));
 const [dia,setDia]=useState(p?.dia||Number(due.slice(-2)));
 const [cut,setCut]=useState(Boolean(p?.corte_automatico??1));
 const cutDate=(()=>{const d=new Date(`${due}T12:00:00Z`);if(!Number.isFinite(d.getTime()))return null;d.setUTCDate(d.getUTCDate()+5);const normal=d.toISOString().slice(0,10),aplazado=due===item.ciclo?.vencimiento?item.ciclo.corte_diferido:null;return aplazado&&aplazado>normal?aplazado:normal;})();
 return <Modal title={`Cobro · ${item.nombre}`} close={close} busy={busy} dirty={dirty}><form onChange={()=>setDirty(true)} onSubmit={async e=>{
  e.preventDefault();const d=new FormData(e.currentTarget),raw=String(d.get('importe')||'').trim().replace(',','.');
  if(raw&&!/^\d+(\.\d{1,2})?$/.test(raw)){setError(new Error('importe_invalido'));return;}
  setBusy(true);setError(null);
  try{await apiPost(`/api/admin/cobros/${item.tenant_id}/configurar`,{id,version:p?.version||0,enabled,vencimiento:due,dia:Number(d.get('dia')),antelacion:Number(d.get('antelacion')),corte_automatico:cut,whatsapp:d.get('whatsapp')==='on',importe:raw?Math.round(Number(raw)*100):null,moneda:d.get('moneda'),instrucciones:String(d.get('instrucciones')||'')});await qc.invalidateQueries({queryKey:['cobros']});close();}catch(err){setError(err);}finally{setBusy(false);}
 }}><div className="g-fields"><label>Fecha de pago pendiente<input type="date" value={due} required min="2025-01-01" max="2100-12-31" onChange={e=>{setDue(e.target.value);if(!p)setDia(Number(e.target.value.slice(-2)));}}/></label><label>Día habitual de pago<input name="dia" type="number" min="1" max="31" required value={dia} onChange={e=>setDia(Number(e.target.value))}/><small>En meses más cortos se usa el último día; después se conserva el día habitual.</small></label><label>Recordatorio previo<select name="antelacion" defaultValue={p?.antelacion||3}><option value="3">3 días antes</option><option value="2">2 días antes</option></select></label><label>Cuota<input name="importe" inputMode="decimal" defaultValue={p?.importe==null?'':(p.importe/100).toFixed(2)}/><small>Déjala vacía si el importe aún debe confirmarse.</small></label><label>Moneda<select name="moneda" defaultValue={p?.moneda||'EUR'}>{['EUR','COP','USD'].map(m=><option key={m}>{m}</option>)}</select></label><label>Cómo realizar el pago<textarea name="instrucciones" maxLength={700} defaultValue={p?.instrucciones||''}/></label></div>
 <label className="cobros-check"><input type="checkbox" checked={enabled} onChange={e=>setEnabled(e.target.checked)}/>Validación mensual de este cliente</label>
 <label className="cobros-check"><input type="checkbox" checked={cut} onChange={e=>setCut(e.target.checked)}/>Suspender el servicio a los 5 días sin pago</label>
 <label className="cobros-check"><input name="whatsapp" type="checkbox" defaultChecked={Boolean(p?.whatsapp)}/>Enviar recordatorios a los números receptores asignados</label>
 {item.ciclo?.aviso_web_id?<Notice>Esta cuota tiene un aviso web y un plazo excepcional. Mantener el vencimiento conserva el plazo. Si cambias la fecha de pago pendiente se retirará ese aviso y se aplicará la fecha de corte que se muestra a continuación.</Notice>:null}
 <Notice>Fecha de corte prevista: <strong>{fecha(cutDate)}</strong>, a las 00:00 de Madrid. {enabled&&cut&&cutDate&&cutDate<=hoy()?'Este vencimiento ya supera el margen: al activar la automatización, se suspenderá el servicio de este cliente.':''} El cliente podrá entrar al panel y consultar su información.</Notice>
 <ErrorBox error={error}/><button className="btn" disabled={busy}>{busy?'Guardando…':'Guardar cobro'}</button></form></Modal>;
}
function ControlCobro({tipo,item,close}:{tipo:'mensual'|'servicio';item:Cobro;close:()=>void}){
 const mensual=tipo==='mensual',activar=mensual?!item.perfil?.enabled:!item.servicio?.suspendido;
 const title=mensual?(activar?'Encender validación mensual':'Apagar validación mensual'):(activar?'Cortar servicio manualmente':'Levantar corte manual');
 const qc=useQueryClient(),[id]=useState(()=>crypto.randomUUID()),[busy,setBusy]=useState(false),[error,setError]=useState<unknown>(null);
 return <Modal title={`${title} · ${item.nombre}`} close={close} busy={busy}><form onSubmit={async e=>{
  e.preventDefault();const d=new FormData(e.currentTarget);setBusy(true);setError(null);
  try{await apiPost(`/api/admin/cobros/${item.tenant_id}/${mensual?'mensual':'servicio'}`,mensual?{id,version:item.perfil!.version,enabled:activar}:{id,version:item.servicio?.version||0,suspendido:activar,motivo:String(d.get('motivo')||'')});await qc.invalidateQueries({queryKey:['cobros']});close();}catch(err){setError(err);}finally{setBusy(false);}
 }}><p>{mensual?(activar?'Se retomarán los avisos y, si está configurado, el corte automático según la fecha pendiente.':'Se pausarán los avisos de cuota en la web, los WhatsApp de cobro y el corte automático. No se registra ningún pago ni se levanta un corte manual.'):(activar?'Se detendrán el bot, los envíos de mensajes del servicio (incluidos los mensajes desde el panel), los avisos al equipo, los informes y las nuevas reservas. El cliente conservará el acceso a su información; sus números y canales seguirán registrados.':'Se levantará únicamente el corte manual. Si sigue vencida la cuota y el corte automático está activo, el servicio continuará suspendido. Otras pausas se conservan.')}</p>
 {mensual&&activar&&item.perfil?.corte_automatico&&item.ciclo&&(()=>{const date=new Date(`${item.ciclo.vencimiento}T12:00:00Z`);date.setUTCDate(date.getUTCDate()+5);return date.toISOString().slice(0,10)<=hoy();})()?<Notice>Esta cuota ya supera los cinco días de margen. Con el módulo activo, encender la validación mensual suspenderá el servicio inmediatamente.</Notice>:null}
 {!mensual?<><label>Motivo interno<textarea name="motivo" required={activar} maxLength={300}/></label><small>Queda en la auditoría y no se muestra al cliente.</small></>:null}
 <label className="cobros-check"><input type="checkbox" required/>Confirmo: {title.toLowerCase()} para {item.nombre}</label>
 <ErrorBox error={error}/><button className={`btn ${!mensual&&activar?'cobros-cortar':''}`} disabled={busy}>{busy?'Guardando…':title}</button></form></Modal>;
}
function AvisoWebCobro({item,close,publicado}:{item:Cobro;close:()=>void;publicado:()=>void}){
 const ciclo=item.ciclo!,qc=useQueryClient(),[id]=useState(()=>crypto.randomUUID());
 const minimo=[moverFecha(hoy(),1),moverFecha(ciclo.vencimiento,5),ciclo.corte_diferido||''].sort().at(-1)!;
 const [corte,setCorte]=useState(minimo),[mensaje,setMensaje]=useState(ciclo.aviso_web_texto||'');
 const [busy,setBusy]=useState(false),[error,setError]=useState<unknown>(null);
 return <Modal title={`Aviso web y plazo · ${item.nombre}`} close={close} busy={busy}><form onSubmit={async e=>{
  e.preventDefault();setBusy(true);setError(null);
  try{const result=await apiPost<{item:Cobro}>(`/api/admin/cobros/${item.tenant_id}/aviso-web`,{id,version:item.perfil!.version,ciclo_id:ciclo.id,corte,mensaje});
   qc.setQueryData<Listado>(['cobros'],old=>old?{...old,items:old.items.map(x=>x.tenant_id===item.tenant_id?result.item:x)}:old);
   await qc.invalidateQueries({queryKey:['cobros']});publicado();
  }catch(err){setError(err);}finally{setBusy(false);}
 }}><p>Pago pendiente del <strong>{fecha(ciclo.vencimiento)}</strong>: <Cuota value={ciclo.importe} moneda={ciclo.moneda}/>. Se conservarán el vencimiento original y el día habitual del mes.</p>
 <label>Fecha de corte<input type="date" required min={minimo} max="2100-12-31" value={corte} onChange={e=>setCorte(e.target.value)}/></label>
 <p>El cliente mantiene el servicio hasta el <strong>{corte?fecha(moverFecha(corte,-1)):'—'}, inclusive</strong>. Sin pago registrado, se cortará el <strong>{fecha(corte)} a las 00:00 de Madrid</strong>.</p>
 <label>Mensaje adicional para el cliente (opcional)<textarea maxLength={500} value={mensaje} onChange={e=>setMensaje(e.target.value)}/></label>
 <Notice>Publica el aviso en la web y activa la validación mensual y el corte automático para aplicar este plazo. El popup aparecerá en sus próximos accesos. Esta cuota se avisará sólo en la web, sin enviar WhatsApp; las siguientes cuotas tendrán validación mensual, corte a los cinco días y la preferencia WhatsApp guardada. No se levanta ningún corte manual u otra pausa.</Notice>
 <label className="cobros-check"><input type="checkbox" required/>Confirmo publicar el aviso y programar el corte para esta fecha</label>
 <ErrorBox error={error}/><button className="btn" disabled={busy}>{busy?'Publicando…':'Publicar aviso y dar plazo'}</button></form></Modal>;
}
function PagoCobro({item,close}:{item:Cobro;close:()=>void}){
 const qc=useQueryClient(),[id]=useState(()=>crypto.randomUUID()),[busy,setBusy]=useState(false),[error,setError]=useState<unknown>(null);
 return <Modal title={`Confirmar pago · ${item.nombre}`} close={close} busy={busy}><p>Cuota con vencimiento el {fecha(item.ciclo!.vencimiento)}: <Cuota value={item.ciclo!.importe} moneda={item.ciclo!.moneda}/>.</p><Notice>Confirma la cuota completa después de comprobar el pago. Se creará el siguiente vencimiento mensual. Este registro no realiza un cargo, no emite una factura y no añade un movimiento bancario.</Notice><form onSubmit={async e=>{e.preventDefault();const d=new FormData(e.currentTarget);setBusy(true);setError(null);try{await apiPost(`/api/admin/cobros/${item.tenant_id}/pago`,{id,version:item.perfil!.version,ciclo_id:item.ciclo!.id,fecha:d.get('fecha'),referencia:d.get('referencia')});await qc.invalidateQueries({queryKey:['cobros']});close();}catch(err){setError(err);}finally{setBusy(false);}}}><div className="g-fields"><label>Fecha del pago<input name="fecha" type="date" required defaultValue={hoy()} max={hoy()}/></label><label>Referencia del pago<input name="referencia" maxLength={300}/></label></div><ErrorBox error={error}/><button className="btn" disabled={busy}>{busy?'Registrando…':'Confirmar cuota pagada'}</button></form></Modal>;
}

function useMiCobro(enabled:boolean,tenantId:string|null|undefined){return useQuery({queryKey:['mi-cobro',tenantId],queryFn:()=>api<{item:Cobro}>('/api/admin/cobros/mio'),enabled,refetchInterval:60000,retry:false});}
export function MisPagos(){const {data:me}=useMe();const q=useMiCobro(me?.role==='cliente'&&!MOBILE_PREVIEW,me?.tenantId);if(!me)return <p>Cargando…</p>;if(me.role!=='cliente')return <Navigate to="/cobros" replace/>;return <div className="gestion cobros"><h1>Mi cuota</h1><ErrorBox error={q.error}/>{q.data?<Card title={q.data.item.nombre}><p>{q.data.item.mensaje||'Aquí encontrarás tus próximas fechas de pago cuando Velai configure tu cuota.'}</p>{!q.data.item.mensaje&&q.data.item.perfil?.instrucciones?<p>{q.data.item.perfil.instrucciones}</p>:null}<Historial item={q.data.item}/></Card>:null}</div>;}
