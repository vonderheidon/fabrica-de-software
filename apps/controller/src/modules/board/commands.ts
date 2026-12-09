import type { BoardItem, IssueExecuteResult } from '#contracts';
import { OperationError, type IssueCommand, type IssueCommandTarget } from '../storage/index.js';
import type { Preparations } from '../projects/index.js';
import type { IssueObservation } from '../github/index.js';
import { membershipOf, statusOf } from './issue-facts.js';
import { hasActiveAttempt, type BoardContext } from './context.js';
import type { Cards } from './cards.js';
import type { Sync } from './sync.js';
import { newOutcomes, createCommandRunner } from './command-runner.js';
import { createCommandGuard, githubPortsOf, type CommandScope, type GitHubPorts, type WriteCheck } from './command-guard.js';
import { moveNotSent, refuse, wording } from './command-wording.js';

/** Starts the attempt of an issue the operator executed (the pipeline's `startIssue`). The Board is created before the pipeline, so the composition binds it late. */
export type IssueStarter = (request: { projectId: string; issueId: string; operationId: string; previousAttemptId: string | null }) => Promise<{ resource: { id: string } }>;
/** What a move between Backlog and Ready concluded: `moved` only after the Status was read back from GitHub. */
export interface MoveOutcome { result: 'moved' | 'failed'; operationId: string; code?: string; message?: string }
/** What an Executar concluded: the result of the command and what the operator needs to know about it. */
export interface ExecuteOutcome { result: IssueExecuteResult; operationId: string; attemptId?: string; alreadyQueued?: boolean; pipelinePaused?: boolean; teammate?: string; code?: string; message?: string }

export interface CommandDependencies {
  /** Executar: the local prerequisites of a start and the start itself. Absent, Executar is refused. */
  preparations?: Pick<Preparations, 'checkStart'>;
  start?: IssueStarter;
}

type Write = Parameters<GitHubPorts['mutate']>[0]['command'];

