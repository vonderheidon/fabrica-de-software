// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ProjectPage } from '#contracts';
import { FlowSetupButton } from './FlowSetupButton.js';
import { useProjects } from './useProjects.js';

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('../../api/http.js', async original => ({ ...await original<typeof import('../../api/http.js')>(), requestJson: request }));
let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
beforeEach(() => { request.mockReset(); vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); host = document.createElement('div'); document.body.append(host); root = createRoot(host); });
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
const labelled = () => [...host.querySelectorAll('button')].filter(item => item.textContent === 'Configurar fluxo');
const page = (pending: boolean) => ({ items: [{ id: 'p1', name: 'Portal', deletion: null, flow_setup_pending: pending }], next_cursor: null, has_more: false, event_cursor: '1' }) as unknown as ProjectPage;
function Catalog() {
  const load = useProjects('');
  return createElement('div', null, load.page?.items.map(project => createElement(FlowSetupButton, { key: project.id, pending: project.flow_setup_pending, onOpen: () => undefined })));
}

it('AC-1: o cartão de um projeto configurado não mostra Configurar fluxo', async () => {
  await act(async () => root.render(createElement(FlowSetupButton, { pending: false, onOpen: () => undefined })));
  expect(labelled()).toHaveLength(0);
});

it('AC-2: o cartão de um projeto com setup pendente mostra Configurar fluxo e o abre', async () => {
  const onOpen = vi.fn();
  await act(async () => root.render(createElement(FlowSetupButton, { pending: true, onOpen })));
  expect(labelled()).toHaveLength(1);
  await act(async () => labelled()[0]!.click());
  expect(onOpen).toHaveBeenCalledOnce();
});

it('AC-4: depois de executar o fluxo (resync), o botão some da lista sem recarregar a página', async () => {
  request.mockResolvedValueOnce(page(true)).mockResolvedValueOnce(page(false));
  await act(async () => root.render(createElement(Catalog)));
  expect(labelled()).toHaveLength(1);
  await act(async () => window.dispatchEvent(new Event('factory-controller-resync')));
  expect(labelled()).toHaveLength(0);
});
