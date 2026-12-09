// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BoardCard, BoardView } from '#contracts';

const requestJson = vi.fn();
const requestJsonWithMetadata = vi.fn();
const announceScreen = vi.fn();
const onOpenIssue = vi.fn();
vi.mock('../../api/http.js', async importOriginal => ({ ...(await importOriginal<typeof import('../../api/http.js')>()), requestJson: (...args: unknown[]) => requestJson(...args), requestJsonWithMetadata: (...args: unknown[]) => requestJsonWithMetadata(...args) }));
vi.mock('../../app/presence.js', () => ({ announceScreen: (...args: unknown[]) => announceScreen(...args) }));
vi.mock('../projects/useProjects.js', () => ({ useProjects: () => ({ page: { items: [{ id: 'p1', name: 'Fábrica Web' }, { id: 'p2', name: 'Loja API' }] }, error: null, loading: false, retry: () => undefined }) }));
import { ToastProvider } from '../../app/Toast.js';
import { HttpError } from '../../api/http.js';
import { BoardScreen } from './BoardScreen.js';

const card = (number: number, column: BoardCard['column'], title: string, situation: BoardCard['situation'] = { code: 'available' }, assignees: BoardCard['assignees'] = []): BoardCard =>
  ({ item_id: `ITEM_${number}`, kind: 'issue', issue_id: `I_${number}`, number, title, url: `https://github.com/o/r/issues/${number}`, column, assignees, situation, adjusted: false, issue_version: 'a'.repeat(64) });
const view = (change: Partial<BoardView> = {}): BoardView => ({
  project_id: 'p1', revision: 1, sync: { state: 'synced', synced_at_ms: 1, retry_at_ms: null },
  esteira: { ligada: false, ocupada: false, project_automation: true, queue_size: 1 },
  columns: {
    backlog: [card(5, 'backlog', 'Livre no backlog')],
    ready: [card(30, 'ready', 'Primeira da fila', { code: 'queued', queue_position: 1 }, [{ id: 'a', login: 'eu' }]), card(10, 'ready', 'Do colega', { code: 'teammate', login: 'ana-dev' }, [{ id: 'b', login: 'ana-dev' }])],
    in_progress: [], in_review: [],
  },
  done: { expanded: false, loaded: false, cards: [] }, event_cursor: '1', ...change,
});

let container: HTMLDivElement;
let root: Root;
const calls = () => requestJson.mock.calls.map(call => `${(call[1] as RequestInit | undefined)?.method ?? 'GET'} ${String(call[0])}`);
const settle = async (ms = 0) => { await act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); }); };
async function render(projectId: string | null = 'p1'): Promise<void> {
  await act(async () => root.render(createElement(ToastProvider, null, createElement(BoardScreen, { projectId, onOpenIssue }))));
  await settle();
}
const button = (name: string) => [...container.querySelectorAll('button')].find(item => item.textContent === name) as HTMLButtonElement | undefined;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  requestJson.mockReset();
  requestJsonWithMetadata.mockReset();
  announceScreen.mockReset();
  onOpenIssue.mockReset();
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it('shows the four columns with their seals, Done collapsed, and no "updated ago" counter', async () => {
  requestJson.mockResolvedValue(view());
  await render();
  expect(calls()).toEqual(['GET /api/v1/projects/p1/board']);
  const text = container.textContent ?? '';
  for (const title of ['Backlog', 'Ready', 'In Progress', 'In Review']) expect(container.querySelector(`section[aria-label="${title}"]`)).not.toBeNull();
  expect(container.querySelector('section[aria-label="Done recolhida"]')).not.toBeNull();
  expect(text).toContain('Fila Ready · 1º');
  expect(text).toContain('Disponível');
  expect(text).toContain('@ana-dev');
  expect(text).toContain('Esteira: Pausada · livre');
  expect(text).toContain('Automação do projeto: habilitada');
  expect(text).toContain('Fila Ready: 1 no rodízio');
  expect(text).not.toContain('Atualizado há');
  expect(announceScreen).toHaveBeenCalledWith('board', 'p1');
});

