import { createHash } from 'node:crypto';
import type { BoardCard, BoardColumnKey, BoardItem, BoardQuery, BoardView, DeliveryMode, GitHubQueryResult, IssueExecuteResult, IssueSettingsInput, IssueSettingsSection, IssueView, OperationReceipt, ProjectConfiguration } from '#contracts';
import { OperationError, type Storage } from '../storage/index.js';
import type { GitHub } from '../github/index.js';
import { matchesObservedV3StatusMapping, type Preparations } from '../projects/index.js';
import { versionOfItem, versionOfObservation } from './issue-version.js';
import { assess, orderWithinProject, situationOf, type ProjectRule } from './situation.js';
import { createPresence, type Presence } from './presence.js';
import { contentOf, lockOf, settingsSection } from './issue-view.js';

export type BoardGitHub = Pick<GitHub, 'getProject' | 'listBoardItems' | 'invalidateProject' | 'isQuotaLow'> & Partial<Pick<GitHub, 'getIssueObservation' | 'mutateOperatorCommand'>>;
/** Starts the attempt of an issue the operator executed (the pipeline's `startIssue`). The Board is created before the pipeline, so the composition binds it late. */
export type IssueStarter = (request: { projectId: string; issueId: string; operationId: string; previousAttemptId: string | null }) => Promise<{ resource: { id: string } }>;
/** What an Executar concluded: the result of the command and what the operator needs to know about it. */
/** What a move between Backlog and Ready concluded: `moved` only after the Status was read back from GitHub. */
export interface MoveOutcome { result: 'moved' | 'failed'; operationId: string; code?: string; message?: string }
export interface ExecuteOutcome { result: IssueExecuteResult; operationId: string; attemptId?: string; alreadyQueued?: boolean; esteiraPausada?: boolean; teammate?: string; code?: string; message?: string }
export interface BoardDependencies {
  storage: Storage;
  github: BoardGitHub;
  /** Clock of the sync policy and of the presence. Tests drive it with fake timers. */
  now?: () => number;
  /** How often the policy is evaluated; it only reads GitHub when a project is due. */
  tickMs?: number;
  logFailure?: (code: string) => void;
  /** Executar: the local prerequisites of a start and the start itself. Absent, Executar is refused. */
  preparations?: Pick<Preparations, 'checkStart'>;
  start?: IssueStarter;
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
export function createBoard({ storage, github, now = () => Date.now(), tickMs = 1000, logFailure = () => undefined, preparations, start }: BoardDependencies) {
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
        assignees: card.assignees, situation, adjusted: card.issueId !== null && adjusted.has(card.issueId), issue_version: versionOfItem(item, mapping) };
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
        column: card?.column ?? null, situation: card?.situation ?? null, adjusted: settings.saved !== null, issue_version: card?.issue_version ?? null,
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

  const executions = new Map<string, Promise<ExecuteOutcome | MoveOutcome>>();
  const concluded = new Map<string, ExecuteOutcome | MoveOutcome>();
  let commands: Promise<unknown> = Promise.resolve();
  const staleMessage = 'A issue mudou, confira antes de executar.';

  function refuse(status: 409 | 503, code: string, message: string, recovery?: string): OperationError {
    return new OperationError(status, code, message, recovery ? { recovery } : undefined);
  }
  /** Why the card of the Quadro cannot be executed, before anything is registered or written. */
  function assertExecutable(projectId: string, issueId: string, mapping: Mapping, version: string, action: 'executado' | 'movido' = 'executado'): BoardItem {
    const snapshot = snapshots.get(projectId);
    if (!snapshot?.mappingValid) throw refuse(409, 'BOARD_NOT_SYNCED', 'O Quadro deste projeto ainda não foi sincronizado.', 'Sincronize o Quadro e tente de novo.');
    const item = snapshot.items.find(candidate => candidate.contentId === issueId);
    if (!item) throw refuse(409, 'ISSUE_NOT_EXECUTABLE', 'A issue não está nas colunas abertas do Quadro.', 'Sincronize o Quadro e confira a issue.');
    const lock = lockFor(projectId, issueId, cardFor(projectId, item));
    if (lock === 'attempt_active') throw refuse(409, 'ATTEMPT_ACTIVE', 'Esta issue já tem uma tentativa em andamento.');
    if (lock !== null) throw refuse(409, 'ISSUE_NOT_EXECUTABLE', `Este card não pode ser ${action}: confira o selo de situação.`, 'Sincronize o Quadro e confira a issue.');
    if (versionOfItem(item, mapping) !== version) throw refuse(409, 'ISSUE_CHANGED', staleMessage, 'Reabra a issue, confira as mudanças e execute de novo.');
    return item;
  }

