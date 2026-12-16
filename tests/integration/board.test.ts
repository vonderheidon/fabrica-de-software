import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BoardView, GitHubQueryResult, IssueContext, IssueSettingsInput, IssueSettingsSaved, IssueView, MapChild, ProfileChanges, ProjectItem } from '#contracts';
import { createBoard } from '../../apps/controller/src/modules/board/index.js';
import { createGitHub } from '../../apps/controller/src/modules/github/index.js';
import { createPipeline } from '../../apps/controller/src/modules/pipeline/index.js';
import { PRESENCE_GRACE_MS } from '../../apps/controller/src/modules/board/index.js';
import { createApp } from '../../apps/controller/src/http/app.js';
import { loadConfiguration } from '../../apps/controller/src/config.js';
import { installEventRoutes } from '../../apps/controller/src/http/routes/events.js';
import { httpLimits, installSecurity } from '../../apps/controller/src/http/security/index.js';
import { attemptFixture, complete, confirmTerminalStops, type AttemptFixture } from '../fixtures/attempt.js';
import { boardGitHub, dispatchBoard, type IssueRelations } from '../fixtures/board.js';
import { openStorage } from '../../apps/controller/src/modules/storage/index.js';

const fixtures: AttemptFixture[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const f of fixtures.splice(0)) { await f.pipeline.close(); await f.close(); } });

const STATUS = { fieldId: 'FIELD_test', ready: 'READY', backlog: 'BACKLOG', done: 'DELIVERED' };
interface Seed extends IssueRelations { id: string; number: number; item: string; project: string; status?: string; assignees?: string[]; blockers?: IssueContext['blockers']; body?: string; title?: string; labels?: string[]; comments?: IssueContext['comments'] }

/** Two projects with automation on — "Project" (the fixture's) and "Alpha", registered later but first in the rotation — and the issues each Board shows. */
async function world(options: { automation?: boolean; seeds?: Seed[]; alphaName?: string } = {}) {
  const f = await attemptFixture(); fixtures.push(f); await f.pipeline.close();
  const automation = options.automation ?? true;
  if (automation) f.storage.saveSettings({ operationId: randomUUID(), expectedRevision: f.storage.getGlobalConfiguration().etag, body: { changes: { automation_enabled: true } }, changes: { automation_enabled: true } });
  const mapping = (id: string) => ({ id, owner_id: 'OWNER_test', status_field_id: STATUS.fieldId, status_option_ids: { backlog: 'BACKLOG', ready: 'READY', in_progress: 'PROGRESS', in_review: 'REVIEW', delivered: 'DELIVERED' } });
  const source = { kind: 'local' as const, location: `${f.directory}-origin-alpha` };
  const alphaId = f.storage.registerProject({ operationId: randomUUID(), expectedRevision: undefined, body: { name: options.alphaName ?? 'Alpha', source, base_branch: 'main' },
    source: { ...source, repository_id: f.issue.repository.id, repository_url: f.issue.repository.url }, originNotes: [] }).resource.id;
  const previous = f.storage.getConfiguration(alphaId);
  const { id: _i, project_id: _p, revision: _r, created_at_ms: _c, ...configuration } = previous.view.configuration;
  const changes = { github_project: mapping('PVT_alpha'), implementer_profile_id: f.profile.id, reviewer_profile_id: f.reviewerProfile.id, automation_enabled: true };
  f.storage.saveConfiguration({ operationId: randomUUID(), expectedRevision: previous.etag, projectId: alphaId, body: { project_changes: changes }, configuration: { ...configuration, ...changes }, globalChanges: {} });
  const own = f.storage.getConfiguration(f.projectId);
  if (!own.view.configuration.automation_enabled) {
    const { id: _a, project_id: _b, revision: _d, created_at_ms: _e, ...rest } = own.view.configuration;
    f.storage.saveConfiguration({ operationId: randomUUID(), expectedRevision: own.etag, projectId: f.projectId, body: { project_changes: { automation_enabled: true } }, configuration: { ...rest, automation_enabled: true }, globalChanges: {} });
  }
  const seeds: Seed[] = options.seeds ?? [
    { id: 'I_test', number: 17, item: 'ITEM_test', project: 'PVT_test' }, { id: 'I_p2', number: 18, item: 'ITEM_p2', project: 'PVT_test' },
    { id: 'I_a1', number: 31, item: 'ITEM_a1', project: 'PVT_alpha' }, { id: 'I_a2', number: 32, item: 'ITEM_a2', project: 'PVT_alpha' },
  ];
  const issues = new Map<string, IssueContext>();
  const items = new Map<string, ProjectItem[]>();
  function seed(entry: Seed): void {
    issues.set(entry.id, { ...structuredClone(f.issue), id: entry.id, number: entry.number, url: `${f.issue.repository.url}/issues/${entry.number}`, title: entry.title ?? `Issue ${entry.number}`,
      ...(entry.body ? { body: entry.body } : {}), ...(entry.labels ? { labels: entry.labels } : {}), ...(entry.comments ? { comments: entry.comments } : {}),
      ...(entry.subIssues ? { subIssues: entry.subIssues } : {}), ...(entry.parentNumber ? { parentNumber: entry.parentNumber } : {}), ...(entry.parentTitle ? { parentTitle: entry.parentTitle } : {}), ...(entry.updatedAt ? { updatedAt: entry.updatedAt } : {}),
      assignees: (entry.assignees ?? ['ACCOUNT_test']).map(id => ({ id, login: id === 'ACCOUNT_test' ? 'test-user' : id.toLowerCase() })), blockers: entry.blockers ?? [],
      memberships: [{ itemId: entry.item, projectId: entry.project, archived: false, statusValues: [{ fieldId: STATUS.fieldId, optionId: entry.status ?? STATUS.ready, name: 'x' }] }] });
    const list = items.get(entry.project) ?? [];
    list.push({ id: entry.item, archived: false, kind: 'issue', contentId: entry.id, title: entry.title ?? `Issue ${entry.number}`, url: `${f.issue.repository.url}/issues/${entry.number}`, executable: true });
    items.set(entry.project, list);
  }
  seeds.forEach(seed);
  vi.mocked(f.github.getIssueContextById).mockImplementation((async (id: string) => complete(structuredClone(issues.get(id)!))) as never);
  vi.mocked(f.github.getProject).mockImplementation(async (id: string) => complete({ ...structuredClone(f.project), project: { ...f.project.project, id } }));
  vi.mocked(f.github.listProjectItems).mockImplementation(async (id: string) => complete(structuredClone(items.get(id) ?? [])));
  return { f, alphaId, issues, items, seed };
}

const clock = { t: 10_000_000 };
const now = () => clock.t;
const step = async (board: { tick(): Promise<void> }, ms: number) => { clock.t += ms; await board.tick(); };
const reads = (board: { github: { listBoardItems: ReturnType<typeof vi.fn> } }, done?: boolean) =>
  board.github.listBoardItems.mock.calls.filter(call => Boolean((call[1] as { done?: boolean } | undefined)?.done) === Boolean(done)).length;

