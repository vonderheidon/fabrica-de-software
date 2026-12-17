import type { BoardIssue, BoardItem, GitHubProjectDetails, GitHubQueryResult, MapChildren, ProjectConfiguration } from '#contracts';
import { OperationError } from '../storage/index.js';
import { matchesObservedV3StatusMapping } from '../projects/index.js';
import { isReadyForAgent, placeOf } from './flow.js';
import { assess, orderWithinProject } from './situation.js';
import { createPresence, type Presence } from './presence.js';
import { fingerprintOf, hasActiveAttempt, keepLocal, keepLocalDone, pollingIntervalMs, projectList, ruleOf, type BoardContext, type Mapping, type Snapshot } from './context.js';

const MINIMUM_PAUSED_INTERVAL_MS = 60_000;
const ADAPTIVE_MAX_INTERVAL_MS = 60_000;
/** A request for Done keeps the column in the reads of its project for this long; each new request renews it, so two tabs in different states do not flip it. */
const DONE_INTEREST_MS = 10 * 60_000;
/** GitHub's Project query and issue state are eventually consistent: a read right after an attempt ends is confirmed by one more read after this delay. */
const CONFIRMATION_DELAY_MS = 10_000;
export interface SyncScope { queue: boolean; done: boolean; full?: boolean }

interface CachedIssue {
  updatedAt: string | null;
  title: string | null;
  url: string | null;
  issue: BoardIssue;
}

function sameItemHeader(prev: BoardItem, curr: BoardItem): boolean {
  return prev.id === curr.id && prev.archived === curr.archived && prev.kind === curr.kind && prev.contentId === curr.contentId &&
    prev.position === curr.position && (prev.status?.fieldId ?? null) === (curr.status?.fieldId ?? null) &&
    (prev.status?.optionId ?? null) === (curr.status?.optionId ?? null) && (prev.updatedAt ?? null) === (curr.updatedAt ?? null) &&
    (prev.itemUpdatedAt ?? null) === (curr.itemUpdatedAt ?? null) &&
    (curr.kind === 'issue' || (prev.title === curr.title && prev.url === curr.url));
}

function probeMatches(previous: readonly BoardItem[], current: readonly BoardItem[]): boolean {
  return previous.length === current.length && previous.every((item, index) => sameItemHeader(item, current[index]!));
}

/** Comments are read for every open `ready-for-agent` issue: the Agent Brief in force prevails over the body, in the criteria and in the version Executar compares. */
function needsAgentBrief(item: Pick<BoardItem, 'kind'> & { issue?: Pick<BoardIssue, 'state' | 'labels'> }): boolean {
  if (item.kind !== 'issue' || !item.issue || item.issue.state !== 'OPEN') return false;
  return placeOf(item.issue.labels).lane === 'pipeline' && isReadyForAgent(item.issue.labels);
}

/** Whether a list of cards has any issue (not a draft, a pull request or an unreadable item). */
const hasAnyIssue = (items: readonly BoardItem[]): boolean => items.some(item => item.kind === 'issue');

function applyBrief(issue: BoardIssue, brief: { agentBriefComplete?: boolean; agentBrief?: string }): BoardIssue {
  const next = { ...issue };
  delete next.agentBrief;
  delete next.agentBriefComplete;
  if (brief.agentBrief !== undefined) next.agentBrief = brief.agentBrief;
  else if (brief.agentBriefComplete === false) next.agentBriefComplete = false;
  return next;
}

