import { createClient } from './client.js';
import type { IssueObservation, IssueQueueContext } from './client.js';
import { createEffectWriter, createOperatorCommandWriter, type GitHubMutationAuthorization, type AttemptEffectAuthorization, type OperatorCommandAuthorization, type GitHubEffectRequest } from './effects.js';
export type { GitHubMutationAuthorization, GitHubEffectRequest, OperatorCommand, OperatorCommandKind, OperatorCommandRequest, OperatorCommandResult, ObservedIssue, CommandIssueState, OperatorCommandAuthorization, OperatorCommandGrant, OperatorCommandRegistry } from './effects.js';
export type { RepositoryLabel, RepositoryLabelEntry, RepositoryLabelsTarget, ScaffoldAuthorization } from './scaffold.js';
export type { AttemptEffectAuthorization } from './effects.js';
import { GraphQLReader, createGhRunner, GitHubRunnerError, queryGhAuthentication, type GhRunner, type GitHubBeforeSendContext, type GitHubRunnerControl, type GitHubContext } from './transport.js';
import { observeGitHubCli } from './cli.js';
export { createCommitIdentity,   } from './commit-identity.js';
;
export { createGitHubLogin, GitHubLoginError,  } from './login.js';
export type { GitHubLogin,  LoginPortal } from './login.js';
import { inspectPullRequest } from './pull-requests.js';
import { createRemoteScaffolder, type ScaffoldAuthorization } from './scaffold.js';
import { createBoardOperations } from './board.js';
import type { GitHubQueryResult, IssueContext, ProjectItem } from '#contracts';

export { assessIssueReadiness } from './client.js';
;
export type { GitHubRateLimitSnapshot } from './transport.js';
export { agentBriefOf } from './agent-brief.js';
export type { ProjectWorkflow } from './client.js';
export type { IssueObservation, IssueCommentConfirmationContext, IssueStatusConfirmationContext, IssueQueueContext, RepositoryOpenIssue } from './client.js';
export type { GitHubContext, GitHubHostAccess } from './transport.js';
export type { GitHubBeforeSendContext } from './transport.js';
import type { GitHubProviderErrorObservation } from './transport.js';
;

/**
 * The observation of one watch cycle: the first reader of an issue pays the GraphQL request and every other reader of the same
 * issue in the cycle shares its answer. A new cycle reads again.
 */
export interface ObservationCycle { read(issueId: string, projectId: string | null): Promise<GitHubQueryResult<IssueObservation>> }
export function createObservationCycle(source: { getIssueObservation(issueId: string, projectId: string | null): Promise<GitHubQueryResult<IssueObservation>> }): ObservationCycle {
  const reads = new Map<string, Promise<GitHubQueryResult<IssueObservation>>>();
  return { read(issueId, projectId) {
    const key = `${issueId}\u0000${projectId ?? ''}`;
    let reading = reads.get(key);
    if (!reading) { reading = source.getIssueObservation(issueId, projectId); reads.set(key, reading); }
    return reading;
  } };
}

const tokenVariables = ['GH_TOKEN', 'GITHUB_TOKEN'] as const;
/** A token variable overrides the credentials of the volume, so the account the panel connects would never be the one gh uses. */
function tokenEnvironmentDiagnostic(names: readonly string[]) {
  return { code: 'GITHUB_TOKEN_ENVIRONMENT', message: `${names.join(' e ')} definida no ambiente do contêiner: o GitHub CLI usa esse token no lugar da conta conectada pelo painel.`,
    recovery: 'Remova GH_TOKEN e GITHUB_TOKEN do ambiente do contêiner, recrie-o e conecte a conta pelo painel.' };
}

