import type { BoardItem, IssueExecuteResult } from '#contracts';
import { OperationError, type IssueCommand, type IssueCommandKind, type IssueCommandState } from '../storage/index.js';
import type { Preparations } from '../projects/index.js';
import { interpretIssue } from '../pipeline/index.js';
import type { IssueObservation } from '../github/index.js';
import { membershipOf, statusOf, versionOfObservation, versionOfItem } from './issue-version.js';
import { hasActiveAttempt, type BoardContext, type BoardGitHub, type Mapping } from './context.js';
import type { Cards } from './cards.js';
import type { Sync } from './sync.js';

/** Starts the attempt of an issue the operator executed (the pipeline's `startIssue`). The Board is created before the pipeline, so the composition binds it late. */
export type IssueStarter = (request: { projectId: string; issueId: string; operationId: string; previousAttemptId: string | null }) => Promise<{ resource: { id: string } }>;
/** What a move between Backlog and Ready concluded: `moved` only after the Status was read back from GitHub. */
export interface MoveOutcome { result: 'moved' | 'failed'; operationId: string; code?: string; message?: string }
/** What an Executar concluded: the result of the command and what the operator needs to know about it. */
export interface ExecuteOutcome { result: IssueExecuteResult; operationId: string; attemptId?: string; alreadyQueued?: boolean; pipelinePaused?: boolean; teammate?: string; code?: string; message?: string }
type CommandOutcome = ExecuteOutcome | MoveOutcome;

/** The wording of the refusals, by command: a move never speaks of executing. */
const wording = {
  execute: { stale: 'A issue mudou, confira antes de executar.', retry: 'Reabra a issue, confira as mudanças e execute de novo.', account: 'A conta do GitHub mudou. Confira a conta antes de executar.',
    notAllowed: 'executado', rateLimited: 'O GitHub limitou as consultas. Tente executar depois que o limite passar.' },
  status: { stale: 'A issue mudou, confira antes de mover o card.', retry: 'Reabra a issue, confira as mudanças e arraste de novo.', account: 'A conta do GitHub mudou. Confira a conta antes de mover o card.',
    notAllowed: 'movido', rateLimited: 'O GitHub limitou as consultas. Tente mover o card depois que o limite passar.' },
} as const satisfies Record<IssueCommandKind, Record<string, string>>;
const movedMessage = 'Não foi possível mover a issue no GitHub.';
const RECENT_OUTCOMES = 200;

function refuse(status: 409 | 503, code: string, message: string, recovery?: string): OperationError {
  return new OperationError(status, code, message, recovery ? { recovery } : undefined);
}

/** What the card must still be when the Status is written: in Backlog or Ready, solely the account's, with no open blocker and valid criteria (the issue as GitHub says it now). */
function queueable(data: IssueObservation, mapping: Mapping, accountId: string): boolean {
  const status = statusOf(membershipOf(data, mapping), mapping);
  const { issue } = data;
  return (status === null || status === mapping.status_option_ids.backlog || status === mapping.status_option_ids.ready)
    && issue.assignees.length === 1 && issue.assignees[0]!.id === accountId
    && issue.blockers.every(blocker => blocker.state !== 'OPEN')
    && interpretIssue({ title: issue.title, body: issue.body }).reasons.length === 0;
}

interface Target { projectId: string; issueId: string; operationId: string; kind: IssueCommandKind; mapping: Mapping; accountId: string; repositoryId: string }
interface Ports { readObservation: NonNullable<BoardGitHub['getIssueObservation']>; mutate: NonNullable<BoardGitHub['mutateOperatorCommand']> }
interface Book<O extends CommandOutcome> { running: Map<string, Promise<O>>; concluded: Map<string, O> }
const newBook = <O extends CommandOutcome>(): Book<O> => ({ running: new Map(), concluded: new Map() });

export interface CommandDependencies {
  /** Executar: the local prerequisites of a start and the start itself. Absent, Executar is refused. */
  preparations?: Pick<Preparations, 'checkStart'>;
  start?: IssueStarter;
}

