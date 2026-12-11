// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { SettingsView, HttpDiagnosticsView } from '#contracts';
import { ProjectConfigurationForm } from './ProjectForm.js';

const { request, metadata } = vi.hoisted(() => ({ request: vi.fn(), metadata: vi.fn() }));
vi.mock('../../api/http.js', async (original) => ({ ...await original<typeof import('../../api/http.js')>(), getControllerInstanceId: () => 'test-instance', requestJson: request, requestJsonWithMetadata: metadata }));
const roots: ReturnType<typeof createRoot>[] = [];
let sequence = 0;
const emptyDiagnostics: HttpDiagnosticsView = { context: { scope: 'host' }, supported_checks: ['configuration', 'maestri_context', 'github_identity'], event_cursor: '1', reports: [], diagnostics: [] };
const toolOptions = {
  tools: { git: { state: 'observed', version: '2.45.1', diagnostic: null }, gh: { state: 'observed', version: '2.50.0', diagnostic: null }, omp: { state: 'observed', version: '3.0.0', diagnostic: null }, maestri: { state: 'observed', version: '1.2.3', diagnostic: null } },
  maestri_connection: { state: 'connected', diagnostic: null }, skills: { state: 'complete', list_version: 1, missing: [], recovery: null }, observed_at_ms: 1,
};

async function mount(notificationSettings?: ReactNode, tools: unknown = toolOptions) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const settings: SettingsView = {
    settings: { id: 'local', installation_id: `installation-${++sequence}`, account_id: null, designated_host: null,
      projects_root: '/projetos', automation_enabled: false, revision: 1, created_at_ms: 1, updated_at_ms: 1,
      time_defaults: { format_version: 1, polling_interval_ms: 15000, passage_active_time_ms: 1800000, question_ttl: { state: 'not_configured' } },
      artifact_policy: { format_version: 1, automatic_deletion: false } },
    profiles: [], profile_counts: { all: 3, implementer: 1, reviewer: 1, guide: 1 }, event_cursor: '1',
    onboarding: { suppressed: true, completed_at_ms: null, first_incomplete_step: null, prerequisites: [] },
    projects_folder: { container_path: '/projetos', host_path: '/home/aluno/projetos', state: 'ready', diagnostic: null },
  };
  request.mockImplementation(async (path: string) => {
    if (path === '/api/v1/settings') return settings;
    if (path === '/api/v1/settings/tool-options') return tools;
    if (path === '/api/v1/ai-login') return { state: 'idle', provider: null, launch_url: null, relay_active: false, portal_opened: false, expires_at: null, error_code: null, connection: { provider: 'claude', method: 'subscription' } };
    return emptyDiagnostics;
  });
  metadata.mockImplementation(async (path: string) => {
    if (path.includes('github-options')) throw new Error('GitHub unavailable');
    return { data: settings, etag: '"original"' };
  });
  const container = document.createElement('div'); document.body.append(container);
  const root = createRoot(container); roots.push(root);
  await act(async () => root.render(createElement(ProjectConfigurationForm, { projectId: null, onSaveIssue: () => {}, ...(notificationSettings ? { notificationSettings } : {}) })));
  return container;
}
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  document.body.replaceChildren(); request.mockReset(); metadata.mockReset(); vi.unstubAllGlobals();
  sessionStorage.clear();
});
const tabs = (container: HTMLElement) => [...container.querySelectorAll<HTMLElement>('[role="tab"]')];
const tab = (container: HTMLElement, name: string) => tabs(container).find(item => item.firstChild?.textContent === name)!;
const panel = (container: HTMLElement, name: string) => document.getElementById(tab(container, name).getAttribute('aria-controls')!)!;
const open = (container: HTMLElement, name: string) => act(async () => tab(container, name).click());
const saveButton = (container: HTMLElement) => [...container.querySelectorAll('button')].find(item => item.textContent === 'Salvar configuração')!;

it('organizes the global settings in tabs: Contas, Execução, Projetos and Sobre esta instalação, with no Notificações when not applicable', async () => {
  const container = await mount();
  expect(tabs(container).map(item => item.firstChild?.textContent)).toEqual(['Contas', 'Execução', 'Projetos', 'Sobre esta instalação']);
  expect(tab(container, 'Contas').getAttribute('aria-selected')).toBe('true');
  expect(panel(container, 'Contas').hidden).toBe(false);
  for (const name of ['Execução', 'Projetos', 'Sobre esta instalação']) expect(panel(container, name).hidden).toBe(true);
});

