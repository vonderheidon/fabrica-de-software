import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Value } from '@sinclair/typebox/value';
import { BoardView, IssueExecuteAccepted, IssueStatusAccepted, type IssueContext, type ProjectItem, type SessionResponse } from '#contracts';
import { createGitHub } from '../../apps/controller/src/modules/github/index.js';
import { createApp } from '../../apps/controller/src/http/app.js';
import { createBoard, createOperatorCommandRegistry, type Board, type BoardGitHub } from '../../apps/controller/src/modules/board/index.js';
import { createPipeline, type Pipeline } from '../../apps/controller/src/modules/pipeline/index.js';
import { attemptBase, attemptFixture, complete, composeAttemptFixture, confirmTerminalStops, type AttemptFixture } from '../fixtures/attempt.js';
import { boardGitHub } from '../fixtures/board.js';
import { layered, observationFrom, purposeIssueReader } from '../fixtures/composition.js';

const resources: { close(): unknown }[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const resource of resources.splice(0).reverse()) await resource.close(); });

const ME = 'ACCOUNT_test';
const STATUS = { ready: 'READY', backlog: 'BACKLOG' } as const;
interface Seed { id: string; number: number; item: string; status: string; assignees: string[] }
type Mutation = Parameters<NonNullable<BoardGitHub['mutateOperatorCommand']>>[0];

/** The Quadro of the fixture's project over a GitHub double that executes the operator commands on the issues it serves. */
async function setup(seeds: Seed[], options: { automation?: boolean } = {}) {
  const f = await attemptFixture(); resources.push(f);
  f.composition.modules.board.close(); await f.pipeline.close();
  if (options.automation) f.storage.saveSettings({ operationId: randomUUID(), expectedRevision: f.storage.getGlobalConfiguration().etag, body: { changes: { automation_enabled: true } }, changes: { automation_enabled: true } });
  const issues = new Map<string, IssueContext>();
  const items: ProjectItem[] = [];
  for (const seed of seeds) {
    issues.set(seed.id, { ...structuredClone(f.issue), id: seed.id, number: seed.number, url: `${f.issue.repository.url}/issues/${seed.number}`, title: `Issue ${seed.number}`,
      assignees: seed.assignees.map(id => ({ id, login: id === ME ? 'test-user' : id.toLowerCase() })),
      memberships: [{ itemId: seed.item, projectId: 'PVT_test', archived: false, statusValues: [{ fieldId: 'FIELD_test', optionId: seed.status, name: 'x' }] }] });
    items.push({ id: seed.item, archived: false, kind: 'issue', contentId: seed.id, title: `Issue ${seed.number}`, url: `${f.issue.repository.url}/issues/${seed.number}`, executable: true });
  }
  vi.mocked(f.github.getIssueContextById).mockImplementation((async (id: string) => complete(structuredClone(issues.get(id)!))) as never);
  vi.mocked(f.github.listProjectItems).mockImplementation(async () => complete(structuredClone(items)));
  const hooks: { afterAssign?: (issue: IssueContext) => void; failUndo?: boolean } = {};
  const writes: { kind: string; registered: boolean }[] = [];
  const mutate = vi.fn(async ({ command, authorize, accountId, operationId }: Mutation) => {
    // The operation exists before the write: what the `beforeSend` of the real writer asserts.
    writes.push({ kind: command.kind, registered: ['issue.execute', 'issue.status'].includes(f.storage.getOperation(operationId)?.kind ?? '') });
    try { await authorize({ signal: new AbortController().signal, deadlineMonotonicMs: 0, assertActive: () => undefined }); }
    catch { return { sent: false, reason: 'COMMAND_REFUSED', retryAtMs: null }; }
    if (command.kind === 'remove_assignee' && hooks.failUndo) return { sent: false, reason: 'COMMAND_NOT_SENT', retryAtMs: null };
    if (command.kind === 'set_status') issues.forEach(issue => { const membership = issue.memberships.find(entry => entry.itemId === command.itemId); if (membership) membership.statusValues[0]!.optionId = STATUS[command.to]; });
    else {
      const issue = issues.get(command.issueId)!;
      if (command.kind === 'add_assignee') { issue.assignees.push({ id: accountId, login: 'test-user' }); hooks.afterAssign?.(issue); }
      else issue.assignees = issue.assignees.filter(assignee => assignee.id !== command.assigneeId);
    }
    return { sent: true, reason: null, retryAtMs: null };
  });
  const github = Object.assign(boardGitHub(f.github), { getIssueObservation: observationFrom(f.github), mutateOperatorCommand: mutate });
  // eslint-disable-next-line prefer-const -- the Board starts attempts through the pipeline, which reads the Board.
  let pipeline: Pipeline;
  const board: Board = createBoard({ storage: f.storage, github, preparations: f.composition.modules.preparations, tickMs: 2_147_483_647, start: request => pipeline.startIssue(request) });
  pipeline = createPipeline({ ...f.dependencies, github: f.github, board });
  resources.push({ close: async () => { board.close(); await pipeline.close(); } });
  await board.sync(f.projectId);
  const card = (id: string) => {
    const view = board.view(f.projectId);
    return [...view.columns.backlog, ...view.columns.ready, ...view.columns.in_progress].find(entry => entry.issue_id === id)!;
  };
  /** Executar as the operator does: the version the Quadro shows, a fresh Idempotency-Key. */
  const run = (id: string, operationId = randomUUID(), version = card(id).issue_version!) => board.execute({ projectId: f.projectId, issueId: id, issueVersion: version, operationId });
  /** Arrastar: the version the Quadro shows, a fresh Idempotency-Key. */
  const move = (id: string, to: 'Backlog' | 'Ready', operationId = randomUUID(), version = card(id).issue_version!) => board.move({ projectId: f.projectId, issueId: id, issueVersion: version, operationId }, to);
  const finish = (attemptId: string) => { f.storage.interruptAttempts(); confirmTerminalStops(f, attemptId); };
  return { f, board, pipeline, issues, mutate, writes, hooks, github, card, run, move, finish };
}

