import { QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import { App } from '../App';
import { createQueryClient } from '../api/queryClient';
import { ToastProvider } from '../components/Toasts';

const version = '2026-12-10-v1';
const documentSha256 = 'digest-test';
const document = {
  version, documentSha256, updatedAt: '2026-12-10', title: 'Condiciones de uso del Panel Administrativo de Velai',
  introduction: 'Introducción de prueba.', sections: [{ title: '1. Cuenta', paragraphs: ['Uso personal y autorizado.'] }],
  links: { serviceTerms: 'https://hirevai.com/condiciones/', privacy: 'https://hirevai.com/privacidad/', contact: 'mailto:privacidad@hirevai.com' },
};

afterEach(() => vi.unstubAllGlobals());

it('bloquea el panel, exige confirmación explícita y envía la versión exacta', async () => {
  let accepted = false;
  const posts: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path === '/api/admin/me') return Response.json({ role: 'velai', socio: true, tenantId: null, tenantName: null, tenantLogo: null, terms: { version, documentSha256, accepted, acceptedAt: accepted ? '2026-12-10T16:00:00.000Z' : null, previouslyAcceptedVersion: '2026-01-01-v1', storageAvailable: true } });
    if (path === '/api/admin/terms' && (!init?.method || init.method === 'GET')) return Response.json({ document, acceptance: { version, documentSha256, accepted, acceptedAt: null, previouslyAcceptedVersion: '2026-01-01-v1', storageAvailable: true } });
    if (path === '/api/admin/terms/accept') { posts.push(JSON.parse(String(init?.body))); return Response.json({ ok: true, version, documentSha256, acceptedAt: '2026-12-10T16:00:00.000Z' }); }
    if (path === '/api/admin/channels') return Response.json({ channels: [], unrouted: [] });
    if (path === '/api/admin/stats') return Response.json({ total30: 0, sinContactar: 0, sinContactarDesde: null, fallidos7: 0, tenantsActivos: 0, porDia: [], porCanal: [], fuentes: [], captura: { conversaciones: 0, leads: 0, porCanal: [], desde: '2026-12-10', periodoCompleto: true } });
    if (path === '/api/admin/tenants') return Response.json({ tenants: [] });
    if (path === '/api/admin/ai-usage') return Response.json({ days: 30, total: { cost: 0, calls: 0, tokens: 0 }, clientes: [], porDia: [], moneda: 'USD' });
    return Response.json({});
  }));
  render(<QueryClientProvider client={createQueryClient()}><ToastProvider><MemoryRouter><App /></MemoryRouter></ToastProvider></QueryClientProvider>);

  expect(await screen.findByRole('heading', { name: document.title })).toBeInTheDocument();
  expect(screen.getByText('Hemos actualizado nuestras condiciones.')).toBeInTheDocument();
  expect(screen.queryByText('Dashboard')).not.toBeInTheDocument();
  const button = screen.getByRole('button', { name: /aceptar y entrar/i });
  expect(button).toBeDisabled();
  await userEvent.click(screen.getByRole('checkbox', { name: /he leído y acepto/i }));
  expect(button).toBeEnabled();
  await userEvent.click(button);
  await waitFor(() => expect(posts).toEqual([{ version, documentSha256 }]));
  expect(screen.queryByText('Dashboard')).not.toBeInTheDocument();
});
