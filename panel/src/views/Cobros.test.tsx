import { QueryClientProvider } from '@tanstack/react-query';
import { render,screen,within,waitFor,fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach,beforeEach,expect,it,vi } from 'vitest';
import { createQueryClient } from '../api/queryClient';
import { Cobros,MisPagos,type Cobro } from './Cobros';
import {AvisoCobro} from '../components/CobroNotice';
const item:Cobro={tenant_id:'11111111-1111-4111-8111-111111111111',nombre:'Cliente de ejemplo',perfil:{enabled:1,dia:25,antelacion:3,corte_automatico:1,whatsapp:1,importe:10000,moneda:'EUR',instrucciones:'Transferencia de ejemplo',version:1},ciclo:{id:'22222222-2222-4222-8222-222222222222',vencimiento:'2026-11-25',importe:10000,moneda:'EUR',pagado_en:null},historial:[],estado:'suspendido',corte:'2026-11-30',suspendido:true,fase:'corte',mensaje:'La cuota venció el 25/11/2026. El servicio está suspendido desde el 30/11/2026.',automatizacion:true,destinatarios:['whatsapp:+34000000003'],avisos:[]};
function wrap(node:React.ReactNode){return render(<QueryClientProvider client={createQueryClient()}><MemoryRouter>{node}</MemoryRouter></QueryClientProvider>);}
beforeEach(()=>sessionStorage.clear());afterEach(()=>vi.unstubAllGlobals());
it('aviso de ventana completa se puede cerrar y reabrir; una nueva fase vuelve a avisar',async()=>{
 const user=userEvent.setup();const r=wrap(<AvisoCobro item={item}/>);
 const dialog=screen.getByRole('dialog',{name:'Aviso de pago de Velai'});
 expect(dialog).toHaveFocus();
 expect(within(dialog).getByText(item.mensaje!)).toBeVisible();
 await user.click(within(dialog).getByRole('button',{name:'Entendido'}));
 expect(screen.queryByRole('dialog')).not.toBeInTheDocument();expect(screen.getByRole('status')).toHaveTextContent('30/11/2026');
 await user.click(screen.getByRole('button',{name:'Ver aviso de pago'}));expect(screen.getByRole('dialog')).toBeVisible();
 await user.click(screen.getByRole('button',{name:'Entendido'}));
 r.rerender(<QueryClientProvider client={createQueryClient()}><MemoryRouter><AvisoCobro item={{...item,estado:'vencido',fase:'vencido'}}/></MemoryRouter></QueryClientProvider>);
 expect(screen.getByRole('dialog')).toBeVisible();
});
it('configurar conserva formulario e id de operación tras error incierto',async()=>{
 const user=userEvent.setup(),posts:{id:string;version:number}[]=[];
 vi.stubGlobal('fetch',vi.fn(async(input:RequestInfo|URL,init?:RequestInit)=>{
  const path=String(input);if(path.endsWith('/me'))return Response.json({role:'velai',socio:true,tenantId:null});
  if(init?.method==='POST'){posts.push(JSON.parse(String(init.body)));return posts.length===1?Response.json({error:'request_failed'},{status:503}):Response.json({ok:true});}
  return Response.json({items:[item],automatizacion:true,whatsapp_bloqueo:null});
 }));
 wrap(<Cobros/>);await user.click(await screen.findByRole('button',{name:'Ver cobro de Cliente de ejemplo'}));await user.click(screen.getByRole('button',{name:'Configurar cobro'}));
 const dialog=within(screen.getByRole('dialog',{name:'Cobro · Cliente de ejemplo'}));
 expect(dialog.getByLabelText('Fecha de pago pendiente')).toHaveValue('2026-11-25');
 await user.click(dialog.getByRole('button',{name:'Guardar cobro'}));await dialog.findByRole('alert');
 expect(dialog.getByLabelText('Fecha de pago pendiente')).toHaveValue('2026-11-25');
 await user.click(dialog.getByRole('button',{name:'Guardar cobro'}));await waitFor(()=>expect(posts).toHaveLength(2));
 expect(posts[0]).toEqual(posts[1]);expect(posts[0]?.version).toBe(1);
});
it('cliente consulta su cuota sin botones ni destinatarios de administración',async()=>{
 vi.stubGlobal('fetch',vi.fn(async(input:RequestInfo|URL)=>String(input).endsWith('/me')?Response.json({role:'cliente',tenantId:item.tenant_id}):Response.json({item})));
 wrap(<MisPagos/>);expect(await screen.findByText(item.mensaje!)).toBeVisible();
 expect(screen.queryByRole('button',{name:'Configurar cobro'})).not.toBeInTheDocument();expect(screen.queryByText(/34000000003/)).not.toBeInTheDocument();
});
it('publicar aviso web conserva vencimiento, mantiene el formulario al fallar y previsualiza el resultado real',async()=>{
 const user=userEvent.setup(),posts:Record<string,unknown>[]=[];let row=item;
 vi.stubGlobal('fetch',vi.fn(async(input:RequestInfo|URL,init?:RequestInit)=>{
  if(init?.method==='POST'){
   expect(String(input)).toMatch(/\/aviso-web$/);const b=JSON.parse(String(init.body));posts.push(b);
   if(posts.length===1)return Response.json({error:'request_failed'},{status:503});
   row={...item,estado:'vencido',suspendido:false,corte:b.corte,mensaje:'Tienes un pago pendiente del 25/11/2026. Te damos un plazo antes del corte.',ciclo:{...item.ciclo!,corte_diferido:b.corte,aviso_web_id:b.id,aviso_web_texto:b.mensaje}};
   return Response.json({ok:true,item:row});
  }
  return String(input).endsWith('/me')?Response.json({role:'velai',socio:true}):Response.json({items:[row],automatizacion:true,whatsapp_bloqueo:null});
 }));
 wrap(<Cobros/>);await user.click(await screen.findByRole('button',{name:'Ver cobro de Cliente de ejemplo'}));await user.click(screen.getByRole('button',{name:'Avisar en web y dar plazo'}));
 let d=within(screen.getByRole('dialog',{name:'Aviso web y plazo · Cliente de ejemplo'}));
 const corte=(d.getByLabelText('Fecha de corte') as HTMLInputElement).value;expect(corte).toBeTruthy();expect(d.getByText('25/11/2026')).toBeVisible();
 await user.type(d.getByLabelText('Mensaje adicional para el cliente (opcional)'),'Te avisamos antes de cortar');await user.click(d.getByRole('checkbox'));await user.click(d.getByRole('button',{name:'Publicar aviso y dar plazo'}));await d.findByRole('alert');
 expect(d.getByLabelText('Fecha de corte')).toHaveValue(corte);await user.click(d.getByRole('button',{name:'Publicar aviso y dar plazo'}));
 d=within(await screen.findByRole('dialog',{name:'Aviso de pago de Velai'}));expect(d.getByText(row.mensaje!)).toBeVisible();expect(posts).toHaveLength(2);expect(posts[0]).toEqual(posts[1]);expect(posts[0]).toMatchObject({version:1,ciclo_id:item.ciclo!.id,corte,mensaje:'Te avisamos antes de cortar'});
});
it('un aviso web nuevo vuelve a abrir el popup aunque no cambien la cuota ni su fase',async()=>{
 const user=userEvent.setup(),q=createQueryClient();
 const a={...item,ciclo:{...item.ciclo!,aviso_web_id:'primero'}};
 const r=render(<QueryClientProvider client={q}><MemoryRouter><AvisoCobro item={a}/></MemoryRouter></QueryClientProvider>);
 await user.click(screen.getByRole('button',{name:'Entendido'}));expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
 r.rerender(<QueryClientProvider client={q}><MemoryRouter><AvisoCobro item={{...a,ciclo:{...a.ciclo,aviso_web_id:'segundo'},mensaje:'Nuevo plazo comunicado en la web'}}/></MemoryRouter></QueryClientProvider>);
 expect(screen.getByRole('dialog')).toHaveTextContent('Nuevo plazo comunicado en la web');
});
it('cada nuevo acceso repite el popup pendiente, sin repetirlo al refrescar datos en el mismo acceso',async()=>{
 const user=userEvent.setup(),q=createQueryClient();
 const r=render(<QueryClientProvider client={q}><MemoryRouter><AvisoCobro item={item}/></MemoryRouter></QueryClientProvider>);
 await user.click(screen.getByRole('button',{name:'Entendido'}));
 r.rerender(<QueryClientProvider client={q}><MemoryRouter><AvisoCobro item={{...item}}/></MemoryRouter></QueryClientProvider>);
 expect(screen.queryByRole('dialog')).not.toBeInTheDocument();r.unmount();
 wrap(<AvisoCobro item={item}/>);expect(screen.getByRole('dialog')).toBeVisible();
 fireEvent(screen.getByRole('dialog'),new Event('cancel',{cancelable:true}));expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
});
it('el admin previsualiza el mismo aviso sin cambiar datos ni enviar mensajes',async()=>{
 const user=userEvent.setup(),fetcher=vi.fn(async(input:RequestInfo|URL,init?:RequestInit)=>{
  expect(init?.method).not.toBe('POST');return String(input).endsWith('/me')?Response.json({role:'velai',socio:true}):Response.json({items:[item],automatizacion:true,whatsapp_bloqueo:null});
 });vi.stubGlobal('fetch',fetcher);
 wrap(<Cobros/>);await user.click(await screen.findByRole('button',{name:'Ver cobro de Cliente de ejemplo'}));
 await user.click(screen.getByRole('button',{name:'Ver aviso del cliente'}));
 const popup=within(screen.getByRole('dialog'));expect(popup.getByText(item.mensaje!)).toBeVisible();expect(popup.getByText('Vista previa · Así lo ve el cliente')).toBeVisible();
 await user.click(popup.getByRole('button',{name:'Entendido'}));expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
});
it('el corte manual no atribuye la suspensión a la fecha mensual ni muestra el motivo interno',()=>{
 wrap(<AvisoCobro item={{...item,suspension_origen:'manual',mensaje:'El servicio está suspendido por Velai.',servicio:{suspendido:1,motivo:'Confidencial'}}}/>);
 const popup=within(screen.getByRole('dialog'));
 expect(popup.getByText('El servicio está suspendido por Velai.')).toBeVisible();
 expect(popup.queryByText('Fecha de pago')).not.toBeInTheDocument();expect(popup.queryByText('Corte previsto')).not.toBeInTheDocument();expect(popup.queryByText('Confidencial')).not.toBeInTheDocument();
});
it('vista previa sin aviso informa al admin de que el cliente no verá popup',async()=>{
 const user=userEvent.setup();vi.stubGlobal('fetch',vi.fn(async(input:RequestInfo|URL)=>String(input).endsWith('/me')?Response.json({role:'velai',socio:true}):Response.json({items:[{...item,estado:'al_dia',fase:null,mensaje:null}],automatizacion:true,whatsapp_bloqueo:null})));
 wrap(<Cobros/>);await user.click(await screen.findByRole('button',{name:'Ver cobro de Cliente de ejemplo'}));await user.click(screen.getByRole('button',{name:'Ver aviso del cliente'}));
 expect(screen.getByRole('dialog',{name:'Vista del cliente · Cliente de ejemplo'})).toHaveTextContent('El cliente no verá ningún popup');expect(screen.queryByRole('dialog',{name:'Aviso de pago de Velai'})).not.toBeInTheDocument();
});
it('interruptor mensual y corte manual usan versiones separadas y requieren confirmación concreta',async()=>{
 const user=userEvent.setup(),posts:{path:string;body:Record<string,unknown>}[]=[];
 vi.stubGlobal('fetch',vi.fn(async(input:RequestInfo|URL,init?:RequestInit)=>{
  if(init?.method==='POST'){posts.push({path:String(input),body:JSON.parse(String(init.body))});return Response.json({ok:true});}
  return String(input).endsWith('/me')?Response.json({role:'velai',socio:true}):Response.json({items:[{...item,servicio:{suspendido:0,version:4}}],automatizacion:true,whatsapp_bloqueo:null});
 }));
 wrap(<Cobros/>);await user.click(await screen.findByRole('button',{name:'Ver cobro de Cliente de ejemplo'}));
 const control=screen.getByRole('switch',{name:'Validación mensual de Cliente de ejemplo'});expect(control).toHaveAttribute('aria-checked','true');await user.click(control);
 let d=within(screen.getByRole('dialog'));await user.click(d.getByRole('checkbox'));await user.click(d.getByRole('button',{name:'Apagar validación mensual'}));
 await waitFor(()=>expect(posts).toHaveLength(1));expect(posts[0]?.body).toMatchObject({version:1,enabled:false});expect(posts[0]?.path).toMatch(/\/mensual$/);
 await waitFor(()=>expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
 await user.click(screen.getByRole('button',{name:'Cortar servicio manualmente'}));d=within(screen.getByRole('dialog'));
 await user.type(d.getByLabelText('Motivo interno'),'Revisión del contrato');await user.click(d.getByRole('checkbox'));await user.click(d.getByRole('button',{name:'Cortar servicio manualmente'}));
 await waitFor(()=>expect(posts).toHaveLength(2));expect(posts[1]?.body).toMatchObject({version:4,suspendido:true,motivo:'Revisión del contrato'});expect(posts[1]?.path).toMatch(/\/servicio$/);
});
