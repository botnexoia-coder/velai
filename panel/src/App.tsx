// Rutas planas del panel (la app v1 era single-page con vistas conmutadas; aquí cada
// vista es una ruta). El shell envuelve todas.
import { Navigate, Route, Routes } from 'react-router';
import { useMe } from './hooks/queries';
import type { Modulo } from './api/types';
import { lazy, Suspense, type ReactNode } from 'react';
import { Shell } from './shell/Shell';
import { Dashboard } from './views/Dashboard';
import { Leads } from './views/Leads';
import { Conversaciones } from './views/Conversaciones';
import { Configuracion } from './views/Configuracion';
import { Canales } from './views/Canales';
import { Plantillas } from './views/Plantillas';
import { Calendario } from './views/Calendario';
import { Conexiones } from './views/Conexiones';
import { Eventos } from './views/Eventos';
import { Clientes } from './views/Clientes';
import { TipHost } from './components/Tip';
import { ConfirmarHost } from './components/Confirmar';
import { PanelTerms } from './views/PanelTerms';

const Finanzas = lazy(() => import('./views/Finanzas').then((m) => ({ default: m.Finanzas })));
const Cobros = lazy(() => import('./views/Cobros').then(m=>({default:m.Cobros})));
const MisPagos = lazy(() => import('./views/Cobros').then(m=>({default:m.MisPagos})));
const Credito = lazy(() => import('./views/gestion/Credito').then(m=>({default:m.Credito})));
const Compras = lazy(() => import('./views/gestion/Compras').then(m=>({default:m.Compras})));
const Facturacion = lazy(() => import('./views/gestion/Facturacion').then(m=>({default:m.Facturacion})));
const Impuestos = lazy(() => import('./views/gestion/Impuestos').then(m=>({default:m.Impuestos})));
const Vehiculos = lazy(() => import('./views/gestion/Vehiculos').then(m=>({default:m.Vehiculos})));
const Paqueteria = lazy(() => import('./views/gestion/Paqueteria').then(m=>({default:m.Paqueteria})));
const Conductores = lazy(() => import('./views/gestion/Conductores').then(m=>({default:m.Conductores})));

export function App() {
  const { data: me, isPending } = useMe();
  if (isPending) return <main className="terms-gate"><p role="status">Comprobando tu acceso…</p></main>;
  if (me?.terms && !me.terms.accepted) return <PanelTerms required />;
  return (
    <>
      <Routes>
        <Route element={<Shell />}>
          <Route index element={<Dashboard />} />
          <Route path="/leads" element={<Leads />} />
          <Route path="/conversaciones" element={<Conversaciones />} />
          <Route path="/calendario" element={<ModuloRoute modulo="calendario"><Calendario /></ModuloRoute>} />
          <Route path="/eventos" element={<ModuloRoute modulo="eventos"><Eventos /></ModuloRoute>} />
          <Route path="/conexiones" element={<Conexiones />} />
          <Route path="/clientes" element={<Clientes />} />
          <Route path="/finanzas" element={<Suspense fallback={<p role="status">Cargando…</p>}><Finanzas /></Suspense>} />
          <Route path="/cobros" element={<Suspense fallback={<p role="status">Cargando…</p>}><Cobros /></Suspense>} />
          <Route path="/mis-pagos" element={<Suspense fallback={<p role="status">Cargando…</p>}><MisPagos /></Suspense>} />
          <Route path="/credito" element={<Suspense fallback={<p role="status">Cargando…</p>}><Credito/></Suspense>} />
          <Route path="/compras" element={<Suspense fallback={<p role="status">Cargando…</p>}><Compras/></Suspense>} />
          <Route path="/facturacion" element={<Suspense fallback={<p role="status">Cargando…</p>}><Facturacion/></Suspense>} />
          <Route path="/impuestos" element={<Suspense fallback={<p role="status">Cargando…</p>}><Impuestos/></Suspense>} />
          <Route path="/vehiculos" element={<Suspense fallback={<p role="status">Cargando…</p>}><Vehiculos/></Suspense>} />
          <Route path="/paqueteria" element={<Suspense fallback={<p role="status">Cargando…</p>}><Paqueteria/></Suspense>} />
          <Route path="/conductores" element={<Suspense fallback={<p role="status">Cargando…</p>}><Conductores/></Suspense>} />
          <Route path="/canales" element={<Canales />} />
          <Route path="/plantillas" element={<Plantillas />} />
          <Route path="/configuracion" element={<Configuracion />} />
          <Route path="/terminos-panel" element={<PanelTerms />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
      <TipHost />
      <ConfirmarHost />
    </>
  );
}

function ModuloRoute({ modulo, children }: { modulo: Modulo; children: ReactNode }) {
  const { data: me } = useMe();
  if (!me) return <p role="status">Cargando…</p>;
  return me.role === 'velai' || me.modulos?.includes(modulo) ? children : <Navigate to="/" replace />;
}
