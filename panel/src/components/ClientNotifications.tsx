import {useEffect,useRef,useState} from 'react';
import {useNavigate} from 'react-router';
import {useMutation,useQuery,useQueryClient} from '@tanstack/react-query';
import {api,apiPost} from '../api/client';
import {IcoBell} from './icons';
import './client-notifications.css';

export type ClientNotice={id:string;tipo:'lead'|'conversacion'|'cita'|'calendario'|'cobro';titulo:string;detalle:string;fecha:string;url:string;leida:boolean};
type Feed={items:ClientNotice[];sin_leer:number;limite:number;ventana_dias:number};
const fecha=(value:string)=>{if(/^\d{4}-\d{2}-\d{2}$/.test(value))return value.split('-').reverse().join('/');try{return new Intl.DateTimeFormat('es-ES',{dateStyle:'short',timeStyle:'short'}).format(new Date(value));}catch{return 'Fecha no disponible';}};

export function ClientNotifications({tenantId,email}:{tenantId:string;email:string}){
 const key=['notificaciones-cliente',tenantId,email],qc=useQueryClient(),navigate=useNavigate();
 const [open,setOpen]=useState(false),[error,setError]=useState(false),dialog=useRef<HTMLDialogElement>(null),button=useRef<HTMLButtonElement>(null);
 const q=useQuery({queryKey:key,queryFn:()=>api<Feed>('/api/admin/notificaciones'),refetchInterval:30000,refetchIntervalInBackground:false,retry:false});
 const read=useMutation({mutationFn:(ids:string[])=>apiPost<{leidas:string[]}>('/api/admin/notificaciones/leidas',{ids}),
  onMutate:async()=>{setError(false);await qc.cancelQueries({queryKey:key});},
  onSuccess:(data)=>{const seen=new Set(data.leidas);qc.setQueryData<Feed>(key,old=>{if(!old)return old;const items=old.items.map(x=>seen.has(x.id)?{...x,leida:true}:x);return{...old,items,sin_leer:items.filter(x=>!x.leida).length};});void qc.invalidateQueries({queryKey:key});},
  onError:()=>{setError(true);void qc.invalidateQueries({queryKey:key});}});
 useEffect(()=>{const d=dialog.current;if(!open||!d)return;try{d.showModal();}catch{d.setAttribute('open','');}d.focus({preventScroll:true});return()=>{try{d.close();}catch{d.removeAttribute('open');}button.current?.focus();};},[open]);
 const count=q.data?.sin_leer||0,unread=q.data?.items.filter(x=>!x.leida).map(x=>x.id)||[];
 async function abrir(item:ClientNotice){try{if(!item.leida)await read.mutateAsync([item.id]);}catch{/* Abrir el recurso sigue disponible aunque no se guarde el acuse. */}setOpen(false);navigate(item.url);}
 return <div className="client-notifications-bar"><button ref={button} className="client-notifications-bell" type="button" aria-label={`Notificaciones${count?` · ${count} sin leer`:''}${q.isError?' · No se pudieron actualizar':''}`} aria-haspopup="dialog" aria-expanded={open} onClick={()=>setOpen(true)}><IcoBell/><span>Notificaciones</span>{count?<b aria-hidden="true">{count}</b>:null}{q.isError?<span title="No se pudieron actualizar">!</span>:null}</button>
 {open?<dialog ref={dialog} tabIndex={-1} className="client-notifications-dialog" aria-labelledby="client-notifications-title" onCancel={e=>{e.preventDefault();setOpen(false);}}><header><h2 id="client-notifications-title">Notificaciones</h2><button className="btn alt btnsm" onClick={()=>setOpen(false)}>Cerrar</button></header>
 <div className="client-notifications-tools"><span>{count} sin leer</span><button className="btn alt btnsm" disabled={!unread.length||read.isPending} onClick={()=>read.mutate(unread)}>Marcar todas como leídas</button></div>
 {q.isPending?<p role="status">Cargando notificaciones…</p>:null}
 {q.isError?<p role="alert">No se pudieron actualizar las notificaciones. <button className="btn alt btnsm" onClick={()=>void q.refetch()}>Reintentar</button></p>:null}
 {error?<p role="alert">No se pudo guardar la lectura. Puedes reintentarlo.</p>:null}
 {q.data&&!q.data.items.length?<p className="client-notifications-empty">No tienes notificaciones recientes.</p>:null}
 <ul>{q.data?.items.map(item=><li key={item.id}><button className={`client-notification ${item.leida?'leida':''} ${item.tipo}`} disabled={read.isPending} onClick={()=>void abrir(item)}><span className="client-notification-dot" aria-label={item.leida?'Leída':'Sin leer'}/><span><strong>{item.titulo}</strong><p>{item.detalle}</p><time dateTime={item.fecha}>{fecha(item.fecha)}</time></span></button></li>)}</ul>
 <footer>Últimas {q.data?.limite||50} notificaciones de actividad, hasta 30 días. Los cobros vencidos permanecen hasta registrar el pago.</footer>
 </dialog>:null}</div>;
}
