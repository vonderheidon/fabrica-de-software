import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { vi, type Mock } from 'vitest';
import type { GitHubMutationResult, GitHubQueryResult, ImplementerResult, IssueContext, ProjectItem, ReviewerResult, ProjectConfiguration, PreparationChoices } from '#contracts';
import { attemptBase, attemptWorkspaces, complete, composeAttemptFixture, confirmTerminalStops } from './attempt.js';
import { completeSkills, observationFrom, withGitHub } from './composition.js';
import { createPipeline } from '../../apps/controller/src/modules/pipeline/index.js';
import { createPreparations } from '../../apps/controller/src/modules/projects/index.js';
import { digest } from '../../apps/controller/src/modules/execution/roles.js';
import type { GitHub, GitHubBeforeSendContext, GitHubEffectRequest, IssueCommentConfirmationContext, IssueStatusConfirmationContext } from '../../apps/controller/src/modules/github/index.js';
import type { Workspaces } from '../../apps/controller/src/modules/workspaces/index.js';

type PurposeIssueContext = IssueCommentConfirmationContext | IssueStatusConfirmationContext | IssueContext | ProjectItem;
/** `observation` is the read of the authority and scope observation; the complete issue is a superset of what it needs. */
type Purpose = 'queue' | 'observation' | 'comment_confirmation' | 'status_confirmation';
type PurposeIssueReader = Mock<(id: string, purpose: Purpose) => Promise<GitHubQueryResult<PurposeIssueContext>>>;

export function withPublicationIssueProjections<T extends Pick<GitHub, 'getIssueContextById' | 'getIdentity' | 'getProject'>>(github: T) {
  const issueReader: PurposeIssueReader = vi.fn(async (id: string, purpose: Purpose): Promise<GitHubQueryResult<PurposeIssueContext>> => {
    const response = await github.getIssueContextById(id);
    const issue = response.state === 'complete' && response.data && 'body' in response.data ? response.data : null;
    if (!issue) return { ...response, data: null };
    if (purpose === 'comment_confirmation') {
      return { ...response, data: { id: issue.id, repository: { id: issue.repository.id }, comments: issue.comments } };
    }
    if (purpose === 'status_confirmation') {
      return { ...response, data: { id: issue.id, repository: { id: issue.repository.id }, memberships: issue.memberships } };
    }
    return response;
  });
  function getIssueContextById(id: string, options: { purpose: 'comment_confirmation' }): Promise<GitHubQueryResult<IssueCommentConfirmationContext>>;
  function getIssueContextById(id: string, options: { purpose: 'status_confirmation' }): Promise<GitHubQueryResult<IssueStatusConfirmationContext>>;
  function getIssueContextById(id: string, options?: { purpose?: 'queue' }): Promise<GitHubQueryResult<IssueContext | ProjectItem>>;
  function getIssueContextById(id: string, options?: { purpose?: 'queue' | 'comment_confirmation' | 'status_confirmation' }): Promise<GitHubQueryResult<PurposeIssueContext>> {
    return issueReader(id, options?.purpose ?? 'queue');
  }
  // The observation of the authority reads the issue through `issueReader` like every other purpose.
  const getIssueObservation = observationFrom({ getIdentity: () => github.getIdentity(), getProject: id => github.getProject(id), getIssueContextById: (id: string) => issueReader(id, 'observation') as ReturnType<GitHub['getIssueContextById']> });
  return { github: { ...github, getIssueContextById, getIssueObservation }, issueReader };
}

