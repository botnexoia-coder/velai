import { useState, type FormEvent } from 'react';
import { MOBILE_PREVIEW, adminReadHref } from '../../mobilePreview';
import { Modal, Money, Notice, useGestion, useGuardar, str, type Documento } from './shared';
import { fechaMadrid } from './FacturaPrueba';
import type { Factura } from './Facturacion';

const errors:Record<string,string>={
 original_confirmacion_requerida:'Confirma que el original ya fue emitido fuera de Velai y que coincide con los datos del borrador.',
 original_numero_prueba:'Un número de muestra PR no es un número de factura real.',
 original_fecha_invalida:'Copia las fechas reales del original. La expedición no puede ser futura ni anterior a la operación.',
 archivo_demasiado_grande:'El PDF supera el máximo de 10 MB.',
 original_pdf_requerido:'Selecciona o adjunta el PDF original de la factura, no una copia de prueba.',
 original_pdf_no_disponible:'No se pudo verificar el archivo privado. Conserva el borrador y vuelve a adjuntar el original.',
 original_conflicto:'La factura cambió o el mismo original ya está vinculado a otra factura. Revisa antes de reintentar.',
 factura_externa_duplicada:'Ya hay una factura registrada con ese número, año y emisor. No se creará otra.',
 version_desactualizada:'El borrador cambió mientras lo estabas revisando. Cierra y vuelve a abrirlo.',
 original_solo_borrador:'Este borrador ya no está disponible para registrar el original.',
 entidad_fiscal_incompleta:'Completa el NIF y el domicilio fiscal de la sociedad antes de registrar el original.',
 original_externo_incompleto:'Completa primero los datos fiscales del cliente en el borrador.',
 documentos_no_configurados:'El almacenamiento privado no está configurado. No se ha registrado la factura.',
 network_failed:'No hemos podido confirmar el registro. Reintenta con el mismo documento y datos; no se duplicará.',
};

