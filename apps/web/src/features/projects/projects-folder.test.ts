// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProjectsFolderStatus, ProjectsFolderView } from '#contracts';
import { ProjectsFolderChooser } from './ProjectsFolderChooser.js';
import { ProjectFolderBlock } from './ProjectFolderBlock.js';
import { ProjectsFolderPanel } from './ProjectsFolderPanel.js';
import { hostFolderPath, projectsFolderStep } from './projects-folder.js';

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('../../api/http.js', async (original) => ({ ...await original<typeof import('../../api/http.js')>(), requestJson: request }));

const ready: ProjectsFolderStatus = { container_path: '/projetos', host_path: 'C:\\dev\\projetos', state: 'ready', diagnostic: null };
const notMounted: ProjectsFolderStatus = { container_path: '/projetos', host_path: null, state: 'not_mounted', diagnostic: { code: 'PROJECTS_FOLDER_NOT_MOUNTED', message: 'Pasta dos projetos não montada', recovery: 'Monte ./projetos.' } };
const roots: ReturnType<typeof createRoot>[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await act(async () => root.unmount()); document.body.replaceChildren(); request.mockReset(); });
async function render(element: Parameters<ReturnType<typeof createRoot>['render']>[0]) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div'); document.body.append(container);
  const root = createRoot(container); roots.push(root);
  await act(async () => root.render(element));
  return container;
}

describe('initial setup step for the Pasta dos projetos', () => {
  it('blocks while the folder is not ready and confirms only a ready, saved /projetos', () => {
    expect(projectsFolderStep(notMounted, null)).toEqual({ blocked: true, confirmed: false, canConfirm: false });
    expect(projectsFolderStep({ ...notMounted, state: 'not_writable' }, '/projetos')).toMatchObject({ blocked: true, canConfirm: false });
    expect(projectsFolderStep(ready, null)).toEqual({ blocked: false, confirmed: false, canConfirm: true });
    expect(projectsFolderStep(ready, '/projetos')).toEqual({ blocked: false, confirmed: true, canConfirm: false });
  });
  it('offers confirmation when ready and only the diagnostic with a recheck when blocked', async () => {
    const onConfirm = vi.fn(); const onRecheck = vi.fn();
    const props = { persistedRoot: null, onConfirm, onRecheck, saveError: null };
    let container = await render(createElement(ProjectsFolderPanel, { ...props, folder: ready }));
    const labels = () => [...container.querySelectorAll('button')].map((item) => item.textContent);
    expect(labels()).toContain('Confirmar pasta dos projetos');
    expect(labels()).not.toContain('Verificar de novo');
    await act(async () => [...container.querySelectorAll('button')].find((item) => item.textContent === 'Confirmar pasta dos projetos')!.click());
    expect(onConfirm).toHaveBeenCalledOnce();
    expect(container.textContent).toContain('C:\\dev\\projetos');
    expect(container.textContent).not.toContain('compose');
    container = await render(createElement(ProjectsFolderPanel, { ...props, folder: notMounted }));
    expect(labels()).not.toContain('Confirmar pasta dos projetos');
    expect(labels()).toContain('Verificar de novo');
    expect(container.textContent).toContain('Pasta dos projetos não montada');
    expect(container.textContent).toContain('Monte ./projetos.');
  });
});

describe('host path of a folder', () => {
  it('appends the project name with the separator the host path already uses', () => {
    expect(hostFolderPath('/home/ana/Dev/projetos', null)).toBe('/home/ana/Dev/projetos');
    expect(hostFolderPath('/home/ana/Dev/projetos', 'app')).toBe('/home/ana/Dev/projetos/app');
    expect(hostFolderPath('/home/ana/Dev/projetos/', 'app')).toBe('/home/ana/Dev/projetos/app');
    expect(hostFolderPath('C:\\dev\\projetos', 'app')).toBe('C:\\dev\\projetos\\app');
    expect(hostFolderPath(null, 'app')).toBeNull();
  });
});

