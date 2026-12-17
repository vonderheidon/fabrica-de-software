// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BoardCard, BoardView } from '#contracts';

const requestJson = vi.fn();
const requestJsonWithMetadata = vi.fn();
const onOpenIssue = vi.fn();
vi.mock('../../api/http.js', async importOriginal => ({ ...(await importOriginal<typeof import('../../api/http.js')>()), requestJson: (...args: unknown[]) => requestJson(...args), requestJsonWithMetadata: (...args: unknown[]) => requestJsonWithMetadata(...args) }));
vi.mock('../projects/useProjects.js', () => ({ useProjects: () => ({ page: { items: [{ id: 'p1', name: 'Fábrica Web' }, { id: 'p2', name: 'Loja API' }] }, error: null, loading: false, retry: () => undefined }) }));
import { ToastProvider } from '../../app/Toast.js';
import { createPresenceStore, PresenceProvider, type PresenceStore } from '../../app/presence.js';
import { HttpError } from '../../api/http.js';
import { BoardScreen } from './BoardScreen.js';
import type { BoardTab } from './board-model.js';

const card = (number: number, column: BoardCard['column'], title: string, situation: BoardCard['situation'] = { code: 'available' }, assignees: BoardCard['assignees'] = []): BoardCard =>
  ({ item_id: `ITEM_${number}`, kind: 'issue', issue_id: `I_${number}`, number, title, url: `https://github.com/o/r/issues/${number}`, column, assignees, situation, adjusted: false, triage: null, map: null, issue_version: 'a'.repeat(64) });
const view = (change: Partial<BoardView> = {}): BoardView => ({
  project_id: 'p1', revision: 1, sync: { state: 'synced', synced_at_ms: 1, retry_at_ms: null },
  pipeline: { enabled: false, busy: false, project_automation: true, queue_size: 1 },
  columns: {
    triage: [], maps: [], backlog: [card(5, 'backlog', 'Livre no backlog')],
    ready: [card(30, 'ready', 'Primeira da fila', { code: 'queued', queue_position: 1 }, [{ id: 'a', login: 'eu' }]), card(10, 'ready', 'Do colega', { code: 'teammate', login: 'ana-dev' }, [{ id: 'b', login: 'ana-dev' }])],
    in_progress: [], in_review: [],
  },
  done: { expanded: false, loaded: false, cards: [] }, event_cursor: '1', ...change,
});

let container: HTMLDivElement;
let root: Root;
let presence: PresenceStore;
const calls = () => requestJson.mock.calls.map(call => `${(call[1] as RequestInit | undefined)?.method ?? 'GET'} ${String(call[0])}`);
const settle = async (ms = 0) => { await act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); }); };
async function render(projectId: string | null = 'p1', tab: BoardTab = 'all'): Promise<void> {
  await act(async () => root.render(createElement(ToastProvider, null, createElement(PresenceProvider, { store: presence }, createElement(BoardScreen, { projectId, tab, onOpenIssue })))));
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
  presence = createPresenceStore();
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
  expect(presence.current()).toMatchObject({ view: 'board', projectId: 'p1' });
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
  let enabled = false;
  requestJson.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path === '/api/v1/esteira') { enabled = JSON.parse(String(init?.body)).enabled; return { enabled, operation_id: 'o', receipt: { revision: 1, event_cursor: '2' } }; }
    return view({ pipeline: { enabled, busy: false, project_automation: true, queue_size: 1 } });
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
  requestJson.mockResolvedValue(view({ sync: { state: 'never', synced_at_ms: null, retry_at_ms: null }, columns: { triage: [], maps: [], backlog: [], ready: [], in_progress: [], in_review: [] } }));
  await render();
  expect(container.textContent).toContain('Lendo o Project no GitHub pela primeira vez');
});

it('opens the issue modal from the card title and marks adjusted cards with the seal', async () => {
  const adjusted = { ...card(30, 'ready', 'Primeira da fila'), adjusted: true };
  requestJson.mockResolvedValue(view({ columns: { triage: [], maps: [], backlog: [card(5, 'backlog', 'Livre no backlog')], ready: [adjusted], in_progress: [], in_review: [] } }));
  await render();
  expect(container.textContent).toContain('⚙ ajustada');
  expect(container.querySelectorAll('.board-adjusted')).toHaveLength(1);
  const title = [...container.querySelectorAll('button.board-card-link')].find(item => item.textContent === 'Primeira da fila') as HTMLButtonElement;
  await act(async () => title.click());
  expect(onOpenIssue).toHaveBeenCalledWith('p1', 'I_30', title);
});

it('does not turn a draft or a pull request into a link to the modal', async () => {
  const draft = { ...card(40, 'backlog', 'Rascunho do Project', { code: 'draft' }), kind: 'draft' as const, issue_id: null };
  requestJson.mockResolvedValue(view({ columns: { triage: [], maps: [], backlog: [draft], ready: [], in_progress: [], in_review: [] } }));
  await render();
  expect(container.textContent).toContain('Rascunho do Project');
  expect(container.querySelector('button.board-card-link')).toBeNull();
});

it('offers Executar on free cards and Reexecutar after a finished attempt, never on a teammate card or Done', async () => {
  requestJson.mockResolvedValue(view({ columns: { triage: [], maps: [], backlog: [card(5, 'backlog', 'Livre no backlog')],
    ready: [card(10, 'ready', 'Do colega', { code: 'teammate', login: 'ana-dev' }, [{ id: 'b', login: 'ana-dev' }]), card(11, 'ready', 'Rodou antes', { code: 'last_outcome', outcome: 'failed' })], in_progress: [], in_review: [] } }));
  await render();
  expect([...container.querySelectorAll('.board-card-action')].map(item => item.getAttribute('aria-label'))).toEqual(['Executar #5', 'Reexecutar #11']);
});