describe('sync policy', () => {
  it('makes no GitHub call in 5 simulated minutes while the esteira is paused and no stream is visible', async () => {
    const { f } = await world({ automation: false });
    const board = dispatchBoard(f, { now });
    const getProject = vi.mocked(f.github.getProject);
    for (let second = 0; second < 300; second++) await step(board, 1000);
    expect(board.github.listBoardItems).not.toHaveBeenCalled();
    expect(getProject).not.toHaveBeenCalled();
    expect(f.github.getIdentity).not.toHaveBeenCalled();
  });

  it('reads on open and then every 2x the interval (minimum 60 s) while paused with a visible screen; two tabs do not double the reads', async () => {
    const { f } = await world({ automation: false });
    const board = dispatchBoard(f, { now });
    const first = board.presence.open({ view: 'board', projectId: f.projectId, visible: true });
    await board.tick();
    expect(reads(board)).toBe(1);
    const second = board.presence.open({ view: 'board', projectId: f.projectId, visible: true });
    await board.tick();
    expect(board.presence.visibleCount()).toBe(2);
    await step(board, 30_000); expect(reads(board)).toBe(1);
    await step(board, 31_000); expect(reads(board)).toBe(2);
    first.close(); second.close();
  });

  it('does not count hidden streams or screens other than the Quadro and the Principal, and keeps a closed stream for the renewal grace', async () => {
    const { f } = await world({ automation: false });
    const board = dispatchBoard(f, { now });
    board.presence.open({ view: 'board', projectId: f.projectId, visible: false });
    board.presence.open({ view: 'other', projectId: null, visible: true });
    await board.tick(); await step(board, 120_000);
    expect(board.github.listBoardItems).not.toHaveBeenCalled();
    expect(board.presence.visibleCount()).toBe(1);
    const stream = board.presence.open({ view: 'main', projectId: null, visible: true });
    expect(board.presence.visibleCount()).toBe(2);
    stream.close();
    clock.t += PRESENCE_GRACE_MS - 1; expect(board.presence.visibleCount()).toBe(2);
    clock.t += 2; expect(board.presence.visibleCount()).toBe(1);
  });

  it('rotates by name as the operator reads it: ignoring case and accents, with the project id breaking ties', async () => {
    const { f, alphaId } = await world({ alphaName: 'água' });
    const board = dispatchBoard(f, { now });
    await board.tick();
    const order = board.candidateSummary().nextCandidates.map(entry => entry.projectId === alphaId ? 'água' : 'Project');
    // "água" sorts before "Project" by the alphabet; by code point it would come last.
    expect(order).toEqual(['água', 'Project', 'água', 'Project']);
    board.close();
  });

  it('slows down to a quarter of the rate while the GitHub quota is low', async () => {
    const { f } = await world();
    const board = dispatchBoard(f, { now });
    board.github.isQuotaLow = () => true;
    await board.tick(); expect(reads(board)).toBe(2);
    await step(board, 16_000); expect(reads(board)).toBe(2);
    await step(board, 40_000); expect(reads(board)).toBe(2);
    await step(board, 5_000); expect(reads(board)).toBe(4);
  });

  it.each([{ low: false }, { low: true }])('watches the running attempt at the polling interval, a quarter as often while the quota is low (low: $low)', async ({ low }) => {
    const { f } = await world();
    const times = { ...f.storage.getSettings().time_defaults, polling_interval_ms: 40 };
    f.storage.saveSettings({ operationId: randomUUID(), expectedRevision: f.storage.getGlobalConfiguration().etag, body: { changes: { time_defaults: times } }, changes: { time_defaults: times } });
    const board = dispatchBoard(f, { now });
    board.github.isQuotaLow = () => low;
    f.pipeline = createPipeline({ ...f.dependencies, github: f.github, board, now });
    await board.tick(); await f.pipeline.tick(); await f.pipeline.drain();
    expect(f.storage.listAttempts({ result: 'active', limit: '1' }).items).toHaveLength(1);
    const scopeReads = vi.spyOn(f.storage, 'getScopeCandidates');
    // 60 ms later on the controlled clock: past one interval (40 ms), short of four (160 ms).
    clock.t += 60;
    await f.pipeline.tick(); await f.pipeline.drain();
    expect(scopeReads).toHaveBeenCalledTimes(low ? 0 : 1);
  });

  it('does not scan the queue during an attempt and refreshes it before the next automatic start once the attempt ends', async () => {
    const { f } = await world();
    const board = dispatchBoard(f, { now });
    f.pipeline = createPipeline({ ...f.dependencies, github: f.github, board, now });
    await board.tick(); expect(reads(board)).toBe(2);
    await f.pipeline.tick(); await f.pipeline.drain();
    const active = f.storage.listAttempts({ result: 'active', limit: '1' }).items[0]!;
    expect(board.nextCandidate()).toBeNull();
    for (let i = 0; i < 8; i++) await step(board, 16_000);
    expect(reads(board)).toBe(2);
    f.storage.interruptAttempts(); confirmTerminalStops(f, active.id);
    // Ended, but the snapshot is older than the attempt: nothing starts until the queue is read again.
    expect(board.nextCandidate()).toBeNull();
    await board.tick(); expect(reads(board)).toBe(4);
    expect(board.nextCandidate()).not.toBeNull();
  });

  it('reads right after the attempt ends and once more 10 s later to absorb GitHub lag, then goes back to the cadence', async () => {
    const { f } = await world();
    const board = dispatchBoard(f, { now });
    f.pipeline = createPipeline({ ...f.dependencies, github: f.github, board, now });
    await board.tick(); await f.pipeline.tick(); await f.pipeline.drain();
    const active = f.storage.listAttempts({ result: 'active', limit: '1' }).items[0]!;
    await board.tick(); // the Quadro sees the attempt running
    f.storage.interruptAttempts(); confirmTerminalStops(f, active.id);
    const before = reads(board);
    // The first tick after the end reads at once, with no wait for the cadence.
    await step(board, 1_000); expect(reads(board)).toBe(before + 2);
    await step(board, 4_000); expect(reads(board)).toBe(before + 2);
    await step(board, 4_000); expect(reads(board)).toBe(before + 2);
    // 10 s after the first read: the confirmation, once.
    await step(board, 2_000); expect(reads(board)).toBe(before + 4);
    await step(board, 1_000); expect(reads(board)).toBe(before + 4);
  });

  it('a confirmation read that meets the rate limit pauses the reads until the unlock time', async () => {
    const { f } = await world();
    const board = dispatchBoard(f, { now });
    f.pipeline = createPipeline({ ...f.dependencies, github: f.github, board, now });
    await board.tick(); await f.pipeline.tick(); await f.pipeline.drain();
    const active = f.storage.listAttempts({ result: 'active', limit: '1' }).items[0]!;
    await board.tick(); // the Quadro sees the attempt running
    f.storage.interruptAttempts(); confirmTerminalStops(f, active.id);
    await step(board, 1_000);
    const limited = { state: 'rate_limited' as const, data: null, diagnostics: [], retryAtMs: clock.t + 60_000 };
    board.github.listBoardItems.mockResolvedValue(limited);
    await step(board, 10_000); // confirmation due: hits the limit
    board.github.listBoardItems.mockClear();
    await step(board, 20_000); expect(reads(board)).toBe(0);
  });

  it('the delivery closes the issue in every project snapshot: the cards it blocked are available at once, with no read of the Board', async () => {
    const { f, alphaId } = await world({ seeds: [
      { id: 'I_test', number: 9, item: 'ITEM_test', project: 'PVT_test' },
      { id: 'I_a1', number: 10, item: 'ITEM_a1', project: 'PVT_alpha', status: STATUS.backlog, assignees: [],
        blockers: [{ id: 'I_test', number: 9, url: 'https://github.com/o/r/issues/9', title: 'Issue 9', state: 'OPEN' }] },
    ] });
    const board = dispatchBoard(f, { now });
    await board.tick();
    const dependent = () => Object.values(board.view(alphaId).columns).flat().find(card => card.number === 10)!;
    expect(dependent().situation).toEqual({ code: 'blocked', blocked_by: [9], queueable: true });
    const revision = board.view(alphaId).revision;
    board.github.listBoardItems.mockClear();
    board.statusProjected(f.projectId, 'I_test', STATUS.done);
    expect(dependent().situation.code).toBe('available');
    expect(board.view(alphaId).revision).toBe(revision + 1);
    expect(board.github.listBoardItems).not.toHaveBeenCalled();
  });

  it('reads at once when the esteira is turned on, even right after a read of the paused cadence', async () => {
    const { f } = await world({ automation: false });
    const board = dispatchBoard(f, { now });
    const stream = board.presence.open({ view: 'board', projectId: f.projectId, visible: true });
    await board.tick();
    expect(reads(board)).toBe(1);
    // Five seconds later the next paused read is a minute away; the operator turns the esteira on and the Quadro must not wait for it.
    await step(board, 5_000); expect(reads(board)).toBe(1);
    board.setPipelineEnabled(true, randomUUID());
    await vi.waitFor(() => expect(reads(board)).toBeGreaterThanOrEqual(2));
    stream.close(); board.close();
  });

  it('keeps reading Done while any request wants it: a tab that does not show Done never withdraws it, and it lapses when nobody asks', async () => {
    const { f } = await world();
    const board = dispatchBoard(f, { now });
    await board.tick();
    expect(reads(board, true)).toBe(0);
    board.view(f.projectId, { done: '20' });
    await vi.waitFor(() => expect(reads(board, true)).toBe(1));
    // Another tab, with Done collapsed, asks for the Board: the regular reads still carry Done.
    board.view(f.projectId);
    await step(board, 120_000);
    expect(reads(board, true)).toBe(2);
    board.view(f.projectId);
    await step(board, 120_000);
    expect(reads(board, true)).toBe(3);
    // Nobody asked for Done for longer than the interest: it is not read any more.
    await step(board, 11 * 60_000);
    expect(reads(board, true)).toBe(3);
    expect(reads(board)).toBeGreaterThan(6);
    board.close();
  });

  it('Sincronizar invalidates the cached project, reads at once and is refused with retryAtMs while GitHub rate limits', async () => {
    const { f } = await world({ automation: false });
    const board = dispatchBoard(f, { now });
    await board.sync(f.projectId);
    expect(vi.mocked(board.github.invalidateProject)).toHaveBeenCalledWith('PVT_test');
    expect(reads(board)).toBe(1);
    await board.sync(f.projectId); expect(reads(board)).toBe(2);
    board.github.listBoardItems.mockResolvedValueOnce({ state: 'rate_limited', data: null, diagnostics: [], retryAtMs: clock.t + 90_000 } satisfies GitHubQueryResult<null>);
    expect((await board.sync(f.projectId)).sync).toMatchObject({ state: 'rate_limited', retry_at_ms: clock.t + 90_000 });
    await expect(board.sync(f.projectId)).rejects.toMatchObject({ code: 'GITHUB_RATE_LIMITED', details: { facts: { retry_at_ms: clock.t + 90_000 } } });
    expect(reads(board)).toBe(3);
    // The last cards stay visible and no automatic read happens before the unlock time.
    expect(board.view(f.projectId).columns.ready).toHaveLength(2);
    await step(board, 60_000); expect(reads(board)).toBe(3);
    await step(board, 31_000); await board.sync(f.projectId); expect(reads(board)).toBe(4);
  });
});

describe('snapshot', () => {
  it('serves the cards with their seal from memory, never from GitHub, and loads Done only when expanded', async () => {
    const { f, seed, items } = await world({ automation: false, seeds: [
      { id: 'I_test', number: 17, item: 'ITEM_test', project: 'PVT_test' },
      { id: 'I_blocked', number: 20, item: 'ITEM_blocked', project: 'PVT_test', status: STATUS.backlog, blockers: [{ id: 'B', number: 3, url: 'https://x/3', title: 't', state: 'OPEN' }] },
      { id: 'I_mate', number: 21, item: 'ITEM_mate', project: 'PVT_test', status: STATUS.backlog, assignees: ['COLEGA'] },
      { id: 'I_pair', number: 22, item: 'ITEM_pair', project: 'PVT_test', status: STATUS.backlog, assignees: ['ACCOUNT_test', 'COLEGA'] },
      { id: 'I_free', number: 23, item: 'ITEM_free', project: 'PVT_test', status: STATUS.backlog, assignees: [] },
      { id: 'I_mine', number: 24, item: 'ITEM_mine', project: 'PVT_test', status: STATUS.backlog },
      { id: 'I_bare', number: 25, item: 'ITEM_bare', project: 'PVT_test', status: STATUS.backlog, body: 'Just a title' },
      { id: 'I_done', number: 26, item: 'ITEM_done', project: 'PVT_test', status: STATUS.done },
    ] });
    items.get('PVT_test')!.push({ id: 'ITEM_draft', archived: false, kind: 'draft', contentId: null, title: 'Draft', url: null, executable: false, status: { fieldId: STATUS.fieldId, optionId: STATUS.backlog } });
    void seed;
    const board = dispatchBoard(f, { now });
    expect(board.view(f.projectId)).toMatchObject({ revision: 0, sync: { state: 'never', synced_at_ms: null } });
    await board.sync(f.projectId);
    const calls = board.github.listBoardItems.mock.calls.length;
    const view = board.view(f.projectId);
    const seals = Object.fromEntries([...view.columns.backlog, ...view.columns.ready].map(card => [card.number ?? card.kind, card.situation]));
    expect(seals).toMatchObject({
      17: { code: 'queued', queue_position: 1 }, 20: { code: 'blocked', blocked_by: [3] }, 21: { code: 'teammate', login: 'colega' }, 22: { code: 'co_assigned' },
      23: { code: 'available' }, 24: { code: 'mine_available' }, 25: { code: 'missing_criteria' }, draft: { code: 'draft' },
    });
    expect(view.revision).toBe(1);
    expect(view.done).toEqual({ expanded: false, loaded: false, cards: [] });
    expect(board.github.listBoardItems).toHaveBeenCalledTimes(calls);
    const expanded = board.view(f.projectId, { done: '20' });
    expect(expanded.done).toMatchObject({ expanded: true, loaded: false });
    await vi.waitFor(() => expect(reads(board, true)).toBe(1));
    await vi.waitFor(() => expect(board.view(f.projectId, { done: '20' }).done.cards.map(card => card.number)).toEqual([26]));
    expect(reads(board, true)).toBe(1);
    expect(board.view(f.projectId, { done: '20' }).revision).toBe(2);
  });

  it('records board.updated with the project and the revision only when the snapshot changes', async () => {
    const { f, issues } = await world({ automation: false });
    const board = dispatchBoard(f, { now });
    const updates = () => f.db.prepare("SELECT entity_id, project_id, entity_revision, facts_json FROM events WHERE event_type='board.updated' ORDER BY seq").all();
    await board.sync(f.projectId); await board.sync(f.projectId);
    expect(updates()).toEqual([{ entity_id: f.projectId, project_id: f.projectId, entity_revision: 1, facts_json: '{}' }]);
    issues.get('I_test')!.assignees = [];
    await board.sync(f.projectId);
    expect(updates()).toHaveLength(2);
    expect(updates()[1]).toMatchObject({ entity_revision: 2 });
    // Every update of a project shares one system operation: the storage grows by events, not by operations.
    issues.get('I_test')!.assignees = [{ id: 'ACCOUNT_test', login: 'test-user' }];
    await board.sync(f.projectId);
    expect(updates()).toHaveLength(3);
    expect(f.db.prepare("SELECT count(*) AS n FROM operation_requests WHERE operation_kind='board.update' AND resource_id=?").get(f.projectId)).toEqual({ n: 1 });
    expect(f.db.prepare("SELECT count(DISTINCT operation_id) AS n FROM events WHERE event_type='board.updated' AND project_id=?").get(f.projectId)).toEqual({ n: 1 });
  });
});