export function RegistrarOriginalFactura({factura:f,close}:{factura:Factura;close:()=>void}){
 const docs=useGestion<{items:Documento[];storage_ready?:boolean}>(`documentos?tipo=factura&objeto_id=${encodeURIComponent(f.id)}`);
 const save=useGuardar();
 const [file,setFile]=useState<File|null>(null),[uploadId,setUploadId]=useState(()=>crypto.randomUUID());
 const [selected,setSelected]=useState(''),[busy,setBusy]=useState(false),[dirty,setDirty]=useState(false),[error,setError]=useState<unknown>(null);
 const pdfs=docs.data?.items?.filter(d=>d.clase==='factura'&&d.mime==='application/pdf')??[];
 async function submit(e:FormEvent<HTMLFormElement>){
  e.preventDefault();e.stopPropagation();if(busy||MOBILE_PREVIEW)return;
  const data=new FormData(e.currentTarget);setError(null);
  if(!file&&!selected){setError(new Error('original_pdf_requerido'));return;}
  if(file&&file.size>10*1024*1024){setError(new Error('archivo_demasiado_grande'));return;}
  if(data.get('confirmado')!=='on'){setError(new Error('original_confirmacion_requerida'));return;}
  setBusy(true);
  try{
   let documento_id=selected;
   if(file){
    const form=new FormData();form.set('id',uploadId);form.set('tipo','factura');form.set('objeto_id',f.id);form.set('clase','factura');form.set('nombre',file.name);form.set('archivo',file);
    const uploaded=await save.mutateAsync({path:'documentos',body:form}) as {item:Documento};
    documento_id=uploaded.item.id;
    // Si la segunda petición falla, el documento permanece asociado al borrador
    // y el usuario puede reintentar sin subirlo ni crear otra factura.
    setSelected(documento_id);setFile(null);
   }
   await save.mutateAsync({path:`facturas/${f.id}/registrar-original`,body:{version:f.version,documento_id,numero:str(data,'numero'),fecha_emision:str(data,'fecha_emision'),fecha_operacion:str(data,'fecha_operacion'),proveedor_emision:str(data,'proveedor_emision'),confirmado:true}});
   close();
  }catch(err){setError(err);}finally{setBusy(false);}
 }
 return <Modal title="Registrar factura definitiva emitida fuera de Velai" close={close} busy={busy} dirty={dirty}>
  <Notice>Emite primero la factura con tu sistema de facturación fiscal. Este paso solo conserva ese original en el mismo borrador: no expide una factura, no asigna un número, no registra un cobro ni presenta impuestos.</Notice>
  <p><strong>{f.contraparte_nombre||'Cliente pendiente'}</strong> · <Money value={f.total} moneda={f.moneda}/>{f.serie_borrador?` · Serie prevista ${f.serie_borrador} (no reservada)`:''}</p>
  {f.cuenta_cobro?<p>IBAN previsto en el borrador: <strong>{f.cuenta_cobro.iban.match(/.{1,4}/g)?.join(' ')}</strong>. Comprueba que coincide en el original externo.</p>:null}
  <form onSubmit={e=>void submit(e)} onChange={()=>setDirty(true)}><fieldset disabled={busy||MOBILE_PREVIEW}>
   <div className="g-fields">
    <label>Número exacto del original<input name="numero" maxLength={100} required autoComplete="off" placeholder="Copia el número ya asignado fuera de Velai"/></label>
    <label>Fecha real de expedición del original<input name="fecha_emision" type="date" min="2000-01-01" max={fechaMadrid()} required/><small>No copies la fecha prevista del borrador si la factura se expidió después.</small></label>
    <label>Fecha de operación<input name="fecha_operacion" type="date" defaultValue={f.fecha_operacion??''} min="2000-01-01" max={fechaMadrid()} required/></label>
    <label>Programa o medio que emitió el original<input name="proveedor_emision" maxLength={100} required/></label>
   </div>
   {pdfs.length>0?<label className="fiscal-full-label">PDF original ya adjunto<select value={selected} onChange={e=>{setSelected(e.target.value);setFile(null);}}><option value="">Seleccionar PDF</option>{pdfs.map(d=><option key={d.id} value={d.id}>{d.nombre}</option>)}</select></label>:null}
   {selected?<p><a href={adminReadHref(`/api/admin/gestion/documentos/${encodeURIComponent(selected)}/archivo`)} target="_blank" rel="noreferrer">Revisar el PDF seleccionado</a></p>:null}
   <label className="g-file">{pdfs.length?'O adjunta otro PDF original':'Adjuntar PDF original · máximo 10 MB'}<input type="file" name="archivo" accept="application/pdf,.pdf" required={!selected&&!file} onChange={e=>{const next=e.target.files?.[0]??null;setFile(next);if(next)setSelected('');setUploadId(crypto.randomUUID());}}/></label>
   <label className="fiscal-transfer-checkbox"><input type="checkbox" name="confirmado" required/> Confirmo que este PDF es la factura original ya expedida fuera de Velai y que su número, fechas, cliente e importes coinciden con el registro. No contiene marca de BORRADOR ni PRUEBA, ni es una copia PR.</label>
  </fieldset>
  {docs.error?<p role="alert" className="g-error">No se pudieron consultar los documentos adjuntos.</p>:null}
  {error?<p role="alert" className="g-error">{errors[error instanceof Error?error.message:String(error)]||'No se pudo registrar el original. Revisa el archivo y los datos.'}</p>:null}
  <div className="g-form-actions"><button className="btn" disabled={busy||MOBILE_PREVIEW||docs.isPending}>{busy?'Registrando el original…':'Registrar original externo'}</button></div>
  <Notice>Conservaremos el PDF privado y la factura quedará pendiente de revisión fiscal. El registro no sustituye al sistema que emitió el original.</Notice>
  </form>
 </Modal>;
}