it('a queued card offers Iniciar agora while the esteira is free, and nothing while it is busy, yet stays draggable back to Backlog', async () => {
  const queued = card(30, 'ready', 'Primeira da fila', { code: 'queued', queue_position: 1 }, [{ id: 'a', login: 'eu' }]);
  requestJson.mockResolvedValue(view({ columns: { triage: [], maps: [], backlog: [], ready: [queued], in_progress: [], in_review: [] } }));
  await render();
  expect([...container.querySelectorAll('.board-card-action')].map(item => item.getAttribute('aria-label'))).toEqual(['Iniciar agora #30']);
  expect(container.querySelector('.board-card')?.getAttribute('draggable')).toBe('true');
  expect(container.querySelector('.board-badge')?.textContent).toBe('Fila Ready · 1º');
  requestJson.mockResolvedValue(view({ pipeline: { enabled: true, busy: true, project_automation: true, queue_size: 1 }, columns: { triage: [], maps: [], backlog: [], ready: [queued], in_progress: [], in_review: [] } }));
  await act(async () => { await root.unmount(); root = createRoot(container); });
  await render();
  expect(container.querySelector('.board-card-action')).toBeNull();
  expect(container.querySelector('.board-card')?.getAttribute('draggable')).toBe('true');
  expect(container.querySelector('.board-badge')?.textContent).toBe('Fila Ready · 1º');
});

it('a card whose attempt runs says Em execução with a link to it, and offers neither Executar nor dragging, even while the Status is still Backlog', async () => {
  requestJson.mockResolvedValue(view({ pipeline: { enabled: false, busy: true, project_automation: true, queue_size: 0 },
    columns: { triage: [], maps: [], backlog: [card(7, 'backlog', 'Em andamento', { code: 'running', attempt_id: 'att-7' }, [{ id: 'a', login: 'eu' }])], ready: [], in_progress: [], in_review: [] } }));
  await render();
  expect(container.querySelector('.board-card-action')).toBeNull();
  const seal = container.querySelector('a.board-badge') as HTMLAnchorElement;
  expect(seal.textContent).toBe('Em execução');
  expect(seal.getAttribute('href')).toBe('#principal/tentativas?attemptId=att-7&dialog=detail');
  expect(container.querySelector('.board-card')?.getAttribute('draggable')).toBe('false');
});