describe('fluxo do Matt (rótulos)', () => {
  const FLOW = [
    { id: 'I_new', number: 40, item: 'ITEM_new', project: 'PVT_test', status: STATUS.backlog, labels: ['needs-triage'] },
    { id: 'I_none', number: 41, item: 'ITEM_none', project: 'PVT_test', status: STATUS.backlog, labels: [] },
    { id: 'I_info', number: 42, item: 'ITEM_info', project: 'PVT_test', status: STATUS.ready, labels: ['needs-info'] },
    { id: 'I_clash', number: 43, item: 'ITEM_clash', project: 'PVT_test', status: STATUS.backlog, labels: ['ready-for-agent', 'needs-info'] },
    { id: 'I_cat', number: 44, item: 'ITEM_cat', project: 'PVT_test', status: STATUS.backlog, labels: ['bug'] },
    { id: 'I_human', number: 45, item: 'ITEM_human', project: 'PVT_test', status: STATUS.ready, labels: ['ready-for-human', 'enhancement'] },
    { id: 'I_wont', number: 46, item: 'ITEM_wont', project: 'PVT_test', status: STATUS.backlog, labels: ['wontfix'] },
    { id: 'I_agent', number: 47, item: 'ITEM_agent', project: 'PVT_test', status: STATUS.backlog, labels: ['ready-for-agent', 'bug'] },
    { id: 'I_agent_ready', number: 49, item: 'ITEM_agent_ready', project: 'PVT_test', status: STATUS.ready, labels: ['ready-for-agent'] },
    { id: 'I_old_done', number: 48, item: 'ITEM_old_done', project: 'PVT_test', status: STATUS.done, labels: [] },
  ];
  async function flowView() {
    const { f } = await world({ automation: false, seeds: FLOW });
    const board = dispatchBoard(f, { now });
    await board.sync(f.projectId);
    return { f, board, view: board.view(f.projectId) };
  }
  const numbers = (cards: { number: number | null }[]) => cards.map(card => card.number).sort();

  it('AC-3: puts needs-triage, needs-info, unlabeled and conflicting issues only in Triagem, each with its marking', async () => {
    const { view } = await flowView();
    expect(numbers(view.columns.triage)).toEqual([40, 41, 42, 43, 44]);
    const byNumber = Object.fromEntries(view.columns.triage.map(card => [card.number, card.triage]));
    expect(byNumber).toEqual({
      40: { reason: 'new', labels: ['needs-triage'] }, 41: { reason: 'unlabeled', labels: [] }, 42: { reason: 'awaiting_info', labels: ['needs-info'] },
      43: { reason: 'conflict', labels: ['ready-for-agent', 'needs-info'] }, 44: { reason: 'unlabeled', labels: [] },
    });
    const pipeline = [...view.columns.backlog, ...view.columns.ready, ...view.columns.in_progress, ...view.columns.in_review];
    expect(numbers(pipeline).filter(number => [40, 41, 42, 43, 44].includes(number!))).toEqual([]);
  });

  it('AC-4: an issue with valid criteria and no ready-for-agent is not Disponível', async () => {
    const { board, f, view } = await flowView();
    const unlabeled = view.columns.triage.find(card => card.number === 41)!;
    expect(['available', 'mine_available']).not.toContain(unlabeled.situation.code);
    expect(board.candidateSummary(f.projectId).candidateObservation.availableCount).toBe(1);
    expect(board.candidateSummary(f.projectId).nextCandidates.map(candidate => candidate.number)).toEqual([49]);
  });

  it('AC-5: ready-for-human sits in the column of its Status as Implementação humana, without Executar', async () => {
    const { board, f, view } = await flowView();
    const human = view.columns.ready.find(card => card.number === 45)!;
    expect(human.situation).toEqual({ code: 'human' });
    expect(board.issue(f.projectId, 'I_human').view.settings.locked_reason).toBe('not_executable');
  });

  it('AC-6: ready-for-agent with valid criteria keeps its Disponível, category labels do not move it, and wontfix does not appear', async () => {
    const { board, f, view } = await flowView();
    expect(view.columns.backlog.find(card => card.number === 47)!.situation.code).toBe('mine_available');
    expect(Object.values(view.columns).flat().map(card => card.number)).not.toContain(46);
    board.view(f.projectId, { done: '20' });
    await vi.waitFor(() => expect(board.view(f.projectId, { done: '20' }).done.cards.map(card => card.number)).toEqual([48]));
  });

  it('AC-2: ready-for-agent without criteria nor Agent Brief gets missing_criteria in its Status column', async () => {
    const { f } = await world({ automation: false, seeds: [
      { id: 'I_bare_agent', number: 55, item: 'ITEM_bare_agent', project: 'PVT_test', status: STATUS.backlog, labels: ['ready-for-agent'], body: 'Sem critérios.' },
    ] });
    const board = dispatchBoard(f, { now });
    await board.sync(f.projectId);
    const card = board.view(f.projectId).columns.backlog.find(item => item.number === 55)!;
    expect(card.situation).toEqual({ code: 'missing_criteria' });
    expect(board.issue(f.projectId, 'I_bare_agent').view.settings.locked_reason).toBe('not_executable');
  });
});

describe('Spec', () => {
  const SPEC = [
    { id: 'I_spec', number: 60, item: 'ITEM_spec', project: 'PVT_test', status: STATUS.ready, labels: ['ready-for-agent'], subIssues: { total: 3, completed: 1 } },
    { id: 'I_t1', number: 61, item: 'ITEM_t1', project: 'PVT_test', status: STATUS.backlog, labels: ['ready-for-agent'], parentNumber: 60 },
    { id: 'I_t2', number: 62, item: 'ITEM_t2', project: 'PVT_test', status: STATUS.backlog, labels: ['needs-triage'], parentNumber: 60 },
    { id: 'I_t3', number: 63, item: 'ITEM_t3', project: 'PVT_test', status: STATUS.done, labels: ['ready-for-agent'], parentNumber: 60 },
  ];
  const child = (number: number, state: 'OPEN' | 'CLOSED'): MapChild => ({ id: `I_t${number}`, number, title: `Ticket ${number}`, url: `https://github.com/test-org/repo/issues/${number}`, state, labels: [], assignees: [], blockers: [] });
  /** What GitHub says the Spec has: two open tickets of the Project, a closed one in Done and a closed one that never joined the Project. */
  const CHILDREN = [child(61, 'OPEN'), child(62, 'OPEN'), child(63, 'CLOSED'), child(64, 'CLOSED')];
  async function specView() {
    const { f } = await world({ automation: true, seeds: SPEC });
    const board = dispatchBoard(f, { now, mapChildren: new Map([['I_spec', CHILDREN]]) });
    await board.sync(f.projectId);
    return { f, board, view: board.view(f.projectId) };
  }

  it('AC-1: the issue with sub-issues is a card of its Status column with closed of total and the tickets to expand', async () => {
    const { view } = await specView();
    const spec = view.columns.ready.find(card => card.number === 60)!;
    expect(spec.situation).toEqual({ code: 'spec' });
    expect(spec.spec).toMatchObject({ closed: 1, total: 3 });
    expect(spec.spec!.tickets.map(ticket => [ticket.number, ticket.closed])).toEqual([[61, false], [62, false], [63, true], [64, true]]);
    expect(view.columns.ready.concat(view.columns.backlog).filter(card => card.spec).map(card => card.number)).toEqual([60]);
  });

  it('AC-2: the Spec is never Disponível nor in the Fila Ready, even with ready-for-agent, criteria and the Ready Status', async () => {
    const { f, board, view } = await specView();
    expect(['available', 'mine_available', 'queued']).not.toContain(view.columns.ready.find(card => card.number === 60)!.situation.code);
    expect(board.candidateSummary(f.projectId).nextCandidates.map(candidate => candidate.number)).not.toContain(60);
    expect(board.candidateSummary(f.projectId).candidateObservation.availableCount).toBe(1);
    expect(view.pipeline.queue_size).toBe(0);
    expect(board.issue(f.projectId, 'I_spec').view.settings.locked_reason).toBe('not_executable');
  });

  it('AC-3: the tickets of the Spec keep their own place and seal', async () => {
    const { view } = await specView();
    expect(view.columns.backlog.find(card => card.number === 61)!.situation.code).toBe('mine_available');
    expect(view.columns.triage.map(card => card.number)).toEqual([62]);
    expect(view.columns.backlog.find(card => card.number === 61)!.spec).toBeUndefined();
  });
});

describe('Spec sem tickets', () => {
  const SEEDS = [
    { id: 'I_new', number: 70, item: 'ITEM_new', project: 'PVT_test', status: STATUS.ready, labels: ['ready-for-agent'], title: 'Spec: Gerar tickets', body: '## Problema\nX' },
    { id: 'I_stripped', number: 71, item: 'ITEM_stripped', project: 'PVT_test', status: STATUS.backlog, labels: ['ready-for-human'], title: 'spec : sem ready-for-agent' },
    { id: 'I_child', number: 72, item: 'ITEM_child', project: 'PVT_test', status: STATUS.backlog, labels: ['ready-for-agent'], title: 'Spec: com pai', parentNumber: 60, parentTitle: 'Spec: principal' },
    { id: 'I_inmap', number: 74, item: 'ITEM_inmap', project: 'PVT_test', status: STATUS.backlog, labels: ['ready-for-agent'], title: 'Spec: saída de um mapa', parentNumber: 59, parentTitle: 'Mapa: correções' },
    { id: 'I_plain', number: 73, item: 'ITEM_plain', project: 'PVT_test', status: STATUS.backlog, labels: ['ready-for-agent'], title: 'Corrigir a Spec: tela' },
  ];
  async function specsView() {
    const { f } = await world({ automation: true, seeds: SEEDS });
    const board = dispatchBoard(f, { now });
    await board.sync(f.projectId);
    return { f, board, view: board.view(f.projectId) };
  }

  it('AC-1: the open issue titled Spec: with no sub-issues nor parent is a spec card without progress, out of the Fila Ready and not executable', async () => {
    const { f, board, view } = await specsView();
    const cards = view.columns.ready.concat(view.columns.backlog);
    for (const number of [70, 71, 74]) {
      const card = cards.find(item => item.number === number)!;
      expect(card.situation).toEqual({ code: 'spec' });
      expect(card.spec).toBeUndefined();
    }
    const nominated = board.candidateSummary(f.projectId).nextCandidates.map(candidate => candidate.number);
    expect(nominated).not.toContain(70);
    expect(nominated).not.toContain(71);
    expect(view.pipeline.queue_size).toBe(0);
    expect(board.issue(f.projectId, 'I_new').view.settings.locked_reason).toBe('not_executable');
  });

  it('AC-6: a Spec: issue that is a sub-issue of a Spec, and an ordinary ready-for-agent ticket, stay executable tickets', async () => {
    const { view } = await specsView();
    const cards = view.columns.ready.concat(view.columns.backlog);
    expect(cards.find(item => item.number === 72)!.situation.code).not.toBe('spec');
    expect(cards.find(item => item.number === 73)!.situation.code).toBe('mine_available');
  });
});