  /** The conclusion of a command that was registered but never concluded (the controller stopped in the middle). Nothing is assumed about GitHub. */
  const interrupted = (operationId: string): ExecuteOutcome => ({ result: 'failed', operationId, code: 'EXECUTE_INTERRUPTED',
    message: 'O comando foi interrompido antes de terminar. Confira a issue no GitHub e execute de novo se for o caso.' });
  const outcomeOfState = (operationId: string, state: ReturnType<Storage['getIssueExecuteState']>): ExecuteOutcome => {
    if (!state.finished) return (concluded.get(operationId) as ExecuteOutcome | undefined) ?? interrupted(operationId);
    return (concluded.get(operationId) as ExecuteOutcome | undefined) ?? { result: state.result as IssueExecuteResult, operationId, ...(state.attemptId ? { attemptId: state.attemptId } : {}) };
  };

  async function perform(projectId: string, issueId: string, issueVersion: string, operationId: string): Promise<ExecuteOutcome> {
    if (closed) throw refuse(503, 'BOARD_CLOSED', 'O controlador está encerrando.');
    if (!start || !preparations || !github.getIssueObservation || !github.mutateOperatorCommand) throw refuse(503, 'EXECUTE_UNAVAILABLE', 'Executar não está disponível neste ambiente.');
    const readObservation = github.getIssueObservation.bind(github); const mutate = github.mutateOperatorCommand.bind(github);
    // A repeated Idempotency-Key answers with what the first call concluded, whatever the issue looks like now.
    if (storage.getOperation(operationId)) {
      const replay = storage.registerIssueExecute({ operationId, projectId, issueId, issueVersion });
      if (replay.replayed) {
        const outcome = outcomeOfState(operationId, replay.state);
        if (!replay.state.finished) storage.finishIssueExecute(operationId, projectId, outcome.result);
        return outcome;
      }
    }
    const configuration = storage.getConfiguration(projectId).view.configuration;
    const mapping = configuration.github_project;
    const accountId = storage.getSettings().account_id;
    const repositoryId = configuration.source.repository_id;
    if (!mapping || !accountId || !repositoryId) throw refuse(409, 'PROJECT_REQUIRED', 'O projeto não tem um quadro GitHub e uma conta configurados.', 'Configure o projeto e a conta do GitHub.');
    const item = assertExecutable(projectId, issueId, mapping, issueVersion);
    const prerequisites = await preparations.checkStart(projectId, issueId);
    if (prerequisites.length > 0) {
      const first = prerequisites[0]!;
      throw new OperationError(409, first.code, first.message, { facts: { prerequisite_codes: prerequisites.map(entry => entry.code).join(',') }, recovery: first.recovery });
    }
    // From here on the operation exists: every GitHub write asserts it in `beforeSend`.
    storage.registerIssueExecute({ operationId, projectId, issueId, issueVersion });
    const outcome = await conclude(projectId, issueId, issueVersion, operationId, item, mapping, accountId, repositoryId, { start, readObservation, mutate });
    storage.finishIssueExecute(operationId, projectId, outcome.result);
    concluded.set(operationId, outcome);
    if (concluded.size > 200) concluded.delete(concluded.keys().next().value!);
    // The confirmation read: the snapshot, the cycles and the Quadro of every open tab learn what happened.
    if (now() >= blockedUntilMs) await sync(projectId, { queue: true, done: snapshots.get(projectId)?.doneExpanded ?? false }).catch(() => logFailure('BOARD_SYNC_FAILED'));
    return outcome;
  }