it('loads the 20 latest Done cards only when asked, and announces nothing of them before', async () => {
  requestJson.mockImplementation(async (path: string) => path.includes('done=20')
    ? view({ done: { expanded: true, loaded: true, cards: [card(1, 'done', 'Concluída antiga')] } }) : view());
  await render();
  expect(calls().some(call => call.includes('done='))).toBe(false);
  await act(async () => button('Mostrar')!.click());
  await settle();
  expect(calls()).toContain('GET /api/v1/projects/p1/board?done=20');
  expect(container.querySelector('section[aria-label="Done"]')?.textContent).toContain('Concluída antiga');
  await act(async () => button('Recolher')!.click());
  await settle();
  expect(container.querySelector('section[aria-label="Done recolhida"]')).not.toBeNull();
});

it('keeps the cards, disables Sincronizar and gives the exact unblock time while GitHub rate limits', async () => {
  const retryAt = Date.now() + 3_600_000;
  requestJson.mockResolvedValue(view({ sync: { state: 'rate_limited', synced_at_ms: 1, retry_at_ms: retryAt } }));
  await render();
  expect(button('Sincronizar')!.disabled).toBe(true);
  expect(container.textContent).toContain('GitHub bloqueou consultas temporariamente');
  expect(container.querySelector('time')?.getAttribute('datetime')).toBe(new Date(retryAt).toISOString());
  expect(container.textContent).toContain('Primeira da fila');
  expect(button('Mostrar')!.disabled).toBe(true);
});

it('treats a refused sync as the rate limit and keeps the board', async () => {
  const retryAt = Date.now() + 600_000;
  requestJson.mockImplementation(async (_path: string, init?: RequestInit) => {
    if (init?.method === 'POST') throw new HttpError(503, 'GITHUB_RATE_LIMITED', 'Limite', null, [], null, null, { retry_at_ms: retryAt });
    return view();
  });
  await render();
  await act(async () => button('Sincronizar')!.click());
  await settle();
  expect(container.textContent).toContain('GitHub bloqueou consultas temporariamente');
  expect(button('Sincronizar')!.disabled).toBe(true);
  expect(container.textContent).toContain('Primeira da fila');
});

it('turns the esteira on with a toast and reads the new state', async () => {
  let ligada = false;
  requestJson.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path === '/api/v1/esteira') { ligada = JSON.parse(String(init?.body)).ligada; return { ligada, operation_id: 'o', receipt: { revision: 1, event_cursor: '2' } }; }
    return view({ esteira: { ligada, ocupada: false, project_automation: true, queue_size: 1 } });
  });
  await render();
  expect(button('Pausar novos inícios')).toBeUndefined();
  await act(async () => button('Ligar esteira')!.click());
  await settle();
  const put = requestJson.mock.calls.find(call => call[0] === '/api/v1/esteira')!;
  expect((put[1] as RequestInit).method).toBe('PUT');
  expect(((put[1] as RequestInit).headers as Record<string, string>)['Idempotency-Key']).toMatch(/^[0-9a-f-]{36}$/);
  expect(container.querySelector('.toast-title')?.textContent).toBe('Esteira ligada');
  expect(button('Pausar novos inícios')).toBeDefined();
});

it('refreshes silently when board.updated arrives for this project, and ignores another project', async () => {
  requestJson.mockResolvedValue(view());
  await render();
  const before = requestJson.mock.calls.length;
  const frame = (project: string) => ({ entity: { type: 'project', id: project }, revision: 2, operation_id: 'o', event_type: 'board.updated', project_id: project, facts: {}, seq: '7' });
  await act(async () => { window.dispatchEvent(new CustomEvent('factory-controller-event', { detail: frame('p2') })); });
  await settle(400);
  expect(requestJson.mock.calls.length).toBe(before);
  requestJson.mockResolvedValue(view({ revision: 2, columns: { ...view().columns, backlog: [card(6, 'backlog', 'Nova no backlog')] } }));
  await act(async () => { window.dispatchEvent(new CustomEvent('factory-controller-event', { detail: frame('p1') })); });
  await settle(400);
  expect(requestJson.mock.calls.length).toBe(before + 1);
  expect(container.textContent).toContain('Nova no backlog');
  expect(container.querySelector('[role="alert"]')).toBeNull();
});