it('Executar posts the version of the card with an Idempotency-Key, shows the result in a toast and reads the Quadro again', async () => {
  requestJson.mockResolvedValue(view());
  requestJsonWithMetadata.mockResolvedValue({ data: { result: 'queued', pipeline_paused: true, operation_id: 'op' }, etag: null });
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

const fire = (target: Element, type: string, extra: Record<string, unknown> = {}) => {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', { value: { setData: () => undefined, effectAllowed: '', dropEffect: '' } });
  Object.assign(event, extra);
  act(() => { target.dispatchEvent(event); });
};
const cardOf = (title: string) => [...container.querySelectorAll('article')].find(item => item.textContent?.includes(title)) as HTMLElement;
const column = (title: string) => container.querySelector(`section[aria-label="${title}"]`) as HTMLElement;

it('drags the cards of Backlog and Ready, a colleague\'s too (to reorder), but not cards of other columns, and nothing while GitHub rate limits', async () => {
  const running = card(40, 'in_progress', 'Em andamento', { code: 'running', attempt_id: 'a1' } as BoardCard['situation']);
  requestJson.mockResolvedValue(view({ columns: { ...view().columns, in_progress: [running] } }));
  await render();
  expect(cardOf('Livre no backlog').getAttribute('draggable')).toBe('true');
  expect(cardOf('Primeira da fila').getAttribute('draggable')).toBe('true');
  expect(cardOf('Do colega').getAttribute('draggable')).toBe('true');
  expect(cardOf('Em andamento').getAttribute('draggable')).toBe('false');
  expect(container.querySelector('.board-card-move')).toBeNull();
  await act(async () => root.unmount());
  root = createRoot(container);
  requestJson.mockResolvedValue(view({ sync: { state: 'rate_limited', synced_at_ms: 1, retry_at_ms: Date.now() + 600_000 } }));
  await render();
  expect(cardOf('Livre no backlog').getAttribute('draggable')).toBe('false');
});

it('AC-1/AC-2/AC-3/AC-4: a blocked card that can queue is dragged to Ready without Executar, and waits there saying what it awaits; one that cannot queue is not dragged', async () => {
  requestJsonWithMetadata.mockResolvedValue(answered({ result: 'moved' }));
  requestJson.mockResolvedValue(view({ columns: { ...view().columns,
    backlog: [card(5, 'backlog', 'Livre no backlog'), card(6, 'backlog', 'Bloqueada que enfileira', { code: 'blocked', blocked_by: [3], queueable: true }), card(7, 'backlog', 'Bloqueada sem critérios', { code: 'blocked', blocked_by: [3] })],
    ready: [card(8, 'ready', 'Esperando na fila', { code: 'blocked', blocked_by: [3, 4, 5], queueable: true, in_queue: true }, [{ id: 'a', login: 'eu' }])] } }));
  await render();
  expect(cardOf('Bloqueada que enfileira').getAttribute('draggable')).toBe('true');
  // One that cannot queue is still dragged, but only to reorder: Ready stays out of reach.
  expect(cardOf('Bloqueada sem critérios').getAttribute('draggable')).toBe('true');
  fire(cardOf('Bloqueada sem critérios'), 'dragstart');
  expect(column('Ready').className).toContain('board-drop-no');
  expect(column('Backlog').className).toContain('board-drop-ok');
  fire(cardOf('Bloqueada sem critérios'), 'dragend');
  expect(cardOf('Esperando na fila').getAttribute('draggable')).toBe('true');
  expect(cardOf('Bloqueada que enfileira').textContent).toContain('Bloqueada por #3');
  expect(cardOf('Esperando na fila').textContent).toContain('Na Fila Ready · aguarda #3, #4 +1');
  for (const title of ['Bloqueada que enfileira', 'Esperando na fila']) {
    expect(cardOf(title).textContent).not.toContain('Executar');
    expect(cardOf(title).textContent).not.toContain('Iniciar agora');
  }
  fire(cardOf('Bloqueada que enfileira'), 'dragstart');
  fire(column('Ready'), 'drop');
  await settle();
  const [path, init] = requestJsonWithMetadata.mock.calls[0] as [string, RequestInit];
  expect(path).toBe('/api/v1/projects/p1/issues/I_6/status');
  expect(JSON.parse(String(init.body))).toMatchObject({ to: 'Ready' });
  expect(column('Ready').contains(cardOf('Bloqueada que enfileira'))).toBe(true);
});

it('while dragging, Backlog and Ready are outlined (the card\'s own to reorder) and highlighted on hover, and every other column is dimmed', async () => {
  requestJson.mockResolvedValue(view());
  await render();
  fire(cardOf('Livre no backlog'), 'dragstart');
  expect(column('Ready').className).toContain('board-drop-ok');
  expect(column('Backlog').className).toContain('board-drop-ok');
  expect(column('Backlog').className).not.toContain('board-drop-over');
  for (const title of ['In Progress', 'In Review', 'Done recolhida']) expect(column(title).className).toContain('board-drop-no');
  fire(column('Ready'), 'dragover');
  expect(column('Ready').className).toContain('board-drop-over');
  fire(cardOf('Livre no backlog'), 'dragend');
  expect(container.querySelector('.board-drop-ok, .board-drop-no')).toBeNull();
});

const columnsOf = (backlog: BoardCard[], ready: BoardCard[]): BoardView['columns'] => ({ triage: [], maps: [], backlog, ready, in_progress: [], in_review: [] });
const deferred = () => { let resolve: (value: unknown) => void = () => undefined; let reject: (error: unknown) => void = () => undefined; const promise = new Promise((done, fail) => { resolve = done; reject = fail; }); return { promise, resolve, reject }; };
const answered = (result: Record<string, unknown>) => ({ data: { operation_id: 'op', ...result }, etag: null });

it('AC-1: dropping puts the card in the destination column at once, with "Conferindo no GitHub…", before the controller answers', async () => {
  const pending = deferred();
  requestJsonWithMetadata.mockImplementation(() => pending.promise);
  requestJson.mockResolvedValue(view());
  await render();
  fire(cardOf('Livre no backlog'), 'dragstart');
  fire(column('Ready'), 'drop');
  await settle();
  const [path, init] = requestJsonWithMetadata.mock.calls[0] as [string, RequestInit & { headers: Record<string, string> }];
  expect(path).toBe('/api/v1/projects/p1/issues/I_5/status');
  // Dropped below the cards of Ready: at the end of the column.
  expect(JSON.parse(String(init.body))).toEqual({ to: 'Ready', issue_version: 'a'.repeat(64), position: 3 });
  expect(init.headers['Idempotency-Key']).toMatch(/^[0-9a-f-]{36}$/);
  expect(column('Ready').contains(cardOf('Livre no backlog'))).toBe(true);
  expect(column('Backlog').contains(cardOf('Livre no backlog'))).toBe(false);
  expect(cardOf('Livre no backlog').textContent).toContain('Conferindo no GitHub…');
  await act(async () => pending.resolve(answered({ result: 'moved' })));
  await settle();
});

it('AC-2: while the controller checks, the card cannot be dragged; once confirmed it stays in the destination without the checking line', async () => {
  const pending = deferred();
  requestJsonWithMetadata.mockImplementation(() => pending.promise);
  let confirmed = false;
  requestJson.mockImplementation(async () => confirmed ? view({ columns: columnsOf([], [card(5, 'ready', 'Livre no backlog')]) }) : view());
  await render();
  fire(cardOf('Livre no backlog'), 'dragstart');
  fire(column('Ready'), 'drop');
  await settle();
  expect(cardOf('Livre no backlog').getAttribute('draggable')).toBe('false');
  confirmed = true;
  await act(async () => pending.resolve(answered({ result: 'moved' })));
  await settle();
  expect(column('Ready').contains(cardOf('Livre no backlog'))).toBe(true);
  expect(cardOf('Livre no backlog').textContent).not.toContain('Conferindo no GitHub…');
  expect(container.textContent).toContain('#5 na Fila Ready');
});

it('AC-3: a refused move (lost race) sends the card back to its origin column and the toast says why', async () => {
  requestJson.mockResolvedValue(view());
  requestJsonWithMetadata.mockResolvedValue(answered({ result: 'lost_race', teammate: 'ana-dev' }));
  await render();
  fire(cardOf('Livre no backlog'), 'dragstart');
  fire(column('Ready'), 'drop');
  await settle();
  expect(column('Backlog').contains(cardOf('Livre no backlog'))).toBe(true);
  expect(cardOf('Livre no backlog').textContent).not.toContain('Conferindo no GitHub…');
  expect(container.textContent).toContain('@ana-dev assumiu #5');
});

it('AC-3: a failed move and a controller that did not answer also bring the card back with the reason', async () => {
  requestJson.mockResolvedValue(view());
  requestJsonWithMetadata.mockResolvedValueOnce(answered({ result: 'failed', code: 'ISSUE_CHANGED', message: 'A issue mudou, confira antes de mover o card.' }));
  await render();
  fire(cardOf('Livre no backlog'), 'dragstart');
  fire(column('Ready'), 'drop');
  await settle();
  expect(column('Backlog').contains(cardOf('Livre no backlog'))).toBe(true);
  expect(container.textContent).toContain('A issue mudou, confira antes de mover o card.');
  requestJsonWithMetadata.mockRejectedValueOnce(new HttpError(504, 'GITHUB_UNAVAILABLE', 'O GitHub não respondeu.', null, [], null, null, null));
  fire(cardOf('Livre no backlog'), 'dragstart');
  fire(column('Ready'), 'drop');
  await settle();
  expect(column('Backlog').contains(cardOf('Livre no backlog'))).toBe(true);
  expect(container.textContent).toContain('O GitHub não respondeu.');
});

it('AC-4: the partial case (in Ready, outside the Fila Ready) keeps the card in Ready with the controller message', async () => {
  let reached = false;
  requestJson.mockImplementation(async () => reached ? view({ columns: columnsOf([], [card(5, 'ready', 'Livre no backlog')]) }) : view());
  requestJsonWithMetadata.mockImplementation(async () => { reached = true; return answered({ result: 'failed', partial: true, code: 'QUEUE_FAILED', message: 'A issue está em Ready e atribuída a você, mas não entrou na Fila Ready. Arraste de novo ou use Iniciar agora.' }); });
  await render();
  fire(cardOf('Livre no backlog'), 'dragstart');
  fire(column('Ready'), 'drop');
  await settle();
  expect(column('Ready').contains(cardOf('Livre no backlog'))).toBe(true);
  expect(container.textContent).toContain('A issue está em Ready e atribuída a você, mas não entrou na Fila Ready.');
});

it('AC-5: three cards dragged in a row all change column at once and each leaves "Conferindo no GitHub…" with its own confirmation, in order', async () => {
  const backlog = [card(5, 'backlog', 'Alfa'), card(6, 'backlog', 'Beta'), card(7, 'backlog', 'Gama')];
  const answers: ReturnType<typeof deferred>[] = [];
  requestJsonWithMetadata.mockImplementation(() => { const next = deferred(); answers.push(next); return next.promise; });
  requestJson.mockResolvedValue(view({ columns: columnsOf(backlog, []) }));
  await render();
  for (const title of ['Alfa', 'Beta', 'Gama']) { fire(cardOf(title), 'dragstart'); fire(column('Ready'), 'drop'); }
  await settle();
  expect(requestJsonWithMetadata).toHaveBeenCalledTimes(3);
  for (const title of ['Alfa', 'Beta', 'Gama']) {
    expect(column('Ready').contains(cardOf(title))).toBe(true);
    expect(cardOf(title).textContent).toContain('Conferindo no GitHub…');
  }
  expect(column('Backlog').querySelector('article')).toBeNull();
  for (const [index, title] of ['Alfa', 'Beta', 'Gama'].entries()) {
    await act(async () => answers[index]!.resolve(answered({ result: 'moved' })));
    expect(cardOf(title).textContent).not.toContain('Conferindo no GitHub…');
    for (const other of ['Alfa', 'Beta', 'Gama'].slice(index + 1)) expect(cardOf(other).textContent).toContain('Conferindo no GitHub…');
  }
});

/** Gives the cards of a column a layout (happy-dom has none): each one `height` tall, from `top` down, in DOM order. */
const layout = (title: string, top: number, height = 40) => [...column(title).querySelectorAll('article')].forEach((element, index) => {
  element.getBoundingClientRect = () => ({ top: top + index * (height + 10), height, bottom: top + index * (height + 10) + height, left: 0, right: 0, width: 0, x: 0, y: top, toJSON: () => undefined });
});
const readyAndBacklog = () => view({ columns: columnsOf([card(5, 'backlog', 'Livre no backlog')], [card(30, 'ready', 'Primeira da fila', { code: 'queued', queue_position: 1 }, [{ id: 'a', login: 'eu' }]), card(10, 'ready', 'Do colega', { code: 'teammate', login: 'ana-dev' }, [{ id: 'b', login: 'ana-dev' }])]) });
const order = (title: string) => [...column(title).querySelectorAll('article')].map(item => item.querySelector('.board-card-title')?.textContent);

it('AC-6: dropping a card higher in its own column puts it there at once and sends the reorder with the position, then keeps it', async () => {
  const pending = deferred();
  requestJsonWithMetadata.mockImplementation(() => pending.promise);
  requestJson.mockResolvedValue(readyAndBacklog());
  await render();
  layout('Ready', 100);
  fire(cardOf('Do colega'), 'dragstart');
  fire(column('Ready'), 'drop', { clientY: 50 });
  await settle();
  const [path, init] = requestJsonWithMetadata.mock.calls[0] as [string, RequestInit & { headers: Record<string, string> }];
  expect(path).toBe('/api/v1/projects/p1/issues/I_10/reorder');
  expect(JSON.parse(String(init.body))).toEqual({ column: 'Ready', position: 1, issue_version: 'a'.repeat(64) });
  expect(init.headers['Idempotency-Key']).toMatch(/^[0-9a-f-]{36}$/);
  expect(order('Ready')).toEqual(['Do colega', 'Primeira da fila']);
  expect(cardOf('Do colega').textContent).toContain('Conferindo no GitHub…');
  expect(cardOf('Do colega').getAttribute('draggable')).toBe('false');
  await act(async () => pending.resolve(answered({ result: 'moved' })));
  await settle();
  expect(order('Ready')).toEqual(['Do colega', 'Primeira da fila']);
  expect(cardOf('Do colega').textContent).not.toContain('Conferindo no GitHub…');
  expect(container.textContent).toContain('#10 reordenada em Ready');
});

it('AC-6: a refused reorder brings the card back to where it was, and the toast says why', async () => {
  requestJson.mockResolvedValue(readyAndBacklog());
  requestJsonWithMetadata.mockResolvedValue(answered({ result: 'failed', code: 'ISSUE_CHANGED', message: 'A issue mudou, confira antes de reordenar o card.' }));
  await render();
  layout('Backlog', 100);
  layout('Ready', 100);
  fire(cardOf('Primeira da fila'), 'dragstart');
  fire(column('Ready'), 'drop', { clientY: 500 });
  await settle();
  expect(requestJsonWithMetadata.mock.calls[0]![0]).toBe('/api/v1/projects/p1/issues/I_30/reorder');
  expect(JSON.parse(String((requestJsonWithMetadata.mock.calls[0]![1] as RequestInit).body))).toMatchObject({ position: 2 });
  expect(order('Ready')).toEqual(['Primeira da fila', 'Do colega']);
  expect(container.textContent).toContain('A issue mudou, confira antes de reordenar o card.');
});

it('AC-6: dropping a card where it already is, or a colleague\'s card on the other column, sends nothing', async () => {
  requestJson.mockResolvedValue(readyAndBacklog());
  await render();
  layout('Ready', 100);
  fire(cardOf('Do colega'), 'dragstart');
  expect(column('Backlog').className).toContain('board-drop-no');
  expect(column('Ready').className).toContain('board-drop-ok');
  fire(column('Backlog'), 'drop', { clientY: 10 });
  fire(column('Ready'), 'drop', { clientY: 500 });
  await settle();
  expect(requestJsonWithMetadata).not.toHaveBeenCalled();
});

it('AC-6: the drop between Backlog and Ready carries the position where the card was dropped', async () => {
  const pending = deferred();
  requestJsonWithMetadata.mockImplementation(() => pending.promise);
  requestJson.mockResolvedValue(readyAndBacklog());
  await render();
  layout('Ready', 100);
  fire(cardOf('Livre no backlog'), 'dragstart');
  fire(column('Ready'), 'drop', { clientY: 140 });
  await settle();
  const [path, init] = requestJsonWithMetadata.mock.calls[0] as [string, RequestInit];
  expect(path).toBe('/api/v1/projects/p1/issues/I_5/status');
  expect(JSON.parse(String(init.body))).toEqual({ to: 'Ready', issue_version: 'a'.repeat(64), position: 2 });
  expect(order('Ready')).toEqual(['Primeira da fila', 'Livre no backlog', 'Do colega']);
  await act(async () => pending.resolve(answered({ result: 'moved' })));
  await settle();
});

it('dropping on a forbidden column or on the origin sends nothing', async () => {
  requestJson.mockResolvedValue(view());
  await render();
  fire(cardOf('Livre no backlog'), 'dragstart');
  fire(column('In Progress'), 'drop');
  fire(column('Backlog'), 'drop');
  await settle();
  expect(requestJsonWithMetadata).not.toHaveBeenCalled();
  expect(column('Backlog').contains(cardOf('Livre no backlog'))).toBe(true);
});

const laneNames = () => [...container.querySelectorAll('.board-columns > section')].map(section => section.getAttribute('aria-label'));

it('AC-1: shows the lanes of the tab kept in the URL and writes the chosen tab back to it', async () => {
  requestJson.mockResolvedValue(view({ columns: { ...view().columns, triage: [{ ...card(40, 'backlog', 'Ideia solta', { code: 'triage' }), triage: { reason: 'new', labels: ['needs-triage'] } }] } }));
  await render('p1', 'all');
  expect(laneNames()).toEqual(['Triagem', 'Mapas', 'Backlog', 'Ready', 'In Progress', 'In Review', 'Done recolhida']);
  expect(container.textContent).toContain('Ideia solta');
  expect(container.textContent).toContain('Nova');
  await render('p1', 'discovery');
  expect(laneNames()).toEqual(['Triagem', 'Mapas', 'Backlog']);
  await render('p1', 'pipeline');
  expect(laneNames()).toEqual(['Backlog', 'Ready', 'In Progress', 'In Review', 'Done recolhida']);
  await act(async () => { button('Descoberta')!.click(); });
  expect(window.location.hash).toBe('#principal/quadro?projectId=p1&view=discovery');
});

it('AC-1: shows the Spec with "fechados de total" and expands its tickets under "Ver tickets", with no Executar', async () => {
  const spec: BoardCard = { ...card(60, 'ready', 'Guia e Quadro', { code: 'spec' }), spec: { closed: 3, total: 7, tickets: [
    { number: 61, title: 'Primeiro ticket', url: 'https://github.com/o/r/issues/61', closed: true }, { number: 62, title: 'Segundo ticket', url: 'https://github.com/o/r/issues/62', closed: false }] } };
  requestJson.mockResolvedValue(view({ columns: { ...view().columns, ready: [spec] } }));
  await render();
  const article = [...container.querySelectorAll('article')].find(item => item.textContent?.includes('Guia e Quadro'))!;
  expect(article.textContent).toContain('3 de 7 fechados');
  expect(article.textContent).not.toContain('Primeiro ticket');
  expect([...article.querySelectorAll('button')].map(item => item.textContent)).toEqual(['Guia e Quadro', 'Ver tickets']);
  await act(async () => [...article.querySelectorAll('button')].find(item => item.textContent === 'Ver tickets')!.click());
  expect(article.textContent).toContain('#61');
  expect(article.textContent).toContain('Primeiro ticket');
  expect(article.textContent).toContain('Segundo ticket');
  expect([...article.querySelectorAll('button')].map(item => item.textContent)).toContain('Ocultar tickets');
  expect(article.querySelector('li.board-spec-closed')?.textContent).toContain('#61');
});
const mapCard = (): BoardCard => ({ ...card(1, 'backlog', 'Mapa: UI local de imagem para 3D', { code: 'map' }), map: {
  total: 6, decided: 2, complete: true,
  frontier: [{ number: 12, title: 'Protótipo da bancada', url: 'https://github.com/o/r/issues/12', type: 'prototype', blocked_by: [] }, { number: 14, title: 'Onde entra o multi-view?', url: 'https://github.com/o/r/issues/14', type: 'research', blocked_by: [] }],
  blocked: [{ number: 11, title: 'Até onde ajuda a Montagem?', url: 'https://github.com/o/r/issues/11', type: 'grilling', blocked_by: [12] }],
  decisions: [{ number: 2, title: 'Quais parâmetros importam?', url: 'https://github.com/o/r/issues/2', summary: 'Três controles bastam.' }, { number: 3, title: 'Como a interface conduz o ComfyUI?', url: 'https://github.com/o/r/issues/3', summary: null }],
} });
const mapsLane = () => container.querySelector('section[aria-label="Mapas"]') as HTMLElement;

it('AC-2: the card of a map in the Mapas lane shows decided of total, a progress bar and the frontier and blocked counts, with no Executar', async () => {
  requestJson.mockResolvedValue(view({ columns: { ...view().columns, maps: [mapCard()] } }));
  await render();
  const text = mapsLane().textContent ?? '';
  expect(text).toContain('#1');
  expect(text).toContain('Mapa: UI local de imagem para 3D');
  expect(text).toContain('2 de 6');
  expect(text).toContain('Fronteira: 2 · Bloqueados: 1');
  const bar = mapsLane().querySelector('[role="progressbar"]')!;
  expect([bar.getAttribute('aria-valuenow'), bar.getAttribute('aria-valuemax')]).toEqual(['2', '6']);
  expect(mapsLane().textContent).not.toContain('Executar');
});

it('AC-3: Ver fronteira expands the frontier tickets with their type inside the card, and Decisões expands the closed ones with the summary', async () => {
  requestJson.mockResolvedValue(view({ columns: { ...view().columns, maps: [mapCard()] } }));
  await render();
  expect(mapsLane().textContent).not.toContain('Protótipo da bancada');
  expect(mapsLane().textContent).not.toContain('Três controles bastam.');
  await act(async () => button('Ver fronteira')!.click());
  let text = mapsLane().textContent ?? '';
  expect(text).toContain('Protótipo da bancada');
  expect(text).toContain('#14');
  expect(text).toMatch(/Protótipo.*Protótipo da bancada/);
  expect(text).toMatch(/Pesquisa.*Onde entra o multi-view\?/);
  expect(text).toContain('Bloqueado por #12');
  expect(text).not.toContain('Quais parâmetros importam?');
  await act(async () => button('Decisões (2)')!.click());
  text = mapsLane().textContent ?? '';
  expect(text).toContain('Quais parâmetros importam?');
  expect(text).toContain('Três controles bastam.');
  expect(text).toContain('Como a interface conduz o ComfyUI?');
  await act(async () => button('Ocultar fronteira')!.click());
  expect(mapsLane().textContent).not.toContain('Protótipo da bancada');
});

it('AC-2: a map whose sub-issues were capped says the count is partial', async () => {
  requestJson.mockResolvedValue(view({ columns: { ...view().columns, maps: [{ ...mapCard(), map: { ...mapCard().map!, complete: false } }] } }));
  await render();
  expect(mapsLane().textContent).toContain('leitura parcial');
});

it('AC-1: Triar com o Guia sends the triage request and Retomar triagem appears on needs-info, showing the toast for opened and instructed', async () => {
  const newCard: BoardCard = { ...card(40, 'backlog', 'Ideia nova', { code: 'triage' }), triage: { reason: 'new', labels: ['needs-triage'] } };
  const infoCard: BoardCard = { ...card(42, 'ready', 'Falta detalhe', { code: 'triage' }), triage: { reason: 'awaiting_info', labels: ['needs-info'] } };
  let guideAction: 'opened' | 'instructed' = 'opened';
  requestJson.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path === '/api/v1/projects/p1/guide' && init?.method === 'POST') {
      return { action: guideAction, session_id: 's-1', terminal_name: 'factory-g1' };
    }
    return view({ columns: { ...view().columns, triage: [newCard, infoCard] } });
  });
  await render();

  const triageBtn = container.querySelector('button[aria-label="Triar com o Guia #40"]') as HTMLButtonElement;
  expect(triageBtn.textContent).toBe('Triar com o Guia');
  await act(async () => triageBtn.click());
  await settle();
  let guideCall = requestJson.mock.calls.find(call => call[0] === '/api/v1/projects/p1/guide')!;
  expect(JSON.parse(String((guideCall[1] as RequestInit).body))).toEqual({ target: { kind: 'triage', issue_number: 40 } });
  expect(container.querySelector('.toast-title')?.textContent).toBe('Sessão do Guia aberta');

  guideAction = 'instructed';
  const resumeBtn = container.querySelector('button[aria-label="Retomar triagem #42"]') as HTMLButtonElement;
  expect(resumeBtn.textContent).toBe('Retomar triagem');
  await act(async () => resumeBtn.click());
  await settle();
  guideCall = requestJson.mock.calls.filter(call => call[0] === '/api/v1/projects/p1/guide')[1]!;
  expect(JSON.parse(String((guideCall[1] as RequestInit).body))).toEqual({ target: { kind: 'triage', issue_number: 42, resume: true } });
  expect([...container.querySelectorAll('.toast-title')].at(-1)?.textContent).toBe('Instrução enviada ao Guia');
});