  async function conclude(projectId: string, issueId: string, issueVersion: string, operationId: string, item: BoardItem, mapping: Mapping, accountId: string, repositoryId: string,
    ports: { start: IssueStarter; readObservation: NonNullable<BoardGitHub['getIssueObservation']>; mutate: NonNullable<BoardGitHub['mutateOperatorCommand']> }): Promise<ExecuteOutcome> {
    const failed = (code: string, message: string): ExecuteOutcome => ({ result: 'failed', operationId, code, message });
    let refusal: OperationError | null = null;
    const gate = async (context: { assertActive(): void }, expectedVersion: string | null): Promise<void> => {
      try {
        context.assertActive();
        storage.assertIssueExecuteRegistered(operationId, projectId);
        const fresh = await ports.readObservation(issueId, mapping.id);
        if (fresh.state !== 'complete' || !fresh.data) throw refuse(503, 'GITHUB_READ_INCOMPLETE', 'Não foi possível confirmar o estado da issue no GitHub.', 'Tente de novo em instantes.');
        const { identity, issue } = fresh.data;
        if (identity.id !== accountId) throw refuse(409, 'ACCOUNT_CHANGED', 'A conta do GitHub mudou. Confira a conta antes de executar.');
        if (issue.id !== issueId || issue.repository.id !== repositoryId || issue.state !== 'OPEN') throw refuse(409, 'ISSUE_CHANGED', staleMessage);
        if (expectedVersion !== null && versionOfObservation(fresh.data, mapping) !== expectedVersion) throw refuse(409, 'ISSUE_CHANGED', staleMessage, 'Reabra a issue, confira as mudanças e execute de novo.');
      } catch (error) { if (error instanceof OperationError) refusal = error; throw error; }
    };
    const own = (expectedVersion: string | null) => async (context: { assertActive(): void }) => gate(context, expectedVersion);
    const command = async (kind: 'add_assignee' | 'remove_assignee', expectedVersion: string | null) =>
      ports.mutate({ command: { kind, issueId, assigneeId: accountId }, operationId, accountId, authorize: own(expectedVersion) });
    try {
      refusal = null;
      // 1. Assign (additive). An issue already assigned to the account is only confirmed, by a fresh read.
      if ((item.issue?.assignees.length ?? 0) === 0) {
        const assigned = await command('add_assignee', issueVersion);
        if (!assigned.sent) {
          const stopped = refusal as OperationError | null;
          return failed(stopped?.code ?? assigned.reason ?? 'ASSIGN_NOT_SENT', stopped?.message ?? 'Não foi possível atribuir a issue a você no GitHub.');
        }
      } else await gate({ assertActive: () => undefined }, issueVersion);
      // 2. Readback: the observed assignees decide the race.
      const after = await ports.readObservation(issueId, mapping.id);
      if (after.state !== 'complete' || !after.data) return failed('GITHUB_READBACK_FAILED', 'A atribuição foi enviada, mas não foi possível confirmá-la no GitHub. A issue pode ter ficado atribuída a você e parada.');
      const assignees = after.data.issue.assignees;
      if (!assignees.some(assignee => assignee.id === accountId)) return failed('ASSIGNMENT_NOT_CONFIRMED', 'O GitHub não confirmou a atribuição da issue a você.');
      const others = assignees.filter(assignee => assignee.id !== accountId);
      if (others.length > 0) {
        // Lost race: only the account's own assignment is undone, and the Status is left alone.
        await command('remove_assignee', null);
        return { result: 'lost_race', operationId, teammate: others[0]!.login };
      }
      // 3. Start now when the esteira is free (even paused); otherwise queue in Ready.
      if (!hasActiveAttempt()) {
        const latest = storage.getLatestProjectIssueAttempt(projectId, repositoryId, issueId);
        if (latest?.active) return failed('ATTEMPT_ACTIVE', 'Esta issue já tem uma tentativa em andamento.');
        try {
          const operation = await ports.start({ projectId, issueId, operationId, previousAttemptId: latest?.id ?? null });
          return { result: 'started', operationId, attemptId: operation.resource.id };
        } catch (error) {
          return failed(error instanceof OperationError ? error.code : 'START_FAILED',
            'A issue ficou atribuída a você, mas a tentativa não começou.');
        }
      }
      const membership = after.data.issue.memberships.find(entry => entry.projectId === mapping.id && !entry.archived);
      const status = membership?.statusValues.find(value => value.fieldId === mapping.status_field_id)?.optionId ?? null;
      const wasReady = status === mapping.status_option_ids.ready;
      if (!wasReady) {
        if (!membership) return failed('PROJECT_MEMBERSHIP_MISSING', 'A issue não está mais no GitHub Project deste projeto.');
        const moved = await ports.mutate({ command: { kind: 'set_status', projectId: mapping.id, itemId: membership.itemId, fieldId: mapping.status_field_id, optionId: mapping.status_option_ids.ready, to: 'ready', statusOptions: { backlog: mapping.status_option_ids.backlog, ready: mapping.status_option_ids.ready } },
          operationId, accountId, authorize: own(null) });
        if (!moved.sent) return failed(moved.reason ?? 'STATUS_NOT_SENT', 'A issue ficou atribuída a você, mas não foi possível movê-la para Ready.');
        const confirmed = await ports.readObservation(issueId, mapping.id);
        const confirmedStatus = confirmed.data?.issue.memberships.find(entry => entry.projectId === mapping.id && !entry.archived)?.statusValues
          .find(value => value.fieldId === mapping.status_field_id)?.optionId;
        if (confirmed.state !== 'complete' || confirmedStatus !== mapping.status_option_ids.ready) {
          return failed('STATUS_NOT_CONFIRMED', 'A issue ficou atribuída a você, mas o GitHub não confirmou o Status Ready.');
        }
      }
      const cycle = storage.openQueueCycle(accountId, projectId, issueId);
      const paused = !storage.getSettings().automation_enabled || !storage.getConfiguration(projectId).view.configuration.automation_enabled;
      return { result: 'queued', operationId, ...(wasReady && !cycle.opened && (item.issue?.assignees.length ?? 0) > 0 ? { alreadyQueued: true } : {}), ...(paused ? { esteiraPausada: true } : {}) };
    } catch (error) {
      if (error instanceof OperationError) return failed(error.code, error.message);
      logFailure('BOARD_EXECUTE_FAILED');
      return failed('EXECUTE_FAILED', 'Não foi possível concluir o comando. Confira a issue no GitHub.');
    }
  }

