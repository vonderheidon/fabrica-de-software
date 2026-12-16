import type { BoardItem } from '#contracts';
import { OperationError, type IssueCommand, type IssueCommandKind } from '../storage/index.js';
import type { IssueObservation, OperatorCommandResult } from '../github/index.js';
import { isEligible, isQueueable, factsOfObservation, observationAfterWrite, readCriteria } from './issue-facts.js';
import { versionOfItem, versionOfObservation } from './issue-version.js';
import type { BoardContext, BoardGitHub, Mapping } from './context.js';
import type { Cards } from './cards.js';
import { refuse, wording } from './command-wording.js';

/** What a command acts on once its project, account and repository are known. */
export interface CommandScope { projectId: string; issueId: string; operationId: string; kind: IssueCommandKind; mapping: Mapping; accountId: string; repositoryId: string }
/** The GitHub operations of a command, bound. Present only when the composition wired both. */
export interface GitHubPorts { readObservation: NonNullable<BoardGitHub['getIssueObservation']>; mutate: NonNullable<BoardGitHub['mutateOperatorCommand']> }
type BeforeSend = (context: { assertActive(): void }) => Promise<void>;
type Write = Parameters<GitHubPorts['mutate']>[0]['command'];
/** What the write must still find on GitHub. `version: null` skips the comparison with what the operator saw. */
export interface WriteCheck { version: string | null; noActiveAttempt?: boolean; queueable?: boolean; /** The issue must be closed on GitHub (the drag to Done), instead of open. */ closed?: boolean }

export function githubPortsOf(github: BoardGitHub): GitHubPorts | null {
  const { getIssueObservation, mutateOperatorCommand } = github;
  return getIssueObservation && mutateOperatorCommand ? { readObservation: getIssueObservation.bind(github), mutate: mutateOperatorCommand.bind(github) } : null;
}

/**
 * What the card must still be when the Status is written: in Backlog or Ready, Disponível for the account (the issue as GitHub says it now). `blockers`:
 * a move also takes a card held back only by open blockers, which waits in the Fila Ready; Executar does not.
 */
function queueable(observation: IssueObservation, mapping: Mapping, accountId: string, blockers: boolean): boolean {
  const facts = factsOfObservation(observation, mapping);
  const { backlog, ready } = mapping.status_option_ids;
  return (facts.statusOptionId === null || facts.statusOptionId === backlog || facts.statusOptionId === ready)
    && (blockers ? isQueueable : isEligible)(facts, { repositoryId: observation.issue.repository.id, accountId }, readCriteria(facts).executable);
}

