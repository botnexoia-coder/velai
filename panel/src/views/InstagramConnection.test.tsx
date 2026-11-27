import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { createQueryClient } from '../api/queryClient';
import { ToastProvider } from '../components/Toasts';
import { ConfirmarHost } from '../components/Confirmar';
import { ConectarInstagram } from './ClienteFicha';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
it('conectar requiere confirmación, envía credencial sólo por POST y limpia el campo', async () => {
  const user = userEvent.setup(), calls: {method: string; body: unknown}[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_url, init) => {calls.push({method: init?.method || 'GET', body: init?.body ? JSON.parse(String(init.body)) : null}); return Response.json({ok: true});}));
  render(<QueryClientProvider client={createQueryClient()}><ToastProvider><ConectarInstagram tenantId="demo" status={{available: true, connected: false}}/><ConfirmarHost/></ToastProvider></QueryClientProvider>);
  expect(screen.getByRole('button', {name: 'Conectar Instagram'})).toBeDisabled();
  await user.type(screen.getByLabelText('ID de cuenta profesional de Instagram'), '178400000000001');
  const secret = screen.getByLabelText('Token de acceso de Instagram');
  expect(secret).toHaveAttribute('type', 'password');
  await user.type(secret, 'synthetic-secret');
  await user.click(screen.getByRole('button', {name: 'Conectar Instagram'}));
  expect(calls).toHaveLength(0);
  await user.click(screen.getByRole('button', {name: /^Conectar$/}));
  await waitFor(() => expect(calls).toHaveLength(1));
  expect(calls[0]).toEqual({method: 'POST', body: {account_id: '178400000000001', access_token: 'synthetic-secret'}});
  await waitFor(() => expect(secret).toHaveValue(''));
});