export async function publicationFixture(composed = true, mode: 'icr' | 'commit' | 'pr' = 'icr', hasDelta = true,
  options: { baseBranch?: string; temporaryRoot?: string; correctionLimit?: number; baseSha?: string; deliveryBranch?: ProjectConfiguration['delivery_branch']; recordCleanInitialization?: boolean; inheritPreviousAttempt?: boolean; sourceKind?: 'local' | 'github'; projectFolder?: string;
    /** The Preparar choice for this attempt; the project default applies when absent. */
    preparationBranch?: PreparationChoices['overrides']['delivery_branch']; folderBranches?: string[];
    /** Branch the Pasta do projeto has in checkout, and its tip, observed locally; `main` at the base otherwise. */
    checkout?: { name: string; sha: string };
    /** Project default for the Limpeza do ambiente, and the Preparar choice for this attempt. */
    cleanupWorkspace?: boolean; preparationCleanup?: boolean } = {}) {
  // The doubles first: the composition is built last, over the GitHub and the workspaces of this fixture (SPEC §6 passo 3).
  const base = attemptBase(options.temporaryRoot, options.baseSha, undefined, undefined, options.recordCleanInitialization ?? false, options.sourceKind, options.projectFolder);
  if (options.folderBranches) base.workspaces.projectFolderBranches.mockResolvedValue(options.folderBranches);
  if (options.checkout) {
    const { name, sha } = options.checkout;
    base.workspaces.inspectProjectFolder.mockImplementation(async location => ({ location, clone: 'same_repository', repository: 'test-org/repo',
      checkout: { kind: 'branch', name }, diagnostic: null, observed_at_ms: 1 }));
    base.workspaces.inspectOrigin.mockImplementation(async request => ({ ...structuredClone(base.observation),
      base: request.baseBranch === name ? { branch: name, sha, observedFrom: 'local' } : structuredClone(base.observation.base) }));
  }
  if (options.correctionLimit !== undefined || options.deliveryBranch !== undefined || options.cleanupWorkspace !== undefined) {
    const current = base.storage.getConfiguration(base.projectId);
    const { id: _id, project_id: _project, revision: _revision, created_at_ms: _time, ...configuration } = current.view.configuration;
    const requested: Record<string, unknown> = { ...(options.correctionLimit === undefined ? {} : { correction_limit:options.correctionLimit }),...(options.deliveryBranch === undefined ? {} : { delivery_branch:options.deliveryBranch }),
      ...(options.cleanupWorkspace === undefined ? {} : { cleanup_workspace:options.cleanupWorkspace }) };
    // New projects are born with some of these on; only what really differs is a change.
    const changes = Object.fromEntries(Object.entries(requested).filter(([key, value]) => JSON.stringify((configuration as Record<string, unknown>)[key]) !== JSON.stringify(value)));
    if (Object.keys(changes).length > 0) base.storage.saveConfiguration({ operationId: randomUUID(), expectedRevision: current.etag, projectId: base.projectId,
      body: { project_changes: changes }, configuration: { ...configuration,...changes }, globalChanges: {} });
  }
  const verifyRetainedDelivery = vi.fn(async () => {});
  const folderCapability = vi.fn(async () => ({ available: true, reason: null as string | null }));
  const reconcileLocalCommit = vi.fn<Workspaces['reconcileLocalCommit']>(async () => ({ state: 'unknown', receipt: null, reason: 'COMMIT_NOT_OBSERVED' }));
  async function authorizeMutation(authorize: GitHubEffectRequest['authorize']): Promise<void> {
    if (!authorize) return;
    const signal = new AbortController().signal;
    const context: GitHubBeforeSendContext = { signal, deadlineMonotonicMs: Number.MAX_SAFE_INTEGER,
      assertActive() { if (signal.aborted) throw new Error('AUTHORIZATION_REVOKED'); } };
    await authorize(context);
  }
  const createLocalCommit = vi.fn<Workspaces['createLocalCommit']>(async (delivery,effect,authorize) => {
    await authorize();
    const deliveryIdentity = effect.expectedIdentity.targetOperationId ? { targetOperationId:effect.expectedIdentity.targetOperationId,
      taskType:effect.expectedIdentity.taskType!,taskDescription:effect.expectedIdentity.taskDescription! } : {};
    const result = hasDelta ? { state: 'confirmed' as const, receipt: { id: 'c'.repeat(40), contentIdentity: delivery.contentIdentity!, parentSha: effect.expectedIdentity.parentSha!,
      branchRef: effect.expectedIdentity.branchRef!, operationId: effect.operationId, ...deliveryIdentity }, reason: null }
      : { state: 'not_applicable' as const, receipt: null, reason: 'APPROVED_NO_DELTA' };
    if (result.state === 'confirmed') reconcileLocalCommit.mockResolvedValue(result);
    return result;
  });
  const remotePRs = new Map<string,GitHubMutationResult>();
  const mutateEffect = vi.fn(async ({ effect, body, authorize }: GitHubEffectRequest): Promise<GitHubMutationResult> => {
    await authorizeMutation(authorize);
    const identity = effect.expectedIdentity;
    if (effect.kind === 'project_status') {
      base.issue.memberships[0]!.statusValues[0]!.optionId = identity.optionId!;
      return { state: 'unknown', receipt: null, reason: 'STATUS_READBACK_REQUIRED', retryAtMs: null };
    }
    if (effect.kind === 'issue_body') {
      base.issue.body = body!;
      return { state: 'unknown', receipt: null, reason: 'ISSUE_BODY_READBACK_REQUIRED', retryAtMs: null };
    }
    if (effect.kind === 'pull_request') {
      const result: GitHubMutationResult = { state: 'confirmed',receipt: { id: 'PR_test',url: `https://github.com/${identity.repositoryOwner}/${identity.repositoryName}/pull/123`,commitSha: identity.commitSha!,branchRef: identity.branchRef!,repositoryId: identity.repositoryId!,baseBranch: identity.baseBranch!, ...(identity.targetOperationId ? { targetOperationId:identity.targetOperationId,taskType:identity.taskType!,taskDescription:identity.taskDescription! } : {}) },reason: null,retryAtMs: null };
      remotePRs.set(effect.operationId,result); return result;
    }
    const id = `COMMENT_${randomUUID()}`; const url = `${base.issue.url}#issuecomment-123`;
    base.issue.comments.push({ id, url, body: body!, author: { id: 'ACCOUNT_test', login: 'test-user' }, updatedAt: '2026-10-17T00:00:00Z' });
    return { state: 'confirmed', receipt: { id, url }, reason: null, retryAtMs: null };
  });
  const projected = withPublicationIssueProjections({ ...base.github, getRepository: vi.fn(async () => complete(structuredClone(base.issue.repository))), mutateEffect,
    reconcilePullRequest: vi.fn<GitHub['reconcilePullRequest']>(async e => remotePRs.get(e.operationId) ?? { state: 'unknown',receipt: null,reason: 'PR_NOT_OBSERVED',retryAtMs: null }) });
  const { github, issueReader } = projected;
  const workspaces = { ...base.workspaces, verifyRetainedDelivery, folderCapability,
    importIntegrationBase: vi.fn<Workspaces['importIntegrationBase']>(async () => {}),
    inspectIntegrationTarget: vi.fn<Workspaces['inspectIntegrationTarget']>(async (localPath,task) => ({ localPath,baseSha:task.baseSha,rootIdentity:'controlled-target' })),
    inspectDeliveryTarget: vi.fn<Workspaces['inspectDeliveryTarget']>(async (root,task) => ({ repository_id: base.issue.repository.id,local_path: root,
      local_identity: { ...(task.deliveryBranch ? { branch_kind:task.deliveryBranch.kind } : {}),format_version: 1,root_identity: 'controlled-target',git_directory_identity: 'controlled-git',remote_name:'origin',remote_hash:'f'.repeat(64),base_branch: task.baseBranch,base_sha: task.baseSha,
        observed_head: options.baseSha ?? 'a'.repeat(40),observed_branch_ref: 'refs/heads/main',working_state_hash: 'd'.repeat(64),index_hash: 'e'.repeat(64) },
      branch_ref: task.deliveryBranch ? `refs/heads/${task.deliveryBranch.name}` : 'refs/heads/feat/17-executable-issue',task_type: 'feat',task_description: 'Executable issue' })),
    getDeliveryDiff: vi.fn<Workspaces['getDeliveryDiff']>(async delivery => ({ deliveryId: delivery.id, baseSha: delivery.baseSha,
      contentIdentity: delivery.contentIdentity!, entries: [], nextCursor: null, hasMore: false })),
    createLocalCommit,
    reconcileLocalCommit,
    // The sealed destination is controlled here, so there is nothing real to verify; the native proofs opt in with the real `verifyDeliveryTarget`.
    verifyDeliveryTarget: vi.fn<Workspaces['verifyDeliveryTarget']>(async () => {}),
    createTargetCommit: vi.fn<Workspaces['createTargetCommit']>(async (delivery,effect,_target,authorize) => createLocalCommit(delivery,effect,authorize)),
    reconcileTargetCommit: vi.fn<Workspaces['reconcileTargetCommit']>(async (delivery,effect,_target) => reconcileLocalCommit(delivery,effect)),
    pushApproved: vi.fn<Workspaces['pushApproved']>(async (_d,e,_account,authorize) => { await authorize(); const targetIdentity = e.expectedIdentity.targetOperationId
      ? { targetOperationId:e.expectedIdentity.targetOperationId,taskType:e.expectedIdentity.taskType!,taskDescription:e.expectedIdentity.taskDescription! } : {};
      return { state: 'confirmed',receipt: { id: e.expectedIdentity.commitSha!,commitSha: e.expectedIdentity.commitSha!,branchRef: e.expectedIdentity.branchRef!,repositoryId: e.expectedIdentity.repositoryId!, ...targetIdentity },reason: null }; }),
    reconcilePush: vi.fn<Workspaces['reconcilePush']>(async () => ({ state: 'unknown',receipt: null,reason: 'REMOTE_REF_NOT_OBSERVED' })),
    captureDelivery: vi.fn(async (input: { deliveryId: string }) => ({ gitRef: `refs/factory/deliveries/${input.deliveryId}`, contentIdentity: digest(input).slice(0,40), commitSha: digest({ commit: input }).slice(0,40), hasDelta, warnings: [] })),
    materializeReview: vi.fn(async (d: { attemptId: string }, id: string) => join(base.directory,'work',d.attemptId,'reviews',id,'checkout')),
    inspectEnvironment: vi.fn<NonNullable<Workspaces['inspectEnvironment']>>(async () => ({ exists: true, contentSafe: true, stamp: 'filesystem-identity', reason: null, fileCount: 3, bytes: 30 })),
    removeEnvironment: vi.fn<NonNullable<Workspaces['removeEnvironment']>>(async (_id,_deliveries,_stamp,gate) => { gate(); }) };
  // `composed`: the pipeline of the composition, which always receives `publication: { github, workspaces }`. Otherwise a module pipeline without
  // `publication`, which the composition does not reproduce (OQ-1 floor a), through `overrides.pipeline`.
  const f = await composeAttemptFixture(base, { ports: { github: withGitHub(github) },
    overrides: composed ? { workspaces: attemptWorkspaces(base, workspaces) }
      : { workspaces: attemptWorkspaces(base, workspaces),
        pipeline: createPipeline({ storage: base.storage, preparations: createPreparations({ storage: base.storage, github, workspaces }), execution: base.execution,
          github, workspaces, observeTools: base.observeTools, skills: completeSkills(), hostName: base.hostName, logFailure: base.logFailure }) } });
  const { pipeline } = f;
  if (options.baseBranch) { f.observation.base!.branch = options.baseBranch; f.observation.remote!.branch!.name = options.baseBranch; }
  let predecessorId: string | undefined;
  if (options.inheritPreviousAttempt) {
    const initial = await f.prepare(f.projectId,mode,options.baseBranch);
    const predecessor = await pipeline.startAttempt(initial.body,initial.context); await pipeline.drain();
    predecessorId = predecessor.resource.id;
    confirmTerminalStops(f,predecessorId);
    f.db.prepare("UPDATE attempts SET phase='finished',result='interrupted' WHERE id=?").run(predecessorId);
  }
  const prepare = await f.prepare(f.projectId,mode,options.baseBranch,predecessorId,options.preparationBranch,options.preparationCleanup); const op = await pipeline.startAttempt(prepare.body,prepare.context); await pipeline.drain();
  const attemptId = op.resource.id;
  const status = () => f.storage.getAttempt(attemptId);
  const context = () => ({ operationId: randomUUID(), expectedRevision: `"${attemptId}:${status().revision}"` });
  async function implement(checks: ImplementerResult['checks'] = []) {
    const passage = f.persistence.getPassage({ passageId: status().passageId });
    const result: ImplementerResult = { formatVersion: 1, summary: 'Implemented captured scope', writesStopped: true, additionalChangesJustification: null,
       criteria: ['ac-1','ac-2'].map(criterionId => ({ criterionId, verdict: 'passed', evidence: ['Observed version behavior'] })), checks,
      tddProofs: ['ac-1','ac-2'].map(criterionId => ({ criterionId, kind: 'tdd', testCommand: 'npx vitest run', redOutput: 'FAIL', greenOutput: 'PASS' })),
      ...(passage.binding.round > 1 ? { findingResponses: f.storage.getOpenFindings(attemptId,passage.binding.round).map(x => ({ findingId: x.id,response: 'Corrected the finding',evidence: ['New version evidence'] })) } : {}) };
    f.persistence.acceptResult({ binding: passage.binding, result, sha256: digest(result) }); await pipeline.drain();
  }
  async function approve(approved = true, extraFindings: ReviewerResult['findings'] = [], unresolvedNonblocking = false) {
    const review = f.storage.getReview(status().deliveryId!)!;
    const passage = f.persistence.getPassage({ passageId: review.passageId });
    f.storage.recordReviewIntegrity(passage.binding,true);
    const prior = f.storage.getOpenFindings(attemptId,passage.binding.round);
    const result: ReviewerResult = { formatVersion: 1, summary: approved ? 'Independent approval' : 'Concrete endpoint failure', verdict: approved ? 'approved' : 'rejected',
      standardsAssessment: { checkedRules: ['AGENTS.md: símbolos em inglês'], findings: [] },
      tddProofReview: { verdict: 'verified', notes: 'Prova vermelho-verde conferida.' },
      assessments: prior.map(finding => ({ findingId:finding.id,progress:'not_assessable',evidence:[],justification:'The fixture has no independent evidence of progress for this version.' })),
      criteria: ['ac-1','ac-2'].map(criterionId => ({ criterionId, verdict: approved ? 'passed' : 'failed', evidence: ['Checked immutable tree'] })),
      findings: [...(approved ? [] : [{ key: 'endpoint',criterionIds: ['ac-1'],category: 'correctness',problem: 'Incorrect endpoint response',evidence: ['Observed wrong value'],expectedResult: 'Correct response',priority: 'high' as const,blocking: true }]),...extraFindings],
      resolutions: prior.map(x => ({ findingKey: x.id,verdict: approved && (x.blocking || !unresolvedNonblocking) ? 'resolved' : 'unresolved',evidence: ['Independent resolution evidence'] })) };
    const accepted = f.persistence.acceptResult({ binding: passage.binding, result, sha256: digest(result) });
    await pipeline.drain(); return accepted;
  }
  return { ...f, workspaces, github, issueReader, mutateEffect, verifyRetainedDelivery, folderCapability, attemptId, status, context, implement, approve };
}
export type PublicationFixture = Awaited<ReturnType<typeof publicationFixture>>;