/** The operator commands on an issue: Executar and the move between Backlog and Ready. One at a time, each registered before any GitHub write and concluded by a readback. */
export function createCommands(ctx: BoardContext, { cards, sync, preparations, start }: { cards: Cards; sync: Sync } & CommandDependencies) {
  const { storage, github, logFailure, run } = ctx;
  const guard = createCommandGuard(ctx, cards);
  const runner = createCommandRunner(ctx, sync);
  const executions = newOutcomes<ExecuteOutcome>();
  const moves = newOutcomes<MoveOutcome>();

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
          return () => concludeExecute(scope, item, target.issueVersion, { ...ports, start });
        },
      });
    });
  }

  /**
   * The phases of Executar, each answering the outcome that ends the command or null to go on: assign, confirm the assignment (the race), start
   * now when the esteira is free, otherwise queue in Ready.
   */
  function executePhases(scope: CommandScope, item: BoardItem, issueVersion: string, ports: GitHubPorts & { start: IssueStarter }) {
    const { projectId, issueId, operationId, mapping, accountId, repositoryId } = scope;
    const failed = (code: string, message: string): ExecuteOutcome => ({ result: 'failed', operationId, code, message });
    const writeGuard = guard.writeGuard(scope, ports);
    const write = (command: Write, check: WriteCheck) => ports.mutate({ command, operationId, accountId, authorize: writeGuard.beforeSend(check) });
    const alreadyAssigned = (item.issue?.assignees.length ?? 0) > 0;
    /** The write was stopped by the guard (its own message) or not sent (the reason of the writer). */
    const notSent = (sent: { reason: string | null }, code: string, message: string): ExecuteOutcome => {
      const stopped = writeGuard.refusal();
      return failed(stopped?.code ?? sent.reason ?? code, stopped?.message ?? message);
    };
    let observed: IssueObservation | null = null;

    /** Assign (additive). An issue already assigned to the account is only confirmed, by a fresh read. */
    async function assign(): Promise<ExecuteOutcome | null> {
      if (alreadyAssigned) { await writeGuard.beforeSend({ version: issueVersion })({ assertActive: () => undefined }); return null; }
      const assigned = await write({ kind: 'add_assignee', issueId, assigneeId: accountId }, { version: issueVersion });
      return assigned.sent ? null : notSent(assigned, 'ASSIGN_NOT_SENT', 'Não foi possível atribuir a issue a você no GitHub.');
    }

    /** Readback: the observed assignees decide the race. */
    async function confirmAssignment(): Promise<ExecuteOutcome | null> {
      const after = await ports.readObservation(issueId, mapping.id);
      if (after.state !== 'complete' || !after.data) return failed('GITHUB_READBACK_FAILED', 'A atribuição foi enviada, mas não foi possível confirmá-la no GitHub. A issue pode ter ficado atribuída a você e parada.');
      observed = after.data;
      const { assignees } = after.data.issue;
      if (!assignees.some(assignee => assignee.id === accountId)) return failed('ASSIGNMENT_NOT_CONFIRMED', 'O GitHub não confirmou a atribuição da issue a você.');
      const others = assignees.filter(assignee => assignee.id !== accountId);
      if (others.length === 0) return null;
      // Lost race: only the account's own assignment is undone, and the Status is left alone. A failed undo is said, never reported as a clean loss.
      const undone = await write({ kind: 'remove_assignee', issueId, assigneeId: accountId }, { version: null });
      return undone.sent ? { result: 'lost_race', operationId, teammate: others[0]!.login }
        : failed('LOST_RACE_UNDO_FAILED', `${others[0]!.login} assumiu a issue antes de você, mas não foi possível desfazer a sua atribuição no GitHub. Remova-a manualmente.`);
    }

    /** Starts now when the esteira is free (even paused). */
    async function startNow(): Promise<ExecuteOutcome | null> {
      if (hasActiveAttempt(storage)) return null;
      const latest = storage.getLatestProjectIssueAttempt(projectId, repositoryId, issueId);
      if (latest?.active) return failed('ATTEMPT_ACTIVE', 'Esta issue já tem uma tentativa em andamento.');
      try {
        const operation = await ports.start({ projectId, issueId, operationId, previousAttemptId: latest?.id ?? null });
        return { result: 'started', operationId, attemptId: operation.resource.id };
      } catch (error) {
        return failed(error instanceof OperationError ? error.code : 'START_FAILED', 'A issue ficou atribuída a você, mas a tentativa não começou.');
      }
    }

    /** The esteira is busy: the issue waits in Ready, moving it there first when it is not. */
    async function queueInReady(): Promise<ExecuteOutcome> {
      const membership = membershipOf(observed, mapping);
      const wasReady = statusOf(membership, mapping) === mapping.status_option_ids.ready;
      if (!wasReady) {
        if (!membership) return failed('PROJECT_MEMBERSHIP_MISSING', 'A issue não está mais no GitHub Project deste projeto.');
        // The Status is written only while the card is still what Executar queues: a human may have moved or changed it since the readback.
        const moved = await write({ kind: 'set_status', projectId: mapping.id, itemId: membership.itemId, to: 'ready' }, { version: null, queueable: true });
        if (!moved.sent) return notSent(moved, 'STATUS_NOT_SENT', 'A issue ficou atribuída a você, mas não foi possível movê-la para Ready.');
        const confirmed = await ports.readObservation(issueId, mapping.id);
        if (confirmed.state !== 'complete' || statusOf(membershipOf(confirmed.data, mapping), mapping) !== mapping.status_option_ids.ready) {
          return failed('STATUS_NOT_CONFIRMED', 'A issue ficou atribuída a você, mas o GitHub não confirmou o Status Ready.');
        }
      }
      const cycle = storage.openQueueCycle(accountId, projectId, issueId);
      const paused = !storage.getSettings().automation_enabled || !storage.getConfiguration(projectId).view.configuration.automation_enabled;
      return { result: 'queued', operationId, ...(wasReady && !cycle.opened && alreadyAssigned ? { alreadyQueued: true } : {}), ...(paused ? { pipelinePaused: true } : {}) };
    }

    return { failed, assign, confirmAssignment, startNow, queueInReady };
  }

  async function concludeExecute(scope: CommandScope, item: BoardItem, issueVersion: string, ports: GitHubPorts & { start: IssueStarter }): Promise<ExecuteOutcome> {
    const phases = executePhases(scope, item, issueVersion, ports);
    try {
      return await phases.assign() ?? await phases.confirmAssignment() ?? await phases.startNow() ?? await phases.queueInReady();
    } catch (error) {
      if (error instanceof OperationError) return phases.failed(error.code, error.message);
      logFailure('BOARD_EXECUTE_FAILED');
      return phases.failed('EXECUTE_FAILED', 'Não foi possível concluir o comando. Confira a issue no GitHub.');
    }
  }

  // ---- Mover entre Backlog e Ready ----
  /** `POST …/status`: Backlog ↔ Ready by dragging. Same rules as Executar before anything is written (free or the account's card, no active attempt, issue as seen, outside the rate limit), and `moved` only after the readback. */
  function move(target: IssueCommandTarget, to: 'Backlog' | 'Ready'): Promise<MoveOutcome> {
    const { operationId } = target;
    return runner.oneAtATime(moves, operationId, async () => {
      if (run.closed) throw refuse(503, 'BOARD_CLOSED', 'O controlador está encerrando.');
      const ports = githubPortsOf(github);
      if (!ports) throw refuse(503, 'MOVE_UNAVAILABLE', 'Mover cards não está disponível neste ambiente.');
      const command: IssueCommand = { ...target, kind: 'status', to };
      return runner.runCommand(moves, command, {
        replayFrom: state => state.finished ? { result: state.result === 'moved' ? 'moved' : 'failed', operationId }
          : { result: 'failed', operationId, code: 'MOVE_INTERRUPTED', message: wording.status.interrupted },
        async beforeRegistering() {
          const { scope, item } = guard.admit(command);
          if (item.status?.optionId === scope.mapping.status_option_ids[to === 'Ready' ? 'ready' : 'backlog']) throw refuse(409, 'STATUS_UNCHANGED', `A issue já está em ${to}.`, 'Sincronize o Quadro.');
          return () => concludeMove(scope, item, target.issueVersion, to, ports);
        },
      });
    });
  }

  async function concludeMove(scope: CommandScope, item: BoardItem, issueVersion: string, to: 'Backlog' | 'Ready', ports: GitHubPorts): Promise<MoveOutcome> {
    const { projectId, issueId, operationId, mapping, accountId } = scope;
    const failed = (code: string, message: string): MoveOutcome => ({ result: 'failed', operationId, code, message });
    const key = to === 'Ready' ? 'ready' : 'backlog';
    const writeGuard = guard.writeGuard(scope, ports);
    try {
      const sent = await ports.mutate({ command: { kind: 'set_status', projectId: mapping.id, itemId: item.id, to: key }, operationId, accountId,
        authorize: writeGuard.beforeSend({ version: issueVersion, noActiveAttempt: true }) });
      if (!sent.sent) {
        const stopped = writeGuard.refusal();
        return failed(stopped?.code ?? sent.reason ?? 'STATUS_NOT_SENT', stopped?.message ?? moveNotSent);
      }
      const confirmed = await ports.readObservation(issueId, mapping.id);
      if (confirmed.state !== 'complete' || statusOf(membershipOf(confirmed.data, mapping), mapping) !== mapping.status_option_ids[key]) {
        return failed('STATUS_NOT_CONFIRMED', `O GitHub não confirmou o Status ${to}. Sincronize o Quadro e confira a issue.`);
      }
      // A card taken out of Ready leaves the Fila Ready at once, whether or not the next read of the Board arrives.
      if (to === 'Backlog') storage.closeQueueCycle(accountId, projectId, issueId);
      return { result: 'moved', operationId };
    } catch (error) {
      if (error instanceof OperationError) return failed(error.code, error.message);
      logFailure('BOARD_MOVE_FAILED');
      return failed('MOVE_FAILED', moveNotSent);
    }
  }

  return { execute, move };
}
