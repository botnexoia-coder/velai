import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import { ConfirmarHost } from '../../components/Confirmar';
import { Facturacion, parseMinor, type Factura } from './Facturacion';
import type {Documento} from './shared';
const E='00000000-0000-4000-8000-000000000001',F='00000000-0000-4000-8000-000000000002';
const factura:Factura={id:F,entidad_id:E,moneda:'EUR',negocio:'velai',tipo:'recibida',estado:'registrada',origen:'externa',clase:'ordinaria',tratamiento_fiscal:'general',contraparte_nombre:'Proveedor de ejemplo',contraparte_nif:'NIF-EJEMPLO',contraparte_direccion:'Domicilio de ejemplo',numero:'ORIGINAL-1',fecha_emision:'2026-10-09',fecha_operacion:'2026-10-09',fecha_recepcion:'2026-10-09',compra_id:null,proveedor_emision:null,nota:null,nota_fiscal:null,rectifica_id:null,correccion_de:null,motivo_correccion:null,base:10000,iva:2100,retencion:0,total:12100,iva_deducible:0,lineas:[{descripcion:'Servicio de prueba',cantidad:'1',precio_unitario:10000,descuento:0,iva_bp:2100,retencion_bp:0,base:10000,iva:2100,retencion:0,total:12100}],documentos_count:1,originales_count:1,version:2,revision:null,snapshot:null};
function mount({path='/facturacion',item=factura,socio=true,failFirst=false,active=true,cuentas:cuentasData=[] as Array<{id:string;nombre:string;entidad_id:string;moneda:string}>,comunes=[] as string[],includePromotores=false,documents=[] as Documento[]}={}){
 const calls:{path:string;method:string;body?:Record<string,unknown>}[]=[];let writes=0;let saved=item;const docs=[...documents];
 const terceros=[
  {id:'c',nombre:'Cliente de demostración',rol:'cliente',nif:'QA111',direccion:'Domicilio cliente',contacto_nombre:'Contacto que no sale',contacto_telefono:'99999',version:1},
  {id:'p',nombre:'Proveedor de demostración',rol:'proveedor',nif:'QA222',direccion:'Domicilio proveedor',contacto_nombre:'',contacto_telefono:'',version:1},
  {id:'v',nombre:'Empresa antigua',rol:'sin_clasificar',nif:'',direccion:'',contacto_nombre:'',contacto_telefono:'',version:1},
 ];
 vi.stubGlobal('fetch',vi.fn(async(input:string,init?:RequestInit)=>{const u=new URL(String(input),'https://panel.test'),method=init?.method||'GET',body=init?.body instanceof FormData?Object.fromEntries(init.body.entries()):init?.body?JSON.parse(String(init.body)):undefined;calls.push({path:u.pathname+u.search,method,body});
 if(u.pathname.endsWith('/terceros')){
  if(method==='POST'){const item={...body,version:1};terceros.push(item as typeof terceros[number]);return Response.json({item});}
  return Response.json({items:terceros});
 }
 if(u.pathname.endsWith('/vista-previa'))return Response.json({item:{
   ...saved,...body,base:50000,iva:10500,retencion:0,total:60500,lineas:[{...factura.lineas[0],...body.lineas[0],base:50000,iva:10500,total:60500}],
  },emisor:{nombre:'Velai demo',nif:null,direccion:null}});
 if(u.pathname.endsWith('/cuentas-cobro-factura')&&method==='GET')return Response.json({items:[{uso:'principal',nombre:'Cuenta VELAI',cuenta_id:null,version:0,ultimos4:null,disponible:false},{uso:'prestamo',nombre:'Cuenta del préstamo',cuenta_id:null,version:0,ultimos4:null,disponible:false}],cuentas_prestamo_comun:comunes});
 if(u.pathname.endsWith('/series-factura')&&method==='GET'){
  const year=u.searchParams.get('ejercicio');
  return Response.json({items:[
   {prefijo:'ALQ',nombre:'Alquileres',clase:'ordinaria',estado:'propuesta',siguiente:`ALQ-${year}-001`},
   {prefijo:'PR',nombre:'Pruebas internas',clase:'prueba',estado:'prueba',siguiente:`PR-${year}-001`},
  ]});
 }
 if(u.pathname.endsWith('/documentos')){
  if(method==='POST'){const item={id:body.id,nombre:body.nombre,clase:body.clase,mime:'application/pdf',bytes:10,created_at:'2026-12-21',created_by:'qa'};docs.push(item);saved={...saved,documentos_count:docs.length,originales_count:docs.length};return Response.json({item});}
  return Response.json({items:docs});
 }
 if(u.pathname.endsWith('/registrar-original')&&method==='POST'){
  saved={...saved,estado:'registrada',origen:'externa',numero:body.numero,fecha_emision:body.fecha_emision,fecha_operacion:body.fecha_operacion,proveedor_emision:body.proveedor_emision,serie_borrador:null,cuenta_cobro:null,pago_transferencia:0,version:saved.version+1};return Response.json({item:saved});
 }
 if(method!=='GET'){if(failFirst&&++writes===1)return Response.json({error:'network_failed'},{status:503});saved={...saved,...body,id:body.id||saved.id};return Response.json({item:saved});}
 if(u.pathname==='/api/admin/me')return Response.json({role:socio?'velai':'cliente',socio});
 if(u.pathname.endsWith('/catalogos'))return Response.json({entidades:[...(includePromotores?[{id:'promotores',nombre:'Promotores de Velai',tipo:'promotores',nif:null,direccion:null,estado:'pendiente',version:1}]:[]),{id:E,nombre:'Velai provisional',tipo:'sociedad',nif:active?'NIF-VELAI':null,direccion:active?'Dirección Velai':null,estado:active?'activa':'pendiente',version:1}],cuentas:cuentasData,socios:[],negocios:['velai','coches','dialogos','comun']});
 if(u.pathname.endsWith('/documentos')||u.pathname.endsWith('/compras'))return Response.json({items:[]});
 if(u.pathname.endsWith('/facturas'))return Response.json({items:[saved],nextCursor:null});if(u.pathname.includes('/facturas/'))return Response.json({item:saved});return Response.json({});}));
 const client=new QueryClient({defaultOptions:{queries:{retry:false},mutations:{retry:false}}});render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[path]}><Routes><Route path="/facturacion" element={<Facturacion/>}/><Route path="/" element={<h1>Inicio</h1>}/></Routes><ConfirmarHost/></MemoryRouter></QueryClientProvider>);return{user:userEvent.setup(),calls};
}
afterEach(()=>vi.unstubAllGlobals());
it('bloquea al cliente sin consultar gestión',async()=>{const {calls}=mount({socio:false});await screen.findByRole('heading',{name:'Inicio'});expect(calls.some(c=>c.path.includes('/gestion/'))).toBe(false);});
it('guarda borrador con importe exacto, IVA pendiente y sin número fiscal',async()=>{const {user,calls}=mount({active:false});await user.click(await screen.findByRole('button',{name:'Preparar borrador'}));const d=within(screen.getByRole('dialog',{name:'Preparar borrador'}));await user.type(d.getByLabelText('Descripción'),'Mantenimiento');await user.type(d.getByLabelText('Precio línea 1 (EUR)'),'100,25');expect(d.getByLabelText('IVA línea 1 (%)')).toHaveValue('');await user.click(d.getByRole('button',{name:'Guardar borrador'}));await waitFor(()=>expect(calls.some(c=>c.method==='POST')).toBe(true));expect(calls.find(c=>c.method==='POST')?.body).toMatchObject({entidad_id:E,origen:'borrador',estado:'borrador',numero:null,tratamiento_fiscal:'pendiente',lineas:[{precio_unitario:10025,iva_bp:null,retencion_bp:0,cantidad:'1'}]});});
it('conserva datos e identificador al reintentar un fallo',async()=>{const {user,calls}=mount({failFirst:true});await user.click(await screen.findByRole('button',{name:'Preparar borrador'}));const d=within(screen.getByRole('dialog',{name:'Preparar borrador'}));await user.type(d.getByLabelText('Descripción'),'Servicio conservado');await user.type(d.getByLabelText('Precio línea 1 (EUR)'),'55');await user.click(d.getByRole('button',{name:'Guardar borrador'}));expect(await d.findByRole('alert')).toHaveTextContent('Tus datos siguen aquí');expect(d.getByLabelText('Descripción')).toHaveValue('Servicio conservado');await user.click(d.getByRole('button',{name:'Guardar borrador'}));await waitFor(()=>expect(calls.filter(c=>c.method==='POST')).toHaveLength(2));const w=calls.filter(c=>c.method==='POST');expect(w[0]?.body?.id).toBe(w[1]?.body?.id);});
it('envía el filtro de recibidas al servidor antes de paginar',async()=>{const {user,calls}=mount();await screen.findByRole('button',{name:'Registrar factura externa'});await user.selectOptions(screen.getByLabelText('Tipo de factura'),'recibida');await waitFor(()=>expect(calls.some(c=>c.path.includes('/facturas?')&&c.path.includes('tipo=recibida'))).toBe(true));});
it('un justificante sin original no habilita la validación',async()=>{mount({path:`/facturacion?factura=${F}`,item:{...factura,originales_count:0}});const d=within(await screen.findByRole('dialog',{name:'Factura ORIGINAL-1'}));expect(d.getByRole('button',{name:'Revisar y validar'})).toBeDisabled();expect(d.getByText(/tipo de documento «Factura»/)).toBeInTheDocument();});
it('la revisión inicia deducción cero y exige un fundamento',async()=>{const {user,calls}=mount({path:`/facturacion?factura=${F}`});await user.click(await screen.findByRole('button',{name:'Revisar y validar'}));const d=within(screen.getByRole('dialog',{name:'Validar el original y su tratamiento fiscal'}));expect(d.getByLabelText(/IVA deducible revisado/)).toHaveValue('0');await user.type(d.getByLabelText('Qué se revisó y fundamento de la deducción'),'Original revisado; deducción pendiente.');await user.click(d.getByRole('button',{name:'Confirmar revisión'}));await waitFor(()=>expect(calls.some(c=>c.path.endsWith('/validar'))).toBe(true));expect(calls.find(c=>c.path.endsWith('/validar'))?.body).toMatchObject({version:2,iva_deducible:0,revision:'Original revisado; deducción pendiente.'});});
it('una validada se corrige sin modificar la identidad del original',async()=>{const {user,calls}=mount({path:`/facturacion?factura=${F}`,item:{...factura,estado:'validada'}});await user.click(await screen.findByRole('button',{name:'Preparar corrección interna'}));const d=within(screen.getByRole('dialog',{name:'Preparar corrección interna'}));expect(d.getByLabelText('Número exacto del original')).toBeDisabled();await user.type(d.getByLabelText('Motivo de la corrección interna'),'Corregir importe transcrito.');await user.clear(d.getByLabelText('Precio línea 1 (EUR)'));await user.type(d.getByLabelText('Precio línea 1 (EUR)'),'90');await user.click(d.getByRole('button',{name:'Guardar corrección interna'}));await waitFor(()=>expect(calls.some(c=>c.path.endsWith('/corregir'))).toBe(true));expect(calls.find(c=>c.path.endsWith('/corregir'))?.body).toMatchObject({numero:'ORIGINAL-1',contraparte_nif:'NIF-EJEMPLO',fecha_emision:'2026-10-09',version:2,motivo:'Corregir importe transcrito.',lineas:[{precio_unitario:9000}]});expect(calls.some(c=>c.method==='PATCH')).toBe(false);});
it('REBU conserva precio final sin proponer desglose de IVA',async()=>{const {user,calls}=mount();await user.click(await screen.findByRole('button',{name:'Preparar borrador'}));const d=within(screen.getByRole('dialog',{name:'Preparar borrador'}));await user.selectOptions(d.getByLabelText('Tratamiento fiscal'),'rebu');expect(d.getByLabelText('IVA línea 1 (%)')).toBeDisabled();await user.type(d.getByLabelText('Descripción'),'Vehículo usado');await user.type(d.getByLabelText('Precio línea 1 (EUR)'),'12100');await user.click(d.getByRole('button',{name:'Guardar borrador'}));await waitFor(()=>expect(calls.some(c=>c.method==='POST')).toBe(true));expect(calls.find(c=>c.method==='POST')?.body).toMatchObject({tratamiento_fiscal:'rebu',lineas:[{precio_unitario:1210000,iva_bp:null}]});});
it('convierte decimales exactos y rechaza negativos ordinarios',()=>{expect(parseMinor('0,29','EUR')).toBe(29);expect(parseMinor('-12.01','EUR',true)).toBe(-1201);expect(parseMinor('1000','COP')).toBe(1000);expect(()=>parseMinor('-1','EUR')).toThrow();expect(()=>parseMinor('1.001','EUR')).toThrow();});
it('registra un original externo con su número y fecha sin generar otra factura',async()=>{const {user,calls}=mount();await user.click(await screen.findByRole('button',{name:'Registrar factura externa'}));const d=within(screen.getByRole('dialog',{name:'Registrar factura externa'}));await user.selectOptions(d.getByLabelText('Tipo de factura'),'recibida');await user.type(d.getByLabelText('Número exacto del original'),'PROVEEDOR-2026-9');await user.type(d.getByLabelText('Fecha de expedición del original'),'2026-10-09');await user.type(d.getByLabelText('Descripción'),'Compra de equipos');await user.type(d.getByLabelText('Precio línea 1 (EUR)'),'796,75');await user.click(d.getByRole('button',{name:'Guardar registro'}));await waitFor(()=>expect(calls.some(c=>c.method==='POST')).toBe(true));expect(calls.find(c=>c.method==='POST')?.body).toMatchObject({tipo:'recibida',origen:'externa',estado:'registrada',numero:'PROVEEDOR-2026-9',fecha_emision:'2026-10-09',lineas:[{iva_bp:null}]});expect(calls.some(c=>c.path.includes('/movimientos'))).toBe(false);});
it('editar conserva la compra vinculada aunque no esté en la lista reciente',async()=>{const compra='00000000-0000-4000-8000-000000000004';const {user,calls}=mount({path:`/facturacion?factura=${F}`,item:{...factura,compra_id:compra}});await user.click(await screen.findByRole('button',{name:'Editar registro'}));const d=within(screen.getByRole('dialog',{name:'Editar registro de factura'}));expect(d.getByLabelText('Compra relacionada (opcional)')).toHaveValue(compra);await user.click(d.getByRole('button',{name:'Guardar registro'}));await waitFor(()=>expect(calls.some(c=>c.method==='PATCH')).toBe(true));expect(calls.find(c=>c.method==='PATCH')?.body?.compra_id).toBe(compra);});
it('imprime la vista previa sin guardar ni generar PR y mantiene la serie al guardar',async()=>{
 const {user,calls}=mount();
 const print=vi.spyOn(window,'print').mockImplementation(()=>{});
 try{
  await user.click(await screen.findByRole('button',{name:'Preparar borrador'}));
  const editor=within(screen.getByRole('dialog',{name:'Preparar borrador'}));
  await editor.findByRole('option',{name:'ALQ · Alquileres (propuesta)'});
  expect(editor.queryByRole('option',{name:/PR ·/})).not.toBeInTheDocument();
  await user.selectOptions(editor.getByLabelText('Serie prevista'),'ALQ');
  await user.type(editor.getByLabelText('Fecha prevista (opcional)'),'2027-01-03');
  await user.type(editor.getByLabelText('Descripción'),'Alquiler de furgoneta');
  await user.type(editor.getByLabelText('Precio línea 1 (EUR)'),'500');
  await user.type(editor.getByLabelText('IVA línea 1 (%)'),'21');
  await user.type(editor.getByLabelText('Nota interna'),'No imprimir esto');
  await user.click(editor.getByRole('button',{name:'Vista previa sin guardar'}));
  const vista=within(await screen.findByRole('dialog',{name:'Vista previa del borrador'}));
  expect(await vista.findByText('ALQ-2027-001')).toBeInTheDocument();
  expect(vista.getByText('BORRADOR / SIN VALIDEZ FISCAL')).toBeInTheDocument();
  expect(vista.queryByText('No imprimir esto')).not.toBeInTheDocument();
  expect(vista.queryByText('B00000000')).not.toBeInTheDocument();
  await user.click(vista.getByRole('button',{name:'Imprimir / Guardar PDF'}));
  expect(print).toHaveBeenCalledOnce();
  expect(calls.filter(c=>c.method!=='GET').map(c=>c.path)).toEqual(['/api/admin/gestion/borradores-factura/vista-previa']);
  await user.click(vista.getByRole('button',{name:'Cerrar'}));
  await user.click(editor.getByRole('button',{name:'Guardar borrador'}));
  const detail=within(await screen.findByRole('dialog',{name:'Detalle de factura'}));
  const saved=calls.find(c=>c.method==='POST'&&c.path.endsWith('/facturas'));
  expect(saved?.body).toMatchObject({serie_borrador:'ALQ',numero:null,fecha_emision:'2027-01-03'});
  await user.click(await detail.findByRole('button',{name:'Ver / imprimir borrador'}));
  const reopened=within(await screen.findByRole('dialog',{name:'Vista previa del borrador'}));
  expect(await reopened.findByText('ALQ-2027-001')).toBeInTheDocument();
  expect(calls.filter(c=>c.method!=='GET')).toHaveLength(2);
 }finally{print.mockRestore();}
});
it('selecciona clientes o proveedores por rol, copia ficha al elegir y limpia campos al quitarla',async()=>{
 const {user}=mount();
 await user.click(await screen.findByRole('button',{name:'Preparar borrador'}));
 const editor=within(screen.getByRole('dialog',{name:'Preparar borrador'}));
 const client=editor.getByRole('combobox',{name:'Cliente'});
 await editor.findByRole('option',{name:'Cliente de demostración'});
 expect(editor.queryByRole('option',{name:'Proveedor de demostración'})).not.toBeInTheDocument();
 expect(editor.getByRole('option',{name:'Empresa antigua'})).toBeInTheDocument();
 await user.selectOptions(client,'Cliente de demostración');
 expect(editor.getByLabelText('NIF o identificación fiscal')).toHaveValue('QA111');
 expect(editor.getByLabelText('Domicilio fiscal')).toHaveValue('Domicilio cliente');
 expect(editor.queryByText('Contacto que no sale')).not.toBeInTheDocument();
 await user.selectOptions(client,'');
 expect(editor.getByLabelText('NIF o identificación fiscal')).toHaveValue('');
 expect(editor.getByLabelText('Domicilio fiscal')).toHaveValue('');
 await user.selectOptions(editor.getByLabelText('Tipo de factura'),'recibida');
 expect(editor.getByRole('combobox',{name:'Proveedor'})).toBeInTheDocument();
 expect(editor.getByRole('option',{name:'Proveedor de demostración'})).toBeInTheDocument();
 expect(editor.queryByRole('option',{name:'Cliente de demostración'})).not.toBeInTheDocument();
});