it('AC-2: ready-for-agent without criteria nor brief shows "Faltam critérios de aceite" and Triar com o Guia without Executar', async () => {
  const missing = card(55, 'backlog', 'Sem critérios', { code: 'missing_criteria' });
  requestJson.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path === '/api/v1/projects/p1/guide' && init?.method === 'POST') {
      return { action: 'opened', session_id: 's-1', terminal_name: 'factory-g1' };
    }
    return view({ columns: { ...view().columns, backlog: [missing] } });
  });
  await render();
  const cardEl = cardOf('Sem critérios');
  expect(cardEl.textContent).toContain('Faltam critérios de aceite');
  expect(cardEl.textContent).not.toContain('Executar');
  const btn = cardEl.querySelector('button[aria-label="Triar com o Guia #55"]') as HTMLButtonElement;
  expect(btn.textContent).toBe('Triar com o Guia');
  await act(async () => btn.click());
  await settle();
  const guideCall = requestJson.mock.calls.find(call => call[0] === '/api/v1/projects/p1/guide')!;
  expect(JSON.parse(String((guideCall[1] as RequestInit).body))).toEqual({ target: { kind: 'triage', issue_number: 55 } });
});

it('AC-3: Próximo ticket sends the map and the first ticket of the frontier, and disables when frontier is empty', async () => {
  requestJson.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path === '/api/v1/projects/p1/guide' && init?.method === 'POST') {
      return { action: 'instructed', session_id: 's-1', terminal_name: 'factory-g1' };
    }
    return view({ columns: { ...view().columns, maps: [mapCard()] } });
  });
  await render();
  const nextBtn = mapsLane().querySelector('button[aria-label="Próximo ticket #1"]') as HTMLButtonElement;
  expect(nextBtn.textContent).toBe('Próximo ticket');
  expect(nextBtn.disabled).toBe(false);
  await act(async () => nextBtn.click());
  await settle();
  const guideCall = requestJson.mock.calls.find(call => call[0] === '/api/v1/projects/p1/guide')!;
  expect(JSON.parse(String((guideCall[1] as RequestInit).body))).toEqual({ target: { kind: 'next_ticket', map_number: 1, ticket_number: 12 } });

  const emptyMap: BoardCard = { ...mapCard(), map: { ...mapCard().map!, frontier: [] } };
  requestJson.mockResolvedValue(view({ columns: { ...view().columns, maps: [emptyMap] } }));
  await act(async () => { await root.unmount(); root = createRoot(container); });
  await render();
  const disabledBtn = mapsLane().querySelector('button[aria-label="Próximo ticket #1"]') as HTMLButtonElement;
  expect(disabledBtn.disabled).toBe(true);
});

