import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Value } from '@sinclair/typebox/value';
import { BoardView, IssueExecuteAccepted, IssueReorderAccepted, IssueStatusAccepted, type IssueContext, type ProjectItem, type SessionResponse } from '#contracts';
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
const STATUS = { ready: 'READY', backlog: 'BACKLOG', done: 'DELIVERED' } as const;
/** `position`: the Board position the item reads with (the double puts none unless a seed asks for it). */
interface Seed { id: string; number: number; item: string; status: string; assignees: string[]; blockedBy?: number[]; position?: number }
type Mutation = Parameters<NonNullable<BoardGitHub['mutateOperatorCommand']>>[0];

/** The Quadro of the fixture's project over a GitHub double that executes the operator commands on the issues it serves. */
async function setup(seeds: Seed[], options: { automation?: boolean; publication?: boolean } = {}) {
  const f = await attemptFixture(); resources.push(f);
  f.composition.modules.board.close(); await f.pipeline.close();
  if (options.automation) f.storage.saveSettings({ operationId: randomUUID(), expectedRevision: f.storage.getGlobalConfiguration().etag, body: { changes: { automation_enabled: true } }, changes: { automation_enabled: true } });
  const issues = new Map<string, IssueContext>();
  const items: ProjectItem[] = [];
  for (const seed of seeds) {
    issues.set(seed.id, { ...structuredClone(f.issue), id: seed.id, number: seed.number, url: `${f.issue.repository.url}/issues/${seed.number}`, title: `Issue ${seed.number}`,
      assignees: seed.assignees.map(id => ({ id, login: id === ME ? 'test-user' : id.toLowerCase() })),
      blockers: (seed.blockedBy ?? []).map(number => ({ id: `I_blocker_${number}`, number, url: `https://github.com/o/r/issues/${number}`, title: `Issue ${number}`, state: 'OPEN' as const })),
      memberships: [{ itemId: seed.item, projectId: 'PVT_test', archived: false, statusValues: [{ fieldId: 'FIELD_test', optionId: seed.status, name: 'x' }] }] });
    items.push({ id: seed.item, archived: false, kind: 'issue', contentId: seed.id, title: `Issue ${seed.number}`, url: `${f.issue.repository.url}/issues/${seed.number}`, executable: true, ...(seed.position ? { position: seed.position } : {}) } as ProjectItem);
  }
  vi.mocked(f.github.getIssueContextById).mockImplementation((async (id: string) => complete(structuredClone(issues.get(id)!))) as never);
  vi.mocked(f.github.listProjectItems).mockImplementation(async () => complete(structuredClone(items)));
  const hooks: { afterAssign?: (issue: IssueContext) => void; failUndo?: boolean; failStatus?: boolean } = {};
  const writes: { kind: string; registered: boolean }[] = [];
  const mutate = vi.fn(async ({ command, authorize, accountId, operationId }: Mutation) => {
    // The operation exists before the write: what the `beforeSend` of the real writer asserts.
    writes.push({ kind: command.kind, registered: ['issue.execute', 'issue.status', 'issue.reorder'].includes(f.storage.getOperation(operationId)?.kind ?? '') });
    try { await authorize({ signal: new AbortController().signal, deadlineMonotonicMs: 0, assertActive: () => undefined }); }
    catch { return { sent: false, reason: 'COMMAND_REFUSED', retryAtMs: null }; }
    if (command.kind === 'remove_assignee' && hooks.failUndo) return { sent: false, reason: 'COMMAND_NOT_SENT', retryAtMs: null };
    if (command.kind === 'set_status' && hooks.failStatus) return { sent: false, reason: 'COMMAND_NOT_SENT', retryAtMs: null };
    if (command.kind === 'set_position') {
      // GitHub puts the item after `afterId` (first when null) and answers with the order of the Project.
      const [moved] = items.splice(items.findIndex(entry => entry.id === command.itemId), 1);
      items.splice(command.afterId === null ? 0 : items.findIndex(entry => entry.id === command.afterId) + 1, 0, moved!);
      return { sent: true, reason: null, retryAtMs: null, state: null, order: items.map(entry => entry.id) };
    }
    if (command.kind === 'set_status') issues.forEach(issue => { const membership = issue.memberships.find(entry => entry.itemId === command.itemId); if (membership) membership.statusValues[0]!.optionId = STATUS[command.to]; });
    else {
      const issue = issues.get(command.issueId)!;
      if (command.kind === 'add_assignee') { issue.assignees.push({ id: accountId, login: 'test-user' }); hooks.afterAssign?.(issue); }
      else if (command.kind === 'remove_assignee') issue.assignees = issue.assignees.filter(assignee => assignee.id !== command.assigneeId);
    }
    return { sent: true, reason: null, retryAtMs: null };
  });
  const github = Object.assign(boardGitHub(f.github), { getIssueObservation: observationFrom(f.github), mutateOperatorCommand: mutate });
  // eslint-disable-next-line prefer-const -- the Board starts attempts through the pipeline, which reads the Board.
  let pipeline: Pipeline;
  const board: Board = createBoard({ storage: f.storage, github, preparations: f.composition.modules.preparations, tickMs: 2_147_483_647, start: request => pipeline.startIssue(request) });
  // The attempt's publication: the authority observation and the Status writes it makes on the issues of this double, and a clock the watch cycle can step.
  const clock = { t: Date.now() };
  const projectedStatus = vi.fn(async ({ effect, authorize }: { effect: { expectedIdentity: { itemId?: string; optionId?: string } }; authorize: (context: { signal: AbortSignal; deadlineMonotonicMs: number; assertActive(): void }) => Promise<void> }) => {
    await authorize({ signal: new AbortController().signal, deadlineMonotonicMs: 0, assertActive: () => undefined });
    const { itemId, optionId } = effect.expectedIdentity;
    issues.forEach(issue => { const membership = issue.memberships.find(entry => entry.itemId === itemId); if (membership) membership.statusValues[0]!.optionId = optionId!; });
    return { state: 'confirmed', receipt: { id: itemId, optionId }, reason: null, retryAtMs: null };
  });
  const publication = options.publication ? { publication: { github: { ...f.github, mutateEffect: projectedStatus } as never, workspaces: f.workspaces as never }, now: () => clock.t } : {};
  pipeline = createPipeline({ ...f.dependencies, github: f.github, board, ...publication });
  resources.push({ close: async () => { board.close(); await pipeline.close(); } });
  await board.sync(f.projectId);
  const card = (id: string) => {
    const view = board.view(f.projectId);
    return [...view.columns.backlog, ...view.columns.ready, ...view.columns.in_progress, ...view.columns.in_review].find(entry => entry.issue_id === id)!;
  };
  /** Executar as the operator does: the version the Quadro shows, a fresh Idempotency-Key. */
  const run = (id: string, operationId = randomUUID(), version = card(id).issue_version!) => board.execute({ projectId: f.projectId, issueId: id, issueVersion: version, operationId });
  /** Arrastar: the version the Quadro shows, a fresh Idempotency-Key. */
  const move = (id: string, to: 'Backlog' | 'Ready', operationId = randomUUID(), version = card(id).issue_version!) => board.move({ projectId: f.projectId, issueId: id, issueVersion: version, operationId }, to);
  /** Reordenar: the version the Quadro shows, a fresh Idempotency-Key; `position` counts from 1 in the column. */
  const reorder = (id: string, column: 'Backlog' | 'Ready', position: number, operationId = randomUUID(), version = card(id).issue_version!) => board.reorder({ projectId: f.projectId, issueId: id, issueVersion: version, operationId }, column, position);
  const finish = (attemptId: string) => { f.storage.interruptAttempts(); confirmTerminalStops(f, attemptId); };
  return { f, board, pipeline, issues, mutate, writes, hooks, github, card, run, move, reorder, finish, clock };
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

  it('Iniciar agora: a queued card with the esteira free starts at once, consumes its cycle and writes nothing to GitHub', async () => {
    const w = await setup([
      { id: 'I_test', number: 17, item: 'ITEM_test', status: STATUS.ready, assignees: [ME] },
      { id: 'I_p2', number: 18, item: 'ITEM_p2', status: STATUS.backlog, assignees: [] },
    ]);
    const first = await w.run('I_test'); await w.pipeline.drain();
    expect(await w.run('I_p2')).toMatchObject({ result: 'queued' });
    w.mutate.mockClear();
    w.finish(first.attemptId!); await w.board.sync(w.f.projectId);
    expect(w.card('I_p2').situation).toMatchObject({ code: 'queued' });
    expect(w.board.view(w.f.projectId).pipeline.busy).toBe(false);
    const outcome = await w.run('I_p2'); await w.pipeline.drain();
    expect(outcome).toMatchObject({ result: 'started', attemptId: expect.any(String) });
    expect(w.f.storage.getQueueCycle(ME, w.f.projectId, 'I_p2')).toMatchObject({ cycleNumber: 1, consumedAttemptId: outcome.attemptId });
    expect(w.mutate).not.toHaveBeenCalled();
    expect(w.card('I_p2').situation).toMatchObject({ code: 'running', attempt_id: outcome.attemptId });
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

  it('Agent Brief prevails over a valid body: the card shows the brief criteria and Executar does not find the issue changed', async () => {
    const w = await setup([{ id: 'I_test', number: 17, item: 'ITEM_test', status: STATUS.backlog, assignees: [] }]);
    const issue = w.issues.get('I_test')!;
    issue.labels = ['ready-for-agent'];
    issue.comments.push({ id: 'C_brief', url: `${issue.url}#issuecomment-1`, author: { login: 'test-user' }, updatedAt: '2026-12-08T00:01:00Z', authorAssociation: 'OWNER',
      body: '## Agent Brief\n\n**Summary:** Fazer.\n\n**Acceptance criteria:**\n- [ ] Critério do brief' });
    await w.board.sync(w.f.projectId);
    expect(w.card('I_test').situation.code).toBe('available');
    expect(w.board.issue(w.f.projectId, 'I_test').view).toMatchObject({ criteria_valid: true, criteria: [{ id: 'ac-1', text: 'Critério do brief' }] });
    expect(await w.run('I_test')).toMatchObject({ result: 'started' });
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
    expect(registry.statusTarget('PVT_test')).toEqual({ fieldId: 'FIELD_test', backlog: STATUS.backlog, ready: STATUS.ready, done: STATUS.done });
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

  it('refuses an unfixed local prerequisite of a drag to Ready before any write, without asking GitHub for the origin, but not a drag to Backlog', async () => {
    const w = await setup([
      { id: 'I_test', number: 17, item: 'ITEM_test', status: STATUS.backlog, assignees: [] },
      { id: 'I_back', number: 18, item: 'ITEM_back', status: STATUS.ready, assignees: [ME] },
    ]);
    // The origin repository is not asked of GitHub by a drag (the attempt checks it at its start); the local checks (Pasta do projeto) still refuse.
    vi.mocked(w.f.workspaces.inspectOrigin).mockResolvedValue({ ...structuredClone(w.f.observation), remote: null });
    vi.mocked(w.f.workspaces.inspectProjectFolder).mockImplementation(async location => ({ location, clone: 'not_clone', repository: null, checkout: null, diagnostic: null, observed_at_ms: 1 }));
    const operationId = randomUUID();
    await expect(w.move('I_test', 'Ready', operationId)).rejects.toMatchObject({ code: 'PROJECT_FOLDER_INVALID', statusCode: 409 });
    expect(w.f.workspaces.inspectOrigin).not.toHaveBeenCalled();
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

  it('a drag to Ready whose Status is not sent removes the own assignment it made: failed, nothing left', async () => {
    const w = await setup([{ id: 'I_test', number: 17, item: 'ITEM_test', status: STATUS.backlog, assignees: [] }]);
    w.hooks.failStatus = true;
    const outcome = await w.move('I_test', 'Ready');
    expect(outcome).toMatchObject({ result: 'failed', message: expect.stringContaining('Nada foi alterado') });
    expect(w.mutate.mock.calls.map(([request]) => request.command.kind)).toEqual(['add_assignee', 'set_status', 'remove_assignee']);
    expect(w.issues.get('I_test')!.assignees).toEqual([]);
    expect(statusOf(w, 'I_test')).toBe(STATUS.backlog);
    expect(w.f.storage.getQueueCycle(ME, w.f.projectId, 'I_test')?.ready ?? false).toBe(false);
  });

  it('a drag to Ready whose Status is not confirmed removes the own assignment it made', async () => {
    const w = await setup([{ id: 'I_test', number: 17, item: 'ITEM_test', status: STATUS.backlog, assignees: [] }]);
    const real = w.mutate.getMockImplementation()!;
    // The Status write is accepted by the writer but never lands on GitHub.
    w.mutate.mockImplementation(async request => request.command.kind === 'set_status' ? { sent: true, reason: null, retryAtMs: null } : real(request));
    const outcome = await w.move('I_test', 'Ready');
    expect(outcome).toMatchObject({ result: 'failed', code: 'STATUS_NOT_CONFIRMED', message: expect.stringContaining('Nada foi alterado') });
    expect(w.issues.get('I_test')!.assignees).toEqual([]);
    expect(statusOf(w, 'I_test')).toBe(STATUS.backlog);
  });

  it('says to remove the assignment by hand when its undo fails after the Status was not sent', async () => {
    const w = await setup([{ id: 'I_test', number: 17, item: 'ITEM_test', status: STATUS.backlog, assignees: [] }]);
    w.hooks.failStatus = true; w.hooks.failUndo = true;
    const outcome = await w.move('I_test', 'Ready');
    expect(outcome).toMatchObject({ result: 'failed', message: expect.stringContaining('Remova-a manualmente') });
    expect(outcome.message).not.toContain('Nada foi alterado');
    expect(w.issues.get('I_test')!.assignees.map(person => person.id)).toEqual([ME]);
  });

  it('a card that was already the account\'s is not unassigned when the Status is not sent', async () => {
    const w = await setup([{ id: 'I_test', number: 17, item: 'ITEM_test', status: STATUS.backlog, assignees: [ME] }]);
    w.hooks.failStatus = true;
    const outcome = await w.move('I_test', 'Ready');
    expect(outcome.result).toBe('failed');
    expect(w.writes.map(write => write.kind)).toEqual(['set_status']);
    expect(w.issues.get('I_test')!.assignees.map(person => person.id)).toEqual([ME]);
  });

  it('an exception opening the cycle after the Status moved says where the card is, never that nothing changed', async () => {
    const w = await setup([{ id: 'I_test', number: 17, item: 'ITEM_test', status: STATUS.backlog, assignees: [] }]);
    vi.spyOn(w.f.storage, 'openQueueCycle').mockImplementation(() => { throw new Error('disk'); });
    const outcome = await w.move('I_test', 'Ready');
    expect(outcome).toMatchObject({ result: 'failed', message: expect.stringContaining('Fila Ready') });
    expect(outcome.message).not.toContain('Nada foi alterado');
    expect(w.writes.map(write => write.kind)).toEqual(['add_assignee', 'set_status']);
    expect(statusOf(w, 'I_test')).toBe(STATUS.ready);
    expect(w.issues.get('I_test')!.assignees.map(person => person.id)).toEqual([ME]);
  });

  it('an exception after the assignment and before the Status moved undoes the own assignment', async () => {
    const w = await setup([{ id: 'I_test', number: 17, item: 'ITEM_test', status: STATUS.backlog, assignees: [] }]);
    const real = w.mutate.getMockImplementation()!;
    w.mutate.mockImplementation(async request => { if (request.command.kind === 'set_status') throw new Error('network'); return real(request); });
    const outcome = await w.move('I_test', 'Ready');
    expect(outcome).toMatchObject({ result: 'failed', message: expect.stringContaining('Nada foi alterado') });
    expect(w.issues.get('I_test')!.assignees).toEqual([]);
    expect(statusOf(w, 'I_test')).toBe(STATUS.backlog);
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

  it('a queued card dragged back to Backlog leaves the Fila Ready at once, without the Board being read afterwards, and returns when dragged to Ready', async () => {
    const w = await setup([
      { id: 'I_test', number: 17, item: 'ITEM_test', status: STATUS.ready, assignees: [ME] },
      { id: 'I_p2', number: 18, item: 'ITEM_p2', status: STATUS.backlog, assignees: [] },
    ], { automation: true });
    expect((await w.run('I_test')).result).toBe('started'); await w.pipeline.drain();
    expect(await w.run('I_p2')).toMatchObject({ result: 'queued' });
    expect(w.f.storage.getQueueCycle(ME, w.f.projectId, 'I_p2')).toMatchObject({ ready: true, consumedAttemptId: null });
    // No read of the Board follows a command: only the move itself takes the card out of the queue.
    w.github.listBoardItems.mockClear();
    expect((await w.move('I_p2', 'Backlog')).result).toBe('moved');
    expect(w.github.listBoardItems).not.toHaveBeenCalled();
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

describe('card bloqueado na Fila Ready', () => {
  const statusOf = (w: Awaited<ReturnType<typeof setup>>, id: string) => w.issues.get(id)!.memberships[0]!.statusValues[0]!.optionId;
  const blockedSeed = (id: string, number: number, status: string = STATUS.backlog, blockedBy = [9]): Seed => ({ id, number, item: `ITEM_${id}`, status, assignees: [], blockedBy });

  it('AC-1: a blocked card that meets the other conditions of Disponível is dragged to Ready, assigned to the account, with the cycle open', async () => {
    const w = await setup([blockedSeed('I_b', 20)]);
    expect(w.card('I_b').situation).toEqual({ code: 'blocked', blocked_by: [9], queueable: true });
    const outcome = await w.move('I_b', 'Ready');
    expect(outcome).toMatchObject({ result: 'moved' });
    expect(w.writes.map(write => write.kind)).toEqual(['add_assignee', 'set_status']);
    expect(w.issues.get('I_b')!.assignees.map(person => person.id)).toEqual([ME]);
    expect(statusOf(w, 'I_b')).toBe(STATUS.ready);
    expect(w.f.storage.getQueueCycle(ME, w.f.projectId, 'I_b')).toMatchObject({ ready: true, consumedAttemptId: null });
  });

  it('AC-2: a blocked card without valid criteria, without ready-for-agent, with sub-issues or with another assignee is refused with zero writes', async () => {
    const w = await setup([blockedSeed('I_nocrit', 21), blockedSeed('I_nolabel', 22), blockedSeed('I_spec', 23), { ...blockedSeed('I_mate', 24), assignees: ['OTHER'] }]);
    w.issues.get('I_nocrit')!.body = 'Sem critérios';
    w.issues.get('I_nolabel')!.labels = ['needs-triage'];
    Object.assign(w.issues.get('I_spec')!, { subIssues: { total: 2, completed: 0 } });
    await w.board.sync(w.f.projectId);
    for (const id of ['I_nocrit', 'I_spec', 'I_mate']) {
      expect(w.card(id).situation).not.toHaveProperty('queueable');
      await expect(w.move(id, 'Ready')).rejects.toMatchObject({ code: 'ISSUE_NOT_EXECUTABLE' });
    }
    // Out of the Board's columns (Triagem): the card of the lane does not take the drag either.
    await expect(w.move('I_nolabel', 'Ready', randomUUID(), 'a'.repeat(64))).rejects.toMatchObject({ code: 'ISSUE_NOT_EXECUTABLE' });
    expect(w.mutate).not.toHaveBeenCalled();
  });

  it('AC-3: Executar on a blocked card is refused with zero writes, queued or not', async () => {
    const w = await setup([blockedSeed('I_b', 20)]);
    await expect(w.run('I_b')).rejects.toMatchObject({ code: 'ISSUE_NOT_EXECUTABLE' });
    expect((await w.move('I_b', 'Ready')).result).toBe('moved');
    w.mutate.mockClear();
    await expect(w.run('I_b')).rejects.toMatchObject({ code: 'ISSUE_NOT_EXECUTABLE' });
    expect(w.mutate).not.toHaveBeenCalled();
    expect(attemptsOf(w.f)).toHaveLength(0);
  });

  it('AC-4: in Ready with the cycle open the seal says it is in the queue and awaits the blockers; out of the queue it stays blocked', async () => {
    const w = await setup([blockedSeed('I_b', 20, STATUS.backlog, [9, 8, 7])]);
    expect(w.card('I_b').situation).toEqual({ code: 'blocked', blocked_by: [9, 8, 7], queueable: true });
    await w.move('I_b', 'Ready');
    expect(w.card('I_b')).toMatchObject({ column: 'ready', situation: { code: 'blocked', blocked_by: [9, 8, 7], queueable: true, in_queue: true } });
  });

  it('AC-5: while blocked the card has no queue position and is not among the next candidates, whose count ignores it', async () => {
    const w = await setup([blockedSeed('I_b', 20), { id: 'I_free', number: 30, item: 'ITEM_free', status: STATUS.backlog, assignees: [] }], { automation: true });
    await w.move('I_b', 'Ready'); await w.move('I_free', 'Ready');
    expect(w.card('I_b').situation).not.toHaveProperty('queue_position');
    expect(w.card('I_free').situation).toEqual({ code: 'queued', queue_position: 1 });
    const summary = w.board.candidateSummary();
    expect(summary.nextCandidates.map(candidate => candidate.issueId)).toEqual(['I_free']);
    expect(w.board.nextCandidate()?.issueId).toBe('I_free');
    expect(w.board.view(w.f.projectId).pipeline.queue_size).toBe(1);
  });

  it('AC-6: when the delivery closes the blocker the card takes its place in the Board order with no read of the Board, and the next automatic tick starts it', async () => {
    const w = await setup([
      { id: 'I_test', number: 9, item: 'ITEM_test', status: STATUS.ready, assignees: [ME] },
      blockedSeed('I_b', 20, STATUS.backlog, [9]),
    ], { automation: true });
    w.issues.get('I_b')!.blockers = [{ id: 'I_test', number: 9, url: 'https://github.com/o/r/issues/9', title: 'Issue 9', state: 'OPEN' }];
    await w.board.sync(w.f.projectId);
    await w.move('I_b', 'Ready');
    const first = await w.run('I_test'); await w.pipeline.drain();
    expect(w.card('I_b').situation).toMatchObject({ code: 'blocked', in_queue: true });
    w.finish(first.attemptId!);
    w.github.listBoardItems.mockClear();
    // What the delivery did on GitHub (the issue closed) and what the publication reports to the Quadro.
    w.issues.get('I_b')!.blockers[0]!.state = 'CLOSED';
    w.board.statusProjected(w.f.projectId, 'I_test', 'DELIVERED');
    expect(w.card('I_b').situation).toEqual({ code: 'queued', queue_position: 1 });
    expect(w.github.listBoardItems).not.toHaveBeenCalled();
    expect(w.board.nextCandidate()?.issueId).toBe('I_b');
    await w.pipeline.tick(); await w.pipeline.drain();
    expect(attemptsOf(w.f)).toHaveLength(2);
    expect(w.f.storage.getQueueCycle(ME, w.f.projectId, 'I_b')?.consumedAttemptId).toBe(attemptsOf(w.f)[0]!.id);
  });

  it('AC-7: the blocked card in the Fila Ready goes back to Backlog: the cycle closes and only the account assignment goes', async () => {
    const w = await setup([blockedSeed('I_c', 21)]);
    expect((await w.move('I_c', 'Ready')).result).toBe('moved');
    w.mutate.mockClear(); w.writes.length = 0;
    expect((await w.move('I_c', 'Backlog')).result).toBe('moved');
    expect(w.writes.map(write => write.kind)).toEqual(['set_status', 'remove_assignee']);
    expect(w.f.storage.getQueueCycle(ME, w.f.projectId, 'I_c')).toMatchObject({ ready: false });
    expect(w.issues.get('I_c')!.assignees).toEqual([]);
    expect(w.card('I_c')).toMatchObject({ column: 'backlog', situation: { code: 'blocked', blocked_by: [9], queueable: true } });
    expect(w.card('I_c').situation).not.toHaveProperty('in_queue');
  });

  it('AC-8: the Ajustes da issue of a blocked card that meets the other conditions are editable, those of one that does not are not', async () => {
    const w = await setup([blockedSeed('I_b', 20), blockedSeed('I_nocrit', 21)]);
    w.issues.get('I_nocrit')!.body = 'Sem critérios';
    await w.board.sync(w.f.projectId);
    expect(w.board.issue(w.f.projectId, 'I_b').view.settings).toMatchObject({ editable: true, locked_reason: null });
    expect(w.board.issue(w.f.projectId, 'I_nocrit').view.settings).toMatchObject({ editable: false, locked_reason: 'not_executable' });
    const saved = w.board.changeIssueSettings(w.f.projectId, 'I_b', { delivery_mode: null, implementer_profile_id: w.f.profile.id, reviewer_profile_id: null, delivery_branch: null, guidance: 'Quando liberar' },
      randomUUID(), w.f.storage.getIssueSettings(w.f.projectId, 'I_b').etag);
    expect(saved.settings.saved).toMatchObject({ guidance: 'Quando liberar' });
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
      return { sent: true, reason: null, retryAtMs: null, state: null, order: ['ITEM_test'] };
    });
    const reader = boardGitHub(base.github);
    const github = layered(createGitHub(), { listBoardItems: reader.listBoardItems, getBoardIssue: reader.getBoardIssue, getIssueAgentBrief: reader.getIssueAgentBrief, invalidateProject: vi.fn(), isQuotaLow: () => false, mutateOperatorCommand: mutate },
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

  it('POST …/reorder answers 202 with the result, validates the body and registers an issue.reorder operation', async () => {
    const w = await http();
    const url = `/api/v1/projects/${w.f.projectId}/issues/${w.f.issue.id}/reorder`;
    const send = (payload: Record<string, unknown>, key: string | null = randomUUID()) => w.app.inject({ method: 'POST', url, payload, headers: { ...w.headers, ...(key ? { 'idempotency-key': key } : {}) } });
    expect((await send({ column: 'Done', position: 1, issue_version: w.version })).statusCode).toBe(400);
    expect((await send({ column: 'Backlog', position: 0, issue_version: w.version })).statusCode).toBe(400);
    expect((await send({ column: 'Backlog', position: 1, issue_version: w.version }, null)).statusCode).toBe(400);
    expect(w.mutate).not.toHaveBeenCalled();
    const key = randomUUID();
    const response = await send({ column: 'Backlog', position: 1, issue_version: w.version }, key);
    expect(response.statusCode, response.body).toBe(202);
    const body = response.json<IssueReorderAccepted>();
    expect(Value.Check(IssueReorderAccepted, body)).toBe(true);
    expect(body).toMatchObject({ operation_id: key, resource: { type: 'project', id: w.f.projectId }, result: 'moved' });
    expect(w.mutate.mock.calls.map(([request]) => request.command.kind)).toEqual(['set_position']);
    const operation = await w.app.inject({ url: String(response.headers.location), headers: w.headers });
    expect(operation.json()).toMatchObject({ kind: 'issue.reorder', state: 'succeeded' });
  });

  it('POST …/status answers 202 with the move, validates the body and registers an issue.status operation', async () => {
    const w = await http();
    const url = `/api/v1/projects/${w.f.projectId}/issues/${w.f.issue.id}/status`;
    const send = (payload: Record<string, unknown>, key: string | null = randomUUID()) => w.app.inject({ method: 'POST', url, payload, headers: { ...w.headers, ...(key ? { 'idempotency-key': key } : {}) } });
    expect((await send({ to: 'In Progress', issue_version: w.version })).statusCode).toBe(400);
    // Done is a valid destination for a closed issue only: the open card of this Quadro is refused before anything is written.
    expect(await send({ to: 'Done', issue_version: w.version }).then(response => [response.statusCode, response.json<{ code: string }>().code])).toEqual([409, 'ISSUE_NOT_CLOSED']);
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

describe('Reordenar cards', () => {
  const seeds: Seed[] = [
    { id: 'I_a', number: 21, item: 'ITEM_a', status: STATUS.ready, assignees: [ME] },
    { id: 'I_b', number: 22, item: 'ITEM_b', status: STATUS.ready, assignees: [ME] },
    { id: 'I_c', number: 23, item: 'ITEM_c', status: STATUS.backlog, assignees: ['ACCOUNT_other'] },
    { id: 'I_d', number: 24, item: 'ITEM_d', status: STATUS.backlog, assignees: [] },
  ];
  const numbers = (w: Awaited<ReturnType<typeof setup>>, column: 'backlog' | 'ready') => w.board.view(w.f.projectId).columns[column].map(entry => entry.number);

  it('AC-1/2: one write moves a card of Ready, and the Fila Ready numbers and the next automatic start follow it without reading the Board', async () => {
    const w = await setup(seeds, { automation: true });
    const reads = vi.mocked(w.f.github.listProjectItems).mock.calls.length;
    expect(numbers(w, 'ready')).toEqual([21, 22]);
    expect(w.card('I_b')).toMatchObject({ situation: { code: 'queued', queue_position: 2 } });
    const operationId = randomUUID();
    expect(await w.reorder('I_b', 'Ready', 1, operationId)).toEqual({ result: 'moved', operationId });
    expect(w.mutate.mock.calls.map(([request]) => request.command)).toEqual([{ kind: 'set_position', projectId: 'PVT_test', itemId: 'ITEM_b', afterId: null }]);
    expect(numbers(w, 'ready')).toEqual([22, 21]);
    expect(w.card('I_b')).toMatchObject({ situation: { code: 'queued', queue_position: 1 } });
    expect(w.card('I_a')).toMatchObject({ situation: { code: 'queued', queue_position: 2 } });
    expect(w.board.nextCandidate()?.issueId).toBe('I_b');
    expect(vi.mocked(w.f.github.listProjectItems).mock.calls.length).toBe(reads);
  });

  it('AC-5: a project stored with the retired "use board position: false" still orders the Fila Ready by the Board position, not by issue number', async () => {
    const w = await setup([
      { id: 'I_hi', number: 90, item: 'ITEM_hi', status: STATUS.ready, assignees: [ME], position: 1 },
      { id: 'I_lo', number: 12, item: 'ITEM_lo', status: STATUS.ready, assignees: [ME], position: 2 },
    ], { automation: true });
    // A revision saved before the option was retired: revisions are immutable, so the guard is lifted only to write the old shape the way it was stored.
    w.f.db.exec('DROP TRIGGER project_revision_update_immutable');
    expect(w.f.db.prepare('UPDATE project_revisions SET queue_order_json=? WHERE project_id=?').run(JSON.stringify({ useBoardPosition: false }), w.f.projectId).changes).toBeGreaterThan(0);
    await w.board.sync(w.f.projectId);
    expect(numbers(w, 'ready')).toEqual([90, 12]);
    expect(w.card('I_hi')).toMatchObject({ situation: { code: 'queued', queue_position: 1 } });
    expect(w.card('I_lo')).toMatchObject({ situation: { code: 'queued', queue_position: 2 } });
    expect(w.board.nextCandidate()?.issueId).toBe('I_hi');
  });

  it('AC-3: a colleague\'s card and a blocked one are reordered without touching the assignment', async () => {
    const w = await setup(seeds);
    expect((await w.reorder('I_c', 'Backlog', 2)).result).toBe('moved');
    expect(numbers(w, 'backlog')).toEqual([24, 23]);
    expect(w.issues.get('I_c')!.assignees.map(person => person.id)).toEqual(['ACCOUNT_other']);
    expect(w.writes).toEqual([{ kind: 'set_position', registered: true }]);
  });

  it('AC-5: a drag from Backlog to Ready at a position writes the Status and then the position', async () => {
    const w = await setup(seeds);
    const outcome = await w.board.move({ projectId: w.f.projectId, issueId: 'I_d', issueVersion: w.card('I_d').issue_version!, operationId: randomUUID() }, 'Ready', 2);
    expect(outcome.result).toBe('moved');
    expect(w.writes.map(write => write.kind)).toEqual(['add_assignee', 'set_status', 'set_position']);
    expect(w.mutate.mock.calls.at(-1)![0].command).toEqual({ kind: 'set_position', projectId: 'PVT_test', itemId: 'ITEM_d', afterId: 'ITEM_a' });
    expect(numbers(w, 'ready')).toEqual([21, 24, 22]);
  });

  it('AC-7: the Histórico records the issue and the column of the reorder, and a replay of the key writes nothing', async () => {
    const w = await setup(seeds);
    const operationId = randomUUID();
    await w.reorder('I_b', 'Ready', 1, operationId);
    const events = w.f.storage.getEvents({ operationId, limit: '10' }).items.map(({ eventType, context }) => ({ eventType, context }));
    expect(events).toEqual([{ eventType: 'issue.reorder.moved', context: expect.objectContaining({ issueNumber: 22, destination: 'Ready', position: 1 }) }]);
    expect(w.f.storage.getOperation(operationId)).toMatchObject({ kind: 'issue.reorder', state: 'succeeded' });
    expect((await w.reorder('I_b', 'Ready', 1, operationId, w.card('I_b').issue_version!)).result).toBe('moved');
    expect(w.mutate).toHaveBeenCalledOnce();
  });

  it('AC-4: a card in a column that does not reorder is refused with no operation and no write', async () => {
    const w = await setup([...seeds, { id: 'I_e', number: 25, item: 'ITEM_e', status: 'PROGRESS', assignees: [ME] }]);
    const operationId = randomUUID();
    await expect(w.board.reorder({ projectId: w.f.projectId, issueId: 'I_e', issueVersion: w.card('I_e').issue_version!, operationId }, 'Ready', 1)).rejects.toMatchObject({ code: 'ISSUE_NOT_REORDERABLE' });
    expect(w.f.storage.getOperation(operationId)).toBeNull();
    expect(w.mutate).not.toHaveBeenCalled();
  });
});

describe('o Quadro acompanha a tentativa em andamento', () => {
  const columnOf = (w: Awaited<ReturnType<typeof setup>>, id: string) => (['backlog', 'ready', 'in_progress', 'in_review'] as const).find(key => w.board.view(w.f.projectId).columns[key].some(entry => entry.issue_id === id));

  it('Executar from Backlog with the esteira free: the card says Em execução at once and moves with the publication write, without reading the Board', async () => {
    const w = await setup([{ id: 'I_test', number: 7, item: 'ITEM_test', status: STATUS.backlog, assignees: [] }], { publication: true });
    const updates = vi.spyOn(w.f.storage, 'recordBoardUpdate');
    w.github.listBoardItems.mockClear();
    const outcome = await w.run('I_test');
    expect(outcome.result).toBe('started');
    // The snapshot is old (Backlog, no assignee), yet the card says what the Fábrica knows: an attempt runs, assigned to the account.
    expect(w.card('I_test')).toMatchObject({ column: 'backlog', situation: { code: 'running', attempt_id: outcome.attemptId }, assignees: [{ id: ME }] });
    expect(w.board.view(w.f.projectId).pipeline.busy).toBe(true);
    expect(updates).toHaveBeenCalled();
    const announced = updates.mock.calls.length;
    await w.pipeline.drain();
    // Publication moved the Status on GitHub and the Quadro followed: out of Backlog, still running.
    expect(w.issues.get('I_test')!.memberships[0]!.statusValues[0]!.optionId).toBe('PROGRESS');
    expect(columnOf(w, 'I_test')).toBe('in_progress');
    expect(w.card('I_test').situation.code).toBe('running');
    expect(updates.mock.calls.length).toBeGreaterThan(announced);
    expect(w.github.listBoardItems).not.toHaveBeenCalled();
  });

  it('the delivery of an issue releases the cards it blocked at once, from the snapshot, without reading the Board', async () => {
    const w = await setup([
      { id: 'I_test', number: 9, item: 'ITEM_test', status: STATUS.ready, assignees: [ME] },
      { id: 'I_p2', number: 10, item: 'ITEM_p2', status: STATUS.backlog, assignees: [] },
    ]);
    w.issues.get('I_p2')!.blockers = [{ id: 'I_test', number: 9, url: 'https://github.com/o/r/issues/9', title: 'Issue 9', state: 'OPEN' }];
    await w.board.sync(w.f.projectId);
    expect(w.card('I_p2').situation).toEqual({ code: 'blocked', blocked_by: [9], queueable: true });
    const updates = vi.spyOn(w.f.storage, 'recordBoardUpdate');
    w.github.listBoardItems.mockClear();
    // What the attempt's publication reports when it moves the issue to Done.
    w.board.statusProjected(w.f.projectId, 'I_test', 'DELIVERED');
    expect(w.card('I_p2').situation.code).toBe('available');
    expect(w.board.issue(w.f.projectId, 'I_p2').view.open_blockers).toEqual([]);
    expect(updates).toHaveBeenCalled();
    expect(w.github.listBoardItems).not.toHaveBeenCalled();
  });

  it('the automatic dispatch of a Ready card is followed the same way', async () => {
    const w = await setup([{ id: 'I_test', number: 7, item: 'ITEM_test', status: STATUS.ready, assignees: [ME] }], { publication: true, automation: true });
    w.github.listBoardItems.mockClear();
    await w.board.tick(); await w.pipeline.tick(); await w.pipeline.drain();
    const attempt = attemptsOf(w.f)[0]!;
    expect(w.card('I_test').situation).toMatchObject({ code: 'running', attempt_id: attempt.id });
    expect(columnOf(w, 'I_test')).toBe('in_progress');
  });

  it('the card never offers Executar while the attempt runs, whatever the old snapshot says', async () => {
    const w = await setup([{ id: 'I_test', number: 7, item: 'ITEM_test', status: STATUS.ready, assignees: [ME] }]);
    const outcome = await w.run('I_test');
    expect(w.card('I_test').situation).toMatchObject({ code: 'running', attempt_id: outcome.attemptId });
    // Neither the Ajustes nor another Executar are open to a card whose attempt runs.
    await expect(w.run('I_test', randomUUID(), w.card('I_test').issue_version!)).rejects.toMatchObject({ code: 'ATTEMPT_ACTIVE' });
    w.finish(outcome.attemptId!);
    expect(w.card('I_test').situation.code).toBe('last_outcome');
  });

  it("the watch of the attempt reports what it reads of the issue to the Quadro: the card follows the Status and the assignees, with no read of the Board", async () => {
    const w = await setup([{ id: 'I_test', number: 7, item: 'ITEM_test', status: STATUS.backlog, assignees: [] }], { publication: true });
    const observed = vi.spyOn(w.board, 'issueObserved');
    await w.run('I_test'); await w.pipeline.drain();
    observed.mockClear(); w.github.listBoardItems.mockClear();
    w.clock.t += 16_000;
    await w.pipeline.tick(); await w.pipeline.drain();
    expect(observed).toHaveBeenCalledWith(w.f.projectId, expect.objectContaining({ issue: expect.objectContaining({ id: 'I_test' }) }));
    expect(w.github.listBoardItems).not.toHaveBeenCalled();
  });

  it('what the observation says moves the card and corrects its assignees, and an observation that changes nothing announces nothing', async () => {
    const w = await setup([{ id: 'I_test', number: 7, item: 'ITEM_test', status: STATUS.backlog, assignees: [] }]);
    await w.run('I_test'); await w.pipeline.drain();
    w.github.listBoardItems.mockClear();
    w.issues.get('I_test')!.memberships[0]!.statusValues[0]!.optionId = 'REVIEW';
    const observation = (await w.github.getIssueObservation('I_test', 'PVT_test')).data!;
    const revision = w.board.view(w.f.projectId).revision;
    w.board.issueObserved(w.f.projectId, observation);
    expect(columnOf(w, 'I_test')).toBe('in_review');
    expect(w.board.view(w.f.projectId).revision).toBe(revision + 1);
    w.board.issueObserved(w.f.projectId, observation);
    expect(w.board.view(w.f.projectId).revision).toBe(revision + 1);
    expect(w.github.listBoardItems).not.toHaveBeenCalled();
  });

  it('Sincronizar during the attempt still reads the project: it is the operator asking', async () => {
    const w = await setup([{ id: 'I_test', number: 7, item: 'ITEM_test', status: STATUS.backlog, assignees: [] }]);
    const outcome = await w.run('I_test'); await w.pipeline.drain();
    w.github.listBoardItems.mockClear();
    // The automatic policy does not scan while the attempt runs…
    await w.board.tick();
    expect(w.github.listBoardItems).not.toHaveBeenCalled();
    // …but the explicit request does, and the card shows the new Status with the attempt still running.
    w.issues.get('I_test')!.memberships[0]!.statusValues[0]!.optionId = 'PROGRESS';
    const view = await w.board.sync(w.f.projectId);
    expect(w.github.listBoardItems).toHaveBeenCalled();
    expect(view.columns.in_progress.map(entry => entry.issue_id)).toEqual(['I_test']);
    expect(view.columns.in_progress[0]!.situation).toMatchObject({ code: 'running', attempt_id: outcome.attemptId });
  });
});

describe('Histórico dos comandos', () => {
  const eventOf = (w: Awaited<ReturnType<typeof setup>>, operationId: string) => w.f.storage.getEvents({ operationId, limit: '10' }).items.map(({ eventType, context }) => ({ eventType, context }));

  it('AC-3: an old command event with no recorded target shows no issue number, even though the attempt it started captured one', async () => {
    const w = await setup([{ id: 'I_test', number: 17, item: 'ITEM_test', status: STATUS.ready, assignees: [ME] }]);
    const started = randomUUID();
    expect((await w.run('I_test', started)).result).toBe('started');
    await w.pipeline.drain();
    expect(eventOf(w, started)[0]!.context).toMatchObject({ issueNumber: 17 });
    w.f.db.prepare('UPDATE operation_requests SET command_target_json=NULL WHERE operation_id=?').run(started);
    const [event] = eventOf(w, started);
    expect(event).toMatchObject({ eventType: 'issue.execute.started' });
    expect(event!.context).not.toHaveProperty('issueNumber');
    // An event of the attempt itself keeps the number it captured.
    const attemptEvents = w.f.storage.getEvents({ limit: '50' }).items.filter(item => item.eventType.startsWith('attempt.') && item.context?.issueNumber === 17);
    expect(attemptEvents.length).toBeGreaterThan(0);
  });

  it('AC-3: Executar and moving record the issue and the destination, and the events expose them', async () => {
    const w = await setup([
      { id: 'I_test', number: 17, item: 'ITEM_test', status: STATUS.ready, assignees: [ME] },
      { id: 'I_p2', number: 18, item: 'ITEM_p2', status: STATUS.backlog, assignees: [] },
    ]);
    const started = randomUUID(); const toReady = randomUUID(); const toBacklog = randomUUID();
    expect((await w.run('I_test', started)).result).toBe('started');
    await w.pipeline.drain();
    expect((await w.move('I_p2', 'Ready', toReady)).result).toBe('moved');
    expect((await w.move('I_p2', 'Backlog', toBacklog)).result).toBe('moved');
    expect(eventOf(w, started)).toEqual([{ eventType: 'issue.execute.started', context: expect.objectContaining({ issueNumber: 17 }) }]);
    expect(eventOf(w, started)[0]!.context).not.toHaveProperty('destination');
    expect(eventOf(w, toReady)).toEqual([{ eventType: 'issue.status.moved', context: expect.objectContaining({ issueNumber: 18, destination: 'Ready' }) }]);
    expect(eventOf(w, toBacklog)).toEqual([{ eventType: 'issue.status.moved', context: expect.objectContaining({ issueNumber: 18, destination: 'Backlog' }) }]);
    // The target belongs to the operation of the command, recorded once and read back by a replay of the same key.
    expect(w.f.db.prepare('SELECT command_target_json FROM operation_requests WHERE operation_id=?').get(toReady)).toEqual({ command_target_json: JSON.stringify({ issue_id: 'I_p2', issue_number: 18, destination: 'Ready' }) });
    expect((await w.move('I_p2', 'Ready', toReady, w.card('I_p2').issue_version!)).result).toBe('moved');
    expect(eventOf(w, toReady)).toHaveLength(1);
  });

  it('AC-3: a command refused before it was registered leaves no target and no event', async () => {
    const w = await setup([{ id: 'I_test', number: 17, item: 'ITEM_test', status: STATUS.ready, assignees: ['ACCOUNT_other'] }]);
    const operationId = randomUUID();
    await expect(w.move('I_test', 'Backlog', operationId)).rejects.toMatchObject({ code: 'ISSUE_NOT_EXECUTABLE' });
    expect(eventOf(w, operationId)).toEqual([]);
    expect(w.f.storage.getOperation(operationId)).toBeNull();
  });

  it('AC-1: board.updated is a technical event: the Histórico leaves it out unless the technical ones are asked for', async () => {
    const w = await setup([{ id: 'I_test', number: 17, item: 'ITEM_test', status: STATUS.backlog, assignees: [] }]);
    await w.move('I_test', 'Ready');
    const types = (includeTechnical: boolean) => w.f.storage.getEvents({ limit: '100' }, undefined, 'asc', includeTechnical).items.map(event => event.eventType);
    expect(types(true)).toContain('board.updated');
    expect(types(false)).not.toContain('board.updated');
    expect(types(false)).toContain('issue.status.moved');
  });
});

describe('leitura do Quadro em andamento durante um comando', () => {
  /** A read of the Board whose answer is what GitHub showed when it was asked, delivered only once `release` is called. */
  function heldRead(w: Awaited<ReturnType<typeof setup>>) {
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    const listing = vi.mocked(w.github.listBoardItems);
    const answer = listing.getMockImplementation() as BoardGitHub['listBoardItems'];
    listing.mockImplementationOnce(async (...args: Parameters<BoardGitHub['listBoardItems']>) => { const asked = await answer(...args); await gate; return asked; });
    return { reading: w.board.sync(w.f.projectId), release };
  }
  const tick = () => new Promise(resolve => setTimeout(resolve, 20));

  it('AC-6: a read that started before the move and answers after it keeps the card in Ready and its Fila Ready cycle open', async () => {
    const w = await setup([{ id: 'I_r', number: 19, item: 'ITEM_r', status: STATUS.backlog, assignees: [] }, { id: 'I_o', number: 20, item: 'ITEM_o', status: STATUS.backlog, assignees: [] }]);
    const held = heldRead(w); await tick();
    expect(await w.move('I_r', 'Ready')).toMatchObject({ result: 'moved' });
    held.release(); await held.reading;
    expect(w.card('I_r')).toMatchObject({ column: 'ready', situation: { code: 'queued', queue_position: 1 } });
    expect(w.card('I_r').assignees.map(person => person.id)).toEqual([ME]);
    expect(w.f.storage.getQueueCycle(ME, w.f.projectId, 'I_r')).toMatchObject({ ready: true, cycleNumber: 1 });
    // The cards the command did not touch come from the read, and the next read shows GitHub as it is.
    expect(w.card('I_o').column).toBe('backlog');
    await w.board.sync(w.f.projectId);
    expect(w.card('I_r').column).toBe('ready');
  });

  it('AC-6: a read that started before a reorder and answers after it keeps the new order', async () => {
    const w = await setup([{ id: 'I_a', number: 1, item: 'ITEM_a', status: STATUS.ready, assignees: [ME], position: 1 }, { id: 'I_b', number: 2, item: 'ITEM_b', status: STATUS.ready, assignees: [ME], position: 2 }]);
    const held = heldRead(w); await tick();
    expect(await w.reorder('I_b', 'Ready', 1)).toMatchObject({ result: 'moved' });
    held.release(); await held.reading;
    expect(w.board.view(w.f.projectId).columns.ready.map(card => card.issue_id)).toEqual(['I_b', 'I_a']);
    expect(w.card('I_b').situation).toMatchObject({ code: 'queued', queue_position: 1 });
  });
});