export interface GitHubOptions {
  observeQuery?: (measurement: { operation: string; duration_ms: number }) => void;
  /** @internal Test-only observation of the shared physical admission queue. */
  observeAdmissionWaitMs?: (durationMs: number) => void;
  /** Receives the sanitized GitHub error of a rejected mutation, for operator logs only. */
  observeProviderError?: (observation: GitHubProviderErrorObservation) => void;
  /** Trusted composition only: `gh_config` access plus the fixed gh path of the image. Without it every query is `context_unavailable`. */
  context?: GitHubContext;
  /** @internal Test seam; may resolve late to exercise queued runner preparation. */
  runnerFactory?: (context: GitHubContext) => GhRunner | Promise<GhRunner>;
  /** Environment inspected for token variables; the process environment by default. */
  environment?: NodeJS.ProcessEnv;
  mutationAuthorization?: GitHubMutationAuthorization;
  attemptEffectAuthorization?: AttemptEffectAuthorization;
  /** The operator's registered commands (Executar): assign/unassign the account and move a card between Backlog and Ready. */
  operatorCommandAuthorization?: OperatorCommandAuthorization;
  scaffoldAuthorization?: ScaffoldAuthorization;
  /** How long a read project stays in memory; 15 minutes by default. 0 reads the project every time. */
  projectCacheTtlMs?: number;
}
/** No GitHub access is inferred from PATH, environment flags or the presence of a CLI binary. */
export function createGitHub(options: GitHubOptions = {}) {
  const environment = options.environment ?? process.env;
  const observe = (input: string, started: number) => {
    try {
      options.observeQuery?.({ operation: (JSON.parse(input) as { query: string }).query.match(/^query\s+(\w+)/)?.[1] ?? 'other',
        duration_ms: Math.round(performance.now() - started) });
    } catch { /* Optional observation must not change the runner outcome. */ }
  };
  const prepareRunner = async (control: GitHubBeforeSendContext, input: string) => {
    const started = performance.now();
    control.assertActive();
    const context = options.context;
    if (!context) throw new GitHubRunnerError('CONTEXT_UNAVAILABLE');
    let run: GhRunner;
    try { run = await (options.runnerFactory ?? createGhRunner)(context); }
    catch (error) {
      observe(input, started);
      throw error;
    }
    const preparedRunner: GhRunner = async (input: string, onSend?: () => void, responseBytes?: number, runnerControl?: GitHubRunnerControl) => {
      try { return await run(input, onSend, responseBytes, runnerControl); }
      finally { observe(input, started); }
    };
    return { run: preparedRunner };
  };
  const reader = new GraphQLReader(undefined, Date.now, { retryAtMs: 0 }, undefined, new Set(), () => performance.now(), undefined, prepareRunner,
    undefined, options.observeAdmissionWaitMs, options.observeProviderError);
  const client = createClient(reader, { projectCacheTtlMs: options.projectCacheTtlMs });
  const writeEffect = createEffectWriter(reader, options.mutationAuthorization, options.attemptEffectAuthorization);
  const writeOperatorCommand = createOperatorCommandWriter(reader, options.operatorCommandAuthorization);
  return {
    ...client, ...createRemoteScaffolder(reader, options.scaffoldAuthorization),
    ...createBoardOperations(reader, options.scaffoldAuthorization),
    /** A Status mutation changes the project, so its cached copy is dropped whatever the outcome. */
    mutateEffect: async (request: GitHubEffectRequest) => {
      try { return await writeEffect(request); }
      finally { if (request.effect.kind === 'project_status') client.invalidateProject(request.effect.expectedIdentity.projectId ?? undefined); }
    },
    /** The only write outside an attempt: refused unless the host granted `operator_command` and `authorize` (registered operation, issue version) passes in `beforeSend`. */
    mutateOperatorCommand: async (request: import('./effects.js').OperatorCommandRequest) => {
      try { return await writeOperatorCommand(request); }
      finally { if (request.command.kind === 'set_status' || request.command.kind === 'set_position') client.invalidateProject(request.command.projectId); }
    },
    reconcilePullRequest: (effect: import('#contracts').EffectView, accountId: string) => inspectPullRequest(reader, effect, accountId),
    observeExecutable: () => observeGitHubCli(options.context),
    getAuthenticationAccounts: async () => {
      const observation = await queryGhAuthentication(options.context);
      const names = tokenVariables.filter(name => (environment[name] ?? '') !== '');
      return names.length === 0 ? observation : { ...observation, diagnostics: [...observation.diagnostics, tokenEnvironmentDiagnostic(names)] };
    },
  };
}
export type GitHubClient = ReturnType<typeof createGitHub>;
/** Complete reads remain separate from the queue projection and effect-specific projections. */
export type GitHub = Omit<GitHubClient, 'getIssueContextById'> & {
  getIssueContextById(id: string, options: { purpose: 'queue' }): Promise<GitHubQueryResult<IssueQueueContext | ProjectItem>>;
  getIssueContextById(id: string, options?: { purpose?: undefined }): Promise<GitHubQueryResult<IssueContext | ProjectItem>>;
};
