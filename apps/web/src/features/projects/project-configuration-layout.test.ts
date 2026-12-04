// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ConfigurationTabs } from './ConfigurationTabs.js';
import { ProjectSummary } from './ProjectSummary.js';
import { configurationTabs, type ConfigurationTabId } from './project-configuration-model.js';

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const panels: Record<ConfigurationTabId, string> = { summary: 'P-resumo', delivery: 'P-entrega', profiles: 'P-perfis', advanced: 'P-avancado', danger: 'P-perigo' };
async function mountTabs(active: ConfigurationTabId, onChange = vi.fn()) {
  await act(async () => root.render(createElement(ConfigurationTabs<ConfigurationTabId>, { label: 'Seções', tabs: configurationTabs, active, onChange, panels })));
  return onChange;
}

it('shows one tab panel at a time and keeps the others mounted', async () => {
  await mountTabs('delivery');
  const tabs = [...container.querySelectorAll<HTMLElement>('[role="tab"]')];
  expect(tabs.map(tab => tab.getAttribute('aria-selected'))).toEqual(['false', 'true', 'false', 'false', 'false']);
  const panelsEls = [...container.querySelectorAll<HTMLElement>('[role="tabpanel"]')];
  expect(panelsEls.map(panel => panel.hidden)).toEqual([true, false, true, true, true]);
  expect(panelsEls[3]!.textContent).toBe('P-avancado');
  expect(tabs[1]!.getAttribute('aria-controls')).toBe(panelsEls[1]!.id);
});
it('changes tab by click and by arrow keys', async () => {
  const onChange = await mountTabs('summary');
  const tabs = [...container.querySelectorAll<HTMLElement>('[role="tab"]')];
  await act(async () => tabs[2]!.click());
  expect(onChange).toHaveBeenLastCalledWith('profiles');
  await act(async () => { tabs[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })); });
  expect(onChange).toHaveBeenLastCalledWith('danger');
  await act(async () => { tabs[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })); });
  expect(onChange).toHaveBeenLastCalledWith('delivery');
});

const folder = { container_path: '/projetos/meu', host_path: '/home/ana/projetos/meu', available: true, vscode_url: 'vscode://x' };
function summary(props: Partial<Parameters<typeof ProjectSummary>[0]> = {}) {
  return createElement(ProjectSummary, { folder, fallbackPath: null, board: { state: 'none' }, implementerName: null, reviewerName: null, onOpenTab: () => undefined, ...props });
}
it('shows the computer path once, with one copy button and the VS Code action', async () => {
  await act(async () => root.render(summary()));
  expect(container.textContent!.split('/home/ana/projetos/meu').length - 1).toBe(2); // path + the `code` command
  expect([...container.querySelectorAll('code')].filter(code => code.textContent === '/home/ana/projetos/meu')).toHaveLength(1);
  expect([...container.querySelectorAll('button')].filter(button => button.textContent === 'Copiar caminho')).toHaveLength(1);
  expect(container.textContent).toContain('Abrir no VS Code');
  expect(container.textContent).not.toContain('Armazenamento do projeto');
});
it('links the board, names the profiles and offers the way to the tabs', async () => {
  const onOpenTab = vi.fn();
  await act(async () => root.render(summary({ board: { state: 'linked', title: 'Quadro', owner: 'acme', url: 'https://github.com/orgs/acme/projects/3' }, implementerName: 'Impl', reviewerName: null, onOpenTab })));
  const link = [...container.querySelectorAll('a')].find(item => item.textContent === 'Abrir quadro');
  expect(link?.getAttribute('href')).toBe('https://github.com/orgs/acme/projects/3');
  expect(container.textContent).toContain('Implementador: Impl');
  expect(container.textContent).toContain('Revisor: não escolhido');
  await act(async () => [...container.querySelectorAll('button')].find(button => button.textContent === 'Alterar perfis')!.click());
  expect(onOpenTab).toHaveBeenCalledWith('profiles');
});
it('points to Avançado when no board is linked', async () => {
  const onOpenTab = vi.fn();
  await act(async () => root.render(summary({ onOpenTab })));
  expect(container.textContent).toContain('Nenhum quadro vinculado');
  await act(async () => [...container.querySelectorAll('button')].find(button => button.textContent === 'Vincular em Avançado')!.click());
  expect(onOpenTab).toHaveBeenCalledWith('advanced');
});
it('falls back to the stored path when the project has no folder under /projetos', async () => {
  await act(async () => root.render(summary({ folder: null, fallbackPath: 'C:\\Projetos\\Antigo' })));
  expect(container.textContent).toContain('C:\\Projetos\\Antigo');
  expect(container.textContent).toContain('ainda não tem uma pasta em /projetos');
});