describe('folder block', () => {
  it('leads with the computer path and a copy action, and keeps the container path in a collapsed detail', async () => {
    const container = await render(createElement(ProjectFolderBlock, { hostPath: '/home/ana/Dev/projetos', containerPath: '/projetos', status: { label: 'Pronta', ok: true }, help: 'Seus projetos ficam aqui.' }));
    const main = container.querySelector('.folder-block-path')!;
    expect(main.textContent).toContain('/home/ana/Dev/projetos');
    expect(main.querySelector('button')?.textContent).toBe('Copiar caminho');
    expect(container.querySelector('.pill')?.textContent).toBe('Pronta');
    expect(container.textContent).toContain('Seus projetos ficam aqui.');
    const details = container.querySelector('details')!;
    expect(details.open).toBe(false);
    expect(details.textContent).toContain('/projetos');
    expect(container.querySelector('.folder-block-path')?.textContent).not.toContain('/projetos/');
  });
  it('says the computer path is unavailable instead of promoting the container path', async () => {
    const container = await render(createElement(ProjectFolderBlock, { hostPath: null, containerPath: '/projetos' }));
    expect(container.querySelector('.folder-block-path')?.textContent).toContain('Caminho no computador indisponível');
    expect(container.querySelector('.folder-block-path button')).toBeNull();
    expect(container.querySelector('details')?.textContent).toContain('/projetos');
  });
});

describe('initial setup uses the footer as the only confirmation', () => {
  it('hides the in-body confirm button but keeps the recheck when blocked', async () => {
    const props = { persistedRoot: null, onConfirm: vi.fn(), onRecheck: vi.fn(), saveError: null, showConfirm: false };
    let container = await render(createElement(ProjectsFolderPanel, { ...props, folder: ready }));
    const labels = () => [...container.querySelectorAll('button')].map((item) => item.textContent);
    expect(labels()).toEqual(['Copiar caminho']);
    container = await render(createElement(ProjectsFolderPanel, { ...props, folder: notMounted }));
    expect(labels()).toEqual(['Verificar de novo']);
  });
});

describe('registration list', () => {
  const view = (changes: Partial<ProjectsFolderView>): ProjectsFolderView => ({ ...ready, projects: [], ...changes });
  it('shows the empty state when /projetos has no Git checkout', async () => {
    request.mockResolvedValue(view({}));
    const container = await render(createElement(ProjectsFolderChooser, { value: '', onSelect: vi.fn(), disabled: false, error: null }));
    expect(container.textContent).toContain('Nenhum checkout Git encontrado em C:\\dev\\projetos. Clone ou crie um projeto dentro dela.');
  });
  it('lists checkouts and selects the container path, with copy and no VS Code link', async () => {
    request.mockResolvedValue(view({ projects: [{ name: 'app', container_path: '/projetos/app', host_path: 'C:\\dev\\projetos\\app' }] }));
    const onSelect = vi.fn();
    const container = await render(createElement(ProjectsFolderChooser, { value: '', onSelect, disabled: false, error: null }));
    expect(request).toHaveBeenCalledWith('/api/v1/projects-folder');
    await act(async () => container.querySelector<HTMLInputElement>('input[type="radio"]')!.click());
    expect(onSelect).toHaveBeenCalledWith('/projetos/app');
    expect(container.querySelector('a')).toBeNull();
    expect(container.textContent).not.toContain('VS Code');
    expect(container.textContent).toContain('Copiar caminho');
    expect(container.textContent).toContain('C:\\dev\\projetos\\app');
    expect(container.textContent).not.toContain('/projetos/app');
  });
  it('shows a folder already registered as taken, without letting it be chosen', async () => {
    request.mockResolvedValue(view({ projects: [{ name: 'app', container_path: '/projetos/app', host_path: 'C:\\dev\\projetos\\app', registered_as: 'Meu app' }] }));
    const container = await render(createElement(ProjectsFolderChooser, { value: '', onSelect: vi.fn(), disabled: false, error: null }));
    expect(container.textContent).toContain('já cadastrada como Meu app');
    expect(container.querySelector<HTMLInputElement>('input[type="radio"]')!.disabled).toBe(true);
  });
  it('shows the diagnostic when the folder is not ready', async () => {
    request.mockResolvedValue(view({ ...notMounted }));
    const container = await render(createElement(ProjectsFolderChooser, { value: '', onSelect: vi.fn(), disabled: false, error: null }));
    expect(container.textContent).toContain('Pasta dos projetos não montada');
    expect(container.textContent).not.toContain('Nenhum checkout Git encontrado');
  });
});
