import {render,screen,within,waitFor,fireEvent} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {QueryClientProvider} from '@tanstack/react-query';
import {MemoryRouter,useLocation} from 'react-router';
import {afterEach,expect,it,vi} from 'vitest';
import {createQueryClient} from '../api/queryClient';
import {ClientNotifications,type ClientNotice} from './ClientNotifications';
const tenant='11111111-1111-4111-8111-111111111111';
const notices:ClientNotice[]=[{id:'lead:uno',tipo:'lead',titulo:'Lead nuevo',detalle:'Nuevo contacto de ejemplo',fecha:'2026-12-03T11:00:00Z',url:'/leads?lead=uno',leida:false},{id:'cobro:dos',tipo:'cobro',titulo:'Cuota vencida',detalle:'Pago pendiente de una cuota vencida.',fecha:'2026-11-26',url:'/mis-pagos',leida:false}];
function Location(){const l=useLocation();return <output aria-label="Ruta">{l.pathname+l.search}</output>;}
function wrap(){return render(<QueryClientProvider client={createQueryClient()}><MemoryRouter><ClientNotifications tenantId={tenant} email="cliente@demo.test"/><Location/></MemoryRouter></QueryClientProvider>);}
afterEach(()=>vi.unstubAllGlobals());
it('abre campanita, guarda todas las lecturas explícitamente y conserva el resultado al volver a entrar',async()=>{
 const user=userEvent.setup(),posts:unknown[]=[];let items=notices;
 vi.stubGlobal('fetch',vi.fn(async(_input:RequestInfo|URL,init?:RequestInit)=>{
  if(init?.method==='POST'){const body=JSON.parse(String(init.body));posts.push(body);items=items.map(x=>body.ids.includes(x.id)?{...x,leida:true}:x);return Response.json({ok:true});}
  return Response.json({items,sin_leer:items.filter(x=>!x.leida).length,limite:50,ventana_dias:30});
 }));
 const r=wrap();await user.click(await screen.findByRole('button',{name:'Notificaciones · 2 sin leer'}));
 let d=within(screen.getByRole('dialog',{name:'Notificaciones'}));expect(d.getByText('Lead nuevo')).toBeVisible();expect(d.getByText('Cuota vencida')).toBeVisible();
 await user.click(d.getByRole('button',{name:'Marcar todas como leídas'}));await waitFor(()=>expect(posts).toEqual([{ids:['lead:uno','cobro:dos']}])) ;await waitFor(()=>expect(d.getByText('0 sin leer')).toBeVisible());
 fireEvent(screen.getByRole('dialog'),new Event('cancel',{cancelable:true}));expect(screen.queryByRole('dialog')).not.toBeInTheDocument();r.unmount();
 wrap();await user.click(await screen.findByRole('button',{name:'Notificaciones'}));d=within(screen.getByRole('dialog'));await waitFor(()=>expect(d.getByText('0 sin leer')).toBeVisible());expect(d.getByRole('button',{name:'Marcar todas como leídas'})).toBeDisabled();
});
it('abre el recurso aun si el acuse falla y no presenta como leída una notificación sin confirmar',async()=>{
 const user=userEvent.setup();vi.stubGlobal('fetch',vi.fn(async(_input:RequestInfo|URL,init?:RequestInit)=>init?.method==='POST'?Response.json({error:'request_failed'},{status:503}):Response.json({items:notices,sin_leer:2,limite:50,ventana_dias:30})));
 wrap();await user.click(await screen.findByRole('button',{name:'Notificaciones · 2 sin leer'}));await user.click(screen.getByRole('button',{name:/Cuota vencida/}));
 await waitFor(()=>expect(screen.getByLabelText('Ruta')).toHaveTextContent('/mis-pagos'));expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
 await user.click(screen.getByRole('button',{name:'Notificaciones · 2 sin leer'}));expect(screen.getByRole('alert')).toHaveTextContent('No se pudo guardar la lectura');
});
it('sin actividad no pide permisos de escritorio y un error de consulta no se presenta como bandeja vacía',async()=>{
 const user=userEvent.setup();let fail=true;const permission=vi.fn();vi.stubGlobal('Notification',{requestPermission:permission});vi.stubGlobal('fetch',vi.fn(async()=>fail?Response.json({error:'request_failed'},{status:503}):Response.json({items:[],sin_leer:0,limite:50,ventana_dias:30})));
 wrap();await user.click(screen.getByRole('button',{name:'Notificaciones'}));expect(await screen.findByRole('alert')).toHaveTextContent('No se pudieron actualizar');expect(screen.queryByText('No tienes notificaciones recientes.')).not.toBeInTheDocument();
 expect(screen.getByRole('button',{name:/Notificaciones.*No se pudieron actualizar/})).toBeVisible();
 fail=false;await user.click(screen.getByRole('button',{name:'Reintentar'}));expect(await screen.findByText('No tienes notificaciones recientes.')).toBeVisible();expect(permission).not.toHaveBeenCalled();
});
it('un cambio de cliente no reutiliza la bandeja anterior y una fecha inválida no rompe el panel',async()=>{
 const user=userEvent.setup(),q=createQueryClient();let second=false,resolve!:(response:Response)=>void;
 vi.stubGlobal('fetch',vi.fn(async()=>second?new Promise<Response>(r=>{resolve=r;}):Response.json({items:[notices[0]],sin_leer:1,limite:50,ventana_dias:30})));
 const tree=(t:string)=><QueryClientProvider client={q}><MemoryRouter><ClientNotifications key={t} tenantId={t} email="cliente@demo.test"/></MemoryRouter></QueryClientProvider>;
 const r=render(tree(tenant));await user.click(await screen.findByRole('button',{name:'Notificaciones · 1 sin leer'}));expect(screen.getByText('Nuevo contacto de ejemplo')).toBeVisible();
 second=true;r.rerender(tree('22222222-2222-4222-8222-222222222222'));await user.click(screen.getByRole('button',{name:'Notificaciones'}));expect(screen.queryByText('Nuevo contacto de ejemplo')).not.toBeInTheDocument();
 resolve(Response.json({items:[{...notices[0],detalle:'Otro cliente',fecha:'fecha-no-valida'}],sin_leer:1,limite:50,ventana_dias:30}));expect(await screen.findByText('Otro cliente')).toBeVisible();expect(screen.getByText('Fecha no disponible')).toBeVisible();
});