it('AC-2: a Spec without tickets shows Gerar tickets instead of Executar, sends generate_tickets, and "em nova sessão" sends it to another session', async () => {
  const bare: BoardCard = card(70, 'ready', 'Spec: Gerar tickets', { code: 'spec' });
  requestJson.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path === '/api/v1/projects/p1/guide' && init?.method === 'POST') return { action: 'opened', session_id: 's-1', terminal_name: 'factory-g1' };
    return view({ columns: { ...view().columns, ready: [bare] } });
  });
  await render();
  const article = [...container.querySelectorAll('article')].find(item => item.textContent?.includes('Gerar tickets'))!;
  expect([...article.querySelectorAll('button')].map(item => item.textContent)).toEqual(['Spec: Gerar tickets', 'Gerar tickets', 'em nova sessão']);
  await act(async () => (container.querySelector('button[aria-label="Gerar tickets #70"]') as HTMLButtonElement).click());
  await settle();
  await act(async () => (container.querySelector('button[aria-label="Gerar tickets #70 em nova sessão"]') as HTMLButtonElement).click());
  await settle();
  const bodies = requestJson.mock.calls.filter(call => call[0] === '/api/v1/projects/p1/guide').map(call => JSON.parse(String((call[1] as RequestInit).body)));
  expect(bodies).toEqual([
    { target: { kind: 'generate_tickets', issue_number: 70 } },
    { new_session: true, target: { kind: 'generate_tickets', issue_number: 70 } },
  ]);
});

