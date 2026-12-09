import { createHash } from 'node:crypto';
import type { BoardCard, BoardColumnKey, BoardItem, BoardQuery, BoardView, DeliveryMode, GitHubQueryResult, IssueSettingsInput, IssueSettingsSection, IssueView, OperationReceipt, ProjectConfiguration } from '#contracts';
import { OperationError, type Storage } from '../storage/index.js';
import type { GitHub } from '../github/index.js';
import { matchesObservedV3StatusMapping } from '../projects/index.js';
import { assess, orderWithinProject, situationOf, type ProjectRule } from './situation.js';
import { createPresence, type Presence } from './presence.js';
import { contentOf, lockOf, settingsSection } from './issue-view.js';

export type BoardGitHub = Pick<GitHub, 'getProject' | 'listBoardItems' | 'invalidateProject' | 'isQuotaLow'>;
export interface BoardDependencies {
  storage: Storage;
  github: BoardGitHub;
  /** Clock of the sync policy and of the presence. Tests drive it with fake timers. */
  now?: () => number;
  /** How often the policy is evaluated; it only reads GitHub when a project is due. */
  tickMs?: number;
  logFailure?: (code: string) => void;
}

/** The first card of the Fila Ready that the automatic dispatch may start. The pipeline prepares it and consumes the cycle. */
export interface DispatchCandidate {
  projectId: string; projectName: string; itemId: string; issueId: string; number: number | null; title: string | null;
  mode: DeliveryMode; accountId: string; cycleNumber: number; syncedAtMs: number;
}
export interface CandidateSummary {
  nextCandidates: { projectId: string; projectName: string; issueId: string; number: number | null; title: string | null; observedAtMs: number }[];
  candidateObservation: { state: 'recorded' | 'not_observed' | 'no_snapshot'; requiresRevalidation: true; order: 'observed_queue_order'; hasMore: boolean; availableCount: number; retryAtMs: number | null };
}

interface Snapshot {
  revision: number;
  fingerprint: string;
  items: BoardItem[];
  done: BoardItem[] | null;
  doneExpanded: boolean;
  syncedAtMs: number | null;
  state: 'synced' | 'partial' | 'rate_limited' | 'unavailable';
  retryAtMs: number | null;
  mappingValid: boolean;
}
type Mapping = NonNullable<ProjectConfiguration['github_project']>;
interface RotationProject { id: string; name: string; candidates: DispatchCandidate[] }

const MINIMUM_PAUSED_INTERVAL_MS = 60_000;
const QUOTA_SLOWDOWN = 4;
const compareText = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
const fingerprintOf = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/**
 * The Board: in-memory snapshot per project, the sync policy (GitHub is read only by the controller), presence of the open screens,
 * the round-robin between projects and the situation of each card. Nothing here is persisted except `board.updated` and the queue cycles.
 */