/** The operator commands on an issue: Executar and the move between Backlog and Ready. One at a time, each registered before any GitHub write and concluded by a readback. */
export function createCommands(ctx: BoardContext, { cards, sync, preparations, start }: { cards: Cards; sync: Sync } & CommandDependencies) {
  const { storage, github, now, logFailure, snapshots, run } = ctx;
  const executes = newBook<ExecuteOutcome>();
  const moves = newBook<MoveOutcome>();
  let chain: Promise<unknown> = Promise.resolve();

  function portsOf(): Ports | null {
    const { getIssueObservation, mutateOperatorCommand } = github;
    return getIssueObservation && mutateOperatorCommand ? { readObservation: getIssueObservation.bind(github), mutate: mutateOperatorCommand.bind(github) } : null;
  }

  /** One operator command at a time; a repeated Idempotency-Key shares the one in flight. */
  function serial<O extends CommandOutcome>(book: Book<O>, operationId: string, task: () => Promise<O>): Promise<O> {
    const inFlight = book.running.get(operationId);
    if (inFlight) return inFlight;
    const next = chain.then(task);
    chain = next.catch(() => undefined);
    book.running.set(operationId, next);
    void next.then(() => book.running.delete(operationId), () => book.running.delete(operationId));
    return next;
  }

  /** Why the card of the Quadro cannot take the command, before anything is registered or written. */
  function assertExecutable(kind: IssueCommandKind, projectId: string, issueId: string, mapping: Mapping, version: string): BoardItem {
    const words = wording[kind];
    const snapshot = snapshots.get(projectId);
    if (!snapshot?.mappingValid) throw refuse(409, 'BOARD_NOT_SYNCED', 'O Quadro deste projeto ainda não foi sincronizado.', 'Sincronize o Quadro e tente de novo.');
    const item = snapshot.items.find(candidate => candidate.contentId === issueId);
    if (!item) throw refuse(409, 'ISSUE_NOT_EXECUTABLE', 'A issue não está nas colunas abertas do Quadro.', 'Sincronize o Quadro e confira a issue.');
    const lock = cards.lockFor(projectId, issueId);
    if (lock === 'attempt_active') throw refuse(409, 'ATTEMPT_ACTIVE', 'Esta issue já tem uma tentativa em andamento.');
    if (lock !== null) throw refuse(409, 'ISSUE_NOT_EXECUTABLE', `Este card não pode ser ${words.notAllowed}: confira o selo de situação.`, 'Sincronize o Quadro e confira a issue.');
    if (versionOfItem(item, mapping) !== version) throw refuse(409, 'ISSUE_CHANGED', words.stale, words.retry);
    return item;
  }
  /** What both commands check before registering: outside the rate limit, a configured project and account, and a card the operator can act on. */
  function admit(command: IssueCommand): { target: Target; item: BoardItem } {
    const { kind, projectId, issueId, operationId } = command;
    if (now() < run.blockedUntilMs) throw refuse(503, 'GITHUB_RATE_LIMITED', wording[kind].rateLimited, 'Aguarde o desbloqueio.');
    const configuration = storage.getConfiguration(projectId).view.configuration;
    const mapping = configuration.github_project;
    const accountId = storage.getSettings().account_id;
    const repositoryId = configuration.source.repository_id;
    if (!mapping || !accountId || !repositoryId) throw refuse(409, 'PROJECT_REQUIRED', 'O projeto não tem um quadro GitHub e uma conta configurados.', 'Configure o projeto e a conta do GitHub.');
    return { target: { projectId, issueId, operationId, kind, mapping, accountId, repositoryId }, item: assertExecutable(kind, projectId, issueId, mapping, command.issueVersion) };
  }

  /** The `beforeSend` of the writes of a command: the operation is registered, and the account and the issue are the ones the operator saw. The writer enforces the rest by itself. */
  function gateOf(target: Target, ports: Ports) {
    const { projectId, issueId, operationId, mapping, accountId, repositoryId } = target;
    const words = wording[target.kind];
    let refusal: OperationError | null = null;
    const authorize = (check: { version: string | null; noActiveAttempt?: boolean; queueable?: boolean }) => async (context: { assertActive(): void }): Promise<void> => {
      try {
        context.assertActive();
        storage.assertIssueCommandRegistered(operationId, projectId, target.kind);
        if (check.noActiveAttempt && storage.getIssueHistory(projectId, issueId)?.active === true) throw refuse(409, 'ATTEMPT_ACTIVE', 'Esta issue já tem uma tentativa em andamento.');
        const fresh = await ports.readObservation(issueId, mapping.id);
        if (fresh.state !== 'complete' || !fresh.data) throw refuse(503, 'GITHUB_READ_INCOMPLETE', 'Não foi possível confirmar o estado da issue no GitHub.', 'Tente de novo em instantes.');
        const { identity, issue } = fresh.data;
        if (identity.id !== accountId) throw refuse(409, 'ACCOUNT_CHANGED', words.account);
        if (issue.id !== issueId || issue.repository.id !== repositoryId || issue.state !== 'OPEN') throw refuse(409, 'ISSUE_CHANGED', words.stale);
        if (check.version !== null && versionOfObservation(fresh.data, mapping) !== check.version) throw refuse(409, 'ISSUE_CHANGED', words.stale, words.retry);
        if (check.queueable && !queueable(fresh.data, mapping, accountId)) throw refuse(409, 'ISSUE_CHANGED', words.stale, words.retry);
      } catch (error) { if (error instanceof OperationError) refusal = error; throw error; }
    };
    return { authorize, refusal: (): OperationError | null => refusal };
  }

  /**
   * The life of a command: a repeated Idempotency-Key answers with what the first call concluded; otherwise `admit` refuses before anything is
   * registered, the operation is registered, `conclude` writes and confirms, and the Board reads again so every tab learns what happened.
   */
  async function runCommand<O extends CommandOutcome>(book: Book<O>, command: IssueCommand, plan: { fromState(state: IssueCommandState): O; admit(): Promise<() => Promise<O>> }): Promise<O> {
    const { operationId, projectId } = command;
    if (storage.getOperation(operationId)) {
      const replay = storage.registerIssueCommand(command);
      if (replay.replayed) {
        const outcome = book.concluded.get(operationId) ?? plan.fromState(replay.state);
        if (!replay.state.finished) storage.finishIssueCommand(operationId, projectId, command.kind, outcome.result);
        return outcome;
      }
    }
    const conclude = await plan.admit();
    // From here on the operation exists: every GitHub write asserts it in `beforeSend`.
    storage.registerIssueCommand(command);
    const outcome = await conclude();
    storage.finishIssueCommand(operationId, projectId, command.kind, outcome.result);
    book.concluded.set(operationId, outcome);
    if (book.concluded.size > RECENT_OUTCOMES) book.concluded.delete(book.concluded.keys().next().value!);
    if (now() >= run.blockedUntilMs) await sync.syncQuietly(projectId, sync.scopeOf(projectId));
    return outcome;
  }

  // ---- Executar ----
  const interrupted = (operationId: string): ExecuteOutcome => ({ result: 'failed', operationId, code: 'EXECUTE_INTERRUPTED',
    message: 'O comando foi interrompido antes de terminar. Confira a issue no GitHub e execute de novo se for o caso.' });

  /** `POST …/execute`: Executar / Reexecutar. */
  function execute(projectId: string, issueId: string, issueVersion: string, operationId: string): Promise<ExecuteOutcome> {
    return serial(executes, operationId, async () => {
      if (run.closed) throw refuse(503, 'BOARD_CLOSED', 'O controlador está encerrando.');
      const ports = portsOf();
      if (!start || !preparations || !ports) throw refuse(503, 'EXECUTE_UNAVAILABLE', 'Executar não está disponível neste ambiente.');
      const command: IssueCommand = { kind: 'execute', operationId, projectId, issueId, issueVersion };
      return runCommand(executes, command, {
        // A command registered but never concluded (the controller stopped in the middle): nothing is assumed about GitHub.
        fromState: state => state.finished ? { result: state.result === 'moved' ? 'failed' : state.result, operationId, ...(state.attemptId ? { attemptId: state.attemptId } : {}) } : interrupted(operationId),
        async admit() {
          const { target, item } = admit(command);
          const prerequisites = await preparations.checkStart(projectId, issueId);
          if (prerequisites.length > 0) {
            const first = prerequisites[0]!;
            throw new OperationError(409, first.code, first.message, { facts: { prerequisite_codes: prerequisites.map(entry => entry.code).join(',') }, recovery: first.recovery });
          }
          return () => concludeExecute(target, item, issueVersion, { ...ports, start });
        },
      });
    });
  }

  async function concludeExecute(target: Target, item: BoardItem, issueVersion: string, ports: Ports & { start: IssueStarter }): Promise<ExecuteOutcome> {
    const { projectId, issueId, operationId, mapping, accountId, repositoryId } = target;
    const failed = (code: string, message: string): ExecuteOutcome => ({ result: 'failed', operationId, code, message });
    const gate = gateOf(target, ports);
    const write = (command: Parameters<Ports['mutate']>[0]['command'], check: Parameters<typeof gate.authorize>[0]) => ports.mutate({ command, operationId, accountId, authorize: gate.authorize(check) });
    try {
      // 1. Assign (additive). An issue already assigned to the account is only confirmed, by a fresh read.
      if ((item.issue?.assignees.length ?? 0) === 0) {
        const assigned = await write({ kind: 'add_assignee', issueId, assigneeId: accountId }, { version: issueVersion });
        if (!assigned.sent) {
          const stopped = gate.refusal();
          return failed(stopped?.code ?? assigned.reason ?? 'ASSIGN_NOT_SENT', stopped?.message ?? 'Não foi possível atribuir a issue a você no GitHub.');
        }
      } else await gate.authorize({ version: issueVersion })({ assertActive: () => undefined });
      // 2. Readback: the observed assignees decide the race.
      const after = await ports.readObservation(issueId, mapping.id);
      if (after.state !== 'complete' || !after.data) return failed('GITHUB_READBACK_FAILED', 'A atribuição foi enviada, mas não foi possível confirmá-la no GitHub. A issue pode ter ficado atribuída a você e parada.');
      const assignees = after.data.issue.assignees;
      if (!assignees.some(assignee => assignee.id === accountId)) return failed('ASSIGNMENT_NOT_CONFIRMED', 'O GitHub não confirmou a atribuição da issue a você.');
      const others = assignees.filter(assignee => assignee.id !== accountId);
      if (others.length > 0) {
        // Lost race: only the account's own assignment is undone, and the Status is left alone. A failed undo is said, never reported as a clean loss.
        const undone = await write({ kind: 'remove_assignee', issueId, assigneeId: accountId }, { version: null });
        if (!undone.sent) {
          return failed('LOST_RACE_UNDO_FAILED', `${others[0]!.login} assumiu a issue antes de você, mas não foi possível desfazer a sua atribuição no GitHub. Remova-a manualmente.`);
        }
        return { result: 'lost_race', operationId, teammate: others[0]!.login };
      }
      // 3. Start now when the pipeline is free (even paused); otherwise queue in Ready.
      if (!hasActiveAttempt(storage)) {
        const latest = storage.getLatestProjectIssueAttempt(projectId, repositoryId, issueId);
        if (latest?.active) return failed('ATTEMPT_ACTIVE', 'Esta issue já tem uma tentativa em andamento.');
        try {
          const operation = await ports.start({ projectId, issueId, operationId, previousAttemptId: latest?.id ?? null });
          return { result: 'started', operationId, attemptId: operation.resource.id };
        } catch (error) {
          return failed(error instanceof OperationError ? error.code : 'START_FAILED', 'A issue ficou atribuída a você, mas a tentativa não começou.');
        }
      }
      const membership = membershipOf(after.data, mapping);
      const wasReady = statusOf(membership, mapping) === mapping.status_option_ids.ready;
      if (!wasReady) {
        if (!membership) return failed('PROJECT_MEMBERSHIP_MISSING', 'A issue não está mais no GitHub Project deste projeto.');
        // The Status is written only while the card is still what Executar queues: a human may have moved or changed it since the readback.
        const moved = await write({ kind: 'set_status', projectId: mapping.id, itemId: membership.itemId, to: 'ready' }, { version: null, queueable: true });
        if (!moved.sent) {
          const stopped = gate.refusal();
          return failed(stopped?.code ?? moved.reason ?? 'STATUS_NOT_SENT', stopped?.message ?? 'A issue ficou atribuída a você, mas não foi possível movê-la para Ready.');
        }
        const confirmed = await ports.readObservation(issueId, mapping.id);
        if (confirmed.state !== 'complete' || statusOf(membershipOf(confirmed.data, mapping), mapping) !== mapping.status_option_ids.ready) {
          return failed('STATUS_NOT_CONFIRMED', 'A issue ficou atribuída a você, mas o GitHub não confirmou o Status Ready.');
        }
      }
      const cycle = storage.openQueueCycle(accountId, projectId, issueId);
      const paused = !storage.getSettings().automation_enabled || !storage.getConfiguration(projectId).view.configuration.automation_enabled;
      return { result: 'queued', operationId, ...(wasReady && !cycle.opened && (item.issue?.assignees.length ?? 0) > 0 ? { alreadyQueued: true } : {}), ...(paused ? { pipelinePaused: true } : {}) };
    } catch (error) {
      if (error instanceof OperationError) return failed(error.code, error.message);
      logFailure('BOARD_EXECUTE_FAILED');
      return failed('EXECUTE_FAILED', 'Não foi possível concluir o comando. Confira a issue no GitHub.');
    }
  }

  // ---- Mover entre Backlog e Ready ----
  /** `POST …/status`: Backlog ↔ Ready by dragging. Same rules as Executar before anything is written (free or the account's card, no active attempt, issue as seen, outside the rate limit), and `moved` only after the readback. */
  function move(projectId: string, issueId: string, to: 'Backlog' | 'Ready', issueVersion: string, operationId: string): Promise<MoveOutcome> {
    return serial(moves, operationId, async () => {
      if (run.closed) throw refuse(503, 'BOARD_CLOSED', 'O controlador está encerrando.');
      const ports = portsOf();
      if (!ports) throw refuse(503, 'MOVE_UNAVAILABLE', 'Mover cards não está disponível neste ambiente.');
      const command: IssueCommand = { kind: 'status', operationId, projectId, issueId, issueVersion, to };
      return runCommand(moves, command, {
        fromState: state => state.finished ? { result: state.result === 'moved' ? 'moved' : 'failed', operationId }
          : { result: 'failed', operationId, code: 'MOVE_INTERRUPTED', message: 'O movimento foi interrompido antes de terminar. Confira a issue no GitHub e arraste de novo se for o caso.' },
        async admit() {
          const { target, item } = admit(command);
          if (item.status?.optionId === target.mapping.status_option_ids[to === 'Ready' ? 'ready' : 'backlog']) throw refuse(409, 'STATUS_UNCHANGED', `A issue já está em ${to}.`, 'Sincronize o Quadro.');
          return () => concludeMove(target, item, issueVersion, to, ports);
        },
      });
    });
  }

  async function concludeMove(target: Target, item: BoardItem, issueVersion: string, to: 'Backlog' | 'Ready', ports: Ports): Promise<MoveOutcome> {
    const { issueId, operationId, mapping, accountId } = target;
    const failed = (code: string, message: string): MoveOutcome => ({ result: 'failed', operationId, code, message });
    const key = to === 'Ready' ? 'ready' : 'backlog';
    const gate = gateOf(target, ports);
    try {
      const sent = await ports.mutate({ command: { kind: 'set_status', projectId: mapping.id, itemId: item.id, to: key }, operationId, accountId,
        authorize: gate.authorize({ version: issueVersion, noActiveAttempt: true }) });
      if (!sent.sent) {
        const stopped = gate.refusal();
        return failed(stopped?.code ?? sent.reason ?? 'STATUS_NOT_SENT', stopped?.message ?? movedMessage);
      }
      const confirmed = await ports.readObservation(issueId, mapping.id);
      if (confirmed.state !== 'complete' || statusOf(membershipOf(confirmed.data, mapping), mapping) !== mapping.status_option_ids[key]) {
        return failed('STATUS_NOT_CONFIRMED', `O GitHub não confirmou o Status ${to}. Sincronize o Quadro e confira a issue.`);
      }
      return { result: 'moved', operationId };
    } catch (error) {
      if (error instanceof OperationError) return failed(error.code, error.message);
      logFailure('BOARD_MOVE_FAILED');
      return failed('MOVE_FAILED', movedMessage);
    }
  }

  return { execute, move };
}
