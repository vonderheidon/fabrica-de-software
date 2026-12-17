import type { BoardItem, IssueExecuteResult } from '#contracts';
import { OperationError, type IssueCommand, type IssueCommandTarget } from '../storage/index.js';
import type { Preparations } from '../projects/index.js';
import type { IssueObservation } from '../github/index.js';
import { membershipOf, statusOf } from './issue-facts.js';
import { hasActiveAttempt, type BoardContext } from './context.js';
import type { Cards } from './cards.js';
import type { Sync } from './sync.js';
import type { LocalUpdates } from './local-updates.js';
import { newOutcomes, createCommandRunner } from './command-runner.js';
import { createCommandGuard, githubPortsOf, type CommandScope, type GitHubPorts, type WriteCheck } from './command-guard.js';
import { moveNotSent, moveToDoneNotSent, refuse, wording } from './command-wording.js';

/** Starts the attempt of an issue the operator executed (the pipeline's `startIssue`). The Board is created before the pipeline, so the composition binds it late. */
export type IssueStarter = (request: { projectId: string; issueId: string; operationId: string; previousAttemptId: string | null }) => Promise<{ resource: { id: string } }>;
/** What a move concluded (Backlog ↔ Ready, or a closed issue to Done): `moved` only when the Status GitHub returned from the write is the destination. `partial` (with `failed`): the Status write was confirmed and a later step failed, so the card is in the destination. */
export interface MoveOutcome { result: 'moved' | 'lost_race' | 'failed'; operationId: string; partial?: boolean; pipelinePaused?: boolean; teammate?: string; code?: string; message?: string }
/** What a reorder concluded: `moved` only when GitHub answered with the new order of the Project. */
export interface ReorderOutcome { result: 'moved' | 'failed'; operationId: string; code?: string; message?: string }
/** What an Executar concluded: the result of the command and what the operator needs to know about it. */
export interface ExecuteOutcome { result: IssueExecuteResult; operationId: string; attemptId?: string; alreadyQueued?: boolean; pipelinePaused?: boolean; teammate?: string; code?: string; message?: string }

export interface CommandDependencies {
  /** Executar: the local prerequisites of a start and the start itself. Absent, Executar is refused. */
  preparations?: Pick<Preparations, 'checkStart'>;
  start?: IssueStarter;
}

type Write = Parameters<GitHubPorts['mutate']>[0]['command'];

/** The number the Histórico shows for the card; a card of the Quadro that an operator command acts on is always an issue. */
function numberOf(item: BoardItem): number {
  if (!item.issue) throw refuse(409, 'ISSUE_NOT_EXECUTABLE', 'A issue ainda não foi lida no Quadro.', 'Sincronize o Quadro e confira a issue.');
  return item.issue.number;
}