it('permite dar de alta un cliente desde el borrador y no propaga su contacto a la factura',async()=>{
 const {user,calls}=mount();
 await user.click(await screen.findByRole('button',{name:'Preparar borrador'}));
 const editor=within(screen.getByRole('dialog',{name:'Preparar borrador'}));
 await user.click(editor.getByRole('button',{name:'Añadir nuevo cliente'}));
 const ficha=within(screen.getByRole('dialog',{name:'Añadir cliente'}));
 await user.type(ficha.getByLabelText('Razón social'),'Cliente nuevo local');
 await user.type(ficha.getByLabelText('NIF o identificación fiscal'),'QA333');
 await user.type(ficha.getByLabelText('Domicilio fiscal'),'Dirección de muestra');
 await user.type(ficha.getByLabelText('Persona de contacto (opcional)'),'Contacto de muestra');
 await user.type(ficha.getByLabelText('Teléfono de contacto (opcional)'),'000000000');
 await user.click(ficha.getByRole('button',{name:'Guardar ficha'}));
 await waitFor(()=>expect(editor.getByRole('combobox',{name:'Cliente'})).toHaveValue('Cliente nuevo local'));
 expect(editor.getByLabelText('NIF o identificación fiscal')).toHaveValue('QA333');
 expect(editor.getByLabelText('Domicilio fiscal')).toHaveValue('Dirección de muestra');
 await user.type(editor.getByLabelText('Descripción'),'Servicio de prueba');
 await user.type(editor.getByLabelText('Precio línea 1 (EUR)'),'500');
 await user.click(editor.getByRole('button',{name:'Guardar borrador'}));
 await waitFor(()=>expect(calls.some(c=>c.method==='POST'&&c.path.endsWith('/facturas'))).toBe(true));
 const newCompany=calls.find(c=>c.method==='POST'&&c.path.endsWith('/terceros'));
 expect(newCompany?.body).toMatchObject({rol:'cliente',contacto_nombre:'Contacto de muestra',contacto_telefono:'000000000'});
 const saved=calls.find(c=>c.method==='POST'&&c.path.endsWith('/facturas'));
 expect(saved?.body).toMatchObject({contraparte_nombre:'Cliente nuevo local',contraparte_nif:'QA333',contraparte_direccion:'Dirección de muestra'});
 expect(saved?.body).not.toHaveProperty('contacto_nombre');
 expect(saved?.body).not.toHaveProperty('contacto_telefono');
});