it('says the first read is under way when the controller has no snapshot yet', async () => {
  requestJson.mockResolvedValue(view({ sync: { state: 'never', synced_at_ms: null, retry_at_ms: null }, columns: { backlog: [], ready: [], in_progress: [], in_review: [] } }));
  await render();
  expect(container.textContent).toContain('Lendo o Project no GitHub pela primeira vez');
});

it('opens the issue modal from the card title and marks adjusted cards with the seal', async () => {
  const adjusted = { ...card(30, 'ready', 'Primeira da fila'), adjusted: true };
  requestJson.mockResolvedValue(view({ columns: { backlog: [card(5, 'backlog', 'Livre no backlog')], ready: [adjusted], in_progress: [], in_review: [] } }));
  await render();
  expect(container.textContent).toContain('⚙ ajustada');
  expect(container.querySelectorAll('.board-adjusted')).toHaveLength(1);
  const title = [...container.querySelectorAll('button.board-card-link')].find(item => item.textContent === 'Primeira da fila') as HTMLButtonElement;
  await act(async () => title.click());
  expect(onOpenIssue).toHaveBeenCalledWith('p1', 'I_30', title);
});

it('does not turn a draft or a pull request into a link to the modal', async () => {
  const draft = { ...card(40, 'backlog', 'Rascunho do Project', { code: 'draft' }), kind: 'draft' as const, issue_id: null };
  requestJson.mockResolvedValue(view({ columns: { backlog: [draft], ready: [], in_progress: [], in_review: [] } }));
  await render();
  expect(container.textContent).toContain('Rascunho do Project');
  expect(container.querySelector('button.board-card-link')).toBeNull();
});

it('offers Executar on free cards and Reexecutar after a finished attempt, never on a teammate card or Done', async () => {
  requestJson.mockResolvedValue(view({ columns: { backlog: [card(5, 'backlog', 'Livre no backlog')],
    ready: [card(10, 'ready', 'Do colega', { code: 'teammate', login: 'ana-dev' }, [{ id: 'b', login: 'ana-dev' }]), card(11, 'ready', 'Rodou antes', { code: 'last_outcome', outcome: 'failed' })], in_progress: [], in_review: [] } }));
  await render();
  expect([...container.querySelectorAll('.board-card-action')].map(item => item.getAttribute('aria-label'))).toEqual(['Executar #5', 'Reexecutar #11']);
});

it('Executar posts the version of the card with an Idempotency-Key, shows the result in a toast and reads the Quadro again', async () => {
  requestJson.mockResolvedValue(view());
  requestJsonWithMetadata.mockResolvedValue({ data: { result: 'queued', esteira_pausada: true, operation_id: 'op' }, etag: null });
  await render();
  const before = requestJson.mock.calls.length;
  await act(async () => (container.querySelector('.board-card-action') as HTMLButtonElement).click());
  await settle();
  expect(requestJsonWithMetadata).toHaveBeenCalledOnce();
  const [path, init] = requestJsonWithMetadata.mock.calls[0] as [string, RequestInit & { headers: Record<string, string> }];
  expect(path).toBe('/api/v1/projects/p1/issues/I_5/execute');
  expect(init.method).toBe('POST'); expect(init.headers['Idempotency-Key']).toMatch(/^[0-9a-f-]{36}$/);
  expect(JSON.parse(String(init.body))).toEqual({ issue_version: 'a'.repeat(64) });
  expect(container.textContent).toContain('#5 na Fila Ready');
  expect(container.textContent).toContain('A esteira está pausada');
  expect(requestJson.mock.calls.length).toBeGreaterThan(before);
});

it('a refused Executar shows the controller message and starts nothing else', async () => {
  requestJson.mockResolvedValue(view());
  requestJsonWithMetadata.mockRejectedValue(new HttpError(409, 'ISSUE_CHANGED', 'A issue mudou, confira antes de executar.', null, [], null, null, null, []));
  await render();
  await act(async () => (container.querySelector('.board-card-action') as HTMLButtonElement).click());
  await settle();
  expect(container.textContent).toContain('A issue mudou, confira antes de executar.');
  expect(requestJsonWithMetadata).toHaveBeenCalledOnce();
});