it('AC-4: "em nova sessão" on a card action sends new_session: true with the target', async () => {
  const newCard: BoardCard = { ...card(40, 'backlog', 'Ideia nova', { code: 'triage' }), triage: { reason: 'new', labels: ['needs-triage'] } };
  requestJson.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path === '/api/v1/projects/p1/guide' && init?.method === 'POST') {
      return { action: 'opened', session_id: 's-2', terminal_name: 'factory-g2' };
    }
    return view({ columns: { ...view().columns, triage: [newCard], maps: [mapCard()] } });
  });
  await render();
  const triageNew = container.querySelector('button[aria-label="Triar com o Guia #40 em nova sessão"]') as HTMLButtonElement;
  await act(async () => triageNew.click());
  await settle();
  const mapNew = container.querySelector('button[aria-label="Próximo ticket #1 em nova sessão"]') as HTMLButtonElement;
  await act(async () => mapNew.click());
  await settle();
  const bodies = requestJson.mock.calls.filter(call => call[0] === '/api/v1/projects/p1/guide').map(call => JSON.parse(String((call[1] as RequestInit).body)));
  expect(bodies).toEqual([
    { new_session: true, target: { kind: 'triage', issue_number: 40 } },
    { new_session: true, target: { kind: 'next_ticket', map_number: 1, ticket_number: 12 } },
  ]);
});