it('al reabrir no sobreescribe los datos fiscales guardados con los nuevos del catálogo',async()=>{
 const {user}=mount({path:`/facturacion?factura=${F}`,item:{...factura,contraparte_nombre:'PROVEEDOR DE DEMOSTRACIÓN',contraparte_nif:'ANTERIOR',contraparte_direccion:'Dirección histórica'}});
 await user.click(await screen.findByRole('button',{name:'Editar registro'}));
 const editor=within(screen.getByRole('dialog',{name:'Editar registro de factura'}));
 await editor.findByRole('option',{name:'Proveedor de demostración'});
 expect(editor.getByRole('combobox',{name:'Proveedor'})).toHaveValue('PROVEEDOR DE DEMOSTRACIÓN');
 expect(editor.getByLabelText('NIF o identificación fiscal')).toHaveValue('ANTERIOR');
 expect(editor.getByLabelText('Domicilio fiscal')).toHaveValue('Dirección histórica');
});


it('la cuenta común autorizada sólo aparece al configurar el préstamo como alternativa',async()=>{
 const {user,calls}=mount({cuentas:[{id:'comun',nombre:'Santander común',entidad_id:'promotores',moneda:'EUR'},{id:'ajena',nombre:'Otra cuenta',entidad_id:'promotores',moneda:'EUR'},{id:'propia',nombre:'Cuenta social',entidad_id:E,moneda:'EUR'}],comunes:['comun']});
 await user.click(await screen.findByRole('button',{name:'Cuenta VELAI · no disponible'}));
 let dialog=within(screen.getByRole('dialog',{name:'Cuenta VELAI'}));
 expect(dialog.queryByRole('option',{name:/Santander común/})).not.toBeInTheDocument();
 expect(dialog.getByRole('option',{name:'Cuenta social'})).toBeInTheDocument();
 await user.click(dialog.getByRole('button',{name:'Cerrar'}));
 await user.click(screen.getByRole('button',{name:'Cuenta del préstamo · no disponible'}));
 dialog=within(screen.getByRole('dialog',{name:'Cuenta del préstamo'}));
 expect(dialog.queryByRole('option',{name:/Otra cuenta/})).not.toBeInTheDocument();
 await user.selectOptions(dialog.getByLabelText('Cuenta EUR del préstamo'),'comun');
 await user.type(dialog.getByLabelText('IBAN español'),'ES2800000000000000000002');
 await user.click(dialog.getByLabelText('Habilitar para seleccionar en borradores'));
 await user.click(dialog.getByRole('button',{name:'Guardar configuración'}));
 await waitFor(()=>expect(calls.some(c=>c.method==='PUT'&&c.path.endsWith('/cuentas-cobro-factura'))).toBe(true));
 expect(calls.find(c=>c.method==='PUT')?.body).toMatchObject({entidad_id:E,cuenta_id:'comun',uso:'prestamo',activa:true});
});


