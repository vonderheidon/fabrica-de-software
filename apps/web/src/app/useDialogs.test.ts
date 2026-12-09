// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { parseHash } from './hash-route.js';
import { useDialogs } from './useDialogs.js';

let root: Root;
let container: HTMLDivElement;
let dialogs: ReturnType<typeof useDialogs>;
function Probe() { dialogs = useDialogs(parseHash(window.location.hash)); return null; }
const params = () => new URLSearchParams(window.location.hash.split('?')[1] ?? '');
beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); window.location.hash = ''; vi.unstubAllGlobals(); });
async function start(hash: string) {
  window.location.hash = hash;
  await act(async () => root.render(createElement(Probe)));
}

it('returns to the Detalhe da tentativa when the issue opened from it is closed', async () => {
  await start('#principal/tentativas?dialog=detail&attemptId=att-1&projectId=p1');
  await act(async () => dialogs.open('issue', { projectId: 'p1', issueId: 'I_1' }));
  expect(Object.fromEntries(params())).toMatchObject({ dialog: 'issue', issueId: 'I_1', projectId: 'p1', fromAttemptId: 'att-1' });
  expect(params().has('attemptId')).toBe(false);
  await act(async () => dialogs.close());
  expect(Object.fromEntries(params())).toEqual({ dialog: 'detail', attemptId: 'att-1', projectId: 'p1' });
});

it('closes an issue opened from anywhere else to the screen, not to a detail', async () => {
  await start('#principal/quadro?projectId=p1');
  await act(async () => dialogs.open('issue', { projectId: 'p1', issueId: 'I_1' }));
  expect(params().has('fromAttemptId')).toBe(false);
  await act(async () => dialogs.close());
  expect(Object.fromEntries(params())).toEqual({ projectId: 'p1' });
});

it('forgets the detail to return to when another dialog opens over the issue', async () => {
  await start('#principal/tentativas?dialog=detail&attemptId=att-1&projectId=p1');
  await act(async () => dialogs.open('issue', { projectId: 'p1', issueId: 'I_1' }));
  await act(async () => dialogs.open('detail', { attemptId: 'att-2' }));
  expect(Object.fromEntries(params())).toMatchObject({ dialog: 'detail', attemptId: 'att-2' });
  expect(params().has('fromAttemptId')).toBe(false);
});