const attemptsOf = (f: AttemptFixture) => f.storage.listAttempts({ limit: '20' }).items;

describe('Executar', () => {
  it.each([{ automation: false, label: 'paused' }, { automation: true, label: 'on' }])('starts at once from Ready with the esteira $label and free', async ({ automation }) => {
    const w = await setup([{ id: 'I_test', number: 17, item: 'ITEM_test', status: STATUS.ready, assignees: [ME] }], { automation });
    const outcome = await w.run('I_test');
    await w.pipeline.drain();
    expect(outcome).toMatchObject({ result: 'started', attemptId: expect.any(String) });
    expect(w.f.storage.getAttempt(outcome.attemptId!)).toMatchObject({ result: null, phase: 'implementing' });
    // Already assigned to the account: nothing is written to GitHub.
    expect(w.mutate).not.toHaveBeenCalled();
    expect(w.f.execution.startPassage).toHaveBeenCalledOnce();
  });

  it.each([{ automation: false, label: 'paused' }, { automation: true, label: 'on' }])('starts from Backlog without passing through Ready, with the esteira $label: assigns, leaves the Status alone, registers the operation first', async ({ automation }) => {
    const w = await setup([{ id: 'I_test', number: 17, item: 'ITEM_test', status: STATUS.backlog, assignees: [] }], { automation });
    const operationId = randomUUID();
    const outcome = await w.run('I_test', operationId);
    await w.pipeline.drain();
    expect(outcome.result).toBe('started');
    expect(w.writes).toEqual([{ kind: 'add_assignee', registered: true }]);
    expect(w.issues.get('I_test')!.assignees.map(person => person.id)).toEqual([ME]);
    expect(w.issues.get('I_test')!.memberships[0]!.statusValues[0]!.optionId).toBe(STATUS.backlog);
    expect(w.f.storage.getOperation(operationId)).toMatchObject({ kind: 'issue.execute', state: 'succeeded' });
    expect(w.f.storage.getAttempt(outcome.attemptId!)).toMatchObject({ result: null });
  });

  it('queues with the esteira busy: assigns, moves Backlog to Ready, opens the cycle and warns when paused', async () => {
    const w = await setup([
      { id: 'I_test', number: 17, item: 'ITEM_test', status: STATUS.ready, assignees: [ME] },
      { id: 'I_p2', number: 18, item: 'ITEM_p2', status: STATUS.backlog, assignees: [] },
    ]);
    expect((await w.run('I_test')).result).toBe('started');
    await w.pipeline.drain();
    const outcome = await w.run('I_p2');
    expect(outcome).toMatchObject({ result: 'queued', pipelinePaused: true });
    expect(w.writes.map(write => write.kind)).toEqual(['add_assignee', 'set_status']);
    const issue = w.issues.get('I_p2')!;
    expect(issue.assignees.map(person => person.id)).toEqual([ME]);
    expect(issue.memberships[0]!.statusValues[0]!.optionId).toBe(STATUS.ready);
    expect(w.f.storage.getQueueCycle(ME, w.f.projectId, 'I_p2')).toMatchObject({ ready: true, consumedAttemptId: null });
    expect(w.card('I_p2').situation.code).toBe('queued');
    expect(attemptsOf(w.f)).toHaveLength(1);
  });

  it('Reexecutar: a rerun starts from the previous attempt, a busy one opens cycle + 1 and an open cycle is idempotent', async () => {
    const w = await setup([
      { id: 'I_test', number: 17, item: 'ITEM_test', status: STATUS.ready, assignees: [ME] },
      { id: 'I_p2', number: 18, item: 'ITEM_p2', status: STATUS.ready, assignees: [ME] },
    ]);
    const first = await w.run('I_p2'); await w.pipeline.drain();
    expect(first.result).toBe('started');
    expect(w.f.storage.getQueueCycle(ME, w.f.projectId, 'I_p2')).toMatchObject({ cycleNumber: 1, consumedAttemptId: first.attemptId });
    w.finish(first.attemptId!); await w.board.sync(w.f.projectId);
    expect(w.card('I_p2').situation).toMatchObject({ code: 'last_outcome' });
    // A rerun with the esteira free starts at once and inherits the previous attempt.
    const rerun = await w.run('I_p2'); await w.pipeline.drain();
    expect(rerun.result).toBe('started');
    expect(w.f.storage.getAttemptCapture(rerun.attemptId!).workspace.predecessor_attempt_id).toBe(first.attemptId);
    w.finish(rerun.attemptId!); await w.board.sync(w.f.projectId);
    // Esteira busy: the second Reexecutar waits in Ready as cycle + 1.
    expect((await w.run('I_test')).result).toBe('started'); await w.pipeline.drain();
    const queued = await w.run('I_p2');
    expect(queued).toMatchObject({ result: 'queued' }); expect(queued.alreadyQueued).toBeUndefined();
    expect(w.f.storage.getQueueCycle(ME, w.f.projectId, 'I_p2')).toMatchObject({ cycleNumber: 2, ready: true, consumedAttemptId: null });
    // Again, with the cycle open and unconsumed: nothing changes.
    await w.board.sync(w.f.projectId);
    const again = await w.run('I_p2');
    expect(again).toMatchObject({ result: 'queued', alreadyQueued: true });
    expect(w.f.storage.getQueueCycle(ME, w.f.projectId, 'I_p2')).toMatchObject({ cycleNumber: 2, consumedAttemptId: null });
    expect(w.mutate).not.toHaveBeenCalled();
  });

  it('lost race: removes only the own assignment, leaves the Status and names the colleague', async () => {
    const w = await setup([{ id: 'I_test', number: 17, item: 'ITEM_test', status: STATUS.backlog, assignees: [] }]);
    w.hooks.afterAssign = issue => { issue.assignees.push({ id: 'OTHER', login: 'colega' }); };
    const outcome = await w.run('I_test');
    expect(outcome).toMatchObject({ result: 'lost_race', teammate: 'colega' });
    expect(w.mutate.mock.calls.map(([request]) => request.command)).toEqual([
      { kind: 'add_assignee', issueId: 'I_test', assigneeId: ME }, { kind: 'remove_assignee', issueId: 'I_test', assigneeId: ME }]);
    expect(w.issues.get('I_test')!.assignees.map(person => person.id)).toEqual(['OTHER']);
    expect(w.issues.get('I_test')!.memberships[0]!.statusValues[0]!.optionId).toBe(STATUS.backlog);
    expect(attemptsOf(w.f)).toHaveLength(0);
  });

  it('says so when the undo of a lost race fails: the account stays assigned, which is not a clean loss', async () => {
    const w = await setup([{ id: 'I_test', number: 17, item: 'ITEM_test', status: STATUS.backlog, assignees: [] }]);
    w.hooks.afterAssign = issue => { issue.assignees.push({ id: 'OTHER', login: 'colega' }); };
    w.hooks.failUndo = true;
    const outcome = await w.run('I_test');
    expect(outcome).toMatchObject({ result: 'failed', code: 'LOST_RACE_UNDO_FAILED', message: expect.stringContaining('colega') });
    expect(outcome.teammate).toBeUndefined();
    expect(w.issues.get('I_test')!.assignees.map(person => person.id)).toEqual([ME, 'OTHER']);
    expect(attemptsOf(w.f)).toHaveLength(0);
  });

  it('refuses to start during the GitHub rate limit, before registering anything or writing', async () => {
    const w = await setup([{ id: 'I_test', number: 17, item: 'ITEM_test', status: STATUS.backlog, assignees: [] }]);
    w.github.listBoardItems.mockResolvedValueOnce({ state: 'rate_limited', data: null, diagnostics: [], retryAtMs: Date.now() + 600_000 });
    await w.board.sync(w.f.projectId);
    const operationId = randomUUID();
    await expect(w.run('I_test', operationId)).rejects.toMatchObject({ code: 'GITHUB_RATE_LIMITED', statusCode: 503 });
    expect(w.f.storage.getOperation(operationId)).toBeNull();
    expect(w.mutate).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'moved to In Progress', change: (issue: IssueContext) => { issue.memberships[0]!.statusValues[0]!.optionId = 'PROGRESS'; }, after: 'PROGRESS' },
    { label: 'moved to Done', change: (issue: IssueContext) => { issue.memberships[0]!.statusValues[0]!.optionId = 'DELIVERED'; }, after: 'DELIVERED' },
    { label: 'blocked', change: (issue: IssueContext) => { issue.blockers = [{ id: 'B', number: 3, url: 'https://x/3', title: 't', state: 'OPEN' }]; }, after: STATUS.backlog },
    { label: 'left without criteria', change: (issue: IssueContext) => { issue.body = 'Sem critérios.'; }, after: STATUS.backlog },
  ])('does not queue a card a human $label after the assignment: the Status write is stopped in beforeSend', async ({ change, after }) => {
    const w = await setup([
      { id: 'I_test', number: 17, item: 'ITEM_test', status: STATUS.ready, assignees: [ME] },
      { id: 'I_p2', number: 18, item: 'ITEM_p2', status: STATUS.backlog, assignees: [] },
    ]);
    expect((await w.run('I_test')).result).toBe('started');
    await w.pipeline.drain();
    w.hooks.afterAssign = change;
    const outcome = await w.run('I_p2');
    expect(outcome).toMatchObject({ result: 'failed', code: 'ISSUE_CHANGED' });
    expect(w.writes.map(write => write.kind)).toEqual(['add_assignee', 'set_status']);
    expect(w.issues.get('I_p2')!.memberships[0]!.statusValues[0]!.optionId).toBe(after);
    expect(w.f.storage.getQueueCycle(ME, w.f.projectId, 'I_p2')?.ready ?? false).toBe(false);
  });

  it('refuses an issue_version that no longer matches, before and after the snapshot, without writing to GitHub', async () => {
    const w = await setup([{ id: 'I_test', number: 17, item: 'ITEM_test', status: STATUS.backlog, assignees: [] }]);
    const seen = w.card('I_test').issue_version!;
    // GitHub changed after the snapshot: the `beforeSend` finds it and nothing is assigned.
    w.issues.get('I_test')!.body += '\n- Um critério novo';
    const late = await w.run('I_test', randomUUID(), seen);
    expect(late).toMatchObject({ result: 'failed', code: 'ISSUE_CHANGED', message: 'A issue mudou, confira antes de executar.' });
    expect(w.issues.get('I_test')!.assignees).toEqual([]);
    // The snapshot already knows: refused up front, no operation registered.
    await w.board.sync(w.f.projectId);
    const operationId = randomUUID();
    await expect(w.run('I_test', operationId, seen)).rejects.toMatchObject({ code: 'ISSUE_CHANGED', message: 'A issue mudou, confira antes de executar.' });
    expect(w.f.storage.getOperation(operationId)).toBeNull();
    expect(w.issues.get('I_test')!.assignees).toEqual([]);
    expect(attemptsOf(w.f)).toHaveLength(0);
  });

  it('refuses another assignee and an unfixed local prerequisite before any write', async () => {
    const taken = await setup([{ id: 'I_test', number: 17, item: 'ITEM_test', status: STATUS.ready, assignees: ['OTHER'] }]);
    await expect(taken.run('I_test', randomUUID(), 'a'.repeat(64))).rejects.toMatchObject({ code: 'ISSUE_NOT_EXECUTABLE' });
    expect(taken.mutate).not.toHaveBeenCalled();

    const w = await setup([{ id: 'I_test', number: 17, item: 'ITEM_test', status: STATUS.backlog, assignees: [] }]);
    vi.mocked(w.f.workspaces.inspectOrigin).mockResolvedValueOnce({ ...structuredClone(w.f.observation), remote: null });
    const operationId = randomUUID();
    await expect(w.run('I_test', operationId)).rejects.toMatchObject({ code: 'REMOTE_UNCONFIRMED', statusCode: 409 });
    expect(w.mutate).not.toHaveBeenCalled();
    expect(w.f.storage.getOperation(operationId)).toBeNull();
    expect(w.issues.get('I_test')!.assignees).toEqual([]);
  });

  it('assigned but not started: the card stays assigned and the result is failed', async () => {
    const w = await setup([{ id: 'I_test', number: 17, item: 'ITEM_test', status: STATUS.backlog, assignees: [] }]);
    vi.mocked(w.f.workspaces.prepareAttempt).mockClear();
    const original = vi.mocked(w.f.github.getIdentity).getMockImplementation()!;
    // The account changes after the assignment: the start refuses and nothing runs.
    vi.mocked(w.f.github.getIdentity).mockImplementation(async () => complete({ id: 'ACCOUNT_other', login: 'other' }));
    const outcome = await w.run('I_test');
    vi.mocked(w.f.github.getIdentity).mockImplementation(original);
    expect(outcome.result).toBe('failed');
    expect(attemptsOf(w.f)).toHaveLength(0);
  });

  it('a repeated Idempotency-Key replays the first answer without new writes or attempts', async () => {
    const w = await setup([{ id: 'I_test', number: 17, item: 'ITEM_test', status: STATUS.backlog, assignees: [] }]);
    const operationId = randomUUID(); const version = w.card('I_test').issue_version!;
    const first = await w.run('I_test', operationId, version); await w.pipeline.drain();
    const writesBefore = w.mutate.mock.calls.length;
    const replay = await w.run('I_test', operationId, version);
    expect(replay).toMatchObject({ result: 'started', attemptId: first.attemptId });
    expect(w.mutate.mock.calls.length).toBe(writesBefore);
    expect(attemptsOf(w.f)).toHaveLength(1);
    // The same key for another issue version is a conflict.
    await expect(w.run('I_test', operationId, 'b'.repeat(64))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });

  it('the Ajustes da issue (profile) apply to the attempt, as they do to the automatic dispatch', async () => {
    const w = await setup([{ id: 'I_test', number: 17, item: 'ITEM_test', status: STATUS.ready, assignees: [ME] }]);
    w.f.storage.changeIssueSettings({ kind: 'issue_settings.save', projectId: w.f.projectId, issueId: 'I_test', operationId: randomUUID(), expectedRevision: w.f.storage.getIssueSettings(w.f.projectId, 'I_test').etag,
      body: { delivery_mode: null, implementer_profile_id: w.f.profile.id, reviewer_profile_id: null, delivery_branch: null, guidance: 'Só os testes' } });
    const outcome = await w.run('I_test'); await w.pipeline.drain();
    const capture = w.f.storage.getAttemptCapture(outcome.attemptId!);
    expect(capture.configuration.guidance).toContain('Só os testes');
    expect(capture.configuration.implementer_profile).toMatchObject({ name: w.f.profile.name });
  });
});

