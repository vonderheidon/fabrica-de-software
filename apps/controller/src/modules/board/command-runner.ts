import type { IssueCommand, IssueCommandResult, IssueCommandState } from '../storage/index.js';
import type { BoardContext } from './context.js';
import type { Sync } from './sync.js';

const RECENT_OUTCOMES = 200;
type Outcome = { result: IssueCommandResult; operationId: string };

/** What one kind of command answered by Idempotency-Key: the ones in flight and the latest concluded, so a repeated key gets the same answer. */
export interface Outcomes<O extends Outcome> { running: Map<string, Promise<O>>; concluded: Map<string, O> }
export const newOutcomes = <O extends Outcome>(): Outcomes<O> => ({ running: new Map(), concluded: new Map() });

/** What a kind of command supplies to its life: the answer it gives from what storage recorded, and its checks before anything is registered. */
export interface CommandPlan<O extends Outcome> {
  /** A command registered earlier, answered from what storage recorded of it; a command never concluded (the controller stopped in the middle) assumes nothing about GitHub. */
  replayFrom(state: IssueCommandState): O;
  /** Refuses before anything is registered or written; answers with the number of the card (what the Histórico shows) and the conclusion (writes and confirms) to run once the operation exists. */
  beforeRegistering(): Promise<{ issueNumber: number; conclude: () => Promise<O> }>;
}

/** Runs the operator commands: one at a time, each registered before any GitHub write, concluded by a readback and replayed by its Idempotency-Key. */
export function createCommandRunner(ctx: BoardContext, sync: Pick<Sync, 'syncQuietly' | 'scopeOf' | 'resetCadence'>) {
  const { storage, now, run } = ctx;
  let chain: Promise<unknown> = Promise.resolve();

  /** One operator command at a time; a repeated Idempotency-Key shares the one in flight. */
  function oneAtATime<O extends Outcome>(outcomes: Outcomes<O>, operationId: string, task: () => Promise<O>): Promise<O> {
    const inFlight = outcomes.running.get(operationId);
    if (inFlight) return inFlight;
    const next = chain.then(task);
    chain = next.catch(() => undefined);
    outcomes.running.set(operationId, next);
    void next.then(() => outcomes.running.delete(operationId), () => outcomes.running.delete(operationId));
    return next;
  }

  /**
   * The life of a command: a repeated Idempotency-Key answers with what the first call concluded; otherwise the plan refuses before anything is
   * registered, the operation is registered, the conclusion writes and confirms, and the Board reads again so every tab learns what happened.
   */
  async function runCommand<O extends Outcome>(outcomes: Outcomes<O>, command: IssueCommand, plan: CommandPlan<O>): Promise<O> {
    const { operationId, projectId } = command;
    if (storage.getOperation(operationId)) {
      const replay = storage.registerIssueCommand(command);
      if (replay.replayed) {
        const outcome = outcomes.concluded.get(operationId) ?? plan.replayFrom(replay.state);
        if (!replay.state.finished) storage.finishIssueCommand(operationId, projectId, command.kind, outcome.result);
        return outcome;
      }
    }
    const { issueNumber, conclude } = await plan.beforeRegistering();
    // From here on the operation exists: every GitHub write asserts it in `beforeSend`.
    storage.registerIssueCommand({ ...command, issueNumber });
    const outcome = await conclude();
    storage.finishIssueCommand(operationId, projectId, command.kind, outcome.result);
    outcomes.concluded.set(operationId, outcome);
    if (outcomes.concluded.size > RECENT_OUTCOMES) outcomes.concluded.delete(outcomes.concluded.keys().next().value!);
    // A started attempt is followed by its own writes and watch (`attemptStarted`): the Board is not scanned while it runs.
    if (outcome.result !== 'started' && now() >= run.blockedUntilMs) await sync.syncQuietly(projectId, sync.scopeOf(projectId));
    sync.resetCadence(projectId);
    return outcome;
  }

  return { oneAtATime, runCommand };
}
