import type { BoardQuery, BoardView, OperationReceipt } from '#contracts';
import type { Storage } from '../storage/index.js';
import type { Preparations } from '../projects/index.js';
import { pollingIntervalMs, type BoardContext, type BoardGitHub, type Snapshot } from './context.js';
import { createRotation } from './rotation.js';
import { createCards } from './cards.js';
import { createSync } from './sync.js';
import { createView } from './view.js';
import { createLocalUpdates } from './local-updates.js';
import { createCommands, type IssueStarter } from './commands.js';

export type { BoardGitHub } from './context.js';
export type { DispatchCandidate } from './rotation.js';
export type { CandidateSummary } from './view.js';
export type { ExecuteOutcome, IssueStarter, MoveOutcome, ReorderOutcome } from './commands.js';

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

/**
 * The Board: in-memory snapshot per project, the sync policy (GitHub is read only by the controller), presence of the open screens,
 * the round-robin between projects, the situation of each card and the operator commands. Nothing here is persisted except `board.updated` and the queue cycles.
 * The parts live in `sync`, `rotation`, `cards`, `view` and `commands`; this composes them.
 */
export function createBoard({ storage, github, now = () => Date.now(), tickMs = 1000, logFailure = () => undefined, preparations, start }: BoardDependencies) {
  const ctx: BoardContext = { storage, github, now, logFailure, snapshots: new Map<string, Snapshot>(), run: { blockedUntilMs: 0, closed: false } };
  const rotation = createRotation(ctx);
  const cards = createCards(ctx, rotation);
  const sync = createSync(ctx, tickMs);
  const view = createView(ctx, { rotation, cards, sync });
  const updates = createLocalUpdates(ctx);
  const commands = createCommands(ctx, { cards, sync, updates, ...(preparations ? { preparations } : {}), ...(start ? { start } : {}) });

  return {
    presence: sync.presence,
    view: view.view,
    issue: view.issue,
    changeIssueSettings(projectId: string, issueId: string, input: Parameters<typeof view.changeIssueSettings>[2], operationId: string, expectedRevision: string | undefined) {
      const outcome = view.changeIssueSettings(projectId, issueId, input, operationId, expectedRevision);
      sync.resetCadence(projectId);
      return outcome;
    },
    execute: commands.execute,
    move: commands.move,
    reorder: commands.reorder,
    /** An attempt started: the Quadro shows it from the Fábrica's records at once, with no GitHub read. */
    attemptStarted: updates.attemptStarted,
    /** The attempt's publication wrote a Status on the issue: the card moves, with no GitHub read. */
    statusProjected: updates.statusProjected,
    /** The attempt's watch read the issue (Status, assignees): the card follows, with no GitHub read. */
    issueObserved: updates.issueObserved,
    /** `Sincronizar` (and Configurar fluxo): reads again (Done too, when the screen shows it), reads whether "Item closed" is on, and answers from the fresh snapshot. */
    async sync(projectId: string, query: BoardQuery = {}): Promise<BoardView> {
      if (query.done !== undefined) sync.wantDone(projectId);
      await sync.synchronize(projectId, true);
      return view.view(projectId, query);
    },
    /** Reads the Board again without the operator asking for a `Sincronizar` (the end of a Sessão do Guia): no read of the Project's workflows. */
    refresh: (projectId: string): Promise<void> => sync.synchronize(projectId, false),
    syncAutomated: sync.synchronizeAutomated,
    /** Whether the project has any issue, open or closed, for the "Iniciar projeto" card action: only from the snapshot, never from GitHub; null while no sync has told. */
    hasIssues(projectId: string): boolean | null {
      const snapshot = ctx.snapshots.get(projectId);
      return snapshot?.syncedAtMs != null && snapshot.mappingValid ? snapshot.hasIssues : null;
    },
    tick: sync.tick,
    /** The polling interval of the settings, slowed while the GitHub quota is low: the pace of every watch of the controller. */
    pollingIntervalMs: (): number => pollingIntervalMs(ctx),
    /** The next Fila Ready card for the automatic dispatch, or null: pause, busy, a refresh pending after the last attempt, or nothing eligible. `skip` holds projects that just failed to start. */
    nextCandidate(skip: ReadonlySet<string> = new Set()) {
      const settings = storage.getSettings();
      if (ctx.run.closed || !settings.automation_enabled || !settings.account_id || sync.observeAttempt() || sync.refreshPending()) return null;
      return rotation.next(skip);
    },
    consumed: rotation.consumed,
    candidateSummary: view.candidateSummary,
    /** `PUT /api/v1/esteira`: turns the pipeline on or off for the account, without a dialog. */
    setPipelineEnabled(enabled: boolean, operationId: string): { enabled: boolean; operationId: string; receipt: OperationReceipt } {
      const operation = storage.savePipelineChange({ enabled, operationId });
      if (enabled) void sync.readNow().catch(() => logFailure('BOARD_TICK_FAILED'));
      return { enabled, operationId: operation.operation_id, receipt: operation.receipt! };
    },
    close(): void { ctx.run.closed = true; sync.close(); },
  };
}
export type Board = ReturnType<typeof createBoard>;
