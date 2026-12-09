// @vitest-environment happy-dom
import { act, createElement, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ToastProvider, useToast, type ToastApi } from './Toast.js';

let root: Root;
let container: HTMLDivElement;
let api: ToastApi;
function Capture() { const toast = useToast(); useEffect(() => { api = toast; }); return null; }
beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
  await act(async () => root.render(createElement(ToastProvider, null, createElement(Capture))));
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.useRealTimers(); vi.unstubAllGlobals(); });
const titles = () => [...container.querySelectorAll('.toast-title')].map((node) => node.textContent);
const show = (toast: Parameters<ToastApi['show']>[0]) => act(async () => api.show(toast));
const advance = (ms: number) => act(async () => { vi.advanceTimersByTime(ms); });

it('shows title, optional detail and tone icon', async () => {
  await show({ tone: 'success', title: 'Salvo' });
  await show({ tone: 'attention', title: 'Cuidado', detail: 'Confira o estado.' });
  expect(titles()).toEqual(['Salvo', 'Cuidado']);
  expect(container.querySelector('.toast-detail')?.textContent).toBe('Confira o estado.');
  expect([...container.querySelectorAll('.toast-icon')].map((node) => node.textContent)).toEqual(['✓', '!']);
  expect(container.querySelector('.toast-detail + *')).toBeNull();
});
it('dismisses success after 5 s and attention after 9 s', async () => {
  await show({ tone: 'success', title: 'Ok' });
  await show({ tone: 'attention', title: 'Atenção' });
  await advance(4_999);
  expect(titles()).toEqual(['Ok', 'Atenção']);
  await advance(1);
  expect(titles()).toEqual(['Atenção']);
  await advance(3_999);
  expect(titles()).toEqual(['Atenção']);
  await advance(1);
  expect(titles()).toEqual([]);
});
it('keeps at most 3 stacked, dropping the oldest', async () => {
  for (const title of ['A', 'B', 'C', 'D']) await show({ tone: 'success', title });
  expect(titles()).toEqual(['B', 'C', 'D']);
});
it('dismisses only the clicked toast on ×', async () => {
  await show({ tone: 'success', title: 'Primeiro' });
  await show({ tone: 'success', title: 'Segundo' });
  await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Dispensar aviso"]')!.click());
  expect(titles()).toEqual(['Segundo']);
});
