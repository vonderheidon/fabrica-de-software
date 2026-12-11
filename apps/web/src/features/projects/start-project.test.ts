// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { ToastProvider } from '../../app/Toast.js';
import { StartProjectButton } from './StartProjectButton.js';

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('../../api/http.js', async (original) => ({ ...await original<typeof import('../../api/http.js')>(), requestJson: request }));

const roots: ReturnType<typeof createRoot>[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await act(async () => root.unmount()); document.body.replaceChildren(); request.mockReset(); vi.unstubAllGlobals(); });
async function mount(hasIssues: boolean | null | undefined) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div'); document.body.append(container);
  const root = createRoot(container); roots.push(root);
  await act(async () => root.render(createElement(ToastProvider, null, createElement(StartProjectButton, { projectId: 'p1', ...(hasIssues === undefined ? {} : { hasIssues }) }))));
  return container;
}
const startButton = (container: HTMLElement) => [...container.querySelectorAll('button')].find((item) => item.textContent === 'Iniciar projeto');

it('AC-2: the project card shows Iniciar projeto while the project has no issues and hides it once it has', async () => {
  expect(startButton(await mount(false))).toBeDefined();
  document.body.replaceChildren();
  expect(startButton(await mount(true))).toBeUndefined();
  document.body.replaceChildren();
  expect(startButton(await mount(null))).toBeUndefined();
});

it('AC-3: Iniciar projeto always asks for a new Sessão do Guia with the project start target', async () => {
  request.mockResolvedValue({ action: 'opened', session_id: 's-2', terminal_name: 't2' });
  const container = await mount(false);
  await act(async () => startButton(container)!.click());
  expect(request).toHaveBeenCalledTimes(1);
  expect(request.mock.calls[0]![0]).toBe('/api/v1/projects/p1/guide');
  expect(JSON.parse((request.mock.calls[0]![1] as RequestInit).body as string)).toEqual({ new_session: true, target: { kind: 'start_project' } });
});