it('imprime solo el IBAN sin divulgar la etiqueta interna de la cuenta',async()=>{
 const {user}=mount({path:`/facturacion?factura=${F}`,item:{...factura,tipo:'emitida',origen:'borrador',estado:'borrador',numero:null,serie_borrador:'ALQ',pago_transferencia:1,cuenta_cobro:{uso:'prestamo',version:1,iban:'ES2800000000000000000002',nombre:'Cuenta del préstamo · cuenta común de promotores'}}});
 await user.click(await screen.findByRole('button',{name:'Ver / imprimir borrador'}));
 const sheet=within(await screen.findByRole('article',{name:'Borrador de factura para imprimir'}));
 expect(sheet.getByText('Pago por transferencia · IBAN:')).toBeInTheDocument();
 expect(sheet.getByText(/ES28 0000 0000 0000 0000 0002/)).toBeInTheDocument();
 expect(sheet.queryByText(/préstamo|promotores/i)).not.toBeInTheDocument();
});

it('selecciona la sociedad de forma predeterminada aunque los promotores aparezcan primero',async()=>{
 const {user,calls}=mount({includePromotores:true,active:false});
 await screen.findByRole('option',{name:'Velai provisional'});
 const issuer=screen.getByRole('combobox',{name:'Emisor'});
 expect(issuer).toHaveValue(E);
 await waitFor(()=>expect(calls.some(c=>c.path.includes('/facturas?')&&c.path.includes('entidad_id='+E))).toBe(true));
 await user.selectOptions(issuer,'promotores');
 expect(issuer).toHaveValue('promotores');
});