  /** One operator command at a time; a repeated Idempotency-Key shares the one in flight or replays what it concluded. */
  function serial<T extends ExecuteOutcome | MoveOutcome>(operationId: string, task: () => Promise<T>): Promise<T> {
    const running = executions.get(operationId);
    if (running) return running as Promise<T>;
    const run = commands.then(task);
    commands = run.catch(() => undefined);
    executions.set(operationId, run);
    void run.then(() => executions.delete(operationId), () => executions.delete(operationId));
    return run;
  }
  /** `POST …/execute`: Executar / Reexecutar. */
  function execute(projectId: string, issueId: string, issueVersion: string, operationId: string): Promise<ExecuteOutcome> {
    return serial(operationId, () => perform(projectId, issueId, issueVersion, operationId));
  }

  const movedMessage = 'Não foi possível mover a issue no GitHub.';
  /** `POST …/status`: Backlog ↔ Ready by dragging. Same rules as Executar before anything is written (free or the account's card, no active attempt, issue as seen, outside the rate limit), and `moved` only after the readback. */
  function move(projectId: string, issueId: string, to: 'Backlog' | 'Ready', issueVersion: string, operationId: string): Promise<MoveOutcome> {
    return serial(operationId, () => performMove(projectId, issueId, to, issueVersion, operationId));
  }
  async function performMove(projectId: string, issueId: string, to: 'Backlog' | 'Ready', issueVersion: string, operationId: string): Promise<MoveOutcome> {
    if (closed) throw refuse(503, 'BOARD_CLOSED', 'O controlador está encerrando.');
    if (!github.getIssueObservation || !github.mutateOperatorCommand) throw refuse(503, 'MOVE_UNAVAILABLE', 'Mover cards não está disponível neste ambiente.');
    const readObservation = github.getIssueObservation.bind(github); const mutate = github.mutateOperatorCommand.bind(github);
    const command = { operationId, projectId, issueId, issueVersion, to };
    if (storage.getOperation(operationId)) {
      const replay = storage.registerIssueExecute(command);
      if (replay.replayed) {
        const known = concluded.get(operationId) as MoveOutcome | undefined;
        const outcome: MoveOutcome = known ?? (replay.state.finished ? { result: replay.state.result === 'moved' ? 'moved' : 'failed', operationId }
          : { result: 'failed', operationId, code: 'MOVE_INTERRUPTED', message: 'O movimento foi interrompido antes de terminar. Confira a issue no GitHub e arraste de novo se for o caso.' });
        if (!replay.state.finished) storage.finishIssueExecute(operationId, projectId, outcome.result, 'status');
        return outcome;
      }
    }
    if (now() < blockedUntilMs) throw refuse(503, 'GITHUB_RATE_LIMITED', 'O GitHub limitou as consultas. Tente mover o card depois que o limite passar.', 'Aguarde o desbloqueio.');
    const configuration = storage.getConfiguration(projectId).view.configuration;
    const mapping = configuration.github_project;
    const accountId = storage.getSettings().account_id;
    const repositoryId = configuration.source.repository_id;
    if (!mapping || !accountId || !repositoryId) throw refuse(409, 'PROJECT_REQUIRED', 'O projeto não tem um quadro GitHub e uma conta configurados.', 'Configure o projeto e a conta do GitHub.');
    const item = assertExecutable(projectId, issueId, mapping, issueVersion, 'movido');
    const targetKey = to === 'Ready' ? 'ready' : 'backlog';
    if (item.status?.optionId === mapping.status_option_ids[targetKey]) throw refuse(409, 'STATUS_UNCHANGED', `A issue já está em ${to}.`, 'Sincronize o Quadro.');
    storage.registerIssueExecute(command);
    const outcome = await concludeMove(command, item, mapping, accountId, repositoryId, { readObservation, mutate });
    storage.finishIssueExecute(operationId, projectId, outcome.result, 'status');
    concluded.set(operationId, outcome);
    if (concluded.size > 200) concluded.delete(concluded.keys().next().value!);
    if (now() >= blockedUntilMs) await sync(projectId, { queue: true, done: snapshots.get(projectId)?.doneExpanded ?? false }).catch(() => logFailure('BOARD_SYNC_FAILED'));
    return outcome;
  }
  async function concludeMove(command: { operationId: string; projectId: string; issueId: string; issueVersion: string; to: 'Backlog' | 'Ready' }, item: BoardItem, mapping: Mapping, accountId: string, repositoryId: string,
    ports: { readObservation: NonNullable<BoardGitHub['getIssueObservation']>; mutate: NonNullable<BoardGitHub['mutateOperatorCommand']> }): Promise<MoveOutcome> {
    const { operationId, projectId, issueId, issueVersion } = command;
    const failed = (code: string, message: string): MoveOutcome => ({ result: 'failed', operationId, code, message });
    const key = command.to === 'Ready' ? 'ready' : 'backlog';
    const target = mapping.status_option_ids[key];
    const statusOf = (data: { issue: { memberships: readonly { projectId: string; archived: boolean; statusValues: readonly { fieldId: string; optionId: string | null }[] }[] } } | null | undefined): string | null | undefined =>
      data?.issue.memberships.find(entry => entry.projectId === mapping.id && !entry.archived)?.statusValues.find(value => value.fieldId === mapping.status_field_id)?.optionId;
    let refusal: OperationError | null = null;
    // The same `beforeSend` of Executar: the operation is registered, the account and the issue are the ones the operator saw, and no attempt of the issue is active.
    const authorize = async (context: { assertActive(): void }): Promise<void> => {
      try {
        context.assertActive();
        storage.assertIssueExecuteRegistered(operationId, projectId, 'status');
        if (storage.getIssueHistory(projectId, issueId)?.active === true) throw refuse(409, 'ATTEMPT_ACTIVE', 'Esta issue já tem uma tentativa em andamento.');
        const fresh = await ports.readObservation(issueId, mapping.id);
        if (fresh.state !== 'complete' || !fresh.data) throw refuse(503, 'GITHUB_READ_INCOMPLETE', 'Não foi possível confirmar o estado da issue no GitHub.', 'Tente de novo em instantes.');
        const { identity, issue } = fresh.data;
        if (identity.id !== accountId) throw refuse(409, 'ACCOUNT_CHANGED', 'A conta do GitHub mudou. Confira a conta antes de mover o card.');
        if (issue.id !== issueId || issue.repository.id !== repositoryId || issue.state !== 'OPEN') throw refuse(409, 'ISSUE_CHANGED', staleMessage);
        if (versionOfObservation(fresh.data, mapping) !== issueVersion) throw refuse(409, 'ISSUE_CHANGED', staleMessage, 'Reabra a issue, confira as mudanças e arraste de novo.');
      } catch (error) { if (error instanceof OperationError) refusal = error; throw error; }
    };
    try {
      const sent = await ports.mutate({ command: { kind: 'set_status', projectId: mapping.id, itemId: item.id, fieldId: mapping.status_field_id, optionId: target, to: key,
        statusOptions: { backlog: mapping.status_option_ids.backlog, ready: mapping.status_option_ids.ready } }, operationId, accountId, authorize });
      if (!sent.sent) {
        const stopped = refusal as OperationError | null;
        return failed(stopped?.code ?? sent.reason ?? 'STATUS_NOT_SENT', stopped?.message ?? movedMessage);
      }
      const confirmed = await ports.readObservation(issueId, mapping.id);
      if (confirmed.state !== 'complete' || statusOf(confirmed.data) !== target) return failed('STATUS_NOT_CONFIRMED', `O GitHub não confirmou o Status ${command.to}. Sincronize o Quadro e confira a issue.`);
      return { result: 'moved', operationId };
    } catch (error) {
      if (error instanceof OperationError) return failed(error.code, error.message);
      logFailure('BOARD_MOVE_FAILED');
      return failed('MOVE_FAILED', movedMessage);
    }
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
    execute,
    move,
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
