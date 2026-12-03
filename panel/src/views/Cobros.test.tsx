import { QueryClientProvider } from '@tanstack/react-query';
import { render,screen,within,waitFor } from '@testing-library/react';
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
