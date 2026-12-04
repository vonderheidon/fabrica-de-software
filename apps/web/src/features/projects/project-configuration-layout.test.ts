// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ProjectSummary } from './ProjectSummary.js';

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

const folder = { container_path: '/projetos/meu', host_path: '/home/ana/projetos/meu', available: true, vscode_url: 'vscode://x' };
function summary(props: Partial<Parameters<typeof ProjectSummary>[0]> = {}) {
  return createElement(ProjectSummary, { folder, fallbackPath: null, ...props });
}
it('shows the computer path once, with one copy button and no VS Code action', async () => {
  await act(async () => root.render(summary()));
  expect(container.textContent!.split('/home/ana/projetos/meu').length - 1).toBe(1);
  expect([...container.querySelectorAll('code')].filter(code => code.textContent === '/home/ana/projetos/meu')).toHaveLength(1);
  expect([...container.querySelectorAll('button')].filter(button => button.textContent === 'Copiar caminho')).toHaveLength(1);
  expect(container.textContent).not.toContain('VS Code');
  expect(container.textContent).not.toContain('Copiar comando');
  expect(container.querySelector('a')).toBeNull();
  expect(container.textContent).not.toContain('Armazenamento do projeto');
});
it('shows only the folder, without board or profiles', async () => {
  await act(async () => root.render(summary()));
  expect(container.textContent).not.toContain('Quadro do GitHub');
  expect(container.textContent).not.toContain('Perfis');
});
it('falls back to the stored path when the project has no folder under /projetos', async () => {
  await act(async () => root.render(summary({ folder: null, fallbackPath: 'C:\\Projetos\\Antigo' })));
  expect(container.textContent).toContain('C:\\Projetos\\Antigo');
  expect(container.textContent).toContain('ainda não tem uma pasta em /projetos');
});