it('adds a Notificações tab only when the notification settings apply', async () => {
  const container = await mount(createElement('p', null, 'Notificações locais ativas'));
  expect(tabs(container).map(item => item.firstChild?.textContent)).toEqual(['Contas', 'Execução', 'Projetos', 'Notificações', 'Sobre esta instalação']);
  expect(panel(container, 'Notificações').textContent).toContain('Notificações locais ativas');
});

it('has no summary at the top repeating what the sections show', async () => {
  const container = await mount();
  expect(container.querySelector('.settings-overview')).toBeNull();
  expect(container.textContent).not.toContain('Resumo dos valores salvos');
  expect(container.textContent).not.toContain('Operação desta instalação');
  expect(container.textContent?.match(/Perfis de execução/g)).toHaveLength(1);
});

it('puts each account on one status line in Contas', async () => {
  const container = await mount();
  const contas = panel(container, 'Contas');
  const lines = [...contas.querySelectorAll('.account-status-line')].map(item => item.textContent?.replace(/\s+/g, ' '));
  expect(lines).toHaveLength(2);
  expect(lines[0]).toContain('GitHub: Nenhuma conta vinculada');
  expect(lines[1]).toContain('IA: Claude ✓ (assinatura)');
});

it('keeps automation, profiles, times and question deadline together in Execução', async () => {
  const container = await mount();
  const execucao = panel(container, 'Execução');
  expect(execucao.textContent).toContain('Automação global habilitada');
  expect(execucao.textContent).toContain('1 Implementador · 1 Revisor');
  expect(execucao.querySelector('a[href="#principal/perfis"]')).not.toBeNull();
  expect(execucao.textContent).toContain('Intervalo de consulta');
  expect(execucao.textContent).toContain('Definir prazo para perguntas');
  expect(execucao.querySelector('details')).toBeNull();
});

it('shows the projects folder as a single line with the computer path and copy action', async () => {
  const container = await mount();
  const projetos = panel(container, 'Projetos');
  expect(projetos.querySelectorAll('.folder-block')).toHaveLength(1);
  expect(projetos.querySelector('.folder-block-location')?.textContent).toBe('/home/aluno/projetos');
  expect(projetos.textContent).toContain('Copiar caminho');
  expect(projetos.textContent).not.toContain('Seus projetos ficam nesta pasta');
  expect(projetos.textContent).not.toContain('Pasta dos projetos confirmada');
  expect(container.textContent?.match(/\/home\/aluno\/projetos/g)).toHaveLength(1);
});

it('collapses tools, versions and records into Sobre esta instalação without alerting when all is available', async () => {
  const container = await mount();
  await vi.waitFor(() => expect(panel(container, 'Sobre esta instalação').querySelectorAll('.tool-line').length).toBeGreaterThan(0));
  const sobre = panel(container, 'Sobre esta instalação');
  expect(sobre.textContent).toContain('Git 2.45.1');
  expect(sobre.querySelector('a[href="#principal/registros"]')).not.toBeNull();
  expect(sobre.querySelector('[role="alert"]')).toBeNull();
  expect(tab(container, 'Sobre esta instalação').hasAttribute('data-note')).toBe(false);
});

it('flags Sobre esta instalação only when a tool is unavailable', async () => {
  const broken = { ...toolOptions, tools: { ...toolOptions.tools, omp: { state: 'unavailable', version: null, diagnostic: 'TOOL_NOT_FOUND' } } };
  const container = await mount(undefined, broken);
  await vi.waitFor(() => expect(tab(container, 'Sobre esta instalação').getAttribute('data-note')).toBe('true'));
  expect(panel(container, 'Sobre esta instalação').querySelector('[role="alert"]')?.textContent).toContain('OMP');
});

it('keeps a single Salvar configuração, active only when there are changes', async () => {
  const container = await mount();
  expect([...container.querySelectorAll('button')].filter(item => item.textContent === 'Salvar configuração')).toHaveLength(1);
  expect(container.querySelector('.form-actions-card')?.contains(saveButton(container))).toBe(true);
  expect(saveButton(container).disabled).toBe(true);
  expect(container.querySelector('.form-actions-card')?.textContent).toContain('Nenhuma alteração pendente.');
  await open(container, 'Execução');
  const automation = [...panel(container, 'Execução').querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find(node => node.closest('label')?.textContent?.includes('Automação global habilitada'))!;
  await act(async () => automation.click());
  expect(saveButton(container).disabled).toBe(false);
  expect(tab(container, 'Execução').getAttribute('data-note')).toBe('true');
  expect(container.querySelector('.form-actions-card')?.textContent).toContain('Há alterações não salvas.');
  await act(async () => automation.click());
  expect(saveButton(container).disabled).toBe(true);
  expect(tab(container, 'Execução').hasAttribute('data-note')).toBe(false);
});