const closedCard = (number: number, column: BoardCard['column'], title: string): BoardCard => card(number, column, title, { code: 'closed_outside_done' });

it('AC-1: a closed issue outside Done shows "Fechada · fora de Done" instead of "Indisponível"', async () => {
  requestJson.mockResolvedValue(view({ columns: columnsOf([closedCard(12, 'backlog', 'Fechada no backlog')], []) }));
  await render();
  expect(cardOf('Fechada no backlog').textContent).toContain('Fechada · fora de Done');
  expect(container.textContent).not.toContain('Indisponível');
});

it('AC-2: only the closed card is dragged to Done: Done accepts the drop for it, every other column is dimmed, and the card leaves its column at once', async () => {
  const pending = deferred();
  requestJsonWithMetadata.mockImplementation(() => pending.promise);
  requestJson.mockResolvedValue(view({ columns: columnsOf([closedCard(12, 'backlog', 'Fechada no backlog'), card(5, 'backlog', 'Livre no backlog')], []) }));
  await render();
  fire(cardOf('Fechada no backlog'), 'dragstart');
  expect(column('Done recolhida').className).toContain('board-drop-ok');
  for (const title of ['Ready', 'In Progress', 'In Review']) expect(column(title).className).toContain('board-drop-no');
  fire(column('Done recolhida'), 'dragover');
  expect(column('Done recolhida').className).toContain('board-drop-over');
  fire(column('Done recolhida'), 'drop');
  await settle();
  const [path, init] = requestJsonWithMetadata.mock.calls[0] as [string, RequestInit];
  expect(path).toBe('/api/v1/projects/p1/issues/I_12/status');
  expect(JSON.parse(String(init.body))).toEqual({ to: 'Done', issue_version: 'a'.repeat(64) });
  expect(container.textContent).not.toContain('Fechada no backlog');
  await act(async () => pending.resolve(answered({ result: 'moved' })));
  await settle();
  expect(container.textContent).toContain('#12 movida para Done');
});

