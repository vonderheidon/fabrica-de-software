import type { BoardItem, GitHubQueryResult, MapChildren, ProjectConfiguration } from '#contracts';
import { OperationError } from '../storage/index.js';
import { matchesObservedV3StatusMapping } from '../projects/index.js';
import { assess, orderWithinProject } from './situation.js';
import { createPresence, type Presence } from './presence.js';
import { fingerprintOf, hasActiveAttempt, pollingIntervalMs, projectList, ruleOf, type BoardContext, type Mapping, type Snapshot } from './context.js';

const MINIMUM_PAUSED_INTERVAL_MS = 60_000;
/** A request for Done keeps the column in the reads of its project for this long; each new request renews it, so two tabs in different states do not flip it. */
const DONE_INTEREST_MS = 10 * 60_000;
/** GitHub's Project query and issue state are eventually consistent: a read right after an attempt ends is confirmed by one more read after this delay. */
const CONFIRMATION_DELAY_MS = 10_000;
export interface SyncScope { queue: boolean; done: boolean }

/** The sync policy: GitHub is read only by the controller, only when a project is due, and never while the pipeline is paused with no screen watching. */
export function createSync(ctx: BoardContext, tickMs: number) {
  const { storage, github, now, logFailure, snapshots, run } = ctx;
  const reads = new Map<string, { promise: Promise<void>; queue: boolean; done: boolean }>();
  const dueAtMs = new Map<string, number>();
  /** Until when each project's Done column is wanted by a recent request. */
  const doneInterestUntilMs = new Map<string, number>();
  /** Projects whose snapshot must be refreshed before the next automatic start, after an attempt ended. */
  const awaiting = new Set<string>();
  /** When the one confirmation read of each project is due, after the read that followed the end of an attempt. */
  const confirmations = new Map<string, number>();
  const presence: Presence = createPresence(now);
  let wasActive = false;
  let finishedPending = false;
  let ticking: Promise<void> | null = null;

  /** Notices the end of an attempt, wherever it is seen first: the next start waits for a fresh read of the queue. */
  function observeAttempt(): boolean {
    const active = hasActiveAttempt(storage);
    if (wasActive && !active) finishedPending = true;
    wasActive = active;
    return active;
  }

  function recordCycles(project: { id: string }, configuration: ProjectConfiguration, mapping: Mapping, items: readonly BoardItem[], previous: readonly BoardItem[]): void {
    const rule = ruleOf(ctx, configuration, mapping);
    if (!rule.accountId || !rule.repositoryId) return;
    const accountId = rule.accountId; const repositoryId = rule.repositoryId;
    const present = new Set(items.map(item => item.contentId));
    const vanished = previous.filter(item => item.kind === 'issue' && item.contentId && !present.has(item.contentId));
    const issues = orderWithinProject(items.map(item => assess(item, rule)).filter(card => card.kind === 'issue' && card.issueId !== null && !card.incomplete), configuration.queue_order.use_board_position);
    const observations = [...issues.map(card => {
      const cycle = storage.getQueueCycle(accountId, project.id, card.issueId!);
      const prior = cycle?.consumedAttemptId ? cycle.consumedAttemptId : (!cycle || cycle.cycleNumber === 1) ? storage.getLatestIssueAttempt(repositoryId, card.issueId!)?.id ?? null : null;
      return { accountId, projectId: project.id, issueId: card.issueId!, ready: card.ready, eligible: card.ready && card.eligible, existingAttemptId: prior };
    }),
    // An issue that left the open columns (Done, removed) has left Ready: a later return opens a new cycle.
    ...vanished.map(item => ({ accountId, projectId: project.id, issueId: item.contentId!, ready: false, eligible: false, existingAttemptId: null }))];
    storage.recordQueueObservations(observations);
  }

  /**
   * A read that did not complete. A project the dispatch was waiting on stops blocking the others: its old cards are ignored (`stale`)
   * until a read succeeds, so one failing project never halts the rotation.
   */
  function failed(projectId: string, snapshot: Snapshot): void {
    if (awaiting.delete(projectId)) snapshot.stale = true;
  }

  /** Reads what GitHub says about one project and replaces the snapshot only with a complete answer. */
  async function read(projectId: string, scope: SyncScope): Promise<void> {
    const project = projectList(storage).find(entry => entry.id === projectId);
    if (!project) { snapshots.delete(projectId); return; }
    const configuration = storage.getConfiguration(projectId).view.configuration;
    const mapping = configuration.github_project;
    const snapshot = snapshots.get(projectId) ?? { revision: 0, fingerprint: '', items: [], done: null, maps: new Map<string, MapChildren>(), syncedAtMs: null, state: 'unavailable' as const, retryAtMs: null, mappingValid: false, stale: false };
    snapshots.set(projectId, snapshot);
    if (!mapping) { snapshot.state = 'unavailable'; snapshot.mappingValid = false; awaiting.delete(projectId); return; }
    const [items, details, done] = await Promise.all([
      scope.queue ? github.listBoardItems(mapping.id) : null, scope.queue ? github.getProject(mapping.id) : null,
      scope.done ? github.listBoardItems(mapping.id, { done: true }) : null,
    ]).catch((error: unknown) => { failed(projectId, snapshot); throw error; });
    if (run.closed || snapshots.get(projectId) !== snapshot) return;
    const results: GitHubQueryResult<unknown>[] = [];
    for (const result of [items, details, done]) if (result) results.push(result);
    // The sub-issues of the open maps come with the same sync, one read per map, only when the open columns were read.
    const maps = new Map<string, MapChildren>();
    if (items?.data && !results.some(result => result.state !== 'complete')) {
      const rule = ruleOf(ctx, configuration, mapping);
      for (const item of items.data) {
        if (item.kind !== 'issue' || item.contentId === null || assess(item, rule).place.lane !== 'maps') continue;
        const read = await github.listMapChildren(item.contentId).catch((error: unknown) => { failed(projectId, snapshot); throw error; });
        results.push(read);
        if (!read.data) break;
        maps.set(item.contentId, read.data);
      }
      if (run.closed || snapshots.get(projectId) !== snapshot) return;
    }
    const limited = results.find(result => result.state === 'rate_limited');
    const incomplete = results.find(result => result.state !== 'complete' || result.data === null);
    const retryAtMs = Math.max(0, ...results.map(result => result.retryAtMs ?? 0)) || null;
    if (limited) run.blockedUntilMs = Math.max(run.blockedUntilMs, retryAtMs ?? now() + pollingIntervalMs(ctx));
    if (incomplete) {
      snapshot.state = limited ? 'rate_limited' : incomplete.state === 'partial' ? 'partial' : 'unavailable';
      snapshot.retryAtMs = limited ? run.blockedUntilMs : retryAtMs;
      failed(projectId, snapshot);
      return;
    }
    const previousItems = snapshot.items;
    if (items && details?.data) { snapshot.mappingValid = matchesObservedV3StatusMapping(mapping, details.data); snapshot.items = items.data ?? []; snapshot.maps = maps; }
    if (done?.data) snapshot.done = done.data;
    snapshot.state = 'synced'; snapshot.retryAtMs = null; snapshot.syncedAtMs = now();
    if (items) snapshot.stale = false;
    if (items && snapshot.mappingValid) recordCycles(project, configuration, mapping, snapshot.items, previousItems);
    awaiting.delete(projectId);
    const fingerprint = fingerprintOf([snapshot.items, snapshot.done, snapshot.mappingValid, [...snapshot.maps]]);
    if (fingerprint === snapshot.fingerprint) return;
    snapshot.fingerprint = fingerprint; snapshot.revision += 1;
    storage.recordBoardUpdate(projectId);
  }
  /** One read per project at a time; callers that arrive meanwhile share it. */
  function sync(projectId: string, scope: SyncScope): Promise<void> {
    const pending = reads.get(projectId);
    if (pending && (!scope.queue || pending.queue) && (!scope.done || pending.done)) return pending.promise;
    // A read in flight with another scope finishes first; the missing part is read after it.
    const current = (pending ? pending.promise.catch(() => undefined) : Promise.resolve()).then(() => read(projectId, scope))
      .finally(() => { if (reads.get(projectId)?.promise === current) reads.delete(projectId); });
    reads.set(projectId, { promise: current, ...scope });
    return current;
  }
  /** Done is read only while a recent request wanted it. Returns whether the interest had lapsed, so the caller knows the column may be stale. */
  function wantDone(projectId: string): boolean {
    const t = now();
    const lapsed = (doneInterestUntilMs.get(projectId) ?? 0) <= t;
    doneInterestUntilMs.set(projectId, t + DONE_INTEREST_MS);
    return lapsed;
  }
  /** The scope a refresh of the project reads: the open columns, and Done while a request wanted it recently. */
  const scopeOf = (projectId: string): SyncScope => ({ queue: true, done: (doneInterestUntilMs.get(projectId) ?? 0) > now() });
  /** A read in the background that only logs its failure. */
  const syncQuietly = (projectId: string, scope: SyncScope): Promise<void> => sync(projectId, scope).catch(() => logFailure('BOARD_SYNC_FAILED'));

  /** `Sincronizar`: drops the cached project, reads again and answers from the fresh snapshot. Refused while GitHub is rate limiting. */
  async function synchronize(projectId: string): Promise<void> {
    const configuration = storage.getConfiguration(projectId).view.configuration;
    if (now() < run.blockedUntilMs) {
      throw new OperationError(503, 'GITHUB_RATE_LIMITED', 'O GitHub limitou as consultas. Tente sincronizar depois do horário informado.', {
        facts: { retry_at_ms: run.blockedUntilMs }, recovery: 'Aguarde o desbloqueio; o Quadro continua mostrando os últimos dados lidos.' });
    }
    if (configuration.github_project) github.invalidateProject(configuration.github_project.id);
    await sync(projectId, scopeOf(projectId));
    dueAtMs.set(projectId, now() + pollingIntervalMs(ctx));
  }
  /** `Atualizar painel`: synchronizes the projects with automation on, one after the other. Stops at the first rate limit (503 with `retry_at_ms`). */
  async function synchronizeAutomated(): Promise<number> {
    let synced = 0;
    for (const project of projectList(storage)) {
      if (!storage.getConfiguration(project.id).view.configuration.automation_enabled) continue;
      await synchronize(project.id);
      synced += 1;
    }
    return synced;
  }

  /** Evaluates the sync policy. Cheap when nothing is due: no GitHub call. */
  function tick(): Promise<void> {
    if (run.closed) return Promise.resolve();
    return ticking ??= evaluate().finally(() => { ticking = null; });
  }
  /** Every project is due at once, and a tick already running is followed by another that sees it: the esteira just turned on and must not wait out the last cadence. */
  function readNow(): Promise<void> {
    dueAtMs.clear();
    return (ticking ?? Promise.resolve()).catch(() => undefined).then(tick);
  }
  async function evaluate(): Promise<void> {
    const active = observeAttempt();
    // Attempt in progress: only its own watch reads GitHub; the queue is not scanned.
    if (active) return;
    const t = now();
    const settings = storage.getSettings();
    const interval = pollingIntervalMs(ctx);
    const watchedInterval = settings.automation_enabled ? interval : Math.max(2 * interval, MINIMUM_PAUSED_INTERVAL_MS);
    const projects = projectList(storage);
    const automated = projects.filter(project => storage.getConfiguration(project.id).view.configuration.automation_enabled);
    const targets = new Map<string, number>();
    const target = (id: string, cadence: number) => targets.set(id, Math.min(targets.get(id) ?? Infinity, cadence));
    if (settings.automation_enabled) for (const project of automated) target(project.id, interval);
    for (const screen of presence.visible()) {
      if (screen.view === 'board' && screen.projectId && projects.some(project => project.id === screen.projectId)) target(screen.projectId, watchedInterval);
      if (screen.view === 'main') for (const project of automated) target(project.id, watchedInterval);
    }
    for (const id of [...awaiting]) if (!targets.has(id)) awaiting.delete(id);
    if (finishedPending) {
      finishedPending = false;
      for (const id of targets.keys()) { dueAtMs.set(id, 0); awaiting.add(id); confirmations.set(id, t + CONFIRMATION_DELAY_MS); }
    }
    // The confirmation is owed only to a project still watched: nobody watching, no read.
    for (const [id, at] of confirmations) {
      if (!targets.has(id)) confirmations.delete(id);
      else if (at <= t) { confirmations.delete(id); dueAtMs.set(id, 0); }
    }
    if (t < run.blockedUntilMs) return;
    for (const [id, cadence] of targets) {
      if (run.closed || (dueAtMs.get(id) ?? 0) > t) continue;
      dueAtMs.set(id, t + cadence);
      await syncQuietly(id, scopeOf(id));
      if (now() < run.blockedUntilMs) break;
    }
  }

  const timer = setInterval(() => { void tick().catch(() => logFailure('BOARD_TICK_FAILED')); }, tickMs);
  timer.unref();

  return {
    sync, syncQuietly, scopeOf, wantDone, isReading: (projectId: string): boolean => reads.has(projectId), synchronize, synchronizeAutomated, tick, readNow, observeAttempt,
    /** An attempt just ended or a project owes a refresh: the automatic dispatch waits. */
    refreshPending: (): boolean => finishedPending || awaiting.size > 0,
    presence: {
      /** A tab announced itself on `GET /api/v1/events/stream`. Returns the release for when the stream closes. */
      open(announcement: Parameters<Presence['open']>[0]) {
        const stream = presence.open(announcement);
        if (announcement.visible) void tick().catch(() => logFailure('BOARD_TICK_FAILED'));
        return stream;
      },
      visibleCount: presence.visibleCount,
    },
    close(): void { clearInterval(timer); },
  };
}
export type Sync = ReturnType<typeof createSync>;