describe('mapas do wayfinder', () => {
  const link = (number: number) => `https://github.com/operator/repo/issues/${number}`;
  const MAP_BODY = ['## Destination', 'Chegar lá.', '', '## Decisions so far', '',
    `- [Ticket 2](${link(2)}): Três controles bastam.`, `- [Ticket 3](${link(3)}): Linear.`, '', '## Not yet specified', '- algo'].join('\n');
  const child = (number: number, state: 'OPEN' | 'CLOSED', type: string, extra: Partial<MapChild> = {}): MapChild =>
    ({ id: `I_t${number}`, number, title: `Ticket ${number}`, url: link(number), state, labels: [`wayfinder:${type}`], assignees: [], blockers: [], ...extra });
  const CHILDREN = [
    child(2, 'CLOSED', 'research'), child(3, 'CLOSED', 'grilling'),
    child(11, 'OPEN', 'grilling', { blockers: [{ number: 12, state: 'OPEN' }] }), child(12, 'OPEN', 'prototype'),
    child(13, 'OPEN', 'task', { assignees: [{ id: 'U_other', login: 'other' }] }), child(14, 'OPEN', 'research', { blockers: [{ number: 2, state: 'CLOSED' }] }),
  ];
  const SEEDS = [
    { id: 'I_map', number: 1, item: 'ITEM_map', project: 'PVT_test', status: STATUS.backlog, labels: ['wayfinder:map'], body: MAP_BODY },
    { id: 'I_t11', number: 11, item: 'ITEM_t11', project: 'PVT_test', status: STATUS.backlog, labels: ['wayfinder:grilling'] },
    { id: 'I_t12', number: 12, item: 'ITEM_t12', project: 'PVT_test', status: STATUS.ready, labels: ['wayfinder:prototype'] },
    { id: 'I_t13', number: 13, item: 'ITEM_t13', project: 'PVT_test', status: STATUS.backlog, labels: ['wayfinder:task'] },
    { id: 'I_t14', number: 14, item: 'ITEM_t14', project: 'PVT_test', status: STATUS.backlog, labels: ['wayfinder:research'] },
    { id: 'I_ordinary', number: 50, item: 'ITEM_ordinary', project: 'PVT_test', status: STATUS.backlog, labels: ['ready-for-agent'] },
  ];
  async function mapsView(children: readonly MapChild[] = CHILDREN) {
    const { f } = await world({ automation: false, seeds: SEEDS });
    const board = dispatchBoard(f, { now, mapChildren: new Map([['I_map', children]]) });
    await board.sync(f.projectId);
    return { f, board, view: board.view(f.projectId) };
  }

  it('AC-2: the map card shows decided and total, frontier and blocked as the sub-issues and blockings really are', async () => {
    const { view } = await mapsView();
    expect(view.columns.maps.map(card => card.number)).toEqual([1]);
    expect(view.columns.maps[0]!.map).toMatchObject({ total: 6, decided: 2, complete: true,
      frontier: [{ number: 12 }, { number: 14 }], blocked: [{ number: 11, blocked_by: [12] }] });
    expect(view.columns.maps[0]!.situation).toEqual({ code: 'map' });
  });

  it('AC-2: the map and its tickets appear only in Mapas, never in the columns of the esteira or in Triagem', async () => {
    const { view } = await mapsView();
    const elsewhere = [...view.columns.triage, ...view.columns.backlog, ...view.columns.ready, ...view.columns.in_progress, ...view.columns.in_review];
    expect(elsewhere.map(card => card.number)).toEqual([50]);
  });

  it('AC-3: Ver fronteira lists the frontier tickets with their type and Decisões lists the closed ones with the summary of the map', async () => {
    const { view } = await mapsView();
    const map = view.columns.maps[0]!.map!;
    expect(map.frontier).toEqual([
      { number: 12, title: 'Ticket 12', url: link(12), type: 'prototype', blocked_by: [] },
      { number: 14, title: 'Ticket 14', url: link(14), type: 'research', blocked_by: [] }]);
    expect(map.blocked).toEqual([{ number: 11, title: 'Ticket 11', url: link(11), type: 'grilling', blocked_by: [12] }]);
    expect(map.decisions).toEqual([
      { number: 2, title: 'Ticket 2', url: link(2), summary: 'Três controles bastam.' },
      { number: 3, title: 'Ticket 3', url: link(3), summary: 'Linear.' }]);
  });

  it('AC-4: a ticket whose blocker is closed is frontier, and a ticket with an assignee is neither frontier nor blocked', async () => {
    const { view } = await mapsView();
    const map = view.columns.maps[0]!.map!;
    expect(map.frontier.map(ticket => ticket.number)).toContain(14);
    expect([...map.frontier, ...map.blocked].map(ticket => ticket.number)).not.toContain(13);
    expect(map.total).toBe(6);
  });

  it('AC-5: the sub-issues are read once per sync inside it, and serving the Board and the issue reads GitHub no more', async () => {
    const { f, board } = await mapsView();
    expect(board.github.listMapChildren.mock.calls).toEqual([['I_map']]);
    const boardReads = reads(board);
    for (let index = 0; index < 3; index += 1) { board.view(f.projectId); board.issue(f.projectId, 'I_map'); board.candidateSummary(f.projectId); }
    expect(board.github.listMapChildren).toHaveBeenCalledTimes(1);
    expect(reads(board)).toBe(boardReads);
  });

  it('AC-5: a project without maps makes no extra read', async () => {
    const { f } = await world({ automation: false, seeds: [SEEDS[5]!] });
    const board = dispatchBoard(f, { now });
    await board.sync(f.projectId);
    expect(board.github.listMapChildren).not.toHaveBeenCalled();
  });
});

describe('round-robin', () => {
  it('alternates projects by name and consumes one attempt per cycle', async () => {
    const { f, alphaId } = await world();
    const board = dispatchBoard(f, { now });
    f.pipeline = createPipeline({ ...f.dependencies, github: f.github, board, now });
    await board.tick();
    expect(board.candidateSummary().nextCandidates.map(entry => `${entry.projectId === alphaId ? 'Alpha' : 'Project'}:${entry.issueId}`)).toEqual(['Alpha:I_a1', 'Project:I_test', 'Alpha:I_a2', 'Project:I_p2']);
    const started: string[] = [];
    for (let round = 0; round < 4; round++) {
      await step(board, 16_000);
      await f.pipeline.tick(); await f.pipeline.drain();
      // A second tick while the attempt runs consumes nothing.
      await f.pipeline.tick(); await f.pipeline.drain();
      const active = f.storage.listAttempts({ result: 'active', limit: '10' }).items;
      expect(active).toHaveLength(1);
      started.push(`${active[0]!.projectId === alphaId ? 'Alpha' : 'Project'}:${active[0]!.issueId}`);
      f.storage.interruptAttempts(); confirmTerminalStops(f, active[0]!.id);
    }
    expect(started).toEqual(['Alpha:I_a1', 'Project:I_test', 'Alpha:I_a2', 'Project:I_p2']);
    await step(board, 16_000); await f.pipeline.tick(); await f.pipeline.drain();
    expect(f.storage.listAttempts({ limit: '10' }).items).toHaveLength(4);
    expect(f.logFailure.mock.calls).toEqual([]);
  });

  it('advances the pointer only when an automatic start consumes a card, and skips a project that failed to start', async () => {
    const { f, alphaId } = await world();
    const board = dispatchBoard(f, { now });
    await board.tick();
    expect(board.nextCandidate()?.projectId).toBe(alphaId);
    expect(board.nextCandidate()?.projectId).toBe(alphaId);
    expect(board.nextCandidate(new Set([alphaId]))?.projectId).toBe(f.projectId);
    expect(board.nextCandidate()?.projectId).toBe(alphaId);
    board.consumed(alphaId);
    expect(board.nextCandidate()?.projectId).toBe(f.projectId);
  });

  it('orders a project by Board position, then issue number, then ID', async () => {
    const { f, items } = await world({ seeds: [
      { id: 'I_test', number: 17, item: 'ITEM_test', project: 'PVT_test' }, { id: 'I_p2', number: 18, item: 'ITEM_p2', project: 'PVT_test' }, { id: 'I_p3', number: 19, item: 'ITEM_p3', project: 'PVT_test' } ] });
    const board = dispatchBoard(f, { now });
    const rows = items.get('PVT_test')!;
    const order = async () => { await step(board, 16_000); return board.candidateSummary(f.projectId).nextCandidates.map(entry => entry.issueId); };
    expect(await order()).toEqual(['I_test', 'I_p2', 'I_p3']);
    rows[0]!.position = 3; rows[1]!.position = 1; rows[2]!.position = 2;
    expect(await order()).toEqual(['I_p2', 'I_p3', 'I_test']);
    rows[0]!.position = 1; rows[1]!.position = 1; rows[2]!.position = 1;
    expect(await order()).toEqual(['I_test', 'I_p2', 'I_p3']);
  });

  it('does not ask GitHub for the account every second while the dispatch cannot confirm it', async () => {
    const { f } = await world();
    const board = dispatchBoard(f, { now });
    f.pipeline = createPipeline({ ...f.dependencies, github: f.github, board, now });
    await board.tick();
    vi.mocked(f.github.getIdentity).mockImplementation(async () => complete({ id: 'ACCOUNT_other', login: 'other' }));
    const asked = () => vi.mocked(f.github.getIdentity).mock.calls.length;
    // Each project is tried once (a failure waits one polling interval, and one tick tries one project); the following seconds ask nothing.
    for (let project = 0; project < 2; project++) { await f.pipeline.tick(); await f.pipeline.drain(); }
    const first = asked();
    expect(first).toBeGreaterThan(0);
    for (let second = 0; second < 5; second++) { await f.pipeline.tick(); await f.pipeline.drain(); }
    expect(asked()).toBe(first);
    expect(f.storage.listAttempts({ limit: '5' }).items).toHaveLength(0);
  });

  it('does not block the other projects while one project cannot be read after an attempt', async () => {
    const { f, alphaId } = await world();
    const board = dispatchBoard(f, { now });
    f.pipeline = createPipeline({ ...f.dependencies, github: f.github, board, now });
    await board.tick();
    await f.pipeline.tick(); await f.pipeline.drain();
    const active = f.storage.listAttempts({ result: 'active', limit: '1' }).items[0]!;
    expect(active.projectId).toBe(alphaId);
    expect(board.nextCandidate()).toBeNull();
    // Alpha stops answering; the attempt ends, so every project owes a refresh before the next start.
    const alphaItems = vi.mocked(f.github.listProjectItems).getMockImplementation()!;
    vi.mocked(f.github.listProjectItems).mockImplementation(async id => id === 'PVT_alpha' ? { state: 'unavailable', data: null, diagnostics: [], retryAtMs: null } : alphaItems(id));
    f.storage.interruptAttempts(); confirmTerminalStops(f, active.id);
    await step(board, 16_000);
    expect(board.nextCandidate()?.projectId).toBe(f.projectId);
    // The cards Alpha showed before are not trusted while it is unread; once it answers again they are back.
    expect(board.candidateSummary(alphaId).nextCandidates).toEqual([]);
    vi.mocked(f.github.listProjectItems).mockImplementation(alphaItems);
    await step(board, 16_000);
    expect(board.candidateSummary(alphaId).nextCandidates.length).toBeGreaterThan(0);
  });

  it('starts nothing while the esteira is paused, but keeps the candidates for the summary', async () => {
    const { f, alphaId } = await world({ automation: false });
    const board = dispatchBoard(f, { now });
    expect(board.candidateSummary().candidateObservation.state).toBe('no_snapshot');
    await board.sync(alphaId); await board.sync(f.projectId);
    expect(board.nextCandidate()).toBeNull();
    expect(board.candidateSummary()).toMatchObject({ candidateObservation: { state: 'recorded' }, nextCandidates: expect.arrayContaining([expect.objectContaining({ issueId: 'I_a1' })]) });
  });
});