/** The operator commands on an issue: Executar, the move between Backlog and Ready and the move of a closed issue to Done. One at a time, each registered before any GitHub write and confirmed by the state each write returns (a read only when the answer was unusable). */
export function createCommands(ctx: BoardContext, { cards, sync, updates, preparations, start }: { cards: Cards; sync: Sync; updates: Pick<LocalUpdates, 'issueObserved' | 'placed'> } & CommandDependencies) {
  const { storage, github, logFailure, run } = ctx;
  const guard = createCommandGuard(ctx, cards);
  const runner = createCommandRunner(ctx, sync);
  /** What a command learned of the issue (its read, each write's answer) is the news of the card: the Board is not read again after a command. */
  const learn = (projectId: string) => (observation: Parameters<typeof updates.issueObserved>[1]): void => updates.issueObserved(projectId, observation);
  const executions = newOutcomes<ExecuteOutcome>();
  const moves = newOutcomes<MoveOutcome>();
  const reorders = newOutcomes<ReorderOutcome>();
  /** The write of a position of this command; the order GitHub answers with brings the snapshot along. */
  const positionerOf = (scope: CommandScope, ports: GitHubPorts) => guard.positionWriter(scope, ports, {
    columnItemIds: column => cards.columnItemIds(scope.projectId, column),
    placed: (itemId, afterItemId, order) => updates.placed(scope.projectId, itemId, afterItemId, order),
  });
  /** The card is already in `to`: puts it where it was dropped. Null when it is there, else the move's own failure (the card stays in `to`, which the message says). */
  async function positionedAfterMove(scope: CommandScope, ports: GitHubPorts, itemId: string, to: 'Backlog' | 'Ready', position: number | undefined): Promise<MoveOutcome | null> {
    if (position === undefined) return null;
    const failure = await positionerOf(scope, ports)(itemId, to === 'Ready' ? 'ready' : 'backlog', position);
    return failure && { result: 'failed', operationId: scope.operationId, partial: true, code: failure.code, message: `A issue está em ${to}, mas a posição escolhida não foi gravada. ${failure.message}` };
  }

  // ---- Executar ----
  /** `POST …/execute`: Executar / Reexecutar. */
  function execute(target: IssueCommandTarget): Promise<ExecuteOutcome> {
    const { operationId, projectId, issueId } = target;
    return runner.oneAtATime(executions, operationId, async () => {
      if (run.closed) throw refuse(503, 'BOARD_CLOSED', 'O controlador está encerrando.');
      const ports = githubPortsOf(github);
      if (!start || !preparations || !ports) throw refuse(503, 'EXECUTE_UNAVAILABLE', 'Executar não está disponível neste ambiente.');
      const command: IssueCommand = { ...target, kind: 'execute' };
      return runner.runCommand(executions, command, {
        replayFrom: state => state.finished ? { result: state.result === 'moved' ? 'failed' : state.result, operationId, ...(state.attemptId ? { attemptId: state.attemptId } : {}) }
          : { result: 'failed', operationId, code: 'EXECUTE_INTERRUPTED', message: wording.execute.interrupted },
        async beforeRegistering() {
          const { scope, item } = guard.admit(command);
          const prerequisites = await preparations.checkStart(projectId, issueId);
          if (prerequisites.length > 0) {
            const first = prerequisites[0]!;
            throw new OperationError(409, first.code, first.message, { facts: { prerequisite_codes: prerequisites.map(entry => entry.code).join(',') }, recovery: first.recovery });
          }
          return { issueNumber: numberOf(item), conclude: () => concludeExecute(scope, item, target.issueVersion, { ...ports, start }) };
        },
      });
    });
  }

  /**
   * The phases of a command that assigns the account, each answering the outcome that ends it or null to go on: assign, confirm the assignment
   * (the race), start now when the esteira is free (Executar only), otherwise queue in Ready. `strict`: every write (but the undo of a lost race) also
   * finds no active attempt (the drag to Ready).
   */
  function executePhases(scope: CommandScope, item: BoardItem, issueVersion: string, ports: GitHubPorts, strict: boolean) {
    const { projectId, issueId, operationId, mapping, accountId, repositoryId } = scope;
    const failed = (code: string, message: string): ExecuteOutcome => ({ result: 'failed', operationId, code, message });
    const writeGuard = guard.writeGuard(scope, ports, learn(projectId));
    const write = (command: Write, check: WriteCheck) => writeGuard.send(command, { noActiveAttempt: strict, ...check });
    const alreadyAssigned = (item.issue?.assignees.length ?? 0) > 0;
    /** The write was stopped by the guard (its own message) or not sent (the reason of the writer). */
    const notSent = (sent: { reason: string | null }, code: string, message: string): ExecuteOutcome => {
      const stopped = writeGuard.refusal();
      return failed(stopped?.code ?? sent.reason ?? code, stopped?.message ?? message);
    };
    /** What the queueing confirmed on GitHub: the Status is Ready (from here a failure no longer leaves the card where it was). */
    const progress = { statusReady: false };

    /** Assign (additive). An issue already assigned to the account is only confirmed, by a fresh read. */
    async function assign(): Promise<ExecuteOutcome | null> {
      if (alreadyAssigned) { await writeGuard.beforeSend({ version: issueVersion, noActiveAttempt: strict })({ assertActive: () => undefined }); return null; }
      const assigned = await write({ kind: 'add_assignee', issueId, assigneeId: accountId }, { version: issueVersion });
      return assigned.sent ? null : notSent(assigned, 'ASSIGN_NOT_SENT', 'Não foi possível atribuir a issue a você no GitHub.');
    }

    /** The assignees the assignment returned decide the race (a read only when the answer was unusable). */
    async function confirmAssignment(): Promise<ExecuteOutcome | null> {
      const after = await writeGuard.confirm();
      if (!after) return failed('GITHUB_READBACK_FAILED', 'A atribuição foi enviada, mas não foi possível confirmá-la no GitHub. A issue pode ter ficado atribuída a você e parada.');
      const { assignees } = after.issue;
      if (!assignees.some(assignee => assignee.id === accountId)) return failed('ASSIGNMENT_NOT_CONFIRMED', 'O GitHub não confirmou a atribuição da issue a você.');
      const others = assignees.filter(assignee => assignee.id !== accountId);
      if (others.length === 0) return null;
      // Lost race: only the account's own assignment is undone, and the Status is left alone. A failed undo is said, never reported as a clean loss.
      const undone = await write({ kind: 'remove_assignee', issueId, assigneeId: accountId }, { version: null, noActiveAttempt: false });
      return undone.sent ? { result: 'lost_race', operationId, teammate: others[0]!.login }
        : failed('LOST_RACE_UNDO_FAILED', `${others[0]!.login} assumiu a issue antes de você, mas não foi possível desfazer a sua atribuição no GitHub. Remova-a manualmente.`);
    }

    /** Starts now when the esteira is free (even paused). */
    async function startNow(start: IssueStarter): Promise<ExecuteOutcome | null> {
      if (hasActiveAttempt(storage)) return null;
      const latest = storage.getLatestProjectIssueAttempt(projectId, repositoryId, issueId);
      if (latest?.active) return failed('ATTEMPT_ACTIVE', 'Esta issue já tem uma tentativa em andamento.');
      try {
        const operation = await start({ projectId, issueId, operationId, previousAttemptId: latest?.id ?? null });
        return { result: 'started', operationId, attemptId: operation.resource.id };
      } catch (error) {
        return failed(error instanceof OperationError ? error.code : 'START_FAILED', 'A issue ficou atribuída a você, mas a tentativa não começou.');
      }
    }

    /** The esteira is busy: the issue waits in Ready, moving it there first when it is not. */
    async function queueInReady(): Promise<ExecuteOutcome> {
      const membership = membershipOf(writeGuard.current(), mapping);
      const wasReady = statusOf(membership, mapping) === mapping.status_option_ids.ready;
      // A drag to Ready undoes its own assignment when the Status does not move: its messages do not claim the card stayed assigned.
      const stayed = strict ? '' : 'A issue ficou atribuída a você, mas ';
      if (!wasReady) {
        if (!membership) return failed('PROJECT_MEMBERSHIP_MISSING', 'A issue não está mais no GitHub Project deste projeto.');
        // The Status is written only while the card is still what Executar queues: a human may have moved or changed it since the readback.
        const moved = await write({ kind: 'set_status', projectId: mapping.id, itemId: membership.itemId, to: 'ready' }, { version: null, queueable: true });
        if (!moved.sent) return notSent(moved, 'STATUS_NOT_SENT', strict ? 'Não foi possível mover a issue para Ready no GitHub.' : `${stayed}não foi possível movê-la para Ready.`);
        const confirmed = await writeGuard.confirm();
        if (!confirmed || statusOf(membershipOf(confirmed, mapping), mapping) !== mapping.status_option_ids.ready) {
          return failed('STATUS_NOT_CONFIRMED', strict ? 'O GitHub não confirmou o Status Ready.' : `${stayed}o GitHub não confirmou o Status Ready.`);
        }
      }
      progress.statusReady = true;
      const cycle = storage.openQueueCycle(accountId, projectId, issueId);
      const paused = !storage.getSettings().automation_enabled || !storage.getConfiguration(projectId).view.configuration.automation_enabled;
      return { result: 'queued', operationId, ...(wasReady && !cycle.opened && alreadyAssigned ? { alreadyQueued: true } : {}), ...(paused ? { pipelinePaused: true } : {}) };
    }

    /** Removes only the account's own assignment: true when the state GitHub returned no longer lists the account. Never throws. */
    async function undoAssignment(): Promise<boolean> {
      try {
        const undone = await write({ kind: 'remove_assignee', issueId, assigneeId: accountId }, { version: null, noActiveAttempt: false });
        if (!undone.sent) return false;
        const after = await writeGuard.confirm();
        return !!after && !after.issue.assignees.some(assignee => assignee.id === accountId);
      } catch { return false; }
    }

    return { failed, assign, confirmAssignment, startNow, queueInReady, undoAssignment, alreadyAssigned, progress };
  }

  async function concludeExecute(scope: CommandScope, item: BoardItem, issueVersion: string, ports: GitHubPorts & { start: IssueStarter }): Promise<ExecuteOutcome> {
    const phases = executePhases(scope, item, issueVersion, ports, false);
    try {
      return await phases.assign() ?? await phases.confirmAssignment() ?? await phases.startNow(ports.start) ?? await phases.queueInReady();
    } catch (error) {
      if (error instanceof OperationError) return phases.failed(error.code, error.message);
      logFailure('BOARD_EXECUTE_FAILED');
      return phases.failed('EXECUTE_FAILED', 'Não foi possível concluir o comando. Confira a issue no GitHub.');
    }
  }

  // ---- Mover entre Backlog e Ready ----
  /** `POST …/status`: Backlog ↔ Ready by dragging, or a closed issue left outside Done to Done. Same guarantees as Executar (free or the account's card, no active attempt, issue as seen, outside the rate limit, local prerequisites to Ready): to Ready it assigns the account and queues the card, back to Backlog it unassigns it, to Done (a closed issue only: an open card is refused) it only writes the Status; `moved` only with the Status the write returned. */
  function move(target: IssueCommandTarget, to: 'Backlog' | 'Ready' | 'Done', position?: number): Promise<MoveOutcome> {
    const { operationId, projectId, issueId } = target;
    return runner.oneAtATime(moves, operationId, async () => {
      if (run.closed) throw refuse(503, 'BOARD_CLOSED', 'O controlador está encerrando.');
      const ports = githubPortsOf(github);
      if (!ports || (to === 'Ready' && !preparations)) throw refuse(503, 'MOVE_UNAVAILABLE', 'Mover cards não está disponível neste ambiente.');
      const command: IssueCommand = { ...target, kind: 'status', to, ...(position === undefined ? {} : { position }) };
      return runner.runCommand(moves, command, {
        replayFrom: state => state.finished ? { result: state.result === 'moved' || state.result === 'lost_race' ? state.result : 'failed', operationId }
          : { result: 'failed', operationId, code: 'MOVE_INTERRUPTED', message: wording.status.interrupted },
        async beforeRegistering() {
          const { scope, item } = guard.admit(command);
          if (item.status?.optionId === scope.mapping.status_option_ids[to === 'Ready' ? 'ready' : to === 'Done' ? 'delivered' : 'backlog']) throw refuse(409, 'STATUS_UNCHANGED', `A issue já está em ${to}.`, 'Sincronize o Quadro.');
          if (to === 'Done') return { issueNumber: numberOf(item), conclude: () => concludeMoveToDone(scope, item, target.issueVersion, ports) };
          if (to === 'Backlog') return { issueNumber: numberOf(item), conclude: () => concludeMoveToBacklog(scope, item, target.issueVersion, ports, position) };
          // A card in Ready is startable by the automatic rotation: the local prerequisites hold before anything is written, as in Executar. The origin repository is not asked of GitHub here: it is checked when the attempt starts.
          const prerequisites = await preparations!.checkStart(projectId, issueId, { origin: false });
          if (prerequisites.length > 0) {
            const first = prerequisites[0]!;
            throw new OperationError(409, first.code, first.message, { facts: { prerequisite_codes: prerequisites.map(entry => entry.code).join(',') }, recovery: first.recovery });
          }
          return { issueNumber: numberOf(item), conclude: () => concludeMoveToReady(scope, item, target.issueVersion, ports, position) };
        },
      });
    });
  }

  /**
   * Backlog → Ready: assign the account (the race), set Ready and open the Fila Ready cycle. It never starts the attempt: the automatic rotation does, when the esteira is on.
   * An assignment THIS command made is undone when the Status does not reach Ready, so a failed drag leaves the card as it was; an issue already the account's is never unassigned.
   */
  async function concludeMoveToReady(scope: CommandScope, item: BoardItem, issueVersion: string, ports: GitHubPorts, position: number | undefined): Promise<MoveOutcome> {
    const { operationId } = scope;
    const phases = executePhases(scope, item, issueVersion, ports, true);
    const failed = (code: string, message: string): MoveOutcome => ({ result: 'failed', operationId, code, message });
    const conclusion = (outcome: ExecuteOutcome): MoveOutcome => {
      switch (outcome.result) {
        case 'queued': return { result: 'moved', operationId, ...(outcome.pipelinePaused ? { pipelinePaused: true } : {}) };
        case 'lost_race': return { result: 'lost_race', operationId, ...(outcome.teammate ? { teammate: outcome.teammate } : {}) };
        default: return { result: 'failed', operationId, ...(outcome.code ? { code: outcome.code } : {}), ...(outcome.message ? { message: outcome.message } : {}) };
      }
    };
    const undoneOrKept = async (code: string, message: string): Promise<MoveOutcome> => await phases.undoAssignment()
      ? failed(code, `${message} Nada foi alterado.`)
      : failed('ASSIGNMENT_UNDO_FAILED', `${message} Não foi possível desfazer a sua atribuição no GitHub: a issue ficou atribuída a você. Remova-a manualmente.`);
    let assignedByThisCommand = false;
    try {
      const refused = await phases.assign();
      if (refused) return conclusion(refused);
      assignedByThisCommand = !phases.alreadyAssigned;
      const confirmation = await phases.confirmAssignment();
      if (confirmation) return conclusion(confirmation);
      const outcome = await phases.queueInReady();
      if (outcome.result === 'failed' && assignedByThisCommand) return await undoneOrKept(outcome.code ?? 'MOVE_FAILED', outcome.message ?? moveNotSent);
      const result = conclusion(outcome);
      // The position is written only once the Status is confirmed and the card is in the Fila Ready.
      return result.result === 'moved' ? await positionedAfterMove(scope, ports, item.id, 'Ready', position) ?? result : result;
    } catch (error) {
      const code = error instanceof OperationError ? error.code : 'MOVE_FAILED';
      const message = error instanceof OperationError ? error.message : moveNotSent;
      if (!(error instanceof OperationError)) logFailure('BOARD_MOVE_FAILED');
      // The Status is already Ready: the card is where the operator wanted it, only the Fila Ready did not open.
      if (phases.progress.statusReady) return { ...failed(code, 'A issue está em Ready e atribuída a você, mas não entrou na Fila Ready. Arraste de novo ou use Iniciar agora.'), partial: true };
      if (assignedByThisCommand) return undoneOrKept(code, message);
      return failed(code, message);
    }
  }

  /**
   * The shape of a move that only writes the Status (to Done, to Backlog): send it, confirm by the Status the write returned, then `afterConfirmed` does what is left. Whatever stops after the
   * Status was confirmed is `partial`: the card is already in the destination on GitHub.
   */
  async function concludeStatusMove(scope: CommandScope, item: BoardItem, ports: GitHubPorts, step: {
    to: 'backlog' | 'done'; check: WriteCheck; notSent: string; notConfirmed: string;
    afterConfirmed?: (confirmed: IssueObservation, writeGuard: ReturnType<typeof guard.writeGuard>, partial: (code: string, message: string) => MoveOutcome) => Promise<MoveOutcome>;
  }): Promise<MoveOutcome> {
    const { projectId, operationId, mapping } = scope;
    const failed = (code: string, message: string): MoveOutcome => ({ result: 'failed', operationId, code, message });
    const partial = (code: string, message: string): MoveOutcome => ({ ...failed(code, message), partial: true });
    const writeGuard = guard.writeGuard(scope, ports, learn(projectId));
    let statusConfirmed = false;
    try {
      const sent = await writeGuard.send({ kind: 'set_status', projectId: mapping.id, itemId: item.id, to: step.to }, step.check);
      if (!sent.sent) {
        const stopped = writeGuard.refusal();
        return failed(stopped?.code ?? sent.reason ?? 'STATUS_NOT_SENT', stopped?.message ?? step.notSent);
      }
      const confirmed = await writeGuard.confirm();
      if (!confirmed || statusOf(membershipOf(confirmed, mapping), mapping) !== mapping.status_option_ids[step.to === 'done' ? 'delivered' : 'backlog']) return failed('STATUS_NOT_CONFIRMED', step.notConfirmed);
      statusConfirmed = true;
      return await step.afterConfirmed?.(confirmed, writeGuard, partial) ?? { result: 'moved', operationId };
    } catch (error) {
      if (!(error instanceof OperationError)) logFailure('BOARD_MOVE_FAILED');
      const code = error instanceof OperationError ? error.code : 'MOVE_FAILED';
      const message = error instanceof OperationError ? error.message : step.notSent;
      return statusConfirmed ? partial(code, message) : failed(code, message);
    }
  }

  /** A closed issue outside Done → Done: only the Status is written (the issue is not touched, nobody is assigned), after the `beforeSend` found it closed on GitHub; `moved` only when the Status the write returned is Done. */
  const concludeMoveToDone = (scope: CommandScope, item: BoardItem, issueVersion: string, ports: GitHubPorts): Promise<MoveOutcome> => concludeStatusMove(scope, item, ports, {
    to: 'done', check: { version: issueVersion, noActiveAttempt: true, closed: true }, notSent: moveToDoneNotSent,
    notConfirmed: 'O GitHub não confirmou o Status Done. Sincronize o Quadro e confira a issue.',
  });

  /** Ready → Backlog: set Backlog, close the Fila Ready cycle and remove only the account's own assignment, so the card is free again. Both writes confirm by the state they return. */
  const concludeMoveToBacklog = (scope: CommandScope, item: BoardItem, issueVersion: string, ports: GitHubPorts, position: number | undefined): Promise<MoveOutcome> => {
    const { projectId, issueId, operationId, accountId } = scope;
    /** Everything else is done: the card is in Backlog and free; it only has to take the place it was dropped at. */
    const moved = async (): Promise<MoveOutcome> => await positionedAfterMove(scope, ports, item.id, 'Backlog', position) ?? { result: 'moved', operationId };
    return concludeStatusMove(scope, item, ports, {
      to: 'backlog', check: { version: issueVersion, noActiveAttempt: true }, notSent: moveNotSent,
      notConfirmed: 'O GitHub não confirmou o Status Backlog. Sincronize o Quadro e confira a issue.',
      async afterConfirmed(confirmed, writeGuard, partial) {
        // A card taken out of Ready leaves the Fila Ready at once, whether or not the next read of the Board arrives.
        storage.closeQueueCycle(accountId, projectId, issueId);
        if (!confirmed.issue.assignees.some(assignee => assignee.id === accountId)) return moved();
        // Only the account's own assignment goes; the writer refuses to remove anyone else.
        const removed = await writeGuard.send({ kind: 'remove_assignee', issueId, assigneeId: accountId }, { version: null, noActiveAttempt: true });
        if (!removed.sent) {
          const stopped = writeGuard.refusal();
          return partial(stopped?.code ?? removed.reason ?? 'UNASSIGN_NOT_SENT', stopped?.message ?? 'A issue voltou para Backlog, mas não foi possível remover a sua atribuição no GitHub. Remova-a manualmente.');
        }
        const after = await writeGuard.confirm();
        if (!after) return partial('GITHUB_READBACK_FAILED', 'A atribuição foi removida, mas não foi possível confirmá-la no GitHub. Sincronize o Quadro e confira a issue.');
        if (after.issue.assignees.some(assignee => assignee.id === accountId)) return partial('UNASSIGN_NOT_CONFIRMED', 'O GitHub não confirmou a remoção da sua atribuição. Remova-a manualmente.');
        return moved();
      },
    });
  };

  // ---- Reordenar dentro de Backlog ou Ready ----
  /**
   * `POST …/reorder`: puts a card of Backlog or Ready at `position` of its column. Any issue card of the column (blocked or a colleague's too): the position is priority, not ownership,
   * so nothing is assigned. One write to GitHub and no read; the order it answers with is the confirmation and updates the snapshot, so the Fila Ready follows at once.
   */
  function reorder(target: IssueCommandTarget, column: 'Backlog' | 'Ready', position: number): Promise<ReorderOutcome> {
    const { operationId, projectId } = target;
    return runner.oneAtATime(reorders, operationId, async () => {
      if (run.closed) throw refuse(503, 'BOARD_CLOSED', 'O controlador está encerrando.');
      const ports = githubPortsOf(github);
      if (!ports) throw refuse(503, 'REORDER_UNAVAILABLE', 'Reordenar cards não está disponível neste ambiente.');
      const command = { ...target, kind: 'reorder', to: column, position } as const;
      return runner.runCommand(reorders, command, {
        replayFrom: state => state.finished ? { result: state.result === 'moved' ? 'moved' : 'failed', operationId }
          : { result: 'failed', operationId, code: 'REORDER_INTERRUPTED', message: wording.reorder.interrupted },
        async beforeRegistering() {
          const { scope, item } = guard.admitReorder(command, key => cards.columnItemIds(projectId, key));
          return { issueNumber: numberOf(item), conclude: async (): Promise<ReorderOutcome> => {
            try {
              const failure = await positionerOf(scope, ports)(item.id, column === 'Ready' ? 'ready' : 'backlog', position);
              return failure ? { result: 'failed', operationId, ...failure } : { result: 'moved', operationId };
            } catch (error) {
              if (error instanceof OperationError) return { result: 'failed', operationId, code: error.code, message: error.message };
              logFailure('BOARD_REORDER_FAILED');
              return { result: 'failed', operationId, code: 'REORDER_FAILED', message: 'Não foi possível reordenar o card no GitHub.' };
            }
          } };
        },
      });
    });
  }

  return { execute, move, reorder };
}
