import { Value } from '@sinclair/typebox/value';
import { createHash } from 'node:crypto';
import { EffectView, GitHubId, OperationId, type GitHubMutationResult } from '#contracts';
import { GraphQLReader, object, type GitHubBeforeSendContext, type GitHubQueryOptions } from './transport.js';
import { inspectPullRequest, pullRequestMutation } from './pull-requests.js';
import { operatorAssignMutation, operatorPositionMutation, operatorStatusMutation, operatorUnassignMutation } from './queries.js';
import { commandStateOf, positionOrderOf, type CommandIssueState, type CommandStateSource } from './command-state.js';

/** Granted only by trusted host composition for known real targets. Never sourced from HTTP or environment. */
export interface GitHubMutationAuthorization { accountId: string; repositoryIds: readonly string[]; projectIds: readonly string[] }
export interface AttemptEffectAuthorization { kind: 'confirmed_attempt' }
/** What the host grants: the operator's own commands, nothing else. The composition completes it with the registry (`OperatorCommandAuthorization`). */
export interface OperatorCommandGrant { kind: 'operator_command' }
export type OperatorCommandKind = 'execute' | 'status' | 'reorder' | 'flow_setup';
/** Trusted state the writer consults itself: persisted settings and operations, never anything the request carries. */
export interface OperatorCommandRegistry {
  /** The account the installation is configured for. */
  accountId(): string | null;
  /** The operation is registered in `operation_requests` for this installation and account, as one of these command kinds. */
  isRegistered(operationId: string, kinds: readonly OperatorCommandKind[]): boolean;
  /** The Status field and the Backlog/Ready/Done options of a configured GitHub Project; null for a project the Fábrica does not manage. */
  statusTarget(githubProjectId: string): { fieldId: string; backlog: string; ready: string; done: string } | null;
}
/**
 * Granted only by trusted host composition (never from HTTP or the environment): the operator's own command, registered in
 * `operation_requests` under an Idempotency-Key. It covers the commands of `OperatorCommand` and nothing else; every attempt
 * write keeps going through `confirmed_attempt`. The writer enforces the registered operation, the configured account and the
 * configured project from `registry`; the caller's `authorize` only adds the freshness checks of the issue.
 */
export interface OperatorCommandAuthorization extends OperatorCommandGrant { registry: OperatorCommandRegistry }
/**
 * What an operator command may write. Add a new kind here (and its mutation below) to extend the authorization, never a free-form mutation:
 * Executar and the drag to Ready assign the account to the issue (undone in a lost race); the drag back to Backlog removes the account's own assignment;
 * both queue or unqueue a card by moving it between Backlog and Ready. Done is only for an issue GitHub says is already closed (the writer reads it itself): the
 * Fábrica never closes an issue, it only puts the Status of a closed one where it belongs. `set_position` puts an item of a configured Project right after another one
 * (`afterId` null: first), the reorder of a card in Backlog or Ready; it assigns and unassigns no one.
 * The Fábrica never assigns anyone else and never removes another assignee. The Status field and option written come from the registry.
 */
export type OperatorCommand =
  | { kind: 'add_assignee' | 'remove_assignee'; issueId: string; assigneeId: string }
  | { kind: 'set_status'; projectId: string; itemId: string; to: 'backlog' | 'ready' | 'done' }
  | { kind: 'set_position'; projectId: string; itemId: string; afterId: string | null }
  | { kind: 'add_label'; issueId: string; labelId: string };
/** The issue as the `beforeSend` of a command observed it on GitHub, handed back to the writer: the only state the writer holds Done against (it reads nothing of its own). */
export interface ObservedIssue { issueState: 'OPEN' | 'CLOSED' }
export interface OperatorCommandRequest {
  command: OperatorCommand;
  /** The Idempotency-Key of the registered operation; also the `clientMutationId`. */
  operationId: string;
  accountId: string;
  /** Runs in `beforeSend`: asserts the issue is still the one the operator saw. Throwing stops the write. For Done it must answer the issue it observed: the writer sends the Status only for a CLOSED one. */
  authorize: (context: GitHubBeforeSendContext) => Promise<void | ObservedIssue>;
}
/**
 * `state`: the issue as the mutation itself returned it (assignees, state, labels, blockers, body, Status in the Project), the confirmation of the write
 * and the base of the `beforeSend` of the next one. Null when nothing was sent or the answer was incomplete or not the one asked for: the caller then reads.
 */