/** The checks of a command before it writes: those before registering (`admit`) and those at the moment of each write (`writeGuard`). */
export function createCommandGuard(ctx: BoardContext, cards: Pick<Cards, 'lockFor' | 'cardFor'>) {
  const { storage, now, snapshots, run } = ctx;

  /** Why the card of the Quadro cannot take the command, before anything is registered or written. */
  function assertExecutable(kind: IssueCommandKind, projectId: string, issueId: string, mapping: Mapping, version: string, toDone: boolean): BoardItem {
    const words = wording[kind];
    const snapshot = snapshots.get(projectId);
    if (!snapshot?.mappingValid) throw refuse(409, 'BOARD_NOT_SYNCED', 'O Quadro deste projeto ainda não foi sincronizado.', 'Sincronize o Quadro e tente de novo.');
    const item = snapshot.items.find(candidate => candidate.contentId === issueId);
    if (!item) throw refuse(409, 'ISSUE_NOT_EXECUTABLE', 'A issue não está nas colunas abertas do Quadro.', 'Sincronize o Quadro e confira a issue.');
    const lock = cards.lockFor(projectId, issueId, kind === 'status');
    if (lock === 'attempt_active') throw refuse(409, 'ATTEMPT_ACTIVE', 'Esta issue já tem uma tentativa em andamento.');
    if (toDone) {
      // Only the closed issue that stayed outside Done goes to Done; an open card never does.
      if (cards.cardFor(projectId, item)?.situation.code !== 'closed_outside_done') throw refuse(409, 'ISSUE_NOT_CLOSED', 'Só uma issue fechada fora de Done pode ser levada para Done.', 'Sincronize o Quadro e confira a issue.');
    } else if (lock !== null) throw refuse(409, 'ISSUE_NOT_EXECUTABLE', `Este card não pode ser ${words.notAllowed}: confira o selo de situação.`, 'Sincronize o Quadro e confira a issue.');
    if (versionOfItem(item, mapping) !== version) throw refuse(409, 'ISSUE_CHANGED', words.stale, words.retry);
    return item;
  }

  /** What every command checks before registering: outside the rate limit, a configured project and account, and a card the operator can act on. */
  function admit(command: IssueCommand): { scope: CommandScope; item: BoardItem } {
    const { kind, projectId, issueId, operationId } = command;
    if (now() < run.blockedUntilMs) throw refuse(503, 'GITHUB_RATE_LIMITED', wording[kind].rateLimited, 'Aguarde o desbloqueio.');
    const configuration = storage.getConfiguration(projectId).view.configuration;
    const mapping = configuration.github_project;
    const accountId = storage.getSettings().account_id;
    const repositoryId = configuration.source.repository_id;
    if (!mapping || !accountId || !repositoryId) throw refuse(409, 'PROJECT_REQUIRED', 'O projeto não tem um quadro GitHub e uma conta configurados.', 'Configure o projeto e a conta do GitHub.');
    return { scope: { projectId, issueId, operationId, kind, mapping, accountId, repositoryId }, item: assertExecutable(kind, projectId, issueId, mapping, command.issueVersion, command.kind === 'status' && command.to === 'Done') };
  }

  /**
   * The writes of a command and the state they are checked against. The first `beforeSend` reads the issue; every write answers with the issue as GitHub
   * returned it, and that state is both the confirmation of the write and the base of the `beforeSend` of the next one: no read in between. A write
   * whose answer carried no usable state (incomplete, malformed) drops the base, and the next check or confirmation reads. `learn` is told of every state
   * the command learned (the read and each answer), so the card of the Quadro follows without reading the Board. `refusal()` is what stopped a write, when the guard did.
   * The operation is registered, and the account and the issue are the ones the operator saw; the writer enforces the rest by itself.
   */
  function writeGuard(scope: CommandScope, ports: GitHubPorts, learn: (observation: IssueObservation) => void) {
    const { projectId, issueId, operationId, mapping, accountId, repositoryId, kind } = scope;
    const words = wording[kind];
    let refusal: OperationError | null = null;
    let current: IssueObservation | null = null;
    const adopt = (observation: IssueObservation | null): IssueObservation | null => {
      current = observation;
      if (observation) learn(observation);
      return observation;
    };
    /** The state the command knows, or a fresh read of the issue when it knows none (null when the read is incomplete). */
    async function confirm(): Promise<IssueObservation | null> {
      if (current) return current;
      const fresh = await ports.readObservation(issueId, mapping.id);
      return adopt(fresh.state === 'complete' && fresh.data ? fresh.data : null);
    }
    const beforeSend = (check: WriteCheck): BeforeSend => async context => {
      try {
        context.assertActive();
        storage.assertIssueCommandRegistered(operationId, projectId, kind);
        if (check.noActiveAttempt && storage.getIssueHistory(projectId, issueId)?.active === true) throw refuse(409, 'ATTEMPT_ACTIVE', 'Esta issue já tem uma tentativa em andamento.');
        const fresh = await confirm();
        if (!fresh) throw refuse(503, 'GITHUB_READ_INCOMPLETE', 'Não foi possível confirmar o estado da issue no GitHub.', 'Tente de novo em instantes.');
        if (fresh.identity.id !== accountId) throw refuse(409, 'ACCOUNT_CHANGED', words.account);
        const { issue } = fresh;
        // The drag to Done is the one command on an issue that must already be closed; every other one needs it open.
        if (issue.id !== issueId || issue.repository.id !== repositoryId || issue.state !== (check.closed ? 'CLOSED' : 'OPEN')) throw refuse(409, 'ISSUE_CHANGED', words.stale);
        if (check.version !== null && versionOfObservation(fresh, mapping) !== check.version) throw refuse(409, 'ISSUE_CHANGED', words.stale, words.retry);
        if (check.queueable && !queueable(fresh, mapping, accountId, kind === 'status')) throw refuse(409, 'ISSUE_CHANGED', words.stale, words.retry);
      } catch (error) { if (error instanceof OperationError) refusal = error; throw error; }
    };
    /** Sends one write under this guard; its answer becomes the state of the command. */
    async function send(command: Write, check: WriteCheck): Promise<OperatorCommandResult> {
      const sent = await ports.mutate({ command, operationId, accountId, authorize: beforeSend(check) });
      if (sent.sent) adopt(sent.state && current ? observationAfterWrite(current, sent.state) : null);
      return sent;
    }
    return { beforeSend, send, confirm, current: (): IssueObservation | null => current, refusal: (): OperationError | null => refusal };
  }

  return { admit, writeGuard };
}
