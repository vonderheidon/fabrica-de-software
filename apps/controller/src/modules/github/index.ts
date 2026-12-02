import { createClient } from './client.js';
import type { IssueQueueContext } from './client.js';
import { createEffectWriter, type GitHubMutationAuthorization, type AttemptEffectAuthorization } from './effects.js';
export type { GitHubMutationAuthorization, GitHubEffectRequest } from './effects.js';
export type { AttemptEffectAuthorization } from './effects.js';
import { GraphQLReader, createGhRunner, GitHubRunnerError, queryGhAuthentication, type GhRunner, type GitHubBeforeSendContext, type GitHubRunnerControl, type GitHubContext } from './transport.js';
import { observeGitHubCli } from './cli.js';
export { createCommitIdentity, CommitIdentityError, noreplyEmail } from './commit-identity.js';
export type { CommitIdentity } from './commit-identity.js';
export { createGitHubLogin, GitHubLoginError, deviceLoginAddress } from './login.js';
export type { GitHubLogin, GitHubLoginOptions, LoginPortal } from './login.js';
import { inspectPullRequest } from './pull-requests.js';
import { createRemoteScaffolder, type ScaffoldAuthorization } from './scaffold.js';
import { createBoardOperations } from './board.js';
import type { GitHubQueryResult, IssueContext, ProjectItem } from '#contracts';
export type { ScaffoldAuthorization } from './scaffold.js';

export { assessIssueReadiness } from './client.js';
export type { IssueReference, ProjectSelection, ReadinessReason } from './client.js';
export type { GitHubRateLimitSnapshot } from './transport.js';
export type { IssueAuthorityContext, IssueCommentConfirmationContext, IssueStatusConfirmationContext, IssueQueueContext } from './client.js';
export type { GitHubContext, GitHubHostAccess } from './transport.js';
export type { GitHubBeforeSendContext } from './transport.js';
import type { GitHubProviderErrorObservation } from './transport.js';
export type { GitHubProviderErrorObservation };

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
  scaffoldAuthorization?: ScaffoldAuthorization;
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
  return {
    ...createClient(reader), ...createRemoteScaffolder(reader, options.scaffoldAuthorization),
    ...createBoardOperations(reader, options.scaffoldAuthorization),
    mutateEffect: createEffectWriter(reader, options.mutationAuthorization, options.attemptEffectAuthorization),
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
