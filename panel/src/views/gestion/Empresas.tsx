import { useState } from 'react';
import { ErrorBox, FormModal, Notice, opt, str, useGestion, useGuardar, type Field } from './shared';
import { MOBILE_PREVIEW } from '../../mobilePreview';

type RolEmpresa='cliente'|'proveedor'|'ambos'|'sin_clasificar';
type DireccionEmpresa='cliente'|'proveedor';
interface Empresa {id:string;nombre:string;rol?:RolEmpresa;nif?:string|null;direccion?:string|null;version?:number;contacto_nombre?:string|null;contacto_telefono?:string|null}
const roles:Record<RolEmpresa,string>={cliente:'Cliente',proveedor:'Proveedor',ambos:'Cliente y proveedor',sin_clasificar:'Sin clasificar'};
const roleOf=(company:Empresa)=>company.rol??'sin_clasificar';
const matchesRole=(company:Empresa,rol:DireccionEmpresa)=>roleOf(company)===rol||roleOf(company)==='ambos';
const asNewRole=(company:Empresa,rol:DireccionEmpresa)=>matchesRole(company,rol)||roleOf(company)==='sin_clasificar';
const rolLabel=(rol:DireccionEmpresa)=>rol==='cliente'?'Cliente':'Proveedor';
const canon=(value:string)=>value.toLocaleLowerCase('es');
export function CompanyField({name='proveedor',label='Proveedor',value,required=false}:{name?:string;label?:string;value?:string|null;required?:boolean}){
 const query=useGestion<{items:Empresa[]}>('terceros'),save=useGuardar();
 const [selected,setSelected]=useState(value||''),[adding,setAdding]=useState(false);
 const companies=(query.data?.items||[]).filter(c=>asNewRole(c,'proveedor'));
 const chosen=companies.find(c=>c.nombre.toLocaleLowerCase('es')===selected.toLocaleLowerCase('es'))?.nombre||selected;
 return <div className="g-buyers"><label>{label}<select name={name} value={chosen} required={required} onChange={e=>setSelected(e.target.value)}><option value="">Seleccionar empresa</option>{chosen&&!companies.some(c=>c.nombre===chosen)?<option value={chosen}>{chosen}</option>:null}{companies.map(c=><option key={c.id} value={c.nombre}>{c.nombre}</option>)}</select></label><button type="button" className="btn alt" onClick={()=>setAdding(true)}>Añadir empresa al catálogo</button><small>Elige una empresa existente. Si falta, añádela una sola vez al catálogo.</small><ErrorBox error={query.error}/>{adding?<FormModal title="Añadir empresa al catálogo" close={()=>setAdding(false)} fields={[{name:'nombre',label:'Nombre de la empresa',required:true}]} submit={async(d,id)=>{const result=await save.mutateAsync({path:'terceros',body:{id,nombre:str(d,'nombre')}}) as {item:Empresa};setSelected(result.item.nombre);}}><Notice>Se añade un proveedor o cliente externo. No crea otra entidad emisora, gasto ni pago.</Notice></FormModal>:null}</div>;
}

function FichaEmpresa({company,role,close,selected}:{company?:Empresa;role?:DireccionEmpresa;close:()=>void;selected?:(company:Empresa)=>void}){
 const save=useGuardar();
 const allowed:RolEmpresa[]=role?[role,'ambos']:['cliente','proveedor','ambos','sin_clasificar'];
 const initial=company?roleOf(company):role??'cliente';
 const fields:Field[]=[
  ...(!company?[{name:'nombre',label:'Razón social',required:true}]:[]),
  {name:'rol',label:'Tipo de relación',value:initial,options:allowed.map(value=>({value,label:roles[value]}))},
  {name:'nif',label:'NIF o identificación fiscal',value:company?.nif},
  {name:'direccion',label:'Domicilio fiscal',type:'textarea',value:company?.direccion},
  {name:'contacto_nombre',label:'Persona de contacto (opcional)',value:company?.contacto_nombre},
  {name:'contacto_telefono',label:'Teléfono de contacto (opcional)',type:'tel',value:company?.contacto_telefono},
 ];
 return <FormModal title={company?`Editar ficha · ${company.nombre}`:role?`Añadir ${role==='cliente'?'cliente':'proveedor'}`:'Añadir cliente o proveedor'} close={close} label="Guardar ficha" fields={fields} submit={async(d,id)=>{
  const facts={rol:str(d,'rol'),nif:opt(d,'nif'),direccion:opt(d,'direccion'),contacto_nombre:opt(d,'contacto_nombre'),contacto_telefono:opt(d,'contacto_telefono')};
  const result=await save.mutateAsync(company?{path:`terceros/${company.id}`,method:'PATCH',body:{...facts,version:company.version}}:{path:'terceros',body:{...facts,id,nombre:str(d,'nombre')}}) as {item:Empresa};
  selected?.(result.item);
 }}><Notice>La persona de contacto y su teléfono se quedan en esta ficha y no salen en la factura. Guardarla no modifica facturas anteriores ni registra un pago.</Notice></FormModal>;
}