describe('the trusted registry of the GitHub writer', () => {
  it('reads the configured account, project mapping and registered operations from persisted state', async () => {
    const w = await setup([{ id: 'I_test', number: 17, item: 'ITEM_test', status: STATUS.backlog, assignees: [] }]);
    const registry = createOperatorCommandRegistry(w.f.storage);
    expect(registry.accountId()).toBe(ME);
    expect(registry.statusTarget('PVT_test')).toEqual({ fieldId: 'FIELD_test', backlog: STATUS.backlog, ready: STATUS.ready });
    expect(registry.statusTarget('PVT_unknown')).toBeNull();
    const operationId = randomUUID();
    expect(registry.isRegistered(operationId, ['execute', 'status'])).toBe(false);
    await w.run('I_test', operationId);
    expect(registry.isRegistered(operationId, ['execute'])).toBe(true);
    expect(registry.isRegistered(operationId, ['status'])).toBe(false);
    const dragged = randomUUID();
    await w.move('I_test', 'Ready', dragged).catch(() => undefined);
    expect(registry.isRegistered(dragged, ['execute'])).toBe(false);
  });
});

describe('Mover entre Backlog e Ready', () => {
  const statusOf = (w: Awaited<ReturnType<typeof setup>>, id: string) => w.issues.get(id)!.memberships[0]!.statusValues[0]!.optionId;

  it.each([{ automation: false, label: 'paused' }, { automation: true, label: 'on' }])('Backlog to Ready assigns the account and queues it in the Fila Ready without starting, with the esteira $label and free', async ({ automation }) => {
    const w = await setup([{ id: 'I_test', number: 17, item: 'ITEM_test', status: STATUS.backlog, assignees: [] }], { automation });
    const operationId = randomUUID();
    const outcome = await w.move('I_test', 'Ready', operationId);
    await w.pipeline.drain();
    expect(outcome).toEqual({ result: 'moved', operationId, ...(automation ? {} : { pipelinePaused: true }) });
    expect(w.writes).toEqual([{ kind: 'add_assignee', registered: true }, { kind: 'set_status', registered: true }]);
    expect(w.mutate.mock.calls.map(([request]) => request.command)).toEqual([
      { kind: 'add_assignee', issueId: 'I_test', assigneeId: ME }, { kind: 'set_status', projectId: 'PVT_test', itemId: 'ITEM_test', to: 'ready' }]);
    expect(w.issues.get('I_test')!.assignees.map(person => person.id)).toEqual([ME]);
    expect(statusOf(w, 'I_test')).toBe(STATUS.ready);
    expect(w.f.storage.getQueueCycle(ME, w.f.projectId, 'I_test')).toMatchObject({ ready: true, consumedAttemptId: null });
    expect(w.f.storage.getOperation(operationId)).toMatchObject({ kind: 'issue.status', state: 'succeeded' });
    expect(w.card('I_test')).toMatchObject({ column: 'ready', situation: { code: 'queued' } });
    // Dragging never starts by itself, even with the esteira free.
    expect(attemptsOf(w.f)).toHaveLength(0);
  });

  it('with the esteira on, the next automatic tick starts the card that was dragged to Ready', async () => {
    const w = await setup([{ id: 'I_test', number: 17, item: 'ITEM_test', status: STATUS.backlog, assignees: [] }], { automation: true });
    expect((await w.move('I_test', 'Ready')).result).toBe('moved');
    expect(attemptsOf(w.f)).toHaveLength(0);
    await w.pipeline.tick(); await w.pipeline.drain();
    expect(attemptsOf(w.f)).toHaveLength(1);
    expect(w.f.storage.getQueueCycle(ME, w.f.projectId, 'I_test')).toMatchObject({ ready: true, consumedAttemptId: attemptsOf(w.f)[0]!.id });
  });

  it('Backlog to Ready with the card already the account\'s only queues it: nothing is assigned', async () => {
    const w = await setup([{ id: 'I_test', number: 17, item: 'ITEM_test', status: STATUS.backlog, assignees: [ME] }]);
    expect((await w.move('I_test', 'Ready')).result).toBe('moved');
    expect(w.writes.map(write => write.kind)).toEqual(['set_status']);
    expect(w.f.storage.getQueueCycle(ME, w.f.projectId, 'I_test')).toMatchObject({ ready: true });
  });

  it('Ready to Backlog closes the Fila Ready cycle and removes only the own assignment, making the card free again', async () => {
    const w = await setup([{ id: 'I_test', number: 17, item: 'ITEM_test', status: STATUS.backlog, assignees: [] }]);
    expect((await w.move('I_test', 'Ready')).result).toBe('moved');
    w.mutate.mockClear(); w.writes.length = 0;
    const operationId = randomUUID();
    expect(await w.move('I_test', 'Backlog', operationId)).toEqual({ result: 'moved', operationId });
    expect(w.mutate.mock.calls.map(([request]) => request.command)).toEqual([
      { kind: 'set_status', projectId: 'PVT_test', itemId: 'ITEM_test', to: 'backlog' }, { kind: 'remove_assignee', issueId: 'I_test', assigneeId: ME }]);
    expect(w.writes.every(write => write.registered)).toBe(true);
    expect(statusOf(w, 'I_test')).toBe(STATUS.backlog);
    expect(w.issues.get('I_test')!.assignees).toEqual([]);
    expect(w.f.storage.getQueueCycle(ME, w.f.projectId, 'I_test')).toMatchObject({ ready: false });
    expect(w.card('I_test')).toMatchObject({ column: 'backlog', situation: { code: 'available' } });
  });

  it('Ready to Backlog of an unassigned card writes only the Status', async () => {
    const w = await setup([{ id: 'I_test', number: 17, item: 'ITEM_test', status: STATUS.ready, assignees: [] }]);
    expect((await w.move('I_test', 'Backlog')).result).toBe('moved');
    expect(w.writes.map(write => write.kind)).toEqual(['set_status']);
  });

  it('says so when the own assignment could not be removed after the card went back to Backlog', async () => {
    const w = await setup([{ id: 'I_test', number: 17, item: 'ITEM_test', status: STATUS.ready, assignees: [ME] }]);
    w.hooks.failUndo = true;
    const outcome = await w.move('I_test', 'Backlog');
    expect(outcome).toMatchObject({ result: 'failed', message: expect.stringContaining('remover a sua atribuição') });
    expect(statusOf(w, 'I_test')).toBe(STATUS.backlog);
    expect(w.issues.get('I_test')!.assignees.map(person => person.id)).toEqual([ME]);
    expect(w.f.storage.getQueueCycle(ME, w.f.projectId, 'I_test')).toMatchObject({ ready: false });
  });

  it('lost race on a drag to Ready: removes only the own assignment, leaves the Status and queues nothing', async () => {
    const w = await setup([{ id: 'I_test', number: 17, item: 'ITEM_test', status: STATUS.backlog, assignees: [] }]);
    w.hooks.afterAssign = issue => { issue.assignees.push({ id: 'OTHER', login: 'colega' }); };
    const operationId = randomUUID();
    expect(await w.move('I_test', 'Ready', operationId)).toEqual({ result: 'lost_race', operationId, teammate: 'colega' });
    expect(w.mutate.mock.calls.map(([request]) => request.command)).toEqual([
      { kind: 'add_assignee', issueId: 'I_test', assigneeId: ME }, { kind: 'remove_assignee', issueId: 'I_test', assigneeId: ME }]);
    expect(w.issues.get('I_test')!.assignees.map(person => person.id)).toEqual(['OTHER']);
    expect(statusOf(w, 'I_test')).toBe(STATUS.backlog);
    expect(w.f.storage.getQueueCycle(ME, w.f.projectId, 'I_test')?.ready ?? false).toBe(false);
    expect(w.f.storage.getOperation(operationId)).toMatchObject({ kind: 'issue.status', state: 'succeeded' });
    expect(attemptsOf(w.f)).toHaveLength(0);
  });

  it('refuses an unfixed local prerequisite of a drag to Ready before any write, but not a drag to Backlog', async () => {
    const w = await setup([
      { id: 'I_test', number: 17, item: 'ITEM_test', status: STATUS.backlog, assignees: [] },
      { id: 'I_back', number: 18, item: 'ITEM_back', status: STATUS.ready, assignees: [ME] },
    ]);
    vi.mocked(w.f.workspaces.inspectOrigin).mockResolvedValue({ ...structuredClone(w.f.observation), remote: null });
    const operationId = randomUUID();
    await expect(w.move('I_test', 'Ready', operationId)).rejects.toMatchObject({ code: 'REMOTE_UNCONFIRMED', statusCode: 409 });
    expect(w.mutate).not.toHaveBeenCalled();
    expect(w.f.storage.getOperation(operationId)).toBeNull();
    expect((await w.move('I_back', 'Backlog')).result).toBe('moved');
  });

  it('a human taking the card after the snapshot stops the assignment of a drag in beforeSend: nothing is written', async () => {
    const w = await setup([{ id: 'I_test', number: 17, item: 'ITEM_test', status: STATUS.backlog, assignees: [] }]);
    const seen = w.card('I_test').issue_version!;
    w.issues.get('I_test')!.assignees.push({ id: 'OTHER', login: 'colega' });
    expect(await w.move('I_test', 'Ready', randomUUID(), seen)).toMatchObject({ result: 'failed', code: 'ISSUE_CHANGED' });
    expect(w.issues.get('I_test')!.assignees.map(person => person.id)).toEqual(['OTHER']);
    expect(statusOf(w, 'I_test')).toBe(STATUS.backlog);
  });

  it('fails without moving the card when GitHub does not confirm the Status', async () => {
    const w = await setup([{ id: 'I_test', number: 17, item: 'ITEM_test', status: STATUS.backlog, assignees: [ME] }]);
    w.mutate.mockImplementationOnce(async () => ({ sent: true, reason: null, retryAtMs: null }));
    expect(await w.move('I_test', 'Ready')).toMatchObject({ result: 'failed', code: 'STATUS_NOT_CONFIRMED' });
    expect(w.card('I_test').column).toBe('backlog');
  });

  it('refuses a teammate, a co-assignment and the Status the card already has, with zero writes and no operation', async () => {
    const w = await setup([
      { id: 'I_mate', number: 17, item: 'ITEM_mate', status: STATUS.backlog, assignees: ['OTHER'] },
      { id: 'I_co', number: 18, item: 'ITEM_co', status: STATUS.ready, assignees: [ME, 'OTHER'] },
      { id: 'I_free', number: 19, item: 'ITEM_free', status: STATUS.backlog, assignees: [] },
    ]);
    const operationId = randomUUID();
    await expect(w.move('I_mate', 'Ready', operationId)).rejects.toMatchObject({ code: 'ISSUE_NOT_EXECUTABLE', statusCode: 409 });
    await expect(w.move('I_co', 'Backlog')).rejects.toMatchObject({ code: 'ISSUE_NOT_EXECUTABLE' });
    await expect(w.move('I_free', 'Backlog')).rejects.toMatchObject({ code: 'STATUS_UNCHANGED' });
    expect(w.f.storage.getOperation(operationId)).toBeNull();
    expect(w.mutate).not.toHaveBeenCalled();
  });

  /** Everything the operator reads of a refusal: its message and its recovery. */
  const said = (error: unknown): string => { const { message, details } = error as { message: string; details?: { recovery?: string } }; return `${message} ${details?.recovery ?? ''}`; };

  it('never speaks of executing when it refuses a move: a teammate, an active attempt and the rate limit', async () => {
    const w = await setup([
      { id: 'I_mate', number: 17, item: 'ITEM_mate', status: STATUS.backlog, assignees: ['OTHER'] },
      { id: 'I_run', number: 18, item: 'ITEM_run', status: STATUS.ready, assignees: [ME] },
    ]);
    const teammate = await w.move('I_mate', 'Ready').catch((error: unknown) => error);
    expect(teammate).toMatchObject({ code: 'ISSUE_NOT_EXECUTABLE' });
    expect(said(teammate)).toContain('movido');
    expect(said(teammate)).not.toMatch(/execut/i);
    expect((await w.run('I_run')).result).toBe('started'); await w.pipeline.drain();
    const active = await w.move('I_run', 'Backlog', randomUUID(), 'c'.repeat(64)).catch((error: unknown) => error);
    expect(active).toMatchObject({ code: 'ATTEMPT_ACTIVE' });
    expect(said(active)).not.toMatch(/execut/i);
    w.github.listBoardItems.mockResolvedValueOnce({ state: 'rate_limited', data: null, diagnostics: [], retryAtMs: Date.now() + 600_000 });
    await w.board.sync(w.f.projectId);
    const limited = await w.move('I_mate', 'Ready').catch((error: unknown) => error);
    expect(limited).toMatchObject({ code: 'GITHUB_RATE_LIMITED' });
    expect(said(limited)).toContain('mover');
    expect(said(limited)).not.toMatch(/execut/i);
  });

  it('never speaks of executing when it refuses a move: the issue changed', async () => {
    const w = await setup([{ id: 'I_test', number: 17, item: 'ITEM_test', status: STATUS.backlog, assignees: [] }]);
    const seen = w.card('I_test').issue_version!;
    w.issues.get('I_test')!.body += '\n- Um critério novo';
    await w.board.sync(w.f.projectId);
    const refusal = await w.move('I_test', 'Ready', randomUUID(), seen).catch((error: unknown) => error);
    expect(refusal).toMatchObject({ code: 'ISSUE_CHANGED', message: 'A issue mudou, confira antes de mover o card.' });
    expect(said(refusal)).not.toMatch(/execut/i);
    // A change that only GitHub knows is found by beforeSend, with the same wording.
    const fresh = await setup([{ id: 'I_test', number: 17, item: 'ITEM_test', status: STATUS.backlog, assignees: [] }]);
    const version = fresh.card('I_test').issue_version!;
    fresh.issues.get('I_test')!.body += '\n- Outro critério';
    const late = await fresh.move('I_test', 'Ready', randomUUID(), version);
    expect(late).toMatchObject({ result: 'failed', code: 'ISSUE_CHANGED', message: 'A issue mudou, confira antes de mover o card.' });
  });

  it('a queued card dragged back to Backlog leaves the Fila Ready at once, even when the Board cannot read GitHub afterwards, and returns when dragged to Ready', async () => {
    const w = await setup([
      { id: 'I_test', number: 17, item: 'ITEM_test', status: STATUS.ready, assignees: [ME] },
      { id: 'I_p2', number: 18, item: 'ITEM_p2', status: STATUS.backlog, assignees: [] },
    ], { automation: true });
    expect((await w.run('I_test')).result).toBe('started'); await w.pipeline.drain();
    expect(await w.run('I_p2')).toMatchObject({ result: 'queued' });
    expect(w.f.storage.getQueueCycle(ME, w.f.projectId, 'I_p2')).toMatchObject({ ready: true, consumedAttemptId: null });
    // The read after the move fails: only the move itself can take the card out of the queue.
    w.github.listBoardItems.mockRejectedValueOnce(new Error('GitHub unreachable'));
    expect((await w.move('I_p2', 'Backlog')).result).toBe('moved');
    expect(w.f.storage.getQueueCycle(ME, w.f.projectId, 'I_p2')).toMatchObject({ ready: false, consumedAttemptId: null });
    expect(w.board.candidateSummary().nextCandidates.map(entry => entry.issueId)).not.toContain('I_p2');
    w.finish(attemptsOf(w.f)[0]!.id); await w.board.sync(w.f.projectId);
    expect(w.board.nextCandidate()).toBeNull();
    expect(w.card('I_p2')).toMatchObject({ column: 'backlog', situation: { code: 'available' } });
    // Dragged back to Ready it is queued again, as the same cycle: it never ran.
    expect((await w.move('I_p2', 'Ready')).result).toBe('moved');
    expect(w.f.storage.getQueueCycle(ME, w.f.projectId, 'I_p2')).toMatchObject({ ready: true, consumedAttemptId: null });
    expect(w.board.nextCandidate()).toMatchObject({ issueId: 'I_p2' });
  });

  it('refuses an issue with an active attempt, with zero writes', async () => {
    const w = await setup([{ id: 'I_test', number: 17, item: 'ITEM_test', status: STATUS.ready, assignees: [ME] }]);
    const started = await w.run('I_test'); await w.pipeline.drain();
    expect(started.result).toBe('started');
    const operationId = randomUUID();
    await expect(w.move('I_test', 'Backlog', operationId, 'c'.repeat(64))).rejects.toMatchObject({ code: 'ATTEMPT_ACTIVE', statusCode: 409 });
    expect(w.f.storage.getOperation(operationId)).toBeNull();
    expect(w.mutate).not.toHaveBeenCalled();
    expect(statusOf(w, 'I_test')).toBe(STATUS.ready);
  });

  it('replays the first answer for a repeated Idempotency-Key and conflicts on another target', async () => {
    const w = await setup([{ id: 'I_test', number: 17, item: 'ITEM_test', status: STATUS.backlog, assignees: [] }]);
    const operationId = randomUUID(); const version = w.card('I_test').issue_version!;
    expect((await w.move('I_test', 'Ready', operationId, version)).result).toBe('moved');
    expect((await w.move('I_test', 'Ready', operationId, version)).result).toBe('moved');
    expect(w.mutate).toHaveBeenCalledTimes(2);
    await expect(w.move('I_test', 'Backlog', operationId, version)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });
});

describe('POST /api/v1/projects/:p/issues/:i/execute', () => {
  const host = '127.0.0.1:4310'; const origin = `http://${host}`;
  async function http() {
    const base = attemptBase();
    base.issue.assignees = []; base.issue.memberships[0]!.statusValues[0]!.optionId = STATUS.backlog;
    vi.mocked(base.github.listProjectItems).mockResolvedValue(complete([{ id: 'ITEM_test', archived: false, kind: 'issue', contentId: base.issue.id, title: base.issue.title, url: base.issue.url, executable: true }]));
    const mutate = vi.fn(async ({ command, authorize, accountId }: Mutation) => {
      try { await authorize({ signal: new AbortController().signal, deadlineMonotonicMs: 0, assertActive: () => undefined }); } catch { return { sent: false, reason: 'COMMAND_REFUSED', retryAtMs: null }; }
      if (command.kind === 'add_assignee') base.issue.assignees.push({ id: accountId, login: 'test-user' });
      if (command.kind === 'set_status') base.issue.memberships[0]!.statusValues[0]!.optionId = STATUS[command.to];
      return { sent: true, reason: null, retryAtMs: null };
    });
    const github = layered(createGitHub(), { listBoardItems: boardGitHub(base.github).listBoardItems, invalidateProject: vi.fn(), isQuotaLow: () => false, mutateOperatorCommand: mutate },
      { getIssueContextById: purposeIssueReader(base.github) }, base.github);
    const f = await composeAttemptFixture(base, { ports: { github } }); resources.push(f);
    const app = createApp(f.composition); resources.push(app);
    const session = await app.inject({ method: 'POST', url: '/api/v1/session', headers: { host, origin, 'content-type': 'application/json', 'x-factory-client': 'web' }, payload: {} });
    const headers = { host, origin, 'content-type': 'application/json', cookie: String(session.headers['set-cookie']).split(';')[0]!, 'x-csrf-token': session.json<SessionResponse>().csrf_token };
    await f.composition.modules.board.sync(f.projectId);
    const board = (await app.inject({ url: `/api/v1/projects/${f.projectId}/board`, headers })).json<BoardView>();
    return { f, app, headers, mutate, board, version: board.columns.backlog[0]!.issue_version! };
  }
  const post = (w: Awaited<ReturnType<typeof http>>, payload: Record<string, unknown>, key: string | null = randomUUID()) =>
    w.app.inject({ method: 'POST', url: `/api/v1/projects/${w.f.projectId}/issues/${w.f.issue.id}/execute`, payload, headers: { ...w.headers, ...(key ? { 'idempotency-key': key } : {}) } });

  it('answers 202 with the operation and the result, replays it, and refuses a stale version with the message', async () => {
    const w = await http();
    expect(Value.Check(BoardView, w.board)).toBe(true);
    const key = randomUUID();
    const response = await post(w, { issue_version: w.version }, key);
    expect(response.statusCode, response.body).toBe(202);
    const body = response.json<IssueExecuteAccepted>();
    expect(Value.Check(IssueExecuteAccepted, body)).toBe(true);
    expect(body).toMatchObject({ operation_id: key, result: 'started', resource: { type: 'project', id: w.f.projectId } });
    expect(response.headers.location).toBe(`/api/v1/operations/${key}`);
    await w.f.pipeline.drain();
    expect(w.f.storage.getAttempt(body.attempt_id!)).toMatchObject({ operationId: expect.any(String), result: null });
    const operation = await w.app.inject({ url: String(response.headers.location), headers: w.headers });
    expect(operation.json()).toMatchObject({ kind: 'issue.execute', state: 'succeeded' });
    const replay = await post(w, { issue_version: w.version }, key);
    expect(replay.statusCode).toBe(202); expect(replay.json<IssueExecuteAccepted>()).toMatchObject({ result: 'started', attempt_id: body.attempt_id });
    expect(w.mutate).toHaveBeenCalledOnce();
    const stale = await post(w, { issue_version: w.version });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ code: expect.stringMatching(/^(ISSUE_CHANGED|ATTEMPT_ACTIVE)$/) });
  });

  it('rejects a missing Idempotency-Key, extra fields and a missing CSRF token before any write', async () => {
    const w = await http();
    expect((await post(w, { issue_version: w.version }, null)).statusCode).toBe(400);
    expect((await post(w, { issue_version: w.version, extra: true })).statusCode).toBe(400);
    expect((await post(w, { issue_version: 'not-a-hash' })).statusCode).toBe(400);
    const noCsrf = await w.app.inject({ method: 'POST', url: `/api/v1/projects/${w.f.projectId}/issues/${w.f.issue.id}/execute`, payload: { issue_version: w.version },
      headers: { ...w.headers, 'x-csrf-token': '', 'idempotency-key': randomUUID() } });
    expect(noCsrf.statusCode).toBe(403);
    expect(w.mutate).not.toHaveBeenCalled();
    expect(w.f.storage.listAttempts({}).items).toHaveLength(0);
  });

  it('POST …/status answers 202 with the move, validates the body and registers an issue.status operation', async () => {
    const w = await http();
    const url = `/api/v1/projects/${w.f.projectId}/issues/${w.f.issue.id}/status`;
    const send = (payload: Record<string, unknown>, key: string | null = randomUUID()) => w.app.inject({ method: 'POST', url, payload, headers: { ...w.headers, ...(key ? { 'idempotency-key': key } : {}) } });
    expect((await send({ to: 'Done', issue_version: w.version })).statusCode).toBe(400);
    expect((await send({ to: 'Ready', issue_version: w.version }, null)).statusCode).toBe(400);
    expect((await send({ to: 'Ready', issue_version: w.version, extra: 1 })).statusCode).toBe(400);
    expect(w.mutate).not.toHaveBeenCalled();
    const key = randomUUID();
    const response = await send({ to: 'Ready', issue_version: w.version }, key);
    expect(response.statusCode, response.body).toBe(202);
    const body = response.json<IssueStatusAccepted>();
    expect(Value.Check(IssueStatusAccepted, body)).toBe(true);
    expect(body).toMatchObject({ operation_id: key, resource: { type: 'project', id: w.f.projectId }, result: 'moved' });
    expect(w.mutate.mock.calls.map(([request]) => request.command.kind)).toEqual(['add_assignee', 'set_status']);
    const operation = await w.app.inject({ url: String(response.headers.location), headers: w.headers });
    expect(operation.json()).toMatchObject({ kind: 'issue.status', state: 'succeeded' });
  });
});
