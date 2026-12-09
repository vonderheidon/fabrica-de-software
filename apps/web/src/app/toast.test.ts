// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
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
it('renews a notice that is already on screen instead of stacking it: same tone, title and detail restart the timer', async () => {
  await show({ tone: 'attention', title: 'Projeto indisponível', detail: 'Escolha outro.' });
  await advance(6_000);
  await show({ tone: 'attention', title: 'Projeto indisponível', detail: 'Escolha outro.' });
  await show({ tone: 'attention', title: 'Projeto indisponível', detail: 'Outro detalhe.' });
  await show({ tone: 'success', title: 'Projeto indisponível', detail: 'Escolha outro.' });
  expect(titles()).toEqual(['Projeto indisponível', 'Projeto indisponível', 'Projeto indisponível']);
  expect([...container.querySelectorAll('.toast-detail')].map((node) => node.textContent)).toEqual(['Escolha outro.', 'Outro detalhe.', 'Escolha outro.']);
  // The first one had 3 s left; renewed at 6 s, it lives until 15 s (the other attention notice came at 6 s too, and the success one leaves at 11 s).
  await advance(3_000);
  expect(container.querySelectorAll('.toast-attention')).toHaveLength(2);
  await advance(5_999);
  expect(container.querySelectorAll('.toast-attention')).toHaveLength(2);
  await advance(1);
  expect(container.querySelectorAll('.toast-attention')).toHaveLength(0);
});
/** The text of the block that opens at `opener` (balanced braces) and the stylesheet without it. */
function takeBlock(css: string, opener: RegExp): { inside: string; outside: string } {
  const match = opener.exec(css);
  if (!match) throw new Error(`Missing ${opener}`);
  let depth = 0; let end = match.index + match[0].length - 1;
  for (; end < css.length; end++) { if (css[end] === '{') depth++; if (css[end] === '}' && --depth === 0) break; }
  return { inside: css.slice(match.index + match[0].length, end), outside: css.slice(0, match.index) + css.slice(end + 1) };
}
it('animates only when the user has not asked for reduced motion: no animation is declared outside the no-preference media block', () => {
  const css = readFileSync(resolve('apps/web/src/app/styles/toast.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const motion = takeBlock(css, /@media\s*\(prefers-reduced-motion:\s*no-preference\)\s*\{/);
  const rest = takeBlock(motion.outside, /@keyframes\s+toast-in\s*\{/).outside;
  expect(motion.inside).toMatch(/\.toast\s*\{[^}]*animation:\s*toast-in/);
  expect(rest).not.toMatch(/animation|transition/);
});
