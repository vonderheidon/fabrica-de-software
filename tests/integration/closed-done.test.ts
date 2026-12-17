import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IssueContext, ProjectItem } from '#contracts';
import { createBoard, type Board, type BoardGitHub } from '../../apps/controller/src/modules/board/index.js';
import { attemptFixture, complete, type AttemptFixture } from '../fixtures/attempt.js';
import { boardGitHub } from '../fixtures/board.js';
import { observationFrom } from '../fixtures/composition.js';
import { createGuide } from '../../apps/controller/src/modules/guide/index.js';

const resources: AttemptFixture[] = [];
const boards: Board[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const board of boards.splice(0)) board.close(); for (const f of resources.splice(0)) { await f.pipeline.close(); await f.close(); } });

const OPTION = { ready: 'READY', backlog: 'BACKLOG', done: 'DELIVERED', progress: 'PROGRESS' } as const;
type Mutation = Parameters<NonNullable<BoardGitHub['mutateOperatorCommand']>>[0];
interface Seed { id: string; number: number; item: string; status: string; state: 'OPEN' | 'CLOSED' }
type Workflows = { name: string; enabled: boolean }[];

/** The Quadro of the fixture's project over a GitHub double that executes the Status commands on the issues it serves and answers the workflows of the Project. */
async function setup(seeds: Seed[], workflows: Workflows = [{ name: 'Item closed', enabled: false }], options: { tickMs?: number } = {}) {
  const f = await attemptFixture(); resources.push(f);
  f.composition.modules.board.close(); await f.pipeline.close();
  const issues = new Map<string, IssueContext>();
  const items: ProjectItem[] = [];
  for (const seed of seeds) {
    issues.set(seed.id, { ...structuredClone(f.issue), id: seed.id, number: seed.number, state: seed.state, url: `${f.issue.repository.url}/issues/${seed.number}`, title: `Issue ${seed.number}`, assignees: [],
      memberships: [{ itemId: seed.item, projectId: 'PVT_test', archived: false, statusValues: [{ fieldId: 'FIELD_test', optionId: seed.status, name: 'x' }] }] });
    items.push({ id: seed.item, archived: false, kind: 'issue', contentId: seed.id, title: `Issue ${seed.number}`, url: `${f.issue.repository.url}/issues/${seed.number}`, executable: true });
  }
  vi.mocked(f.github.getIssueContextById).mockImplementation((async (id: string) => complete(structuredClone(issues.get(id)!))) as never);
  vi.mocked(f.github.listProjectItems).mockImplementation(async () => complete(structuredClone(items)));
  const mutate = vi.fn(async ({ command, authorize }: Mutation) => {
    try { await authorize({ signal: new AbortController().signal, deadlineMonotonicMs: 0, assertActive: () => undefined }); }
    catch { return { sent: false, reason: 'COMMAND_REFUSED', retryAtMs: null, state: null }; }
    if (command.kind !== 'set_status') throw new Error('only Status writes are expected');
    issues.forEach(issue => { const membership = issue.memberships.find(entry => entry.itemId === command.itemId); if (membership) membership.statusValues[0]!.optionId = OPTION[command.to]; });
    return { sent: true, reason: null, retryAtMs: null, state: null };
  });
  const getProjectWorkflows = vi.fn(async () => complete(structuredClone(workflows)));
  const github = Object.assign(boardGitHub(f.github), { getIssueObservation: observationFrom(f.github), mutateOperatorCommand: mutate, getProjectWorkflows });
  const clock = { t: 10_000_000 };
  const board: Board = createBoard({ storage: f.storage, github, preparations: f.composition.modules.preparations, tickMs: options.tickMs ?? 2_147_483_647, now: () => clock.t });
  boards.push(board);
  await board.sync(f.projectId);
  const columns = () => { const view = board.view(f.projectId); return [...view.columns.backlog, ...view.columns.ready, ...view.columns.in_progress, ...view.columns.in_review]; };
  const card = (id: string) => columns().find(entry => entry.issue_id === id)!;
  const toDone = (id: string, operationId = randomUUID()) => board.move({ projectId: f.projectId, issueId: id, issueVersion: card(id).issue_version!, operationId }, 'Done');
  return { f, board, mutate, getProjectWorkflows, github, card, toDone, issues, clock };
}