it('AC-2: a refused drag to Done brings the closed card back to where it was', async () => {
  requestJsonWithMetadata.mockResolvedValue(answered({ result: 'failed', code: 'ISSUE_CHANGED', message: 'A issue mudou, confira antes de mover o card.' }));
  requestJson.mockResolvedValue(view({ columns: columnsOf([closedCard(12, 'backlog', 'Fechada no backlog')], []) }));
  await render();
  fire(cardOf('Fechada no backlog'), 'dragstart');
  fire(column('Done recolhida'), 'drop');
  await settle();
  expect(column('Backlog').contains(cardOf('Fechada no backlog'))).toBe(true);
  expect(container.textContent).toContain('A issue mudou, confira antes de mover o card.');
});

it('AC-3: an open card is not accepted by Done', async () => {
  requestJson.mockResolvedValue(view());
  await render();
  fire(cardOf('Livre no backlog'), 'dragstart');
  expect(column('Done recolhida').className).toContain('board-drop-no');
  fire(column('Done recolhida'), 'drop');
  await settle();
  expect(requestJsonWithMetadata).not.toHaveBeenCalled();
});

it('AC-5: with "Item closed" off the Quadro warns, with no link; on, or not read yet, it says nothing', async () => {
  const notice = "Issues fechadas fora da Fábrica não vão para Done sozinhas. Ligue a automação 'Item closed' do Project no GitHub.";
  requestJson.mockResolvedValue(view({ item_closed_workflow: 'off' }));
  await render();
  const warning = [...container.querySelectorAll('.board-sync-note')].find(item => item.textContent === notice);
  expect(warning).toBeDefined();
  expect(warning!.querySelector('a')).toBeNull();
  await act(async () => root.unmount());
  for (const change of [{ item_closed_workflow: 'on' as const }, {}]) {
    root = createRoot(container);
    requestJson.mockResolvedValue(view(change));
    await render();
    expect(container.textContent).not.toContain('Issues fechadas fora da Fábrica');
    await act(async () => root.unmount());
  }
  root = createRoot(container);
});