async function server(options: Parameters<typeof world>[0] = {}) {
  const w = await world(options);
  const { getProject: _p, ...reader } = boardGitHub({ getProject: w.f.github.getProject, listProjectItems: w.f.github.listProjectItems, getIssueContextById: w.f.github.getIssueContextById });
  Object.assign(w.f.github, reader);
  const app = createApp(w.f.composition);
  const base = { host: '127.0.0.1:4310', origin: 'http://127.0.0.1:4310', 'content-type': 'application/json', 'x-factory-client': 'web' };
  const session = await app.inject({ method: 'POST', url: '/api/v1/session', headers: base, payload: {} });
  const headers = { ...base, cookie: String(session.headers['set-cookie']).split(';')[0]!, 'x-csrf-token': session.json<{ csrf_token: string }>().csrf_token };
  return { ...w, app, headers, board: w.f.composition.modules.board, listBoardItems: vi.mocked((w.f.github as unknown as { listBoardItems: ReturnType<typeof vi.fn> }).listBoardItems) };
}

describe('HTTP', () => {
  it('serves GET board from memory, syncs on demand and shows candidates only after a snapshot', async () => {
    const s = await server({ automation: false });
    const url = `/api/v1/projects/${s.f.projectId}/board`;
    const summary = async () => (await s.app.inject({ url: '/api/v1/operation', headers: s.headers })).json<{ candidate_observation: { state: string }; next_candidates: { issue_id: string }[] }>();
    expect((await summary()).candidate_observation.state).toBe('no_snapshot');
    const empty = await s.app.inject({ url, headers: s.headers });
    expect(empty.statusCode).toBe(200); expect(empty.json<BoardView>().sync.state).toBe('never');
    expect(s.listBoardItems).not.toHaveBeenCalled();
    const synced = await s.app.inject({ method: 'POST', url: `${url}/sync`, headers: { ...s.headers, 'idempotency-key': randomUUID() }, payload: {} });
    expect(synced.statusCode).toBe(200);
    const calls = s.listBoardItems.mock.calls.length;
    const view = (await s.app.inject({ url, headers: s.headers })).json<BoardView>();
    expect(view.columns.ready.map(card => card.number)).toEqual([17, 18]);
    expect(view.pipeline).toMatchObject({ enabled: false, busy: false, project_automation: true });
    expect(s.listBoardItems).toHaveBeenCalledTimes(calls);
    await s.app.inject({ method: 'POST', url: `/api/v1/projects/${s.alphaId}/board/sync`, headers: { ...s.headers, 'idempotency-key': randomUUID() }, payload: {} });
    expect((await summary()).next_candidates.map(entry => entry.issue_id)).toEqual(['I_a1', 'I_test', 'I_a2', 'I_p2']);
  });

  it('refuses Sincronizar during the rate limit with the unlock time', async () => {
    const s = await server({ automation: false });
    s.listBoardItems.mockResolvedValueOnce({ state: 'rate_limited', data: null, diagnostics: [], retryAtMs: Date.now() + 600_000 });
    const sync = () => s.app.inject({ method: 'POST', url: `/api/v1/projects/${s.f.projectId}/board/sync`, headers: { ...s.headers, 'idempotency-key': randomUUID() }, payload: {} });
    expect((await sync()).statusCode).toBe(200);
    const refused = await sync();
    expect(refused.statusCode).toBe(503);
    expect(refused.json()).toMatchObject({ code: 'GITHUB_RATE_LIMITED', facts: { retry_at_ms: expect.any(Number) } });
    // Every project (and the Principal) shows the block with the same unlock time, and keeps its cards.
    const retryAt = refused.json<{ facts: { retry_at_ms: number } }>().facts.retry_at_ms;
    const other = await s.app.inject({ url: `/api/v1/projects/${s.alphaId}/board`, headers: s.headers });
    expect(other.json<BoardView>().sync).toMatchObject({ state: 'rate_limited', retry_at_ms: retryAt });
    const summary = await s.app.inject({ url: '/api/v1/operation', headers: s.headers });
    expect(summary.json<{ candidate_observation: { retry_at_ms: number | null } }>().candidate_observation.retry_at_ms).toBe(retryAt);
  });

  it('Atualizar painel syncs the projects with automation on and the summary names the candidates', async () => {
    const s = await server({ automation: false });
    const refreshed = await s.app.inject({ method: 'POST', url: '/api/v1/board/sync', headers: s.headers, payload: {} });
    expect(refreshed.statusCode).toBe(200);
    expect(refreshed.json<{ synced: number }>().synced).toBeGreaterThan(0);
    const summary = (await s.app.inject({ url: '/api/v1/operation', headers: s.headers })).json<{
      candidate_observation: { state: string; available_count: number }; next_candidates: { project_name: string; number: number | null; title: string | null }[] }>();
    expect(summary.candidate_observation.state).toBe('recorded');
    expect(summary.next_candidates.length).toBeGreaterThan(0);
    for (const candidate of summary.next_candidates) expect(candidate).toMatchObject({ project_name: expect.any(String), number: expect.any(Number), title: expect.any(String) });
    expect(summary.candidate_observation.available_count).toBeGreaterThanOrEqual(0);
  });

  it('answers a repeated esteira command with the original receipt and refuses the same key for another state', async () => {
    const s = await server({ automation: false });
    const key = randomUUID();
    const put = (enabled: boolean, idempotencyKey = key) => s.app.inject({ method: 'PUT', url: '/api/v1/esteira', headers: { ...s.headers, 'idempotency-key': idempotencyKey }, payload: { enabled } });
    const first = await put(true);
    const revision = s.f.storage.getGlobalConfiguration().view.settings.revision;
    const replay = await put(true);
    expect(replay.json()).toEqual(first.json());
    expect(s.f.storage.getGlobalConfiguration().view.settings.revision).toBe(revision);
    expect((await put(false)).statusCode).toBe(409);
    expect((await s.app.inject({ method: 'PUT', url: '/api/v1/esteira', headers: s.headers, payload: { enabled: true } })).statusCode).toBe(400);
  });

  it('turns the esteira on and off without a dialog', async () => {
    const s = await server({ automation: false });
    const put = (enabled: boolean) => s.app.inject({ method: 'PUT', url: '/api/v1/esteira', headers: { ...s.headers, 'idempotency-key': randomUUID() }, payload: { enabled } });
    const on = await put(true);
    expect(on.statusCode).toBe(200); expect(on.json()).toMatchObject({ enabled: true });
    expect(s.f.storage.getSettings().automation_enabled).toBe(true);
    expect((await put(false)).statusCode).toBe(200);
    expect(s.f.storage.getSettings().automation_enabled).toBe(false);
  });

  it('delivers board.updated through the SSE stream after syncing and counts the visible stream', async () => {
    const { f } = await world({ automation: false });
    const board = dispatchBoard(f, { now });
    const app = Fastify();
    const security = installSecurity(app, loadConfiguration({}, f.directory), f.storage.getSettings().installation_id);
    installEventRoutes(app, f.storage, security, board, { ...httpLimits, streamLifetimeMs: 400, streamPollMs: 10, handlerTimeoutMs: 2000, streamBufferBytes: 1 << 16 });
    const headers = { host: '127.0.0.1:4310', origin: 'http://127.0.0.1:4310', 'content-type': 'application/json', 'x-factory-client': 'web' };
    const session = await app.inject({ method: 'POST', url: '/api/v1/session', headers, payload: {} });
    const cookie = String(session.headers['set-cookie']).split(';')[0]!;
    const cursor = f.storage.getGlobalConfiguration().view.event_cursor;
    const stream = app.inject({ url: `/api/v1/events/stream?cursor=${cursor}&view=board&project_id=${f.projectId}&visible=true`, headers: { ...headers, cookie } });
    await vi.waitFor(() => expect(board.presence.visibleCount()).toBe(1));
    await vi.waitFor(() => expect(reads(board)).toBe(1));
    await board.sync(f.projectId);
    const body = (await stream).body;
    expect(body).toContain('event: controller-event');
    expect(body).toContain('"event_type":"board.updated"');
    expect(body).toContain(`"project_id":"${f.projectId}"`);
    await app.close();
  });
});

