// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { HttpCreationView } from '#contracts';
import { CreationResult, ProjectCreationDialog } from './ProjectCreationDialog.js';
import { boardStages } from './creation-effects.js';

const { request, metadata } = vi.hoisted(() => ({ request: vi.fn(), metadata: vi.fn() }));
vi.mock('../../api/http.js', async (original) => ({ ...await original<typeof import('../../api/http.js')>(), requestJson: request, requestJsonWithMetadata: metadata }));
vi.mock('./CreationConditions.js', () => ({ CreationConditions: () => null }));

const id = '00000000-0000-4000-8000-000000000091';
const boardKinds = ['create_board', 'configure_status', 'link_repository', 'configure_view', 'verify_board'] as const;
const hostRoot = '/home/ana/Dev/maestri/projetos';
function makeView(state: HttpCreationView['creation']['state'], overrides: Partial<HttpCreationView> = {}): HttpCreationView {
  return {
    creation: { id, operation_id: id, project_id: null, plan_hash: 'a'.repeat(64), revision: 1, state, baseline_sha: null, baseline_ref: null, diagnostic: null, created_at_ms: 1,
      plan: { format_version: 1, installation_id: id, settings_e_tag: '"one"', projects_root: '/projetos', destination: '/projetos/teste', parent_identity: 'a'.repeat(64), template_digest: 'a'.repeat(64), files: [],
        input: { name: 'Teste', template_id: 'engineering', template_digest: 'a'.repeat(64), destination_relative: 'teste', creation_mode: 'remote_push', base_branch: 'main', triage_enabled: true,
          remote: { owner_id: 'account', name: 'teste', visibility: 'private' }, board_name: 'Teste' },
        engineering: { tracker: 'github', domain: 'single-context', instruction_file: 'AGENTS.md', triage_enabled: true, installs_skills: false, creates_labels: false }, account: { state: 'observed', id: 'account', login: 'operator' }, owner_id: 'account',
        effects: ['create_directory', 'write_template_and_engineering', 'initialize_git', 'create_conventional_baseline', 'create_repository', 'associate_origin', 'baseline_push', ...boardKinds, 'register_local_project'] } },
    confirmed_effects: [{ step: 'directory', state: 'confirmed' }, { step: 'files', state: 'confirmed' }, { step: 'git', state: 'confirmed' }, { step: 'baseline', state: 'confirmed' }],
    pending_effects: [{ step: 'registration', state: 'not_started' }], effects: [],
    remote_effects: (['create_repository', 'associate_origin', 'baseline_push'] as const).map((kind) => ({ kind, operation_id: null, state: 'not_started', identity: {}, reason: null })) as HttpCreationView['remote_effects'],
    prerequisites: [], diagnostics: [], board_operations: [], board_name: null, board_url: null, next_action: 'wait', event_cursor: '1', ...overrides,
  };
}
const roots: ReturnType<typeof createRoot>[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await act(async () => root.unmount()); document.body.replaceChildren(); request.mockReset(); metadata.mockReset(); vi.unstubAllGlobals(); });
type ResultProps = Partial<Parameters<typeof CreationResult>[0]>;
function resultElement(view: HttpCreationView, props: ResultProps = {}) {
  return createElement(CreationResult, { creationId: id, load: { status: 'ready', view, etag: '"one"' }, onRefresh: vi.fn(), onOpenProject: vi.fn(), canReconcile: false, reconciling: false, reconcileUncertain: false, reconcileNotice: '', onReconcile: vi.fn(), onConsultReconcile: vi.fn(), ...props });
}
async function render(element: Parameters<ReturnType<typeof createRoot>['render']>[0]) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div'); document.body.append(container);
  const root = createRoot(container); roots.push(root);
  await act(async () => root.render(element));
  return { container, root };
}
function find(container: HTMLElement, label: string) { return [...container.querySelectorAll('button')].find((item) => item.textContent === label); }

it('lists every planned step from the start, so the counter and the list agree', async () => {
  const { container } = await render(resultElement(makeView('running')));
  expect(container.textContent).toContain('4 de 13 etapas confirmadas');
  expect(container.querySelectorAll('.creation-effect-row')).toHaveLength(13);
  for (const label of ['Criar quadro Kanban', 'Configurar as cinco colunas', 'Vincular quadro ao repositório', 'Configurar visualização Kanban', 'Conferir quadro e colunas']) expect(container.textContent).toContain(label);
});

