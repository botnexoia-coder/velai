import {useEffect,useRef,useState} from 'react';
import {Link} from 'react-router';
import {useQuery} from '@tanstack/react-query';
import {api} from '../api/client';
import type {Cobro} from '../views/Cobros';
import '../views/cobros.css';
const fecha=(s:string|null|undefined)=>s?s.split('T')[0]!.split('-').reverse().join('/'):'Por configurar';
const estados:Record<string,string>={sin_gestion:'Sin gestión de cobro',al_dia:'Al día',proximo:'Próximo vencimiento',vencido:'Pago vencido',suspendido:'Suspendido por cobro'};
function useMiCobro(enabled:boolean,tenantId:string|null|undefined){return useQuery({queryKey:['mi-cobro',tenantId],queryFn:()=>api<{item:Cobro}>('/api/admin/cobros/mio'),enabled,refetchInterval:60000,retry:false});}
export function ClientBillingNotice({enabled,tenantId}:{enabled:boolean;tenantId:string|null|undefined}){const q=useMiCobro(enabled,tenantId);return enabled&&q.data?.item?.mensaje?<AvisoCobro item={q.data.item}/>:null;}
export function AvisoCobro({item}:{item:Cobro}){
 const key=`velai-cobro:${item.tenant_id}:${item.ciclo?.id}:${item.ciclo?.vencimiento}:${item.estado}:${item.fase}`;
 const [visto,setVisto]=useState<string|null>(null),[forzar,setForzar]=useState(false),ref=useRef<HTMLDialogElement>(null);
 let saved=false;try{saved=sessionStorage.getItem(key)==='1';}catch{/* El aviso sigue disponible sin almacenamiento. */}
 const open=forzar||(visto!==key&&!saved);
 useEffect(()=>{const d=ref.current;if(!open||!d)return;const previous=document.activeElement as HTMLElement|null;try{d.showModal();}catch{d.setAttribute('open','');}return()=>{try{d.close();}catch{d.removeAttribute('open');}previous?.focus();};},[open,key]);
 function close(){try{sessionStorage.setItem(key,'1');}catch{/* sólo esta sesión React */}setVisto(key);setForzar(false);}
 return <><aside className="cobros-banner" role="status"><strong>{estados[item.estado]}</strong><span>Pago: {fecha(item.ciclo?.vencimiento)} · Corte previsto: {fecha(item.corte)}</span><button className="btn alt" onClick={()=>setForzar(true)}>Ver aviso de pago</button><Link to="/mis-pagos">Mi cuota</Link></aside>{open?<dialog ref={ref} className="cobros-popup" aria-label="Aviso de pago de Velai" onCancel={e=>{e.preventDefault();close();}}><span className="cobros-eyebrow">Velai · Información de tu servicio</span><h2>{estados[item.estado]}</h2><p>{item.mensaje}</p><div className="cobros-popup-fechas"><div><span>Fecha de pago</span><strong>{fecha(item.ciclo?.vencimiento)}</strong></div><div><span>Corte previsto</span><strong>{fecha(item.corte)}</strong></div></div><button className="btn" autoFocus onClick={close}>Entendido</button></dialog>:null}</>;
}
