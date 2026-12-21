import {useState,type FormEvent} from 'react';
import {MOBILE_PREVIEW} from '../../mobilePreview';
import {ErrorBox,Modal,useGestion,useGuardar,type Cuenta} from './shared';

export type CobroUso='principal'|'prestamo';
export type CobroRef={uso:CobroUso;version:number};
export type CobroBorrador=CobroRef&{iban:string;nombre:string};
type Opcion=CobroRef&{nombre:string;cuenta_id:string|null;ultimos4:string|null;disponible:boolean};
const route='cuentas-cobro-factura';
const labels={principal:'Cuenta VELAI',prestamo:'Cuenta del préstamo'};
const key=(r:CobroRef)=>r.uso+':'+r.version;
const useOpciones=(entidad:string)=>useGestion<{items:Opcion[];cuentas_prestamo_comun?:string[]}>(route+'?'+new URLSearchParams({entidad_id:entidad}));

export function SelectorCuentaCobro({entidad,value,saved,onChange}:{entidad:string;value:CobroRef|null;saved?:CobroBorrador|null;onChange:(v:CobroRef|null)=>void}){
 const query=useOpciones(entidad);
 const options=query.data?.items??[];
 const archived=saved&&!options.some(o=>o.disponible&&key(o)===key(saved));
 return <section><label className="fiscal-full-label">Transferencia · cuenta de cobro (opcional)
 <select value={value?key(value):''} onChange={e=>{
    const v=e.target.value;
    const o=options.find(o=>o.disponible&&key(o)===v);
    onChange(o?{uso:o.uso,version:o.version}:saved&&key(saved)===v?{uso:saved.uso,version:saved.version}:null);
 }}>
  <option value="">Sin datos de transferencia</option>
  {archived?<option value={key(saved)}>{saved.nombre} · copia guardada · •••• {saved.iban.slice(-4)}</option>:null}
  {(['principal','prestamo'] as const).map(uso=>{const o=options.find(o=>o.uso===uso);return <option key={uso} value={o?.disponible?key(o):uso} disabled={!o?.disponible}>{labels[uso]}{uso==='principal'?' · principal':' · alternativa manual'}{o?.disponible?' · •••• '+o.ultimos4:' · no disponible'}</option>;})}
 </select></label><p className="fiscal-help">Solo se imprime el IBAN de la cuenta elegida. No se asigna ninguna automáticamente.</p><ErrorBox error={query.error}/></section>;
}

export function ConfigurarCuentasCobro({entidad,cuentas}:{entidad:string;cuentas:Cuenta[]}){
 const q=useOpciones(entidad);const [editing,setEditing]=useState<Opcion|null>(null);
 return <><div className="g-inline">{q.data?.items?.map(o=><button type="button" className="btn alt" key={o.uso} disabled={MOBILE_PREVIEW} onClick={()=>setEditing(o)}>{o.nombre} · {o.disponible?'•••• '+o.ultimos4:'no disponible'}</button>)}</div>
 <p className="fiscal-help">La cuenta VELAI es la principal. Usa la del préstamo solo si decides seleccionarla para ese borrador.</p><ErrorBox error={q.error}/>
 {editing?<ConfigForm entidad={entidad} option={editing} cuentas={cuentas.filter(c=>c.moneda==='EUR'&&(c.entidad_id===entidad||(editing.uso==='prestamo'&&q.data?.cuentas_prestamo_comun?.includes(c.id))))} close={()=>setEditing(null)} done={()=>{setEditing(null);void q.refetch();}}/>:null}</>;
}
function ConfigForm({entidad,option,cuentas,close,done}:{entidad:string;option:Opcion;cuentas:Cuenta[];close:()=>void;done:()=>void}){
 const save=useGuardar(), [error,setError]=useState<unknown>(null),[cuenta,setCuenta]=useState(option.cuenta_id||'');
 async function submit(e:FormEvent<HTMLFormElement>){
  e.preventDefault(); const f=new FormData(e.currentTarget);
  try {
   await save.mutateAsync({path:route,method:'PUT',body:{entidad_id:entidad,cuenta_id:cuenta,uso:option.uso,version:option.version,iban:String(f.get('iban')||'').trim()||null,activa:f.get('activa')==='on'}});
   done();
  } catch(e){setError(e);}
 }
 return <Modal title={option.nombre} close={close}><form onSubmit={submit}>
  <label className="fiscal-full-label">{option.uso==='prestamo'?'Cuenta EUR del préstamo':'Cuenta EUR del emisor'}<select required value={cuenta} onChange={e=>setCuenta(e.target.value)}><option value="">Elige una cuenta existente</option>{cuentas.map(c=><option key={c.id} value={c.id}>{c.nombre}{c.entidad_id!==entidad?' · alternativa de promotores':''}</option>)}</select></label>
  <label className="fiscal-full-label">IBAN español<input name="iban" type="text" autoComplete="off" maxLength={42} required={!option.ultimos4||cuenta!==option.cuenta_id} placeholder={option.ultimos4?'•••• '+option.ultimos4:'Introduce el IBAN verificado'}/></label>
  <label className="fiscal-transfer-checkbox"><input type="checkbox" name="activa" defaultChecked={option.disponible}/> Habilitar para seleccionar en borradores</label>
  <p className="fiscal-help">{option.uso==='prestamo'?'La cuenta común conserva su titularidad y movimientos; solo se habilita como referencia de cobro. ':''}No modifica borradores ya guardados ni realiza ningún cobro.</p>
  <ErrorBox error={error}/><button type="submit" className="btn" disabled={save.isPending}>Guardar configuración</button>
 </form></Modal>;
}
