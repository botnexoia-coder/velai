import {useEffect,useRef,useState} from 'react';
import {Link} from 'react-router';
import {useQuery} from '@tanstack/react-query';
import {api} from '../api/client';
import type {Cobro} from '../views/Cobros';
import '../views/cobros.css';
const fecha=(s:string|null|undefined)=>s?s.split('T')[0]!.split('-').reverse().join('/'):'Por configurar';
const estados:Record<string,string>={sin_gestion:'Validación mensual apagada',al_dia:'Al día',proximo:'Próximo vencimiento',vencido:'Pago vencido',suspendido:'Servicio suspendido'};
function useMiCobro(enabled:boolean,tenantId:string|null|undefined){return useQuery({queryKey:['mi-cobro',tenantId],queryFn:()=>api<{item:Cobro}>('/api/admin/cobros/mio'),enabled,refetchInterval:60000,retry:false});}
export function ClientBillingNotice({enabled,tenantId}:{enabled:boolean;tenantId:string|null|undefined}){const q=useMiCobro(enabled,tenantId);return enabled&&q.data?.item?.mensaje?<AvisoCobro item={q.data.item}/>:null;}
export function AvisoCobro({item,preview=false,onDismiss}:{item:Cobro;preview?:boolean;onDismiss?:()=>void}){
 const key=`velai-cobro:${item.tenant_id}:${item.ciclo?.id}:${item.ciclo?.vencimiento}:${item.estado}:${item.fase}:${item.suspension_origen}:${item.ciclo?.aviso_web_id}`;
 const [visto,setVisto]=useState<string|null>(null),[forzar,setForzar]=useState(false),ref=useRef<HTMLDialogElement>(null);
 // El acuse vive sólo en este acceso. Recargar o volver a iniciar sesión avisa de nuevo;
 // cambiar de sección o refrescar los datos no vuelve a interrumpir la navegación.
 const open=forzar||visto!==key;
 useEffect(()=>{const d=ref.current;if(!open||!d)return;const previous=document.activeElement as HTMLElement|null;try{d.showModal();}catch{d.setAttribute('open','');}d.focus({preventScroll:true});d.scrollTop=0;return()=>{try{d.close();}catch{d.removeAttribute('open');}previous?.focus();};},[open,key]);
 function close(){setVisto(key);setForzar(false);onDismiss?.();}
 return <>{!preview?<aside className="cobros-banner" role="status"><strong>{estados[item.estado]}</strong>{item.suspension_origen==='manual'?<span>Corte manual activo</span>:item.ciclo?<span>Pago: {fecha(item.ciclo.vencimiento)}{item.corte?` · Corte previsto: ${fecha(item.corte)}`:''}</span>:null}<button className="btn alt" onClick={()=>setForzar(true)}>Ver aviso de pago</button><Link to="/mis-pagos">Mi cuota</Link></aside>:null}{open?<dialog ref={ref} tabIndex={-1} className="cobros-popup" aria-label="Aviso de pago de Velai" onCancel={e=>{e.preventDefault();close();}}><span className="cobros-eyebrow">{preview?'Vista previa · Así lo ve el cliente':'Velai · Información de tu servicio'}</span><h2>{estados[item.estado]}</h2><p>{item.mensaje||'No hay avisos pendientes. El cliente puede utilizar su servicio con normalidad.'}</p>{item.ciclo&&item.perfil?.enabled&&item.suspension_origen!=='manual'?<div className="cobros-popup-fechas"><div><span>Fecha de pago</span><strong>{fecha(item.ciclo.vencimiento)}</strong></div>{item.corte?<div><span>Corte previsto</span><strong>{fecha(item.corte)}</strong></div>:null}{item.ciclo.importe!=null?<div><span>Cuota mensual</span><strong>{new Intl.NumberFormat('es-ES',{style:'currency',currency:item.ciclo.moneda}).format(item.ciclo.importe/100)}</strong></div>:null}</div>:null}<p className="cobros-popup-ayuda">Puedes cerrar este aviso y seguir consultando tu información. Si sigue pendiente, volverá a aparecer al entrar de nuevo.</p><button className="btn" onClick={close}>Entendido</button></dialog>:null}</>;
}