it('registra el PDF auténtico ya emitido en el mismo borrador con dos fechas, sin invocar emisión',async()=>{
 const {user,calls}=mount({path:`/facturacion?factura=${F}`,item:{...factura,tipo:'emitida',estado:'borrador',origen:'borrador',numero:null,fecha_emision:'2026-10-09',fecha_operacion:'2026-10-09',serie_borrador:'ALQ',documentos_count:0,originales_count:0,cuenta_cobro:{uso:'prestamo',version:1,iban:'ES2800000000000000000002',nombre:'Cuenta del préstamo · no mostrar'}}});
 await user.click(await screen.findByRole('button',{name:'Registrar factura definitiva'}));
 const d=within(await screen.findByRole('dialog',{name:'Registrar factura definitiva emitida fuera de Velai'}));
 expect(d.getByLabelText(/Fecha real de expedición del original/)).toHaveValue('');
 expect(d.getByLabelText('Fecha de operación')).toHaveValue('2026-10-09');
 expect(d.getByText('ES28 0000 0000 0000 0000 0002')).toBeInTheDocument();
 expect(d.queryByText(/Cuenta del préstamo/)).not.toBeInTheDocument();
 await user.type(d.getByLabelText('Número exacto del original'),'ALQ-2026-003');
 fireEvent.change(d.getByLabelText(/Fecha real de expedición del original/),{target:{value:'2026-10-12'}});
 await user.type(d.getByLabelText('Programa o medio que emitió el original'),'Sistema externo ficticio');
 await user.upload(d.getByLabelText(/Adjuntar PDF original/),new File(['%PDF-ficticio'],'original.pdf',{type:'application/pdf'}));
 await user.click(d.getByRole('button',{name:'Registrar original externo'}));
 expect(calls.filter(c=>c.method!=='GET')).toHaveLength(0);
 await user.click(d.getByLabelText(/Confirmo que este PDF/));
 await user.click(d.getByRole('button',{name:'Registrar original externo'}));
 await screen.findByRole('dialog',{name:'Factura ALQ-2026-003'});
 const writes=calls.filter(c=>c.method!=='GET');expect(writes).toHaveLength(2);
 expect(writes[0]!.path).toBe('/api/admin/gestion/documentos');expect(writes[0]!.body).toMatchObject({tipo:'factura',objeto_id:F,clase:'factura',nombre:'original.pdf'});
 expect(writes[1]!.path).toBe(`/api/admin/gestion/facturas/${F}/registrar-original`);
 expect(writes[1]!.body).toMatchObject({documento_id:writes[0]!.body?.id,version:factura.version,numero:'ALQ-2026-003',fecha_emision:'2026-10-12',fecha_operacion:'2026-10-09',confirmado:true});
 expect(screen.queryByRole('button',{name:'Registrar factura definitiva'})).not.toBeInTheDocument();
});