export interface OperatorCommandResult {
  sent: boolean; reason: string | null; retryAtMs: number | null; state: CommandIssueState | null;
  /** `set_position` only: the ids of the items of the Project in the order GitHub answered (its first page), the confirmation of the write. Null when the answer was not the one asked for. */
  order: readonly string[] | null;
}
export type { CommandIssueState } from './command-state.js';
/** The mutation of each command that returns the issue state, where that state sits in its payload. A new kind that must confirm by its answer adds its entry here (and its payload fields in `queries.ts`). */
const returnedState = {
  add_assignee: { mutation: operatorAssignMutation, root: 'addAssigneesToAssignable', source: 'assignable' },
  remove_assignee: { mutation: operatorUnassignMutation, root: 'removeAssigneesFromAssignable', source: 'assignable' },
  set_status: { mutation: operatorStatusMutation, root: 'updateProjectV2ItemFieldValue', source: 'item' },
} as const satisfies Record<'add_assignee' | 'remove_assignee' | 'set_status', { mutation: string; root: string; source: CommandStateSource }>;
const addLabelMutation = `mutation FactoryOperatorAddLabel($input:AddLabelsToLabelableInput!) {
  addLabelsToLabelable(input:$input) { clientMutationId }
}`;
export function createOperatorCommandWriter(reader: GraphQLReader, authorization?: OperatorCommandAuthorization) {
  return async ({ command, operationId, accountId, authorize }: OperatorCommandRequest): Promise<OperatorCommandResult> => {
    const refused = (reason: string): OperatorCommandResult => ({ sent: false, reason, retryAtMs: null, state: null, order: null });
    if (authorization?.kind !== 'operator_command') return refused('MUTATION_NOT_AUTHORIZED');
    const { registry } = authorization;
    if (!Value.Check(OperationId, operationId) || !Value.Check(GitHubId, accountId) || typeof authorize !== 'function') return refused('COMMAND_INPUT_INVALID');
    if (accountId !== registry.accountId()) return refused('ACCOUNT_NOT_AUTHORIZED');
    let query: string; let input: Record<string, unknown>; let returned: { root: string; source: CommandStateSource } | null = null; let positioned = false; let requiresClosed = false;
    if (command.kind === 'add_assignee' || command.kind === 'remove_assignee') {
      // Only the account itself, in both directions: Executar assigns it (and undoes a lost race); a drag to Ready assigns it and a drag back to Backlog removes it.
      if (command.assigneeId !== accountId || !Value.Check(GitHubId, command.issueId)) return refused('COMMAND_INPUT_INVALID');
      if (!registry.isRegistered(operationId, ['execute', 'status'])) return refused('OPERATION_NOT_REGISTERED');
      ({ mutation: query, ...returned } = returnedState[command.kind]);
      input = { assignableId: command.issueId, assigneeIds: [accountId], clientMutationId: operationId };
    } else if (command.kind === 'set_status' && (command.to === 'backlog' || command.to === 'ready' || command.to === 'done') && command.projectId && command.itemId) {
      // Done is the drag of a closed issue (kind `status`); Executar never writes it.
      if (!registry.isRegistered(operationId, command.to === 'done' ? ['status'] : ['execute', 'status'])) return refused('OPERATION_NOT_REGISTERED');
      // The field and the option come from the configured mapping: no other Status (In Progress...) can be written, whatever the request says.
      const target = registry.statusTarget(command.projectId);
      if (!target || target.backlog === target.ready || target.done === target.backlog || target.done === target.ready) return refused('TARGET_NOT_AUTHORIZED');
      if (command.to === 'done') requiresClosed = true;
      ({ mutation: query, ...returned } = returnedState.set_status);
      input = { projectId: command.projectId, itemId: command.itemId, fieldId: target.fieldId, value: { singleSelectOptionId: target[command.to] }, clientMutationId: operationId };
    } else if (command.kind === 'set_position' && Value.Check(GitHubId, command.itemId) && (command.afterId === null || Value.Check(GitHubId, command.afterId)) && command.afterId !== command.itemId && Value.Check(GitHubId, command.projectId)) {
      if (!registry.isRegistered(operationId, ['status', 'reorder'])) return refused('OPERATION_NOT_REGISTERED');
      // Only the Projects the Fábrica manages: the project comes from the configuration, whatever the request says.
      if (!registry.statusTarget(command.projectId)) return refused('TARGET_NOT_AUTHORIZED');
      query = operatorPositionMutation; positioned = true;
      input = { projectId: command.projectId, itemId: command.itemId, ...(command.afterId === null ? {} : { afterId: command.afterId }), clientMutationId: operationId };
    } else if (command.kind === 'add_label' && Value.Check(GitHubId, command.issueId) && Value.Check(GitHubId, command.labelId)) {
      if (!registry.isRegistered(operationId, ['flow_setup'])) return refused('OPERATION_NOT_REGISTERED');
      query = addLabelMutation;
      input = { labelableId: command.issueId, labelIds: [command.labelId], clientMutationId: operationId };
    } else return refused('COMMAND_INPUT_INVALID');
    let denied = false; let sent = false; let notClosed: string | null = null;
    const response = await reader.scope().query(query, { input }, () => { sent = true; }, 1, {
      beforeSend: async context => {
        try {
          const observed = await authorize(context);
          // Done is only for an issue already closed: the state the beforeSend observed decides, no read of the writer's own.
          if (requiresClosed && observed?.issueState !== 'CLOSED') { notClosed = observed ? 'ISSUE_NOT_CLOSED' : 'ISSUE_STATE_UNCONFIRMED'; throw new Error(notClosed); }
        }
        catch (error) { if (!context.signal.aborted) denied = true; throw error; }
      } });
    if (!sent) return { sent: false, reason: notClosed ?? (denied ? 'COMMAND_REFUSED' : response.provider?.reason ?? response.diagnostics[0]?.code ?? 'COMMAND_NOT_SENT'), retryAtMs: response.retryAtMs, state: null, order: null };
    const state = returned && response.state === 'complete' && response.data ? commandStateOf(response.data, returned.root, returned.source, operationId) : null;
    const order = positioned && response.state === 'complete' && response.data ? positionOrderOf(response.data, operationId) : null;
    return { sent: true, reason: response.state === 'complete' ? null : response.provider?.reason ?? response.diagnostics[0]?.code ?? 'COMMAND_UNCONFIRMED', retryAtMs: response.retryAtMs, state, order };
  };
}
export interface GitHubEffectRequest { effect: EffectView; accountId: string; body?: string; authorize?: (context: GitHubBeforeSendContext) => Promise<void> }
const commentMutation = `mutation FactoryComment($input:AddCommentInput!) {
  addComment(input:$input) { clientMutationId commentEdge { node { id url body issue { id } repository { id } } } }
}`;
const statusMutation = `mutation FactoryStatus($input:UpdateProjectV2ItemFieldValueInput!) {
  updateProjectV2ItemFieldValue(input:$input) { clientMutationId projectV2Item { id } }
}`;
const issueBodyMutation = `mutation FactoryIssueBody($input:UpdateIssueInput!) {
  updateIssue(input:$input) { clientMutationId issue { id repository { id } } }
}`;
export function createEffectWriter(reader: GraphQLReader, authorization?: GitHubMutationAuthorization, attemptEffectAuthorization?: AttemptEffectAuthorization) {
  return async ({ effect, accountId, body, authorize }: GitHubEffectRequest): Promise<GitHubMutationResult> => {
    const denied = (reason: string): GitHubMutationResult => ({ state: 'failed_known', receipt: null, reason, retryAtMs: null });
    if (!Value.Check(EffectView, effect) || !Value.Check(OperationId, effect.operationId) || !Value.Check(GitHubId, accountId) || effect.state !== 'running') return denied('EFFECT_INPUT_INVALID');
    if (!['issue_comment','issue_body','project_status','pull_request'].includes(effect.kind) || !effect.attemptId || effect.creationId) return denied('EFFECT_INPUT_INVALID');
    const identity = effect.expectedIdentity;
    const confirmedEffect = attemptEffectAuthorization?.kind === 'confirmed_attempt' && effect.authorized && !!authorize;
    const trustedTarget = authorization?.accountId === accountId && authorization.repositoryIds.includes(identity.repositoryId ?? '') &&
      (effect.kind !== 'project_status' || authorization.projectIds.includes(identity.projectId ?? ''));
    if (!identity.repositoryId || (!confirmedEffect && !trustedTarget)) return denied('MUTATION_NOT_AUTHORIZED');
    if ((effect.kind === 'issue_comment' || effect.kind === 'pull_request') && (typeof body !== 'string' || body.length > 60_000 || !identity.marker || !body.startsWith(identity.marker+'\n') || createHash('sha256').update(body).digest('hex') !== identity.bodyHash)) return denied('EFFECT_INPUT_INVALID');
    let authorizationDenied = false;
    const beforeSend: GitHubQueryOptions['beforeSend'] = authorize ? async context => {
      try { await authorize(context); }
      catch (error) { if (!context.signal.aborted) authorizationDenied = true; throw error; }
    } : undefined;
    if (effect.kind === 'pull_request') {
      if (!identity.baseBranch || !identity.branchRef?.startsWith('refs/heads/') || !identity.commitSha || !identity.title || /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+(?:#[0-9]|https:\/\/github\.com\/)/i.test(body!)) return denied('EFFECT_INPUT_INVALID');
      const scope = reader.scope();
      const prior = await inspectPullRequest(scope,effect,accountId,true);
      if (prior.state === 'confirmed') return prior;
      if (prior.reason !== 'PR_NOT_OBSERVED') return denied(prior.reason ?? 'PR_READ_INCOMPLETE');
      let sent = false;
      const response = await scope.query(pullRequestMutation,{ input: { repositoryId: identity.repositoryId,headRepositoryId: identity.repositoryId,
        headRefName: identity.branchRef.slice(11),baseRefName: identity.baseBranch,title: identity.title,body,maintainerCanModify: false,draft: false,clientMutationId: effect.operationId } },() => { sent = true; },1,
        beforeSend ? { beforeSend } : undefined);
      if (!sent) return { ...denied(authorizationDenied ? 'EFFECT_AUTHORITY_REVOKED' : response.provider?.reason ?? response.diagnostics[0]?.code ?? 'EFFECT_UNCONFIRMED'),retryAtMs: response.retryAtMs };
      // A mutation response alone never confirms PR identity or the remote head SHA.
      return inspectPullRequest(scope,effect,accountId,false);
    }
    if (effect.kind === 'issue_body') {
      // The body is derived from a fresh read by the caller; only check marks of approved criteria may differ from it.
      if (!identity.issueId || !identity.criterionIds?.length || typeof body !== 'string' || body.length > 65_536) return denied('EFFECT_INPUT_INVALID');
      let sent = false;
      const response = await reader.scope().query(issueBodyMutation, { input: { id: identity.issueId, body, clientMutationId: effect.operationId } }, () => { sent = true; },1,
        beforeSend ? { beforeSend } : undefined);
      if (!sent && authorizationDenied) return denied('EFFECT_AUTHORITY_REVOKED');
      if (!sent) return { ...denied(response.diagnostics[0]?.code ?? 'EFFECT_UNCONFIRMED'), retryAtMs: response.retryAtMs };
      // Check marks are confirmed by a subsequent complete read, never by the mutation payload.
      return { state: 'unknown', receipt: null, reason: 'ISSUE_BODY_READBACK_REQUIRED', retryAtMs: response.retryAtMs };
    }
    if (effect.kind === 'project_status' && (!identity.projectId || !identity.itemId || !identity.fieldId || !identity.optionId)) return denied('EFFECT_INPUT_INVALID');
    const input = effect.kind === 'issue_comment' ? { subjectId: identity.issueId, body, clientMutationId: effect.operationId }
      : { projectId: identity.projectId, itemId: identity.itemId, fieldId: identity.fieldId, value: { singleSelectOptionId: identity.optionId }, clientMutationId: effect.operationId };
    let sent = false;
    const response = await reader.scope().query(effect.kind === 'issue_comment' ? commentMutation : statusMutation, { input }, () => { sent = true; },1,
      beforeSend ? { beforeSend } : undefined);
    if (!sent && authorizationDenied) return denied('EFFECT_AUTHORITY_REVOKED');
    if (response.state === 'complete' && response.data) {
      try {
        const payload = object(response.data[effect.kind === 'issue_comment' ? 'addComment' : 'updateProjectV2ItemFieldValue']);
        if (payload.clientMutationId !== effect.operationId) throw new Error('IDENTITY_INVALID');
        const node = effect.kind === 'issue_comment' ? object(object(payload.commentEdge).node) : object(payload.projectV2Item);
        if (!Value.Check(GitHubId, node.id)) throw new Error('IDENTITY_INVALID');
        if (effect.kind === 'issue_comment') {
          if (node.body !== body || object(node.issue).id !== identity.issueId || object(node.repository).id !== identity.repositoryId || typeof node.url !== 'string' || !/^https:\/\/github\.com\//.test(node.url) || node.url.length > 4096) throw new Error('IDENTITY_INVALID');
          return { state: 'confirmed', receipt: { id: node.id, url: node.url }, reason: null, retryAtMs: null };
        }
        if (node.id !== identity.itemId) throw new Error('IDENTITY_INVALID');
        // Status is confirmed by a subsequent complete read, not merely by an item ID in a mutation payload.
        return { state: 'unknown', receipt: null, reason: 'STATUS_READBACK_REQUIRED', retryAtMs: null };
      } catch { return { state: 'unknown', receipt: null, reason: 'EFFECT_RESPONSE_INVALID', retryAtMs: response.retryAtMs }; }
    }
    // The provider reason is a code derived from GitHub's error type; its text goes only to the reader's diagnostic observer.
    return { state: sent ? 'unknown' : 'failed_known', receipt: null, reason: response.provider?.reason ?? response.diagnostics[0]?.code ?? 'EFFECT_UNCONFIRMED', retryAtMs: response.retryAtMs };
  };
}
