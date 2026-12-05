// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AiConnectionState, AiLoginView } from '#contracts';
import { AiLoginPanel, aiAccountLine } from './AiLoginPanel.js';

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('../../api/http.js', async original => ({ ...await original<typeof import('../../api/http.js')>(), requestJson: request }));

let connection: AiConnectionState | null;
let root: Root;
let container: HTMLDivElement;

const view = (): AiLoginView => ({ state: 'idle', provider: null, launch_url: null, relay_active: false, portal_opened: false, expires_at: null, error_code: null, connection });

async function mount() {
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
  await act(async () => root.render(createElement(AiLoginPanel, { summaryLine: true })));
}
const line = () => (container.querySelector('.account-status-line')?.textContent ?? '').replace(/\s+/g, ' ');
const button = (label: string) => [...container.querySelectorAll('button')].find(node => node.textContent === label);

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  connection = null;
  request.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/api/v1/ai-login' && !init?.method) return view();
    throw new Error(`Unexpected ${url}`);
  });
});
afterEach(async () => {
  if (root) await act(async () => root.unmount());
  document.body.replaceChildren(); request.mockReset(); vi.unstubAllGlobals();
});

it('writes the line from the connection: provider and method', () => {
  expect(aiAccountLine({ provider: 'claude', method: 'subscription' })).toEqual({ value: 'Claude', detail: 'assinatura', ok: true });
  expect(aiAccountLine({ provider: 'chatgpt', method: 'api_key' })).toEqual({ value: 'ChatGPT', detail: 'chave de API', ok: true });
  expect(aiAccountLine({ provider: null, method: 'subscription' })).toEqual({ value: 'conectada', detail: 'assinatura', ok: true });
  expect(aiAccountLine(null)).toEqual({ value: 'não conectada', detail: null, ok: false });
});

it('shows "IA: Claude ✓ (assinatura)" with a discreet Trocar, and opens the full connection controls only on request', async () => {
  connection = { provider: 'claude', method: 'subscription' };
  await mount();
  expect(line()).toContain('IA: Claude ✓ (assinatura)');
  expect(container.textContent).not.toContain('Conectar Claude');
  expect(container.textContent).not.toContain('Usar chave de API');
  await act(async () => button('Trocar')!.click());
  expect(container.textContent).toContain('Conectar Claude');
  expect(container.textContent).toContain('Conectar ChatGPT');
  expect(container.textContent).toContain('Usar chave de API');
  expect(button('Fechar')).toBeDefined();
  await act(async () => button('Fechar')!.click());
  expect(container.textContent).not.toContain('Conectar Claude');
});

it('shows the API key method, and opens the connection controls at once when no account is connected', async () => {
  connection = { provider: 'chatgpt', method: 'api_key' };
  await mount();
  expect(line()).toContain('IA: ChatGPT ✓ (chave de API)');
  await act(async () => root.unmount());
  connection = null;
  await mount();
  expect(line()).toContain('IA: não conectada');
  expect(line()).not.toContain('✓');
  expect(button('Trocar')).toBeUndefined();
  expect(container.textContent).toContain('Conectar Claude');
});