/** The sync policy: GitHub is read only by the controller, only when a project is due, and never while the pipeline is paused with no screen watching. */
export function createSync(ctx: BoardContext, tickMs: number) {
  const { storage, github, now, logFailure, snapshots, run } = ctx;
  const reads = new Map<string, { promise: Promise<void>; queue: boolean; done: boolean; full?: boolean }>();
  const dueAtMs = new Map<string, number>();
  /** Until when each project's Done column is wanted by a recent request. */
  const doneInterestUntilMs = new Map<string, number>();
  /** Projects whose snapshot must be refreshed before the next automatic start, after an attempt ended. */
  const awaiting = new Set<string>();
  /** When the one confirmation read of each project is due, after the read that followed the end of an attempt. */
  const confirmations = new Map<string, number>();
  /** Per-project in-memory issue cache keyed by issue ID (ADR-0001). */
  const issueMemory = new Map<string, Map<string, CachedIssue>>();
  /** Consecutive sync cycles with no change per project, for adaptive backoff up to 60 s. */
  const unchangedCycles = new Map<string, number>();
  const presence: Presence = createPresence(now);
  let wasActive = false;
  let finishedPending = false;
  let ticking: Promise<void> | null = null;

  function cadenceFor(projectId: string, base: number): number {
    const unchanged = unchangedCycles.get(projectId) ?? 0;
    const ceiling = Math.max(base, ADAPTIVE_MAX_INTERVAL_MS);
    if (unchanged < 2) return base;
    if (unchanged === 2) return Math.min(ceiling, base * 2);
    return ceiling;
  }
  /** Returns a project's polling interval to the default cadence (after a change or an operator action on the Board). */
  function resetCadence(projectId?: string): void {
    const t = now();
    const base = pollingIntervalMs(ctx);
    const ids = projectId ? [projectId] : [...unchangedCycles.keys(), ...dueAtMs.keys()];
    for (const id of new Set(ids)) {
      unchangedCycles.set(id, 0);
      const existing = dueAtMs.get(id);
      if (existing !== undefined && existing > t + base) dueAtMs.set(id, t + base);
    }
  }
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
    const issues = orderWithinProject(items.map(item => assess(item, rule)).filter(card => card.kind === 'issue' && card.issueId !== null && !card.incomplete));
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

  function memoryFor(projectId: string): Map<string, CachedIssue> {
    let cache = issueMemory.get(projectId);
    if (!cache) { cache = new Map(); issueMemory.set(projectId, cache); }
    return cache;
  }

  /** Attaches the Agent Brief to open `ready-for-agent` issues without valid body criteria, and updates in-memory issue cache. */
  async function hydrateBriefs(projectId: string, snapshot: Snapshot, items: BoardItem[], results: GitHubQueryResult<unknown>[], cache: Map<string, CachedIssue>): Promise<boolean> {
    for (let index = 0; index < items.length; index++) {
      const item = items[index]!;
      if (item.kind !== 'issue' || !item.contentId || !item.issue) continue;
      let issue = item.issue;
      if (needsAgentBrief(item) && github.getIssueAgentBrief) {
        const brief = await github.getIssueAgentBrief(item.contentId).catch((error: unknown) => { failed(projectId, snapshot); throw error; });
        results.push(brief);
        if (brief.state !== 'complete' || !brief.data) return false;
        issue = applyBrief(issue, brief.data);
        items[index] = { ...item, issue };
      }
      cache.set(item.contentId, { updatedAt: item.updatedAt ?? null, title: item.title, url: item.url, issue });
    }
    return true;
  }

  /**
   * The open cards after a probe that found a change: what is unchanged comes from memory, what changed is read again, and so is what GitHub may not
   * have stamped as changed when a neighbor did: the dependents of an issue that vanished from the open columns, was added or changed state (the
   * issues it blocks, its parent Spec or map). Null when a read did not complete.
   */
  async function resolveIncremental(projectId: string, snapshot: Snapshot, probed: readonly BoardItem[], cache: Map<string, CachedIssue>, results: GitHubQueryResult<unknown>[], changedIssues: Set<string>,
    getBoardIssue: NonNullable<BoardContext['github']['getBoardIssue']>): Promise<BoardItem[] | null> {
    const reread = async (entry: BoardItem): Promise<BoardItem | null> => {
      changedIssues.add(entry.contentId!);
      const single = await getBoardIssue(entry.contentId!).catch((error: unknown) => { failed(projectId, snapshot); throw error; });
      results.push(single);
      if (single.state !== 'complete' || !single.data) return null;
      const hydrated: BoardItem[] = [{ ...entry, title: single.data.title, url: single.data.url, ...(single.data.updatedAt ? { updatedAt: single.data.updatedAt } : {}), issue: single.data.issue }];
      return (await hydrateBriefs(projectId, snapshot, hydrated, results, cache)) ? hydrated[0]! : null;
    };
    /** Numbers of the issues whose state or presence changed, and of the parents whose sub-issues changed. */
    const moved = new Set<number>();
    const parents = new Set<number>();
    const touch = (issue: BoardIssue | undefined, stateChanged: boolean): void => {
      if (!issue) return;
      if (stateChanged) moved.add(issue.number);
      if (issue.parentNumber !== undefined) parents.add(issue.parentNumber);
    };
    const present = new Set(probed.map(entry => entry.contentId));
    for (const item of snapshot.items) if (item.kind === 'issue' && item.contentId !== null && !present.has(item.contentId)) touch(item.issue, true);
    const resolved: BoardItem[] = [];
    const reused: number[] = [];
    for (const [index, entry] of probed.entries()) {
      if (entry.kind !== 'issue' || entry.contentId === null) { resolved[index] = entry; continue; }
      const cached = cache.get(entry.contentId);
      if (cached && typeof entry.updatedAt === 'string' && cached.updatedAt === entry.updatedAt) {
        resolved[index] = { ...entry, title: cached.title, url: cached.url, issue: cached.issue };
        reused.push(index);
        continue;
      }
      const fresh = await reread(entry);
      if (!fresh) return null;
      resolved[index] = fresh;
      const stateChanged = !cached || cached.issue.state !== fresh.issue?.state;
      touch(fresh.issue, stateChanged); touch(cached?.issue, stateChanged);
    }
    for (const index of reused) {
      const issue = resolved[index]!.issue!;
      if (!parents.has(issue.number) && !issue.blockers.some(blocker => moved.has(blocker.number))) continue;
      const fresh = await reread(probed[index]!);
      if (!fresh) return null;
      resolved[index] = fresh;
    }
    return resolved;
  }

  /** Reads what GitHub says about one project and replaces the snapshot only with a complete answer. */
  async function read(projectId: string, scope: SyncScope): Promise<void> {
    const project = projectList(storage).find(entry => entry.id === projectId);
    if (!project) { snapshots.delete(projectId); issueMemory.delete(projectId); return; }
    const configuration = storage.getConfiguration(projectId).view.configuration;
    const mapping = configuration.github_project;
    const snapshot = snapshots.get(projectId) ?? { revision: 0, fingerprint: '', items: [], done: null, maps: new Map<string, MapChildren>(), specs: new Map<string, MapChildren>(), hasIssues: null, syncedAtMs: null, state: 'unavailable' as const, retryAtMs: null, mappingValid: false, stale: false };
    snapshots.set(projectId, snapshot);
    if (!mapping) { snapshot.state = 'unavailable'; snapshot.mappingValid = false; awaiting.delete(projectId); return; }
    // What the Fábrica confirms from here on is newer than this read's answer: `keepLocal` keeps it when the answer is applied.
    const since = snapshot.local?.count ?? 0;
    const cache = memoryFor(projectId);
    const hasPrevious = snapshot.syncedAtMs !== null && snapshot.mappingValid;
    let items: GitHubQueryResult<BoardItem[]> | null = null;
    let details: GitHubQueryResult<GitHubProjectDetails> | null = null;
    let done: GitHubQueryResult<BoardItem[]> | null = null;
    const results: GitHubQueryResult<unknown>[] = [];
    const changedIssues = new Set<string>();
    let incremental = false;

    let probed = false;
    if (scope.queue && hasPrevious && !scope.full) {
      const [probe, doneRead] = await Promise.all([
        github.listBoardItems(mapping.id, { probe: true }),
        scope.done ? github.listBoardItems(mapping.id, { done: true }) : null,
      ]).catch((error: unknown) => { failed(projectId, snapshot); throw error; });
      if (run.closed || snapshots.get(projectId) !== snapshot) return;
      probed = true;
      done = doneRead;
      results.push(probe, ...(done ? [done] : []));
      if (probe.state === 'complete' && probe.data && (!done || (done.state === 'complete' && done.data))) {
        if (probeMatches(snapshot.items, probe.data)) {
          const wasSynced = snapshot.state === 'synced';
          if (done?.data) { snapshot.done = keepLocalDone(snapshot, done.data, since); if (hasAnyIssue(done.data)) snapshot.hasIssues = true; }
          snapshot.state = 'synced'; snapshot.retryAtMs = null; snapshot.syncedAtMs = now(); snapshot.stale = false;
          recordCycles(project, configuration, mapping, snapshot.items, snapshot.items);
          awaiting.delete(projectId);
          const fingerprint = fingerprintOf([snapshot.items, snapshot.done, snapshot.mappingValid, [...snapshot.maps]]);
          if (fingerprint === snapshot.fingerprint) {
            unchangedCycles.set(projectId, wasSynced ? (unchangedCycles.get(projectId) ?? 0) + 1 : 0);
            return;
          }
          unchangedCycles.set(projectId, 0);
          snapshot.fingerprint = fingerprint; snapshot.revision += 1;
          storage.recordBoardUpdate(projectId);
          return;
        }
        if (github.getBoardIssue) {
          incremental = true;
          details = await github.getProject(mapping.id).catch((error: unknown) => { failed(projectId, snapshot); throw error; });
          results.push(details);
          if (details.state === 'complete' && details.data) {
            const resolved = await resolveIncremental(projectId, snapshot, probe.data, cache, results, changedIssues, github.getBoardIssue);
            if (run.closed || snapshots.get(projectId) !== snapshot) return;
            if (resolved) items = { ...probe, data: resolved };
          }
        } else {
          // A minimal double without single-issue reads falls back to a full board read.
          probed = false;
          results.length = 0;
        }
      }
    }

    if (!probed) {
      const [fullItems, fullDetails, fullDone] = await Promise.all([
        scope.queue ? github.listBoardItems(mapping.id, { comments: false }) : null, scope.queue ? github.getProject(mapping.id) : null,
        scope.done ? github.listBoardItems(mapping.id, { done: true }) : null,
      ]).catch((error: unknown) => { failed(projectId, snapshot); throw error; });
      if (run.closed || snapshots.get(projectId) !== snapshot) return;
      items = fullItems; details = fullDetails; done = fullDone;
      for (const result of [items, details, done]) if (result) results.push(result);
      if (items?.data && !results.some(result => result.state !== 'complete')) {
        await hydrateBriefs(projectId, snapshot, items.data, results, cache);
        if (run.closed || snapshots.get(projectId) !== snapshot) return;
      }
    }
    // The sub-issues of the open maps and Specs come with the same sync, one read each, only when the open columns were read.
    const maps = new Map<string, MapChildren>();
    const specs = new Map<string, MapChildren>();
    let hasIssues: boolean | null = null;
    if (items?.data && !results.some(result => result.state !== 'complete')) {
      const rule = ruleOf(ctx, configuration, mapping);
      const currentIds = new Set(items.data.map(item => item.contentId).filter((id): id is string => id !== null));
      const removedWayfinder = snapshot.items.some(item => item.contentId !== null && !currentIds.has(item.contentId) &&
        item.issue?.labels.some(label => label.startsWith('wayfinder:')));
      const wayfinderChanged = !incremental || scope.full || removedWayfinder || items.data.some(item => item.contentId !== null && changedIssues.has(item.contentId) &&
        item.issue?.labels.some(label => label.startsWith('wayfinder:')));
      for (const item of items.data) {
        if (item.kind !== 'issue' || item.contentId === null) continue;
        const card = assess(item, rule);
        const isMap = card.place.lane === 'maps';
        if (!isMap && !(card.spec !== null && card.place.lane === 'pipeline' && !card.closed)) continue;
        const target = isMap ? maps : specs;
        const previous = (isMap ? snapshot.maps : snapshot.specs).get(item.contentId);
        if (previous && (isMap ? !wayfinderChanged : incremental && !scope.full && !changedIssues.has(item.contentId))) { target.set(item.contentId, previous); continue; }
        const read = await github.listMapChildren(item.contentId).catch((error: unknown) => { failed(projectId, snapshot); throw error; });
        results.push(read);
        if (!read.data) break;
        target.set(item.contentId, read.data);
      }
      if (run.closed || snapshots.get(projectId) !== snapshot) return;
      // The project has issues when any card of the open columns is one; only a project showing none asks GitHub, for the closed ones too.
      hasIssues = snapshot.hasIssues === true || hasAnyIssue(items.data) || hasAnyIssue(done?.data ?? snapshot.done ?? []);
      if (!hasIssues && github.countProjectIssues && !results.some(result => result.state !== 'complete')) {
        const count = await github.countProjectIssues(mapping.id).catch((error: unknown) => { failed(projectId, snapshot); throw error; });
        results.push(count);
        if (count.data !== null) hasIssues = count.data > 0;
        if (run.closed || snapshots.get(projectId) !== snapshot) return;
      }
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
    if (items && details?.data) { snapshot.mappingValid = matchesObservedV3StatusMapping(mapping, details.data); snapshot.items = keepLocal(snapshot, items.data ?? [], since); snapshot.maps = maps; snapshot.specs = specs; }
    if (done?.data) snapshot.done = keepLocalDone(snapshot, done.data, since);
    if (hasIssues || (done?.data && hasAnyIssue(done.data))) snapshot.hasIssues = true;
    else if (hasIssues === false && snapshot.hasIssues === null) snapshot.hasIssues = false;
    snapshot.state = 'synced'; snapshot.retryAtMs = null; snapshot.syncedAtMs = now();
    if (items) snapshot.stale = false;
    if (items && snapshot.mappingValid) recordCycles(project, configuration, mapping, snapshot.items, previousItems);
    if (scope.queue) unchangedCycles.set(projectId, 0);
    awaiting.delete(projectId);
    const fingerprint = fingerprintOf([snapshot.items, snapshot.done, snapshot.mappingValid, [...snapshot.maps], [...snapshot.specs]]);
    if (fingerprint === snapshot.fingerprint) return;
    snapshot.fingerprint = fingerprint; snapshot.revision += 1;
    storage.recordBoardUpdate(projectId);
  }
  /** One read per project at a time; callers that arrive meanwhile share it. */
  function sync(projectId: string, scope: SyncScope): Promise<void> {
    const pending = reads.get(projectId);
    if (pending && (!scope.queue || pending.queue) && (!scope.done || pending.done) && (!scope.full || pending.full)) return pending.promise;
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

  /**
   * Whether the Project's "Item closed" automation is on. Read only here, after a `Sincronizar` the operator asked for (Configurar fluxo synchronizes the same way), never by
   * the automatic reads, and kept in memory with the snapshot. A read that did not come back whole leaves what was known; a change is announced like any other news of the Board.
   */
  async function readItemClosedWorkflow(projectId: string): Promise<void> {
    const mapping = storage.getConfiguration(projectId).view.configuration.github_project;
    const snapshot = snapshots.get(projectId);
    if (!mapping || !snapshot || !github.getProjectWorkflows || now() < run.blockedUntilMs) return;
    const read = await github.getProjectWorkflows(mapping.id).catch(() => null);
    if (!read) { logFailure('BOARD_WORKFLOWS_FAILED'); return; }
    if (read.state === 'rate_limited') run.blockedUntilMs = Math.max(run.blockedUntilMs, read.retryAtMs ?? now() + pollingIntervalMs(ctx));
    if (run.closed || snapshots.get(projectId) !== snapshot || read.state !== 'complete' || !read.data) return;
    const state = read.data.some(workflow => workflow.name === 'Item closed' && workflow.enabled) ? 'on' : 'off';
    if (snapshot.itemClosedWorkflow === state) return;
    snapshot.itemClosedWorkflow = state;
    snapshot.revision += 1;
    storage.recordBoardUpdate(projectId);
  }

  /**
   * Drops the cached project and reads it again. Refused while GitHub is rate limiting. `workflow`: also reads the "Item closed" automation, only for what the operator asked
   * (`Sincronizar`, `Atualizar painel`, Configurar fluxo); the refresh after a Sessão do Guia reads the Board alone.
   */
  async function synchronize(projectId: string, workflow: boolean): Promise<void> {
    const configuration = storage.getConfiguration(projectId).view.configuration;
    if (now() < run.blockedUntilMs) {
      throw new OperationError(503, 'GITHUB_RATE_LIMITED', 'O GitHub limitou as consultas. Tente sincronizar depois do horário informado.', {
        facts: { retry_at_ms: run.blockedUntilMs }, recovery: 'Aguarde o desbloqueio; o Quadro continua mostrando os últimos dados lidos.' });
    }
    if (configuration.github_project) github.invalidateProject(configuration.github_project.id);
    resetCadence(projectId);
    await sync(projectId, { ...scopeOf(projectId), full: true });
    if (workflow) await readItemClosedWorkflow(projectId);
    resetCadence(projectId);
    dueAtMs.set(projectId, now() + pollingIntervalMs(ctx));
  }
  /** `Atualizar painel`: synchronizes the projects with automation on, one after the other. Stops at the first rate limit (503 with `retry_at_ms`). */
  async function synchronizeAutomated(): Promise<number> {
    let synced = 0;
    for (const project of projectList(storage)) {
      if (!storage.getConfiguration(project.id).view.configuration.automation_enabled) continue;
      await synchronize(project.id, true);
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
    unchangedCycles.clear();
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
      for (const id of targets.keys()) { dueAtMs.set(id, 0); unchangedCycles.set(id, 0); awaiting.add(id); confirmations.set(id, t + CONFIRMATION_DELAY_MS); }
    }
    // The confirmation is owed only to a project still watched: nobody watching, no read.
    for (const [id, at] of confirmations) {
      if (!targets.has(id)) confirmations.delete(id);
      else if (at <= t) { confirmations.delete(id); dueAtMs.set(id, 0); }
    }
    if (t < run.blockedUntilMs) return;
    for (const [id, cadence] of targets) {
      if (run.closed || (dueAtMs.get(id) ?? 0) > t) continue;
      dueAtMs.set(id, t + cadenceFor(id, cadence));
      await syncQuietly(id, scopeOf(id));
      if (dueAtMs.has(id)) dueAtMs.set(id, now() + cadenceFor(id, cadence));
      if (now() < run.blockedUntilMs) break;
    }
  }

  const timer = setInterval(() => { void tick().catch(() => logFailure('BOARD_TICK_FAILED')); }, tickMs);
  timer.unref();

  return {
    sync, syncQuietly, scopeOf, wantDone, resetCadence, isReading: (projectId: string): boolean => reads.has(projectId), synchronize, synchronizeAutomated, tick, readNow, observeAttempt,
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