const closedInBacklog: Seed = { id: 'I_closed', number: 12, item: 'ITEM_closed', status: OPTION.backlog, state: 'CLOSED' };
const openInBacklog: Seed = { id: 'I_open', number: 13, item: 'ITEM_open', status: OPTION.backlog, state: 'OPEN' };

describe('issue fechada fora de Done', () => {
  it('AC-1: a issue fechada fora de Done tem a situação própria; a aberta não', async () => {
    const w = await setup([closedInBacklog, { ...closedInBacklog, id: 'I_review', number: 14, item: 'ITEM_review', status: OPTION.progress }, openInBacklog]);
    expect(w.card('I_closed').situation).toEqual({ code: 'closed_outside_done' });
    expect(w.card('I_review').situation).toEqual({ code: 'closed_outside_done' });
    expect(w.card('I_open').situation.code).not.toBe('closed_outside_done');
  });

  it('AC-2: arrasta a fechada para Done: o Status Done sai do Quadro aberto e a escrita foi o Status Done', async () => {
    const w = await setup([closedInBacklog]);
    const operationId = randomUUID();
    expect(await w.toDone('I_closed', operationId)).toEqual({ result: 'moved', operationId });
    expect(w.mutate).toHaveBeenCalledOnce();
    expect(w.mutate.mock.calls[0]![0].command).toMatchObject({ kind: 'set_status', to: 'done', itemId: 'ITEM_closed' });
    expect(w.f.storage.getOperation(operationId)).toMatchObject({ kind: 'issue.status' });
    expect(w.board.view(w.f.projectId).columns.backlog.map(entry => entry.issue_id)).not.toContain('I_closed');
  });

  it('AC-3: um card aberto não vai para Done e nada é escrito', async () => {
    const w = await setup([openInBacklog]);
    await expect(w.toDone('I_open')).rejects.toMatchObject({ code: 'ISSUE_NOT_CLOSED', statusCode: 409 });
    expect(w.mutate).not.toHaveBeenCalled();
  });

  it('AC-4: o Histórico guarda a issue e o destino Done do comando', async () => {
    const w = await setup([closedInBacklog]);
    const operationId = randomUUID();
    await w.toDone('I_closed', operationId);
    const events = w.f.storage.getEvents({ operationId, limit: '10' }).items.map(({ eventType, context }) => ({ eventType, context }));
    expect(events).toEqual([{ eventType: 'issue.status.moved', context: expect.objectContaining({ issueNumber: 12, destination: 'Done' }) }]);
  });

  it('AC-5: com o workflow "Item closed" desligado o Quadro avisa; ligado, não', async () => {
    const off = await setup([closedInBacklog], [{ name: 'Item closed', enabled: false }, { name: 'Item added to project', enabled: true }]);
    expect(off.board.view(off.f.projectId).item_closed_workflow).toBe('off');
    const on = await setup([closedInBacklog], [{ name: 'Item closed', enabled: true }]);
    expect(on.board.view(on.f.projectId).item_closed_workflow).toBe('on');
  });

  it('AC-6: o workflow é lido na sincronização pedida pelo operador e nunca nas leituras automáticas', async () => {
    const w = await setup([closedInBacklog], undefined, { tickMs: 1000 });
    expect(w.getProjectWorkflows).toHaveBeenCalledTimes(1);
    const boardReads = w.github.listBoardItems.mock.calls.length;
    const stream = w.board.presence.open({ view: 'board', projectId: w.f.projectId, visible: true });
    for (let cycle = 0; cycle < 3; cycle++) { w.clock.t += 300_000; await w.board.tick(); }
    w.board.view(w.f.projectId);
    stream.close();
    expect(w.github.listBoardItems.mock.calls.length).toBeGreaterThan(boardReads);
    expect(w.getProjectWorkflows).toHaveBeenCalledTimes(1);
    await w.board.sync(w.f.projectId);
    expect(w.getProjectWorkflows).toHaveBeenCalledTimes(2);
  });

  it('AC-6: o fim de uma Sessão do Guia atualiza o Quadro sem ler o workflow', async () => {
    const w = await setup([closedInBacklog]);
    expect(w.getProjectWorkflows).toHaveBeenCalledTimes(1);
    const boardReads = w.github.listBoardItems.mock.calls.length;
    await w.board.refresh(w.f.projectId);
    expect(w.github.listBoardItems.mock.calls.length).toBeGreaterThan(boardReads);
    expect(w.getProjectWorkflows).toHaveBeenCalledTimes(1);
  });

  it('AC-6: o onEnded do Guia, ligado ao Quadro de verdade, relê o Quadro e não o workflow', async () => {
    const w = await setup([closedInBacklog]);
    const { storage } = w.f;
    storage.saveSettings({ operationId: randomUUID(), expectedRevision: storage.getGlobalConfiguration().etag, changes: {},
      body: { changes: {}, profile_changes: [{ action: 'create', profile: { name: 'Guia', profile_type: 'guide', executor: 'maestri-omp', provider: 'anthropic', model: 'model-guide', effort: 'high', guidance: '' } }] } });
    const requests: { onEnded: () => void }[] = [];
    const execution = { openGuideSession: vi.fn(async (request: { onEnded: () => void }) => { requests.push(request); return { sessionId: 's1', terminalName: 't1', action: 'opened' as const }; }) };
    const guide = createGuide({ storage, execution: execution as never, board: w.board, requireSkills: async () => undefined, logFailure: vi.fn() });
    await guide.open(w.f.projectId, {});
    const boardReads = w.github.listBoardItems.mock.calls.length;
    requests[0]!.onEnded();
    await vi.waitFor(() => expect(w.github.listBoardItems.mock.calls.length).toBeGreaterThan(boardReads));
    expect(w.getProjectWorkflows).toHaveBeenCalledTimes(1);
  });

  it('AC-6: "Atualizar painel" (syncAutomated) é pedida pelo operador e lê o workflow dos projetos com a esteira ligada', async () => {
    const w = await setup([closedInBacklog]);
    expect(w.getProjectWorkflows).toHaveBeenCalledTimes(1);
    expect(await w.board.syncAutomated()).toBe(1);
    expect(w.getProjectWorkflows).toHaveBeenCalledTimes(2);
  });

  it('AC-6: uma leitura do workflow que não volta inteira mantém o que o Quadro já sabia', async () => {
    const w = await setup([closedInBacklog]);
    expect(w.board.view(w.f.projectId).item_closed_workflow).toBe('off');
    w.getProjectWorkflows.mockResolvedValueOnce({ state: 'unavailable', data: null, diagnostics: [], retryAtMs: null } as never);
    await w.board.sync(w.f.projectId);
    expect(w.board.view(w.f.projectId).item_closed_workflow).toBe('off');
  });

  it('AC-7: a sincronização nunca move sozinha uma issue fechada para Done', async () => {
    const w = await setup([closedInBacklog, { ...closedInBacklog, id: 'I_review', number: 14, item: 'ITEM_review', status: OPTION.ready }]);
    await w.board.sync(w.f.projectId); await w.board.sync(w.f.projectId);
    expect(w.mutate).not.toHaveBeenCalled();
    expect(w.card('I_closed').column).toBe('backlog');
    expect(w.card('I_review').column).toBe('ready');
  });
});

describe('Done já lido', () => {
  it('AC-2: o card levado para Done aparece no Done lido, sem reler o Quadro', async () => {
    const w = await setup([closedInBacklog]);
    await w.board.sync(w.f.projectId, { done: '20' });
    expect(w.board.view(w.f.projectId, { done: '20' }).done).toMatchObject({ loaded: true, cards: [] });
    const reads = w.github.listBoardItems.mock.calls.length;
    await w.toDone('I_closed');
    const view = w.board.view(w.f.projectId, { done: '20' });
    expect(view.done.cards.map(entry => entry.issue_id)).toEqual(['I_closed']);
    expect(view.columns.backlog.map(entry => entry.issue_id)).not.toContain('I_closed');
    expect(w.github.listBoardItems.mock.calls.length).toBe(reads);
  });
});