describe('Ajustes da issue', () => {
  const none: IssueSettingsInput = { delivery_mode: null, implementer_profile_id: null, reviewer_profile_id: null, delivery_branch: null, guidance: '' };
  async function opened() {
    const s = await server({ automation: false });
    await s.board.sync(s.alphaId);
    const issueUrl = `/api/v1/projects/${s.alphaId}/issues/I_a1`;
    const get = () => s.app.inject({ url: issueUrl, headers: s.headers });
    const write = (method: 'PUT' | 'DELETE', etag: string | undefined, body: IssueSettingsInput = none, key: string = randomUUID()) => s.app.inject({ method, url: `${issueUrl}/settings`,
      headers: { ...s.headers, 'idempotency-key': key, ...(etag === undefined ? {} : { 'if-match': etag }) }, payload: method === 'PUT' ? body : {} });
    const etag = async () => String((await get()).headers.etag);
    return { ...s, issueUrl, get, write, etag };
  }

  it('serves the modal from the snapshot without a GitHub call: card, Objetivo, Critérios de aceite and the settings of the project default', async () => {
    const s = await opened();
    const calls = s.listBoardItems.mock.calls.length;
    const response = await s.get();
    expect(response.statusCode).toBe(200);
    expect(response.headers.etag).toMatch(/^"[0-9a-f]{64}"$/u);
    const view = response.json<IssueView>();
    expect(view).toMatchObject({ known_from: 'snapshot', number: 31, title: 'Issue 31', column: 'ready', adjusted: false, project: { id: s.alphaId, name: 'Alpha' },
      situation: { code: 'queued', queue_position: 1 }, criteria_valid: true, assignees: [{ login: 'test-user' }], last_attempt: null });
    expect(view.objective).not.toBe('');
    expect(view.criteria!.length).toBeGreaterThan(0);
    expect(view.settings).toMatchObject({ editable: true, locked_reason: null, saved: null,
      project_default: { delivery_mode: 'commit', implementer_profile: { id: s.f.profile.id }, reviewer_profile: { id: s.f.reviewerProfile.id } } });
    expect(view.settings.profiles.implementer.map(profile => profile.id)).toContain(s.f.profile.id);
    expect(view.settings.profiles.reviewer.map(profile => profile.id)).not.toContain(s.f.profile.id);
    expect(s.listBoardItems).toHaveBeenCalledTimes(calls);
    expect((await s.app.inject({ url: `/api/v1/projects/${s.alphaId}/issues/I_nowhere`, headers: s.headers })).statusCode).toBe(404);
  });

  it('saves settings with If-Match, shows the seal on the card, and refuses a stale or missing If-Match', async () => {
    const s = await opened();
    const first = await s.etag();
    const input: IssueSettingsInput = { delivery_mode: 'commit', implementer_profile_id: s.f.profile.id, reviewer_profile_id: null, delivery_branch: { kind: 'new', name: 'feat/x' }, guidance: 'Siga o estilo' };
    expect((await s.write('PUT', undefined, input)).statusCode).toBe(428);
    const saved = await s.write('PUT', first, input);
    expect(saved.statusCode).toBe(200);
    expect(saved.json<IssueSettingsSaved>().settings.saved).toMatchObject({ ...input, revision: 1 });
    expect(saved.headers.etag).not.toBe(first);
    const board = (await s.app.inject({ url: `/api/v1/projects/${s.alphaId}/board`, headers: s.headers })).json<BoardView>();
    expect(board.columns.ready.map(card => [card.number, card.adjusted])).toEqual([[31, true], [32, false]]);
    // The card read with the first ETag is stale now: the save did not happen twice and nothing was overwritten.
    const stale = await s.write('PUT', first, { ...input, guidance: 'Outra' });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ code: 'REVISION_CONFLICT' });
    expect((await s.get()).json<IssueView>().settings.saved?.guidance).toBe('Siga o estilo');
    expect((await s.write('PUT', String(saved.headers.etag), { ...input, delivery_mode: 'pr' })).json<IssueSettingsSaved>().settings.saved?.revision).toBe(2);
  });

  it('records the issue number in the History context of the saved settings, so the Histórico can say "#31 · Ajustes da issue salvos"', async () => {
    const s = await opened();
    const input: IssueSettingsInput = { ...none, guidance: 'Siga o estilo' };
    expect((await s.write('PUT', await s.etag(), input)).statusCode).toBe(200);
    const event = s.f.storage.getEvents({}).items.find(item => item.eventType === 'issue.settings-updated');
    expect(event?.context?.issueNumber).toBe(31);
  });

  it('answers a repeated command with the original receipt, and refuses the same key with another body', async () => {
    const s = await opened();
    const etag = await s.etag(); const key = randomUUID();
    const input = { ...none, guidance: 'a' };
    const first = await s.write('PUT', etag, input, key);
    const replay = await s.write('PUT', etag, input, key);
    expect(replay.statusCode).toBe(200);
    expect(replay.json<IssueSettingsSaved>().operation_id).toBe(first.json<IssueSettingsSaved>().operation_id);
    expect(replay.json<IssueSettingsSaved>().receipt).toEqual(first.json<IssueSettingsSaved>().receipt);
    expect((await s.get()).json<IssueView>().settings.saved?.revision).toBe(1);
    expect((await s.write('PUT', etag, { ...input, guidance: 'b' }, key)).statusCode).toBe(409);
  });

  it('removes the settings with DELETE, which is a successful no-op when there are none', async () => {
    const s = await opened();
    await s.write('PUT', await s.etag(), { ...none, guidance: 'a' });
    const removed = await s.write('DELETE', await s.etag());
    expect(removed.statusCode).toBe(200);
    expect(removed.json<IssueSettingsSaved>().settings.saved).toBeNull();
    expect((await s.get()).json<IssueView>().adjusted).toBe(false);
    const again = await s.write('DELETE', await s.etag());
    expect(again.statusCode).toBe(200);
    expect(again.json<IssueSettingsSaved>().settings.saved).toBeNull();
    expect((await s.write('DELETE', '"stale"')).statusCode).toBe(409);
  });

  it('rejects a profile of the wrong role', async () => {
    const s = await opened();
    const refused = await s.write('PUT', await s.etag(), { ...none, reviewer_profile_id: s.f.profile.id });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ code: 'PROFILE_TYPE_MISMATCH' });
    expect((await s.get()).json<IssueView>().settings.saved).toBeNull();
  });

  it('keeps the settings across a restart and when the issue closes, but makes them read-only', async () => {
    const s = await opened();
    await s.write('PUT', await s.etag(), { ...none, delivery_mode: 'pr', guidance: 'fica' });
    s.issues.get('I_a1')!.state = 'CLOSED';
    await s.board.sync(s.alphaId);
    const closed = (await s.get()).json<IssueView>();
    expect(closed.settings).toMatchObject({ editable: false, locked_reason: 'not_executable', saved: { delivery_mode: 'pr', guidance: 'fica' } });
    expect((await s.write('PUT', await s.etag(), none)).json()).toMatchObject({ code: 'ISSUE_NOT_EXECUTABLE' });
    // The database is the only place the settings live: a new connection after the controller closed sees them.
    s.f.storage.close();
    const reopened = openStorage({ dataDirectory: s.f.directory });
    try { expect(reopened.getIssueSettings(s.alphaId, 'I_a1').saved).toMatchObject({ delivery_mode: 'pr', guidance: 'fica', revision: 1 }); } finally { reopened.close(); }
  });

  it('shows a deleted profile as a warning in the settings', async () => {
    const s = await opened();
    const created = s.f.storage.saveSettings({ operationId: randomUUID(), expectedRevision: s.f.storage.getGlobalConfiguration().etag,
      body: { changes: {}, profile_changes: [{ action: 'create', profile: { name: 'Temporário', profile_type: 'implementer', executor: 'maestri-omp', provider: 'provider', model: 'model', effort: 'high', guidance: '' } }] }, changes: {} });
    expect(created.state).toBe('succeeded');
    const temp = s.f.storage.getGlobalConfiguration().view.profiles.find(profile => profile.name === 'Temporário')!;
    await s.write('PUT', await s.etag(), { ...none, implementer_profile_id: temp.id });
    const changes: ProfileChanges = [{ action: 'delete', id: temp.id }];
    s.f.storage.saveSettings({ operationId: randomUUID(), expectedRevision: s.f.storage.getGlobalConfiguration().etag, body: { changes: {}, profile_changes: changes }, changes: {} });
    const view = (await s.get()).json<IssueView>();
    expect(view.settings.warnings).toEqual([{ code: 'PROFILE_DELETED', role: 'implementer', profile_id: temp.id, profile_name: 'Temporário' }]);
    expect(view.settings.profiles.implementer.map(profile => profile.id)).not.toContain(temp.id);
    expect(view.settings.saved?.implementer_profile_id).toBe(temp.id);
  });

  it('keeps the settings read-only while an attempt of the issue runs', async () => {
    const { f } = await world();
    const board = dispatchBoard(f, { now });
    f.pipeline = createPipeline({ ...f.dependencies, github: f.github, board, now });
    await board.tick();
    await step(board, 16_000);
    await f.pipeline.tick(); await f.pipeline.drain();
    const attempt = f.storage.listAttempts({ result: 'active', limit: '1' }).items[0]!;
    const view = board.issue(attempt.projectId, attempt.issueId).view;
    expect(view).toMatchObject({ last_attempt: { id: attempt.id, active: true }, settings: { editable: false, locked_reason: 'attempt_active' } });
    expect(() => board.changeIssueSettings(attempt.projectId, attempt.issueId, none, randomUUID(), view.settings.etag)).toThrow(expect.objectContaining({ code: 'ISSUE_ATTEMPT_ACTIVE' }));
    expect(() => board.changeIssueSettings(attempt.projectId, attempt.issueId, null, randomUUID(), view.settings.etag)).toThrow(expect.objectContaining({ code: 'ISSUE_ATTEMPT_ACTIVE' }));
  });
});

function graphqlCost(query: string): number {
  const stack: { first: number | null; requests: number }[] = [{ first: null, requests: 0 }];
  let index = 0; let pending: number | null = null;
  const identifier = /^[A-Za-z_][A-Za-z0-9_]*/;
  while (index < query.length) {
    const char = query[index]!;
    if (char === '(') {
      let depth = 0; let end = index;
      for (; end < query.length; end++) { if (query[end] === '(') depth++; if (query[end] === ')' && --depth === 0) break; }
      const first = /\b(?:first|last):\s*(\d+)/.exec(query.slice(index, end + 1));
      pending = first ? Number(first[1]) : null; index = end + 1; continue;
    }
    if (char === '{') { stack.push({ first: pending, requests: 0 }); pending = null; index++; continue; }
    if (char === '}') {
      const frame = stack.pop()!;
      const own = frame.first === null ? frame.requests : 1 + frame.first * frame.requests;
      stack[stack.length - 1]!.requests += frame.first === null ? frame.requests : own;
      index++; continue;
    }
    const word = identifier.exec(query.slice(index));
    if (word) { pending = null; index += word[0].length; continue; }
    index++;
  }
  return Math.max(1, Math.round(stack[0]!.requests / 100));
}

