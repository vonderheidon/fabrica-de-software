// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { HttpOperationSummary } from '#contracts';

const requestJson = vi.fn();
const refresh = vi.fn();
let summary: HttpOperationSummary;
let activeAttempt: Record<string, unknown> | null = null;
vi.mock('../../api/http.js', async importOriginal => ({ ...(await importOriginal<typeof import('../../api/http.js')>()), requestJson: (...args: unknown[]) => requestJson(...args) }));
vi.mock('./useOperation.js', () => ({ useOperation: () => ({ data: summary, loading: false, refreshing: false, error: null, stale: false, refresh }) }));
vi.mock('./useActiveAttempt.js', () => ({ useActiveAttempt: () => ({ data: activeAttempt, valid: true, loading: false, refreshing: false, error: null, stale: false, refresh }) }));
import { ToastProvider } from '../../app/Toast.js';
import { DashboardPanel } from './DashboardPanel.js';

const base = (): HttpOperationSummary => ({
  stage_activity: null, account: { id: 'a', login: 'operator', observed_id: 'a', observed_at_ms: 1 }, host: { designated: null, current: 'host', matches: true },
  automation: { enabled: true, dispatch_paused: false, project_enabled: null }, active_attempt: null, active_attempt_count: 0,
  next_candidates: [], candidate_observation: { state: 'recorded', requires_revalidation: true, order: 'observed_queue_order', has_more: false, available_count: 0, retry_at_ms: null },
  recent_results: [], impediments: [], integration_status: { kind: 'maestri_native', observation: null, state: 'not_checked', proves_provider_execution: false },
  event_cursor: '0',
});
const asyncNoop = async () => {};
const props: ComponentProps<typeof DashboardPanel> = {
  projects: null, projectsLoad: { loading: false, refreshing: false, error: null, stale: false, empty: true }, onRefreshProjects: vi.fn(), onOpenSetup: vi.fn(), onAttempt: vi.fn(), onAuthority: vi.fn(), onOpenIssue: vi.fn(),
  onboarding: { load: { snapshot: null, loading: false, refreshing: false, error: null }, operation: { status: 'idle' }, busy: false, refresh: async () => null,
    saveProjectsRoot: asyncNoop, complete: asyncNoop, suppress: asyncNoop, recover: asyncNoop },
};

let container: HTMLDivElement;
let root: Root;
const button = (name: string) => [...container.querySelectorAll('button')].find(item => item.textContent === name) as HTMLButtonElement | undefined;
async function render(): Promise<void> {
  await act(async () => root.render(createElement(ToastProvider, null, createElement(DashboardPanel, props))));
}
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  requestJson.mockReset().mockResolvedValue({});
  refresh.mockReset();
  summary = base();
  activeAttempt = null;
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it('Atualizar painel syncs the projects with automation and then re-reads the panel', async () => {
  requestJson.mockResolvedValue({ synced: 2 });
  await render();
  await act(async () => button('Atualizar painel')!.click());
  expect(requestJson).toHaveBeenCalledWith('/api/v1/board/sync', { method: 'POST', body: '{}' });
  expect(refresh).toHaveBeenCalled();
  expect(props.onRefreshProjects).toHaveBeenCalled();
});

it('disables Atualizar painel while GitHub rate limits and sends nothing', async () => {
  summary = { ...base(), candidate_observation: { ...base().candidate_observation, retry_at_ms: Date.now() + 600_000 } };
  await render();
  expect(button('Atualizar painel')!.disabled).toBe(true);
  await act(async () => button('Atualizar painel')!.click());
  expect(requestJson).not.toHaveBeenCalled();
});

it('pauses new starts through PUT /api/v1/esteira with a toast', async () => {
  await render();
  await act(async () => button('Pausar novos inícios')!.click());
  const put = requestJson.mock.calls.find(call => call[0] === '/api/v1/esteira')!;
  expect(put[1]).toMatchObject({ method: 'PUT', body: JSON.stringify({ enabled: false }) });
  expect(container.querySelector('.toast-title')?.textContent).toBe('Novos inícios pausados');
  expect(refresh).toHaveBeenCalled();
});

it('offers to turn the esteira on while it is paused, and no control when the controller pause blocks it', async () => {
  summary = { ...base(), automation: { enabled: false, dispatch_paused: false, project_enabled: null } };
  await render();
  expect(button('Ligar esteira')).toBeDefined();
  expect(button('Pausar novos inícios')).toBeUndefined();
  summary = { ...base(), automation: { enabled: false, dispatch_paused: true, project_enabled: null } };
  await render();
  expect(button('Ligar esteira')).toBeUndefined();
});

it('opens the conditions of the active attempt from Ver autoridade', async () => {
  activeAttempt = { id: 'attempt-1', project_id: 'p1', issue_number: 7, phase: 'implementing', result: null, suspension: null };
  await render();
  await act(async () => button('Ver autoridade')!.click());
  expect(props.onAuthority).toHaveBeenCalledWith('attempt-1', expect.any(HTMLElement));
});