it('builds the board stages from the plan and lets the controller operations override them', () => {
  const planned = boardStages(makeView('running'));
  expect(planned.map((stage) => stage.kind)).toEqual([...boardKinds]);
  expect(planned.every((stage) => stage.state === 'not_started')).toBe(true);
  const started = makeView('running', { board_operations: [{ operation_id: id, kind: 'create_board', state: 'confirmed', reason: null } as HttpCreationView['board_operations'][number]] });
  expect(boardStages(started).map((stage) => stage.state)).toEqual(['confirmed', 'not_started', 'not_started', 'not_started', 'not_started']);
});

it('says "No GitHub" and drops the redundant progress caption and the idle next-action card', async () => {
  const { container } = await render(resultElement(makeView('running')));
  expect(container.textContent).toContain('No GitHub');
  expect(container.textContent).not.toContain('Efeitos remotos e pendências');
  expect(container.textContent).not.toContain('Progresso por etapas confirmadas');
  expect(container.textContent).not.toContain('Aguardar conclusão');
  const reconcile = await render(resultElement(makeView('partial', { next_action: 'reconcile' })));
  expect(reconcile.container.textContent).toContain('Reconciliar os efeitos incertos');
});

it('shows the folder as on the computer, with the container path only as a detail', async () => {
  const { container } = await render(resultElement(makeView('running'), ));
  expect(container.querySelector('.folder-block-location')?.textContent).toBe('Caminho no computador indisponível.');
  const withHost = await render(resultElement(makeView('running'), { hostRoot }));
  expect(withHost.container.querySelector('.folder-block-location')?.textContent).toBe(`${hostRoot}/teste`);
  expect(withHost.container.querySelector(`button[aria-label="Copiar caminho: ${hostRoot}/teste"]`)).not.toBeNull();
  expect(withHost.container.querySelector('.folder-block-details')?.textContent).toContain('/projetos/teste');
});

it('hides the query button while updates are automatic and after completion', async () => {
  for (const state of ['pending', 'running', 'completed'] as const) {
    const { container } = await render(resultElement(makeView(state)));
    expect(container.textContent).not.toContain('consultar de novo');
    expect(container.textContent).not.toContain('Consultar criação novamente');
  }
});

it('offers the query button when the refresh failed or the updates stopped, with visible feedback', async () => {
  const onRefresh = vi.fn();
  const failed = await render(resultElement(makeView('running'), { onRefresh, load: { status: 'ready', view: makeView('running'), etag: '"one"', error: 'Offline' } }));
  expect(find(failed.container, 'Tentar consultar de novo')).toBeDefined();
  const partial = await render(resultElement(makeView('partial'), { onRefresh }));
  const button = find(partial.container, 'Tentar consultar de novo')!;
  expect(button).toBeDefined();
  await act(async () => button.click());
  expect(onRefresh).toHaveBeenCalledOnce();
  expect(find(partial.container, 'Consultando…')?.disabled).toBe(true);
  const refreshed = makeView('partial');
  await act(async () => partial.root.render(resultElement(refreshed, { onRefresh, load: { status: 'ready', view: refreshed, etag: '"two"' } })));
  expect(find(partial.container, 'Tentar consultar de novo')?.disabled).toBe(false);
  expect(partial.container.textContent).toMatch(/Atualizado às \d{2}:\d{2}/);
});

it('shows the computer path in the form preview of the dialog', async () => {
  request.mockImplementation(async (path: string) => {
    if (path.endsWith('/scaffold/options')) return { templates: [{ id: 'engineering', digest: 'a'.repeat(64), label: 'Engenharia' }], projects_root: '/projetos', account: { id: 'account', login: 'operator' }, creation_modes: [{ mode: 'remote_push', capability: { available: true } }], prerequisites: [] };
    if (path.endsWith('/projects-folder')) return { container_path: '/projetos', host_path: hostRoot, state: 'ready', diagnostic: null, projects: [] };
    throw new Error('Unexpected request');
  });
  const { container } = await render(createElement(ProjectCreationDialog, { creationId: null, onCreationId: vi.fn(), onPlanEdit: vi.fn(), onPlanReview: vi.fn(), onOpenProject: vi.fn() }));
  expect(container.querySelector('#creation-destination-preview .folder-block-location')?.textContent).toBe(`${hostRoot}/(pasta do projeto)`);
  expect(container.querySelector('#creation-destination-preview .folder-block-details')?.textContent).toContain('/projetos');
});