export function createBoard({ storage, github, now = () => Date.now(), tickMs = 1000, logFailure = () => undefined }: BoardDependencies) {
  const snapshots = new Map<string, Snapshot>();
  const reads = new Map<string, { promise: Promise<void>; queue: boolean; done: boolean }>();
  const dueAtMs = new Map<string, number>();
  /** Projects whose snapshot must be refreshed before the next automatic start, after an attempt ended. */
  const awaiting = new Set<string>();
  const presence: Presence = createPresence(now);
  let pointer: { name: string; id: string } | null = null;
  let blockedUntilMs = 0;
  let wasActive = false;
  let finishedPending = false;
  let ticking: Promise<void> | null = null;
  let closed = false;

  const hasActiveAttempt = (): boolean => storage.listAttempts({ result: 'active', limit: '1' }).items.length > 0;
  /** Notices the end of an attempt, wherever it is seen first: the next start waits for a fresh read of the queue. */
  function observeAttempt(): boolean {
    const active = hasActiveAttempt();
    if (wasActive && !active) finishedPending = true;
    wasActive = active;
    return active;
  }
  function projectList(): { id: string; name: string }[] {
    const projects: { id: string; name: string }[] = [];
    let cursor: string | undefined;
    do {
      const page = storage.listProjects({ limit: '100', ...(cursor ? { cursor } : {}) });
      projects.push(...page.items.map(({ id, name }) => ({ id, name })));
      cursor = page.next_cursor ?? undefined;
    } while (cursor);
    return projects;
  }
  function ruleOf(configuration: ProjectConfiguration, mapping: Mapping): ProjectRule {
    return { mapping, repositoryId: configuration.source.repository_id ?? null, accountId: storage.getSettings().account_id };
  }
  function effectiveIntervalMs(): number {
    const interval = storage.getSettings().time_defaults.polling_interval_ms;
    return github.isQuotaLow() ? interval * QUOTA_SLOWDOWN : interval;
  }

  /** The cards of the project that the automatic dispatch may take, in dispatch order: Ready, eligible, with an open and unconsumed cycle. */
  function candidatesOf(project: { id: string; name: string }, configuration: ProjectConfiguration, snapshot: Snapshot | undefined): DispatchCandidate[] {
    const mapping = configuration.github_project;
    const accountId = storage.getSettings().account_id;
    if (!snapshot || !snapshot.mappingValid || !mapping || !accountId || !configuration.source.repository_id) return [];
    const mode = configuration.default_delivery_mode;
    if (configuration.source.kind === 'github' && mode !== 'icr') return [];
    const rule = ruleOf(configuration, mapping);
    const ready = snapshot.items.map(item => assess(item, rule)).filter(card => card.ready && card.eligible && card.issueId !== null);
    return orderWithinProject(ready, configuration.queue_order.use_board_position).flatMap(card => {
      const cycle = storage.getQueueCycle(accountId, project.id, card.issueId!);
      if (!cycle?.ready || cycle.consumedAttemptId !== null) return [];
      if (storage.getLatestProjectIssueAttempt(project.id, configuration.source.repository_id!, card.issueId!)?.active) return [];
      return [{ projectId: project.id, projectName: project.name, itemId: card.itemId, issueId: card.issueId!, number: card.number, title: card.title, mode, accountId,
        cycleNumber: cycle.cycleNumber, syncedAtMs: snapshot.syncedAtMs ?? 0 }];
    });
  }

  /** Projects with automation on, A–Z by name (projectId breaks ties), starting after the last project consumed by the automatic dispatch. */
  function rotation(): RotationProject[] {
    const ordered = projectList().sort((a, b) => compareText(a.name, b.name) || compareText(a.id, b.id)).flatMap(project => {
      const view = storage.getConfiguration(project.id).view;
      if (!view.configuration.automation_enabled || view.prerequisites.some(item => item.code === 'PROJECT_DELETION_PENDING')) return [];
      return [{ ...project, candidates: candidatesOf(project, view.configuration, snapshots.get(project.id)) }];
    });
    const start = pointer ? ordered.findIndex(project => compareText(project.name, pointer!.name) > 0 || (project.name === pointer!.name && compareText(project.id, pointer!.id) > 0)) : 0;
    return start <= 0 ? ordered : [...ordered.slice(start), ...ordered.slice(0, start)];
  }
  /** One card per project per round: the order in which consecutive automatic starts will consume them. */
  function interleave(projects: readonly RotationProject[]): DispatchCandidate[] {
    const order: DispatchCandidate[] = [];
    for (let round = 0; projects.some(project => round < project.candidates.length); round++) {
      for (const project of projects) if (project.candidates[round]) order.push(project.candidates[round]!);
    }
    return order;
  }

  function recordCycles(project: { id: string }, configuration: ProjectConfiguration, mapping: Mapping, items: readonly BoardItem[], previous: readonly BoardItem[]): void {
    const rule = ruleOf(configuration, mapping);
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

  /** Reads what GitHub says about one project and replaces the snapshot only with a complete answer. */
  async function read(projectId: string, scope: { queue: boolean; done: boolean }): Promise<void> {
    const project = projectList().find(entry => entry.id === projectId);
    if (!project) { snapshots.delete(projectId); return; }
    const configuration = storage.getConfiguration(projectId).view.configuration;
    const mapping = configuration.github_project;
    const snapshot = snapshots.get(projectId) ?? { revision: 0, fingerprint: '', items: [], done: null, doneExpanded: false, syncedAtMs: null, state: 'unavailable' as const, retryAtMs: null, mappingValid: false };
    snapshots.set(projectId, snapshot);
    if (!mapping) { snapshot.state = 'unavailable'; snapshot.mappingValid = false; awaiting.delete(projectId); return; }
    const [items, details, done] = await Promise.all([
      scope.queue ? github.listBoardItems(mapping.id) : null, scope.queue ? github.getProject(mapping.id) : null,
      scope.done ? github.listBoardItems(mapping.id, { done: true }) : null]);
    if (closed || snapshots.get(projectId) !== snapshot) return;
    const results: GitHubQueryResult<unknown>[] = [];
    for (const result of [items, details, done]) if (result) results.push(result);
    const limited = results.find(result => result.state === 'rate_limited');
    const failed = results.find(result => result.state !== 'complete' || result.data === null);
    const retryAtMs = Math.max(0, ...results.map(result => result.retryAtMs ?? 0)) || null;
    if (limited) blockedUntilMs = Math.max(blockedUntilMs, retryAtMs ?? now() + effectiveIntervalMs());
    if (failed) {
      snapshot.state = limited ? 'rate_limited' : failed.state === 'partial' ? 'partial' : 'unavailable';
      snapshot.retryAtMs = limited ? blockedUntilMs : retryAtMs;
      return;
    }
    const previousItems = snapshot.items;
    if (items && details?.data) { snapshot.mappingValid = matchesObservedV3StatusMapping(mapping, details.data); snapshot.items = items.data ?? []; }
    if (done?.data) snapshot.done = done.data;
    snapshot.state = 'synced'; snapshot.retryAtMs = null; snapshot.syncedAtMs = now();
    if (items && snapshot.mappingValid) recordCycles(project, configuration, mapping, snapshot.items, previousItems);
    awaiting.delete(projectId);
    const fingerprint = fingerprintOf([snapshot.items, snapshot.done, snapshot.mappingValid]);
    if (fingerprint === snapshot.fingerprint) return;
    snapshot.fingerprint = fingerprint; snapshot.revision += 1;
    storage.recordBoardUpdate(projectId, snapshot.revision);
  }
  /** One read per project at a time; callers that arrive meanwhile share it. */
  function sync(projectId: string, scope: { queue: boolean; done: boolean }): Promise<void> {
    const pending = reads.get(projectId);
    if (pending && (!scope.queue || pending.queue) && (!scope.done || pending.done)) return pending.promise;
    // A read in flight with another scope finishes first; the missing part is read after it.
    const current = (pending ? pending.promise.catch(() => undefined) : Promise.resolve()).then(() => read(projectId, scope))
      .finally(() => { if (reads.get(projectId)?.promise === current) reads.delete(projectId); });
    reads.set(projectId, { promise: current, ...scope });
    return current;
  }

  function cards(items: readonly BoardItem[], configuration: ProjectConfiguration, projectId: string, queue: ReadonlyMap<string, number>, adjusted: ReadonlySet<string> = new Set(), skipLast = false): BoardCard[] {
    const mapping = configuration.github_project;
    if (!mapping) return [];
    const rule = ruleOf(configuration, mapping);
    const repositoryId = rule.repositoryId;
    return items.map((item): BoardCard => {
      const card = assess(item, rule);
      const position = queue.get(`${projectId}/${card.itemId}`) ?? null;
      let lastOutcome: NonNullable<BoardCard['situation']['outcome']> | null = null;
      if (!skipLast && card.kind === 'issue' && card.issueId && repositoryId && position === null) {
        const latest = storage.getLatestProjectIssueAttempt(projectId, repositoryId, card.issueId);
        if (latest && !latest.active) lastOutcome = storage.getAttempt(latest.id).result as typeof lastOutcome;
      }
      const situation = situationOf(card, { accountId: rule.accountId, queuePosition: position, lastOutcome });
      return { item_id: card.itemId, kind: card.kind, issue_id: card.issueId, number: card.number, title: card.title, url: card.url, column: card.column,
        assignees: card.assignees, situation, adjusted: card.issueId !== null && adjusted.has(card.issueId) };
    });
  }

  function view(projectId: string, query: BoardQuery = {}): BoardView {
    const project = storage.getProject(projectId).view.project;
    const configuration = storage.getConfiguration(projectId).view.configuration;
    const snapshot = snapshots.get(projectId);
    const expanded = query.done !== undefined;
    if (snapshot) snapshot.doneExpanded = expanded;
    // Done is read only on demand; the answer comes from memory and `board.updated` announces the load.
    if (snapshot && expanded && !snapshot.done && !reads.has(projectId) && now() >= blockedUntilMs) {
      void sync(projectId, { queue: false, done: true }).catch(() => logFailure('BOARD_SYNC_FAILED'));
    }
    const queue = interleave(rotation());
    const positions = new Map(queue.map((candidate, index) => [`${candidate.projectId}/${candidate.itemId}`, index + 1]));
    const adjusted = storage.listAdjustedIssues(projectId);
    const all = snapshot ? cards(snapshot.items, configuration, projectId, positions, adjusted) : [];
    const columns: BoardView['columns'] = { backlog: [], ready: [], in_progress: [], in_review: [] };
    for (const card of all) {
      const column: Exclude<BoardColumnKey, 'done'> | null = card.column === 'done' ? null : card.column;
      if (column) columns[column].push(card);
    }
    const settings = storage.getSettings();
    return {
      project_id: project.id, revision: snapshot?.revision ?? 0,
      // While GitHub rate limits, every project says so (the cards stay) and carries the one unblock time.
      sync: now() < blockedUntilMs ? { state: 'rate_limited', synced_at_ms: snapshot?.syncedAtMs ?? null, retry_at_ms: blockedUntilMs }
        : { state: snapshot?.state ?? 'never', synced_at_ms: snapshot?.syncedAtMs ?? null, retry_at_ms: snapshot?.retryAtMs ?? null },
      esteira: { ligada: settings.automation_enabled, ocupada: hasActiveAttempt(), project_automation: configuration.automation_enabled, queue_size: queue.length },
      columns,
      done: { expanded, loaded: snapshot?.done != null,
        cards: snapshot?.done ? cards(snapshot.done, configuration, projectId, positions, adjusted).slice(0, Number(query.done ?? '20')) : [] },
      event_cursor: storage.getGlobalConfiguration().view.event_cursor,
    };
  }

  const positionsOf = (): Map<string, number> => new Map(interleave(rotation()).map((candidate, index) => [`${candidate.projectId}/${candidate.itemId}`, index + 1]));
  /** The Board knows an issue by its content id; the snapshot holds the open columns and, once expanded, Done. */
  function itemOf(projectId: string, issueId: string): BoardItem | undefined {
    const snapshot = snapshots.get(projectId);
    return snapshot?.items.find(item => item.contentId === issueId) ?? snapshot?.done?.find(item => item.contentId === issueId);
  }
  function lockFor(projectId: string, issueId: string, card: BoardCard | null): IssueSettingsSection['locked_reason'] {
    return lockOf(card, storage.getIssueHistory(projectId, issueId)?.active === true);
  }
  function cardFor(projectId: string, item: BoardItem | undefined): BoardCard | null {
    if (!item) return null;
    const configuration = storage.getConfiguration(projectId).view.configuration;
    return cards([item], configuration, projectId, positionsOf(), storage.listAdjustedIssues(projectId))[0] ?? null;
  }

  /** The issue modal: the card from the snapshot (or what the attempt history remembers), Objetivo and Critérios de aceite, and the Ajustes da issue. Never a GitHub call. */
  function issue(projectId: string, issueId: string): { view: IssueView; etag: string } {
    const project = storage.getProject(projectId).view.project;
    const item = itemOf(projectId, issueId);
    const history = storage.getIssueHistory(projectId, issueId);
    const card = cardFor(projectId, item);
    if (!card && !history) throw new OperationError(404, 'ISSUE_NOT_FOUND', 'A issue não está no Quadro nem no histórico deste projeto.', { recovery: 'Sincronize o Quadro e abra a issue de novo.' });
    const rule = card ? storage.getConfiguration(projectId).view.configuration : null;
    const assessed = item && rule?.github_project ? assess(item, ruleOf(rule, rule.github_project)) : null;
    const settings = settingsSection(storage, projectId, issueId, lockFor(projectId, issueId, card));
    const attempt = history ? { id: history.id, active: history.active, outcome: history.result, updated_at_ms: history.updatedAtMs } : null;
    return {
      etag: settings.etag,
      view: {
        project: { id: project.id, name: project.name }, issue_id: issueId, known_from: card ? 'snapshot' : 'history',
        kind: card?.kind ?? 'issue', number: card?.number ?? history?.number ?? null, title: card?.title ?? history?.title ?? null, url: card?.url ?? history?.url ?? null,
        column: card?.column ?? null, situation: card?.situation ?? null, adjusted: settings.saved !== null,
        assignees: card?.assignees ?? [], open_blockers: assessed?.openBlockers.slice(0, 20) ?? [], last_attempt: attempt,
        ...contentOf(item), settings, event_cursor: storage.getGlobalConfiguration().view.event_cursor,
      },
    };
  }

  /** Saves (`input`) or removes (`null`) the Ajustes da issue. Refused while an attempt of the issue runs, and for saving unless the card is one the operator can execute. A replay of an accepted command skips the checks. */
  function changeIssueSettings(projectId: string, issueId: string, input: IssueSettingsInput | null, operationId: string, expectedRevision: string | undefined): { operationId: string; receipt: OperationReceipt; settings: IssueSettingsSection } {
    if (!storage.getOperation(operationId)) {
      const lock = lockFor(projectId, issueId, cardFor(projectId, itemOf(projectId, issueId)));
      if (lock === 'attempt_active' || (input !== null && lock !== null)) {
        throw new OperationError(409, lock === 'attempt_active' ? 'ISSUE_ATTEMPT_ACTIVE' : 'ISSUE_NOT_EXECUTABLE',
          lock === 'attempt_active' ? 'Esta issue tem uma tentativa em andamento: os ajustes ficam somente leitura até ela terminar.'
            : 'Os ajustes só podem ser editados em cards que podem ser executados.', { recovery: 'Sincronize o Quadro e abra a issue de novo.' });
      }
    }
    const operation = storage.changeIssueSettings({ projectId, issueId, operationId, expectedRevision,
      ...(input === null ? { kind: 'issue_settings.delete' as const } : { kind: 'issue_settings.save' as const, body: input }) });
    return { operationId: operation.operation_id, receipt: operation.receipt!, settings: settingsSection(storage, projectId, issueId, lockFor(projectId, issueId, cardFor(projectId, itemOf(projectId, issueId)))) };
  }

  /** `Sincronizar`: drops the cached project, reads again and answers from the fresh snapshot. Refused while GitHub is rate limiting. */
  async function synchronize(projectId: string): Promise<BoardView> {
    const configuration = storage.getConfiguration(projectId).view.configuration;
    if (now() < blockedUntilMs) {
      throw new OperationError(503, 'GITHUB_RATE_LIMITED', 'O GitHub limitou as consultas. Tente sincronizar depois do horário informado.', {
        facts: { retry_at_ms: blockedUntilMs }, recovery: 'Aguarde o desbloqueio; o Quadro continua mostrando os últimos dados lidos.' });
    }
    if (configuration.github_project) github.invalidateProject(configuration.github_project.id);
    await sync(projectId, { queue: true, done: snapshots.get(projectId)?.doneExpanded ?? false });
    dueAtMs.set(projectId, now() + effectiveIntervalMs());
    return view(projectId, snapshots.get(projectId)?.doneExpanded ? { done: '20' } : {});
  }

  /** `Atualizar painel`: synchronizes the projects with automation on, one after the other. Stops at the first rate limit (503 with `retry_at_ms`). */
  async function synchronizeAutomated(): Promise<number> {
    let synced = 0;
    for (const project of projectList()) {
      if (!storage.getConfiguration(project.id).view.configuration.automation_enabled) continue;
      await synchronize(project.id);
      synced += 1;
    }
    return synced;
  }

  /** Evaluates the sync policy. Cheap when nothing is due: no GitHub call. */
  function tick(): Promise<void> {
    if (closed) return Promise.resolve();
    return ticking ??= evaluate().finally(() => { ticking = null; });
  }
  async function evaluate(): Promise<void> {
    const active = observeAttempt();
    // Attempt in progress: only its own watch reads GitHub; the queue is not scanned.
    if (active) return;
    const t = now();
    const settings = storage.getSettings();
    const interval = effectiveIntervalMs();
    const watchedInterval = settings.automation_enabled ? interval : Math.max(2 * interval, MINIMUM_PAUSED_INTERVAL_MS);
    const projects = projectList();
    const automated = projects.filter(project => storage.getConfiguration(project.id).view.configuration.automation_enabled);
    const targets = new Map<string, number>();
    const target = (id: string, cadence: number) => targets.set(id, Math.min(targets.get(id) ?? Infinity, cadence));
    if (settings.automation_enabled) for (const project of automated) target(project.id, interval);
    for (const screen of presence.visible()) {
      if (screen.view === 'board' && screen.projectId && projects.some(project => project.id === screen.projectId)) target(screen.projectId, watchedInterval);
      if (screen.view === 'main') for (const project of automated) target(project.id, watchedInterval);
    }
    for (const id of [...awaiting]) if (!targets.has(id)) awaiting.delete(id);
    if (finishedPending) { finishedPending = false; for (const id of targets.keys()) { dueAtMs.set(id, 0); awaiting.add(id); } }
    if (t < blockedUntilMs) return;
    for (const [id, cadence] of targets) {
      if (closed || (dueAtMs.get(id) ?? 0) > t) continue;
      dueAtMs.set(id, t + cadence);
      const snapshot = snapshots.get(id);
      await sync(id, { queue: true, done: snapshot?.doneExpanded ?? false }).catch(() => logFailure('BOARD_SYNC_FAILED'));
      if (now() < blockedUntilMs) break;
    }
  }

  const timer = setInterval(() => { void tick().catch(() => logFailure('BOARD_TICK_FAILED')); }, tickMs);
  timer.unref();

  return {
    presence: {
      /** A tab announced itself on `GET /api/v1/events/stream`. Returns the release for when the stream closes. */
      open(announcement: Parameters<Presence['open']>[0]) {
        const stream = presence.open(announcement);
        if (announcement.visible) void tick().catch(() => logFailure('BOARD_TICK_FAILED'));
        return stream;
      },
      visibleCount: presence.visibleCount,
    },
    view,
    issue,
    changeIssueSettings,
    sync: synchronize,
    syncAutomated: synchronizeAutomated,
    tick,
    /** The next Fila Ready card for the automatic dispatch, or null: pause, busy, a refresh pending after the last attempt, or nothing eligible. `skip` holds projects that just failed to start. */
    nextCandidate(skip: ReadonlySet<string> = new Set()): DispatchCandidate | null {
      if (closed || !storage.getSettings().automation_enabled || !storage.getSettings().account_id || observeAttempt() || finishedPending || awaiting.size > 0) return null;
      return rotation().find(project => !skip.has(project.id) && project.candidates.length > 0)?.candidates[0] ?? null;
    },
    /** An automatic start consumed a card of the project: the round-robin moves on to the next project. */
    consumed(projectId: string): void {
      const project = projectList().find(entry => entry.id === projectId);
      if (project) pointer = { name: project.name, id: project.id };
    },
    /** `next_candidates` of the Principal: the rotation order read from the snapshots, never from GitHub. */
    candidateSummary(projectId?: string): CandidateSummary {
      const scoped = rotation().filter(project => !projectId || project.id === projectId);
      const order = interleave(scoped);
      const hasSnapshot = scoped.some(project => snapshots.get(project.id)?.syncedAtMs != null);
      const positions = new Map(interleave(rotation()).map((candidate, index) => [`${candidate.projectId}/${candidate.itemId}`, index + 1]));
      let availableCount = 0;
      for (const project of scoped) {
        const snapshot = snapshots.get(project.id);
        if (!snapshot?.mappingValid) continue;
        const configuration = storage.getConfiguration(project.id).view.configuration;
        availableCount += cards(snapshot.items, configuration, project.id, positions)
          .filter(card => (card.column === 'backlog' || card.column === 'ready') && (card.situation.code === 'available' || card.situation.code === 'mine_available')).length;
      }
      return {
        nextCandidates: order.slice(0, 5).map(candidate => ({ projectId: candidate.projectId, projectName: candidate.projectName, issueId: candidate.issueId, number: candidate.number, title: candidate.title, observedAtMs: candidate.syncedAtMs })),
        candidateObservation: { state: order.length ? 'recorded' : hasSnapshot ? 'not_observed' : 'no_snapshot', requiresRevalidation: true, order: 'observed_queue_order', hasMore: order.length > 5,
          availableCount, retryAtMs: now() < blockedUntilMs ? blockedUntilMs : null },
      };
    },
    /** `PUT /api/v1/esteira`: turns the pipeline on or off for the account, without a dialog. */
    setEsteira(ligada: boolean, operationId: string): { ligada: boolean; operationId: string; receipt: OperationReceipt } {
      const operation = storage.saveEsteiraChange({ ligada, operationId });
      if (ligada) void tick().catch(() => logFailure('BOARD_TICK_FAILED'));
      return { ligada, operationId: operation.operation_id, receipt: operation.receipt! };
    },
    close(): void { closed = true; clearInterval(timer); },
  };
}
export type Board = ReturnType<typeof createBoard>;