describe('leitura incremental do Quadro', () => {
  const emptyPage = { hasNextPage: false, endCursor: null };
  const http = (body: unknown) => ({ exitCode: 0, stdout: `HTTP/2.0 200 OK\r\ncontent-type: application/json\r\n\r\n${JSON.stringify(body)}` });

  it('AC-1: an unchanged board sync cycle costs at most 1 GraphQL point', async () => {
    const { f } = await world({ automation: false });
    const queries: string[] = [];
    const issueNode = { __typename: 'Issue', id: 'I_test', number: 17, title: 'Executable issue', body: '## Objetivo\nX\n## Critérios de aceite\n- A', state: 'OPEN',
      url: `${f.issue.repository.url}/issues/17`, updatedAt: '2026-12-08T00:00:00Z',
      repository: { id: f.issue.repository.id, name: f.issue.repository.name, owner: f.issue.repository.owner, url: f.issue.repository.url, defaultBranchRef: { name: 'main' }, isPrivate: true, isArchived: false },
      assignees: { nodes: [{ id: 'ACCOUNT_test', login: 'test-user' }], pageInfo: emptyPage },
      labels: { nodes: [{ name: 'ready-for-agent' }], pageInfo: emptyPage },
      blockedBy: { nodes: [], pageInfo: emptyPage }, subIssuesSummary: { total: 0, completed: 0 }, parent: null };
    const itemNode = { id: 'ITEM_test', isArchived: false, updatedAt: '2026-12-08T00:00:00Z',
      status: { optionId: STATUS.ready, field: { id: STATUS.fieldId } }, content: issueNode };
    const github = createGitHub({
      context: { kind: 'gh_config', cwd: f.directory, executable: 'gh' },
      runnerFactory: () => async (input) => {
        const { query } = JSON.parse(input) as { query: string };
        queries.push(query);
        if (query.startsWith('query FactoryProjectFields')) return http({ data: { node: { fields: { nodes: [{ __typename: 'ProjectV2SingleSelectField', id: STATUS.fieldId, name: 'Status',
          options: [{ id: 'BACKLOG', name: 'Backlog' }, { id: 'READY', name: 'Ready' }, { id: 'PROGRESS', name: 'In progress' }, { id: 'REVIEW', name: 'In review' }, { id: 'DELIVERED', name: 'Done' }] }], pageInfo: emptyPage } } } });
        if (query.startsWith('query FactoryProject(')) return http({ data: { node: { ...f.project.project, __typename: 'ProjectV2', owner: { ...f.project.project.owner, __typename: 'Organization' } } } });
        if (query.startsWith('query FactoryBoardItemsProbe')) return http({ data: { node: { items: { nodes: [{ ...itemNode, content: { __typename: 'Issue', id: 'I_test', updatedAt: '2026-12-08T00:00:00Z' } }], pageInfo: emptyPage } } } });
        if (query.startsWith('query FactoryIssueBriefComments')) return http({ data: { node: { __typename: 'Issue', id: 'I_test', comments: { nodes: [], pageInfo: { hasPreviousPage: false } } } } });
        return http({ data: { node: { items: { nodes: [itemNode], pageInfo: emptyPage } } } });
      },
    });
    const board = createBoard({ storage: f.storage, github, now, tickMs: 2_147_483_647 });
    const stream = board.presence.open({ view: 'board', projectId: f.projectId, visible: true });
    await board.tick();
    expect(board.view(f.projectId).columns.ready).toHaveLength(1);
    queries.length = 0;

    await step(board, 65_000);
    const totalCost = queries.reduce((sum, query) => sum + graphqlCost(query), 0);
    expect(queries.length).toBe(1);
    expect(totalCost).toBeLessThanOrEqual(1);
    stream.close(); board.close();
  });

  it('AC-6: after a restart, the first sync performs a full read because in-memory state starts empty', async () => {
    const { f } = await world({ automation: true, seeds: [
      { id: 'I_test', number: 17, item: 'ITEM_test', project: 'PVT_test', updatedAt: '2026-12-08T00:00:00Z' },
    ] });
    const first = dispatchBoard(f, { now });
    await first.tick();
    expect(first.view(f.projectId).columns.ready).toHaveLength(1);
    first.close();

    const restarted = dispatchBoard(f, { now });
    expect(restarted.view(f.projectId).sync.state).toBe('never');
    await restarted.tick();
    expect(restarted.github.listBoardItems).toHaveBeenCalledWith('PVT_test', { comments: false });
    expect(restarted.view(f.projectId).columns.ready).toHaveLength(1);
    restarted.close();
  });

  it('AC-2: when one issue changes, only that issue is re-read in full while the rest come from memory', async () => {
    const { f, issues, items } = await world({ automation: true, seeds: [
      { id: 'I_1', number: 101, item: 'ITEM_1', project: 'PVT_test', updatedAt: '2026-12-08T00:00:00Z' },
      { id: 'I_2', number: 102, item: 'ITEM_2', project: 'PVT_test', updatedAt: '2026-12-08T00:00:00Z' },
      { id: 'I_3', number: 103, item: 'ITEM_3', project: 'PVT_test', updatedAt: '2026-12-08T00:00:00Z' },
    ] });
    const board = dispatchBoard(f, { now });
    await board.tick();
    board.github.listBoardItems.mockClear();
    board.github.getBoardIssue.mockClear();

    const edited = issues.get('I_2')! as IssueContext & { updatedAt?: string };
    edited.title = 'Issue 102 edited';
    edited.assignees = [];
    edited.updatedAt = '2026-12-08T00:01:00Z';

    await step(board, 16_000);
    expect(board.github.listBoardItems.mock.calls.filter(([id]) => id === 'PVT_test')).toEqual([['PVT_test', { probe: true }]]);
    expect(board.github.getBoardIssue.mock.calls).toEqual([['I_2']]);
    const ready = board.view(f.projectId).columns.ready;
    expect(ready.map(card => card.number)).toEqual([101, 102, 103]);
    expect(ready.find(card => card.number === 102)).toMatchObject({ title: 'Issue 102 edited', situation: { code: 'available' } });

    // Moving a card on the Project (Status/itemUpdatedAt change only, Issue.updatedAt unchanged) uses memory with zero issue reads.
    board.github.listBoardItems.mockClear();
    board.github.getBoardIssue.mockClear();
    issues.get('I_1')!.memberships[0]!.statusValues[0]!.optionId = STATUS.backlog;
    (items.get('PVT_test')![0]! as ProjectItem & { itemUpdatedAt?: string }).itemUpdatedAt = '2026-12-08T00:02:00Z';
    await step(board, 16_000);
    expect(board.github.listBoardItems.mock.calls.filter(([id]) => id === 'PVT_test')).toEqual([['PVT_test', { probe: true }]]);
    expect(board.github.getBoardIssue).not.toHaveBeenCalled();
    expect(board.view(f.projectId).columns.backlog.map(card => card.number)).toEqual([101]);
    board.close();
  });

  it('AC-3: a new ## Agent Brief comment appears on the Board on the next sync cycle after the change', async () => {
    const { f, issues } = await world({ automation: true, seeds: [
      { id: 'I_brief', number: 110, item: 'ITEM_brief', project: 'PVT_test', status: STATUS.backlog, body: 'Sem critérios.', labels: ['ready-for-agent'], updatedAt: '2026-12-08T00:00:00Z', comments: [] },
    ] });
    const board = dispatchBoard(f, { now });
    await board.tick();
    expect(board.view(f.projectId).columns.backlog[0]!.situation.code).toBe('missing_criteria');

    const issue = issues.get('I_brief')! as IssueContext & { updatedAt?: string };
    issue.comments.push({ id: 'C_brief', url: 'https://github.com/test-org/repo/issues/110#issuecomment-1',
      body: '## Agent Brief\n\n**Summary:** Fazer.\n\n**Acceptance criteria:**\n- [ ] Entrega válida', author: { login: 'test-user' }, updatedAt: '2026-12-08T00:01:00Z', authorAssociation: 'OWNER' });
    issue.updatedAt = '2026-12-08T00:01:00Z';

    await step(board, 16_000);
    expect(board.view(f.projectId).columns.backlog[0]!.situation.code).toBe('mine_available');
    expect(board.issue(f.projectId, 'I_brief').view).toMatchObject({ criteria_valid: true, criteria: [{ id: 'ac-1', text: 'Entrega válida' }] });
    board.close();
  });

  it('AC-4: only open ready-for-agent issues have their comments read, whatever their body: the Agent Brief prevails over it', async () => {
    const { f, issues } = await world({ automation: true, seeds: [
      { id: 'I_triage', number: 120, item: 'ITEM_120', project: 'PVT_test', status: STATUS.backlog, body: 'Sem critérios.', labels: ['needs-triage'], updatedAt: '2026-12-08T00:00:00Z' },
      { id: 'I_human', number: 121, item: 'ITEM_121', project: 'PVT_test', status: STATUS.backlog, body: 'Sem critérios.', labels: ['ready-for-human'], updatedAt: '2026-12-08T00:00:00Z' },
      { id: 'I_unlabeled', number: 122, item: 'ITEM_122', project: 'PVT_test', status: STATUS.backlog, body: 'Sem critérios.', labels: [], updatedAt: '2026-12-08T00:00:00Z' },
      { id: 'I_body_ok', number: 123, item: 'ITEM_123', project: 'PVT_test', status: STATUS.backlog, labels: ['ready-for-agent'], updatedAt: '2026-12-08T00:00:00Z' },
      { id: 'I_need_brief', number: 124, item: 'ITEM_124', project: 'PVT_test', status: STATUS.backlog, body: 'Sem critérios.', labels: ['ready-for-agent'], updatedAt: '2026-12-08T00:00:00Z' },
    ] });
    const board = dispatchBoard(f, { now });
    await board.tick();
    expect(board.github.getIssueAgentBrief.mock.calls).toEqual([['I_body_ok'], ['I_need_brief']]);

    board.github.getIssueAgentBrief.mockClear();
    board.github.getBoardIssue.mockClear();
    for (const id of ['I_triage', 'I_human', 'I_unlabeled', 'I_body_ok', 'I_need_brief']) {
      (issues.get(id)! as IssueContext & { updatedAt?: string }).updatedAt = '2026-12-08T00:01:00Z';
    }
    await step(board, 16_000);
    expect(board.github.getBoardIssue).toHaveBeenCalledTimes(5);
    expect(board.github.getIssueAgentBrief.mock.calls).toEqual([['I_body_ok'], ['I_need_brief']]);
    board.close();
  });

  it('AC-5: without changes the sync interval grows up to 60 s, and a change or an operator action on the Board returns it to default', async () => {
    const { f, issues } = await world({ automation: true, seeds: [
      { id: 'I_test', number: 17, item: 'ITEM_test', project: 'PVT_test', status: STATUS.backlog, assignees: [], updatedAt: '2026-12-08T00:00:00Z' },
    ] });
    const board = dispatchBoard(f, { now });
    const calls = () => board.github.listBoardItems.mock.calls.filter(([id]) => id === 'PVT_test').length;
    await board.tick();

    // Advance unchanged cycles until the adaptive interval reaches 60 s.
    for (const ms of [16_000, 16_000, 31_000, 61_000]) await step(board, ms);
    board.github.listBoardItems.mockClear();
    await step(board, 16_000); expect(calls()).toBe(0);
    await step(board, 30_000); expect(calls()).toBe(0);
    await step(board, 15_000); expect(calls()).toBe(1);
    // Stays capped at 60 s.
    board.github.listBoardItems.mockClear();
    await step(board, 59_000); expect(calls()).toBe(0);
    await step(board, 2_000); expect(calls()).toBe(1);

    // A change on the Project brings the interval back to default (15 s).
    (issues.get('I_test')! as IssueContext & { updatedAt?: string }).updatedAt = '2026-12-08T00:01:00Z';
    await step(board, 61_000);
    board.github.listBoardItems.mockClear();
    await step(board, 16_000); expect(calls()).toBe(1);

    // Grow again to 60 s, then act as operator (Ajustes da issue) -> interval returns to default (15 s).
    for (const ms of [16_000, 16_000, 31_000, 61_000]) await step(board, ms);
    board.github.listBoardItems.mockClear();
    await step(board, 16_000); expect(calls()).toBe(0);
    await step(board, 45_000); expect(calls()).toBe(1);

    const etag = board.issue(f.projectId, 'I_test').view.settings.etag;
    board.changeIssueSettings(f.projectId, 'I_test', { delivery_mode: 'icr', implementer_profile_id: null, reviewer_profile_id: null, delivery_branch: null, guidance: 'Foco' }, randomUUID(), etag);
    board.github.listBoardItems.mockClear();
    await step(board, 16_000); expect(calls()).toBe(1);

    // Grow again to 60 s, then explicit Sincronizar -> interval returns to default (15 s).
    for (const ms of [16_000, 16_000, 31_000, 61_000]) await step(board, ms);
    await board.sync(f.projectId);
    board.github.listBoardItems.mockClear();
    await step(board, 16_000); expect(calls()).toBe(1);
    board.close();
  });

  it('AC-7: lanes, seals, and Board actions match a full read for the same Project state', async () => {
    const link = (number: number) => `https://github.com/test-org/repo/issues/${number}`;
    const mapChild = (number: number, state: 'OPEN' | 'CLOSED', type: string): MapChild =>
      ({ id: `I_mc${number}`, number, title: `Map ticket ${number}`, url: link(number), state, labels: [`wayfinder:${type}`], assignees: [], blockers: [] });
    const seeds: Seed[] = [
      { id: 'I_triage', number: 201, item: 'ITEM_201', project: 'PVT_test', status: STATUS.backlog, labels: ['needs-triage'], updatedAt: '2026-12-08T00:00:00Z' },
      { id: 'I_human', number: 202, item: 'ITEM_202', project: 'PVT_test', status: STATUS.ready, labels: ['ready-for-human'], updatedAt: '2026-12-08T00:00:00Z' },
      { id: 'I_wont', number: 203, item: 'ITEM_203', project: 'PVT_test', status: STATUS.backlog, labels: ['wontfix'], updatedAt: '2026-12-08T00:00:00Z' },
      { id: 'I_map', number: 204, item: 'ITEM_204', project: 'PVT_test', status: STATUS.backlog, labels: ['wayfinder:map'], body: `## Destination\nGo\n\n## Decisions so far\n- [Map ticket 1](${link(1)}): Done`, updatedAt: '2026-12-08T00:00:00Z' },
      { id: 'I_spec', number: 205, item: 'ITEM_205', project: 'PVT_test', status: STATUS.ready, labels: ['ready-for-agent'], subIssues: { total: 2, completed: 0 }, updatedAt: '2026-12-08T00:00:00Z' },
      { id: 'I_child', number: 206, item: 'ITEM_206', project: 'PVT_test', status: STATUS.backlog, labels: ['ready-for-agent'], parentNumber: 205, body: 'Sem critérios.', updatedAt: '2026-12-08T00:00:00Z' },
      { id: 'I_mate', number: 207, item: 'ITEM_207', project: 'PVT_test', status: STATUS.backlog, labels: ['ready-for-agent'], assignees: ['COLEGA'], updatedAt: '2026-12-08T00:00:00Z' },
      { id: 'I_done', number: 208, item: 'ITEM_208', project: 'PVT_test', status: STATUS.done, labels: ['ready-for-agent'], updatedAt: '2026-12-08T00:00:00Z' },
    ];
    const { f, issues, items } = await world({ automation: true, seeds });
    items.get('PVT_test')!.push({ id: 'ITEM_draft', archived: false, kind: 'draft', contentId: null, title: 'Draft note', url: null, executable: false, status: { fieldId: STATUS.fieldId, optionId: STATUS.backlog } });
    const mapChildren = new Map<string, readonly MapChild[]>([['I_map', [mapChild(1, 'CLOSED', 'research'), mapChild(2, 'OPEN', 'grilling')]]]);

    const incremental = dispatchBoard(f, { now, mapChildren });
    await incremental.tick();

    // Apply multiple changes across cycles: add an Agent Brief to I_child, move I_triage to Ready, change I_mate assignee.
    const child = issues.get('I_child')! as IssueContext & { updatedAt?: string };
    child.comments.push({ id: 'C_206', url: `${link(206)}#issuecomment-1`,
      body: '## Agent Brief\n\n**Summary:** Implementar.\n\n**Acceptance criteria:**\n- [ ] Critério 1', author: { login: 'test-user' }, updatedAt: '2026-12-08T00:01:00Z', authorAssociation: 'OWNER' });
    child.updatedAt = '2026-12-08T00:01:00Z';
    issues.get('I_triage')!.memberships[0]!.statusValues[0]!.optionId = STATUS.ready;
    (items.get('PVT_test')![0]! as ProjectItem & { itemUpdatedAt?: string }).itemUpdatedAt = '2026-12-08T00:01:00Z';

    await step(incremental, 16_000);
    incremental.view(f.projectId, { done: '20' });
    await vi.waitFor(() => expect(incremental.view(f.projectId, { done: '20' }).done.loaded).toBe(true));

    const incView = incremental.view(f.projectId, { done: '20' });
    const stripCursor = ({ event_cursor: _ec, ...rest }: IssueView) => rest;
    const incIssues = ['I_triage', 'I_human', 'I_map', 'I_spec', 'I_child', 'I_mate', 'I_done'].map(id => stripCursor(incremental.issue(f.projectId, id).view));
    incremental.close();

    const full = dispatchBoard(f, { now, mapChildren });
    await full.sync(f.projectId, { done: '20' });
    const fullView = full.view(f.projectId, { done: '20' });
    const fullIssues = ['I_triage', 'I_human', 'I_map', 'I_spec', 'I_child', 'I_mate', 'I_done'].map(id => stripCursor(full.issue(f.projectId, id).view));
    full.close();

    expect(incView.columns).toEqual(fullView.columns);
    expect(incView.done.cards).toEqual(fullView.done.cards);
    expect(incIssues).toEqual(fullIssues);
  });

  it('AC-7: closing a blocker or a sub-issue, which GitHub does not stamp on the neighbors, still leaves the incremental read equal to a full one', async () => {
    const stamp = '2026-12-08T00:00:00Z'; const later = '2026-12-08T00:05:00Z';
    const link = (number: number) => `https://github.com/test-org/repo/issues/${number}`;
    const kid = (number: number, state: 'OPEN' | 'CLOSED'): MapChild => ({ id: `I_kid${number}`, number, title: `Issue ${number}`, url: link(number), state, labels: [], assignees: [], blockers: [] });
    const { f, issues } = await world({ automation: true, seeds: [
      { id: 'I_blocker', number: 301, item: 'ITEM_301', project: 'PVT_test', status: STATUS.backlog, labels: ['ready-for-agent'], updatedAt: stamp },
      { id: 'I_dep', number: 302, item: 'ITEM_302', project: 'PVT_test', status: STATUS.backlog, labels: ['ready-for-agent'], updatedAt: stamp,
        blockers: [{ id: 'I_blocker', number: 301, url: link(301), title: 'Issue 301', state: 'OPEN' }] },
      { id: 'I_spec', number: 303, item: 'ITEM_303', project: 'PVT_test', status: STATUS.ready, labels: ['ready-for-agent'], subIssues: { total: 2, completed: 0 }, updatedAt: stamp },
      { id: 'I_kid304', number: 304, item: 'ITEM_304', project: 'PVT_test', status: STATUS.backlog, labels: ['ready-for-agent'], parentNumber: 303, updatedAt: stamp },
    ] });

    const children = new Map<string, readonly MapChild[]>([['I_spec', [kid(304, 'OPEN'), kid(305, 'OPEN')]]]);
    const incremental = dispatchBoard(f, { now, mapChildren: children });
    await incremental.tick();
    expect(incremental.view(f.projectId).columns.backlog.find(card => card.number === 302)!.situation.code).toBe('blocked');

    // The blocker and one sub-issue close and leave the open columns; the issues they touch keep their `updatedAt`.
    for (const id of ['I_blocker', 'I_kid304']) {
      const closed = issues.get(id)! as IssueContext & { updatedAt?: string };
      closed.state = 'CLOSED'; closed.updatedAt = later; closed.memberships[0]!.statusValues[0]!.optionId = STATUS.done;
    }
    issues.get('I_dep')!.blockers[0]!.state = 'CLOSED';
    (issues.get('I_spec')! as IssueContext & IssueRelations).subIssues = { total: 2, completed: 1 };
    children.set('I_spec', [kid(304, 'CLOSED'), kid(305, 'OPEN')]);

    await step(incremental, 16_000);
    const seen = incremental.view(f.projectId);
    incremental.close();
    const full = dispatchBoard(f, { now, mapChildren: children });
    await full.sync(f.projectId);
    const fresh = full.view(f.projectId);
    full.close();

    expect(seen.columns).toEqual(fresh.columns);
    expect(seen.columns.backlog.find(card => card.number === 302)!.situation.code).toBe('mine_available');
    expect(seen.columns.ready.find(card => card.number === 303)!.spec).toMatchObject({ closed: 1, total: 2, tickets: [{ number: 304, closed: true }, { number: 305, closed: false }] });
  });
});