export function CatalogoContrapartes(){
 const query=useGestion<{items:Empresa[]}>('terceros');
 const [role,setRole]=useState<'todos'|'sin_clasificar'|DireccionEmpresa>('todos'),[search,setSearch]=useState('');
 const [editor,setEditor]=useState<'nuevo'|Empresa|null>(null);
 const normalized=canon(search.trim());
 const items=(query.data?.items||[]).filter(company=>
  (role==='todos'||(role==='sin_clasificar'?roleOf(company)===role:matchesRole(company,role)))
  && (!normalized||canon(company.nombre).includes(normalized)||canon(company.nif||'').includes(normalized)));
 return <section aria-label="Catálogo de clientes y proveedores" className="fiscal-company-catalog">
  <div className="g-fields">
   <label>Buscar por razón social o NIF<input value={search} onChange={e=>setSearch(e.target.value)}/></label>
   <label>Tipo de tercero<select value={role} onChange={e=>setRole(e.target.value as typeof role)}>
    <option value="todos">Todos</option><option value="cliente">Clientes</option><option value="proveedor">Proveedores</option><option value="sin_clasificar">Sin clasificar</option>
   </select></label>
  </div>
  <div className="g-inline"><button type="button" className="btn alt" onClick={()=>setEditor('nuevo')} disabled={MOBILE_PREVIEW}>Añadir cliente o proveedor</button></div>
  <ErrorBox error={query.error}/>
  {query.isPending?<p role="status">Cargando catálogo…</p>:items.length?
  <div className="fiscal-company-list"><table><caption className="fiscal-sr-only">Fichas de clientes y proveedores</caption><thead><tr><th>Razón social</th><th>Tipo</th><th>NIF</th><th>Domicilio fiscal</th><th><span className="fiscal-sr-only">Acciones</span></th></tr></thead><tbody>
   {items.map(company=><tr key={company.id}><th scope="row">{company.nombre}</th><td>{roles[roleOf(company)]}</td><td>{company.nif||'Pendiente'}</td><td>{company.direccion||'Pendiente'}</td><td><button type="button" className="btn alt" disabled={MOBILE_PREVIEW} aria-label={`Editar ficha de ${company.nombre}`} onClick={()=>setEditor(company)}>Editar ficha</button></td></tr>)}
  </tbody></table></div>:<p className="g-empty">No hay empresas con estos filtros.</p>}
  <p className="fiscal-help">Las empresas antiguas sin ficha aparecen como «Sin clasificar». Puedes completar sus datos sin cambiar ninguna factura ya guardada.</p>
  {editor?<FichaEmpresa company={editor==='nuevo'?undefined:editor} role={editor==='nuevo'&&(role==='cliente'||role==='proveedor')?role:undefined} close={()=>setEditor(null)}/>:null}
 </section>;
}

export function SelectorContraparte({role,initial,locked=false,onChange}:{role:DireccionEmpresa;initial?:{nombre:string|null;nif:string|null;direccion:string|null};locked?:boolean;onChange:()=>void}){
 const query=useGestion<{items:Empresa[]}>('terceros');
 const [selected,setSelected]=useState(initial?.nombre||'');
 const [nif,setNif]=useState(initial?.nif||''),[address,setAddress]=useState(initial?.direccion||'');
 const [add,setAdd]=useState(false);
 const available=(query.data?.items||[]).filter(c=>asNewRole(c,role));
 const known=available.find(c=>c.nombre===selected);
 const normal=available.filter(c=>roleOf(c)!=='sin_clasificar'),legacy=available.filter(c=>roleOf(c)==='sin_clasificar');
 // No aplica efectos al cargar el catálogo. Las facturas existentes conservan la
 // instantánea ya escrita; sólo cambia la ficha al elegir otra empresa o darla de alta.
 function choose(company:Empresa|undefined){
  setSelected(company?.nombre||'');setNif(company?.nif||'');setAddress(company?.direccion||'');onChange();
 }
 return <div className="fiscal-company-picker">
  <div className="g-buyers"><label>{rolLabel(role)}<select aria-label={rolLabel(role)} name="contraparte_nombre" value={known?.nombre||selected} disabled={locked} onChange={e=>choose(available.find(c=>c.nombre===e.target.value))}>
   <option value="">Seleccionar {role}</option>
   {selected&&!known?<option value={selected}>{selected} · ficha guardada</option>:null}
   {normal.length?<optgroup label={role==='cliente'?'Clientes':'Proveedores'}>{normal.map(c=><option key={c.id} value={c.nombre}>{c.nombre}</option>)}</optgroup>:null}
   {legacy.length?<optgroup label="Sin clasificar">{legacy.map(c=><option key={c.id} value={c.nombre}>{c.nombre}</option>)}</optgroup>:null}
  </select></label>
  <button type="button" className="btn alt" disabled={locked||MOBILE_PREVIEW} onClick={()=>setAdd(true)}>Añadir {role==='cliente'?'nuevo cliente':'nuevo proveedor'}</button>
  </div>
  <div className="g-fields"><label>NIF o identificación fiscal<input name="contraparte_nif" value={nif} disabled={locked} onChange={e=>{setNif(e.target.value);onChange();}} maxLength={50}/></label>
  <label>Domicilio fiscal<input name="contraparte_direccion" value={address} disabled={locked} onChange={e=>{setAddress(e.target.value);onChange();}} maxLength={500}/></label></div>
  <small className="fiscal-help">La ficha rellena estos campos al seleccionar. Editarlos aquí sólo cambia esta factura.</small>
  <ErrorBox error={query.error}/>
  {add?<FichaEmpresa role={role} close={()=>setAdd(false)} selected={choose}/>:null}
 </div>;
}