describe('Iniciar projeto: a card knows whether the project has issues', () => {
  it('AC-2: the fact comes from the snapshot the sync filled, never from GitHub: unknown before the first sync, false for an empty project, true for issues only in Done', async () => {
    const empty = await world({ automation: false, seeds: [{ id: 'I_a1', number: 31, item: 'ITEM_a1', project: 'PVT_alpha' }] });
    const emptyBoard = dispatchBoard(empty.f, { now });
    expect(emptyBoard.hasIssues(empty.f.projectId)).toBeNull();
    expect(emptyBoard.github.listBoardItems).not.toHaveBeenCalled();
    expect(emptyBoard.github.countProjectIssues).not.toHaveBeenCalled();
    await emptyBoard.sync(empty.f.projectId);
    expect(emptyBoard.hasIssues(empty.f.projectId)).toBe(false);
    const reads = emptyBoard.github.listBoardItems.mock.calls.length;
    expect(emptyBoard.hasIssues(empty.f.projectId)).toBe(false);
    expect(emptyBoard.github.listBoardItems.mock.calls.length).toBe(reads);

    const onlyDone = await world({ automation: false, seeds: [{ id: 'I_d', number: 40, item: 'ITEM_d', project: 'PVT_test', status: STATUS.done }] });
    const doneBoard = dispatchBoard(onlyDone.f, { now });
    await doneBoard.sync(onlyDone.f.projectId);
    expect(doneBoard.view(onlyDone.f.projectId).columns.backlog).toHaveLength(0);
    expect(doneBoard.hasIssues(onlyDone.f.projectId)).toBe(true);

    const filled = await world({ automation: false });
    const filledBoard = dispatchBoard(filled.f, { now });
    await filledBoard.sync(filled.f.projectId);
    expect(filledBoard.hasIssues(filled.f.projectId)).toBe(true);
    expect(filledBoard.github.countProjectIssues).not.toHaveBeenCalled();
  });

  it('AC-2: GET /api/v1/projects never reads GitHub: has_issues is null until a sync, then comes from the snapshot', async () => {
    const s = await server({ automation: false });
    const github = s.f.github as unknown as { countProjectIssues: ReturnType<typeof vi.fn> };
    const hasIssues = async () => Object.fromEntries((await s.app.inject({ url: '/api/v1/projects', headers: s.headers })).json<{ items: { id: string; has_issues: boolean | null }[] }>().items.map(item => [item.id, item.has_issues]));
    expect(await hasIssues()).toEqual({ [s.f.projectId]: null, [s.alphaId]: null });
    expect(s.listBoardItems).not.toHaveBeenCalled();
    expect(github.countProjectIssues).not.toHaveBeenCalled();
    await s.board.sync(s.f.projectId);
    const calls = s.listBoardItems.mock.calls.length;
    expect(await hasIssues()).toEqual({ [s.f.projectId]: true, [s.alphaId]: null });
    expect(s.listBoardItems).toHaveBeenCalledTimes(calls);
  });
});
