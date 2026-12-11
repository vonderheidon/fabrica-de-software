import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { vi } from 'vitest';
import type { DeliveryMode, GitHubProjectDetails, GitHubQueryResult, IssueContext, OriginInspection, OriginRequest, PreparationChoices, PreparedWorkspace, ProjectFolderInspection, StartAttempt, ToolObservation } from '#contracts';
import { openStorage } from '../../apps/controller/src/modules/storage/index.js';
import { createGitHub, type GitHub } from '../../apps/controller/src/modules/github/index.js';
import type { Workspaces } from '../../apps/controller/src/modules/workspaces/index.js';
import type { PreparationDependencies } from '../../apps/controller/src/modules/projects/index.js';
import type { PipelineDependencies } from '../../apps/controller/src/modules/pipeline/index.js';
import type { CompositionOverrides, CompositionPorts } from '../../apps/controller/src/composition.js';
import type { Execution, PassageRequest } from '../../apps/controller/src/modules/execution/index.js';
import { digest, loadRoleResources } from '../../apps/controller/src/modules/execution/roles.js';
import { completeSkills, composeForTest, fixtureTool, layered, observationFrom, purposeIssueReader, toolObserverFrom, withWorkspaces } from './composition.js';

export const complete = <T>(data: T): GitHubQueryResult<T> => ({ state: 'complete', data, diagnostics: [], retryAtMs: null });
/**
 * First half of `attemptFixture`: storage, SQLite handle, project and the doubles of GitHub, workspaces and execution. No module exists yet.
 * Fixtures that need other doubles (publication, observation) build them from this and hand them to `composeAttemptFixture`.
 * Whoever holds a base that was not composed must call `dispose()`.
 */
export function attemptBase(temporaryRoot = tmpdir(), baseSha = 'a'.repeat(40), profileEffort: string | null = 'high', directoryName?: 'factory' | 'var/factory', recordInitialStorage = false, sourceKind: 'local' | 'github' = 'local', projectFolder?: string) {
  const directory = directoryName ? join(temporaryRoot,directoryName) : mkdtempSync(join(temporaryRoot, 'factory-attempt-'));
  if (directoryName) mkdirSync(directory, { recursive: true });
  const storageOptions = { dataDirectory: directory, busyTimeoutMs: 10 };
  const storage = openStorage(storageOptions);
  const db = new Database(join(directory, 'factory.sqlite')); db.pragma('foreign_keys = ON');
  // The product default interval is 30 s; these fixtures step the clock by 16 s per watch cycle.
  db.prepare("UPDATE factory_settings SET time_defaults_json=json_set(time_defaults_json,'$.pollingIntervalMs',15000)").run();
  const cleanInitialization = recordInitialStorage ? {
    schemaVersion: storage.getDiagnostics().schemaVersion,
    integrityCheck: db.pragma('integrity_check', { simple: true }),
    foreignKeyViolations: db.pragma('foreign_key_check'),
    counts: {
      accounts: (db.prepare('SELECT count(*) AS n FROM accounts').get() as { n: number }).n,
      profiles: (db.prepare('SELECT count(*) AS n FROM execution_profiles').get() as { n: number }).n,
      projects: (db.prepare('SELECT count(*) AS n FROM projects').get() as { n: number }).n,
      preparations: (db.prepare('SELECT count(*) AS n FROM preparations').get() as { n: number }).n,
      attempts: (db.prepare('SELECT count(*) AS n FROM attempts').get() as { n: number }).n,
    },
    accountId: storage.getSettings().account_id,
    directoryCreatedExclusive: true,
    openedByNormalStoragePath: true,
  } : undefined;
  // Explicit test observation only; no production account seed or invented host authority.
  db.prepare('INSERT INTO accounts(github_account_id,login,observed_at_ms,created_at_ms,updated_at_ms) VALUES (?,?,?,?,?)').run('ACCOUNT_test', 'test-user', 1, 1, 1);
  db.prepare("UPDATE factory_settings SET account_id='ACCOUNT_test'").run();
  storage.saveSettings({ operationId: randomUUID(), expectedRevision: storage.getGlobalConfiguration().etag,
    changes: { projects_root: directory }, body: {
      changes: { projects_root: directory },
      profile_changes: [
        { action: 'create', profile: { name: 'Exact Implementer', profile_type: 'implementer', executor: 'maestri-omp', provider: 'provider', model: 'model', effort: profileEffort, guidance: 'Profile guidance' } },
        { action: 'create', profile: { name: 'Exact Reviewer', profile_type: 'reviewer', executor: 'maestri-omp', provider: 'provider', model: 'model', effort: profileEffort, guidance: 'Reviewer guidance' } },
      ],
    } });
  const profile = storage.getGlobalConfiguration().view.profiles.find((item) => item.profile_type === 'implementer');
  const reviewerProfile = storage.getGlobalConfiguration().view.profiles.find((item) => item.profile_type === 'reviewer');
  if (!profile || !reviewerProfile) throw new Error('PROFILE_FIXTURE_INCOMPLETE');
  const implementerProfileId = profile.id;
  const reviewerProfileId = reviewerProfile.id;
  const repository = { id: 'R_test', owner: { id: 'OWNER_test', login: 'test-org' }, name: 'repo', url: 'https://github.com/test-org/repo', defaultBranch: 'main', isArchived: false, isPrivate: true };
  const mapping = { id: 'PVT_test', owner_id: 'OWNER_test', status_field_id: 'FIELD_test', status_option_ids: { backlog: 'BACKLOG', ready: 'READY', in_progress: 'PROGRESS', in_review: 'REVIEW', delivered: 'DELIVERED' } };
  let registrations = 0;
  /** `local` registers a Pasta do projeto; `github` reproduces a legacy URL-sourced project, which has no folder. */
  function register() {
    const source = { kind: sourceKind, location: sourceKind === 'local' ? projectFolder ?? `${directory}-origin-${++registrations}` : repository.url };
    const projectId = storage.registerProject({ operationId: randomUUID(), expectedRevision: undefined,
      body: { name: 'Project', source, base_branch: 'main' },
      source: { ...source, repository_id: repository.id, repository_url: repository.url }, originNotes: [] }).resource.id;
    const previous = storage.getConfiguration(projectId);
    const { id: _id, project_id: _projectId, revision: _revision, created_at_ms: _created, ...configuration } = previous.view.configuration;
    const changes = { github_project: mapping, implementer_profile_id: implementerProfileId, reviewer_profile_id: reviewerProfileId };
    storage.saveConfiguration({ operationId: randomUUID(), expectedRevision: previous.etag, projectId, body: { project_changes: changes },
      configuration: { ...configuration, ...changes }, globalChanges: {} });
    return projectId;
  }
  const projectId = register();
  const issue: IssueContext = { id: 'I_test', number: 17, url: `${repository.url}/issues/17`, title: 'Executable issue',
    body: '## Objetivo\nDeliver a feature.\n## Critérios de aceite\n- Same text\n- Same text', state: 'OPEN', repository,
    assignees: [{ id: 'ACCOUNT_test', login: 'test-user' }], labels: ['ready-for-agent'], comments: [], blockers: [], references: [],
    memberships: [{ itemId: 'ITEM_test', projectId: mapping.id, archived: false, statusValues: [{ fieldId: mapping.status_field_id, optionId: mapping.status_option_ids.ready, name: 'Ready' }] }] };
  const project: GitHubProjectDetails = { project: { id: mapping.id, number: 1, title: 'Project', url: 'https://github.com/orgs/test-org/projects/1', owner: { id: mapping.owner_id, login: 'test-org', kind: 'organization' }, closed: false },
    singleSelectFields: [{ id: mapping.status_field_id, name: 'Status', options: [
      { id: mapping.status_option_ids.backlog, name: 'Backlog' }, { id: mapping.status_option_ids.ready, name: 'Ready' },
      { id: mapping.status_option_ids.in_progress, name: 'In progress' }, { id: mapping.status_option_ids.in_review, name: 'In review' },
      { id: mapping.status_option_ids.delivered, name: 'Done' },
    ] }] };
  const observation: OriginInspection = { state: 'identified', source: storage.getConfiguration(projectId).view.configuration.source,
    local: null, base: { branch: 'main', sha: baseSha, observedFrom: 'github' },
    remote: { name: null, url: repository.url, confirmed: true, repository, branch: { repositoryId: repository.id, name: 'main', sha: baseSha } }, diagnostics: [], githubDiagnostics: [], retryAtMs: null, executionReady: false };
  const github: PreparationDependencies['github'] & Pick<GitHub, 'getRateLimitSnapshot' | 'getRepository' | 'getIssueObservation' | 'listProjectItems'> = {
    getIdentity: vi.fn(async () => complete({ id: 'ACCOUNT_test', login: 'test-user' })),
    getIssueContextById: vi.fn(async () => complete(structuredClone(issue))),
    getProject: vi.fn(async () => complete(structuredClone(project))), listProjectItems: vi.fn(async () => complete([])),
    getRateLimitSnapshot: vi.fn(() => null),
    /** The single read of the authority and scope observation of an active attempt, built from the other reads of this double. */
    getIssueObservation: (id, projectId) => observationFrom(github)(id, projectId),
    /** Read by the authority observation of the publication, which the pipeline of the composition always has. */
    getRepository: vi.fn(async () => complete(structuredClone(issue.repository))),
  };
  const workspaces = { inspectOrigin: vi.fn(async (_request: OriginRequest) => structuredClone(observation)),
    projectFolderBranches: vi.fn(async (): Promise<string[] | null> => ['main']),
    /** The Pasta do projeto is a clone of the repository with `main` in checkout unless a test says otherwise. */
    inspectProjectFolder: vi.fn(async (location: string): Promise<ProjectFolderInspection> => ({ location, clone: 'same_repository', repository: 'test-org/repo',
      checkout: { kind: 'branch', name: 'main' }, diagnostic: null, observed_at_ms: 1 })),
    prepareAttempt: vi.fn(async (input: Parameters<import('../../apps/controller/src/modules/workspaces/index.js').Workspaces['prepareAttempt']>[0]): Promise<PreparedWorkspace> => {
      const comparisonBase = input.inheritedBaseSha !== null ? 'b'.repeat(40) : input.baseSha;
      return { state: 'prepared' as const, attemptId: input.attemptId, workspace: input.workspace, baseSha: input.baseSha, branch: `factory/${input.issueNumber}/${input.attemptId}`,
        resource: { kind: 'implementation' as const, path: join(directory, 'projects', input.workspace.project_id, 'v1', 'managed', 'issues', String(input.issueNumber), 'workspace'), owned: true },
        snapshot: { identity: input.workspace, predecessor_attempt_id: input.predecessorAttemptId,
          initial_state: input.predecessorAttemptId && input.inheritedBaseSha !== null ? { kind: 'inherited_attempt' as const, source_attempt_id: input.predecessorAttemptId, content_identity: comparisonBase }
            : { kind: 'base_checkout' as const, content_identity: comparisonBase }, inherited_base_sha: input.inheritedBaseSha, comparison_base_sha: comparisonBase },
        diagnostic: null };
    }),
    async resolveAttemptEvidenceDirectory(attemptId: string, deliveryId: string) {
      const binding = storage.getAttemptWorkspaceBinding(attemptId);
      return join(directory, 'projects', binding.workspace.project_id, 'v1', 'managed', 'issues', String(binding.issue_number),
        'attempts', attemptId, 'evidence', deliveryId);
    },
  };
  const persistence = storage.executionPersistence();
  const roles = [...loadRoleResources().values()].map(r => r.reference);
  const execution: Execution = {
    observeManagedTerminal: vi.fn(async () => 'stopped' as const),
    preparePassageHandoff: vi.fn(async source => { persistence.recordStop(source, { passageId: source.passageId, state: 'confirmed' }); }),
    getCatalog: vi.fn(async () => ({ state: 'unavailable' as const, observed_at_ms: 1,
      diagnostics: [{ code: 'OMP_CATALOG_UNAVAILABLE', message: 'Test catalog unavailable.', recovery: 'Use a controlled catalog fixture.' }] })),
    continuePassage: vi.fn(async (_source, input) => {
      const handle = { passageId: input.binding.passageId };
      const session = persistence.getAttemptSession(handle, input.binding);
      persistence.reserve({ handle, binding: input.binding, requestHash: digest(input), state: 'starting', roleResource: input.roleResource,
        ...(input.skillResource ? { skillResource: input.skillResource } : {}),
        terminalName: `factory-${handle.passageId}`, diagnostic: null, effectiveProfile: null, executorVersion: null }, true);
      persistence.confirmTerminal(handle, { workspaceId: session.workspaceId ?? randomUUID(), terminalId: session.terminalId ?? randomUUID(),
        ompSessionId: session.ompSessionId ?? randomUUID() });
      persistence.confirmReady(handle, input.profile, '18.11.1');
      return persistence.getPassage(handle);
    }),
    roleResources: vi.fn(() => structuredClone(roles)),
    observeVersions: vi.fn(async () => []), preflight: vi.fn(async () => ({ ready: true, code: null, ompVersion: '18.11.1' })),
    startPassage: vi.fn(async (request: PassageRequest) => {
      const handle = { passageId: request.binding.passageId };
      const session = persistence.getAttemptSession(handle, request.binding);
      persistence.reserve({ handle, binding: request.binding, requestHash: digest(request), state: 'starting', roleResource: request.roleResource,
        ...(request.skillResource ? { skillResource: request.skillResource } : {}),
        terminalName: `factory-${handle.passageId}`, diagnostic: null, effectiveProfile: null, executorVersion: null }, true);
      persistence.confirmTerminal(handle, { workspaceId: session.workspaceId ?? randomUUID(), terminalId: session.terminalId ?? randomUUID(),
        ompSessionId: session.ompSessionId ?? randomUUID() });
      persistence.confirmReady(handle, request.profile, '18.11.1');
      return persistence.getPassage(handle);
    }),
    observe: (h, cursor = 0) => persistence.observe(h, cursor, 100), getResult: h => persistence.getResult(h),
    answerQuestion: vi.fn(async () => { throw new Error('Not exercised'); }), cancelAttempt: vi.fn(async () => []),
    interactionSurface: () => ({ kind: 'terminal', reference: '', available: false, reason: 'Test fixture', open: null }),
    openGuideSession: vi.fn(async () => { throw new Error('UNEXPECTED_EXECUTION_CALL_openGuideSession'); }), close: vi.fn(async () => {}),
  };
  const tools: ToolObservation[] = (['node', 'git', 'gh', 'maestri', 'omp'] as const).map(fixtureTool);
  const observeTools = vi.fn(async () => structuredClone(tools)); const logFailure = vi.fn(); const hostName = 'test-host';
  /** Removes what this base owns; for a base that was never composed (the composition closes storage itself). */
  function dispose(): void { try { storage.close(); } finally { db.close(); rmSync(directory, { recursive: true, force: true }); } }
  return { directory, storage, db, cleanInitialization, profile, reviewerProfile, projectId, issue, project, observation, github, workspaces, persistence, roles, execution, tools, observeTools, logFailure, hostName, register, dispose };
}
export type AttemptBase = ReturnType<typeof attemptBase>;

/**
 * The real `Workspaces` over the data directory and the storage of the fixture, with the doubles of the base (or of `partial`) on top.
 * What the doubles do not cover resolves inside the temporary directory, never the working directory. The members that resolve the managed root
 * of an attempt on disk stay absent (`resolveAttemptWorkspace`, `resolveAttemptProgressFile`), as they always were in these fixtures: `prepareAttempt`
 * is a double, so no managed root exists for the real resolver, which would answer PROJECT_STORAGE_ROOT_UNAVAILABLE (no inheritance of the predecessor
 * workspace, a logged progress failure on every attempt). A test that wants them supplies them (`Object.assign(f.workspaces, …)`), and that wins over the absence.
 */
export function attemptWorkspaces(base: Pick<AttemptBase, 'directory' | 'storage' | 'workspaces'>, partial: Partial<Workspaces> = base.workspaces): Workspaces {
  return withWorkspaces(partial, { dataDirectory: base.directory, projectStorage: base.storage, absent: ['resolveAttemptWorkspace', 'resolveAttemptProgressFile'] });
}

/** What a fixture may still decide before the composition exists. Each caller writes its `overrides` literal, so `tests/composition-overrides.test.ts` can read it. */
export interface AttemptComposition {
  ports?: CompositionPorts;
  /** Replaces the default `{ workspaces: withWorkspaces(base.workspaces) }`. */
  overrides?: CompositionOverrides;
}

/**
 * Second half of `attemptFixture`: the production composition over the base doubles. `pipeline` and `preparations` come from `composition.modules`,
 * so the pipeline exercises the `observeTools` of the composition (`toolObserverFrom(f.observeTools)` + `execution.preflight()`).
 * Everything handed to `ports` and `overrides` belongs to the composition: `close()` calls only `composition.close()`.
 */
export async function composeAttemptFixture(base: AttemptBase, replacements: AttemptComposition = {}) {
  const { dispose: _dispose, ...parts } = base;
  const { directory, storage, db, issue, projectId, execution, workspaces, observeTools, logFailure, hostName } = parts;
  // `f.observeTools` is read at every call, so `vi.spyOn(f, 'observeTools')` and `mockImplementationOnce` reach the pipeline.
  const live: { current?: { observeTools: AttemptBase['observeTools'] } } = {};
  const composition = await composeForTest({ directory, storage, logFailure,
    ports: { ...(replacements.ports?.executionFactory ? {} : { execution }), github: layered(createGitHub(), { getIssueContextById: purposeIssueReader(base.github) }, base.github), hostName, toolObserver: toolObserverFrom(() => (live.current ?? base).observeTools()), ...replacements.ports },
    overrides: replacements.overrides ?? { workspaces: attemptWorkspaces(parts) } })
    .catch((error: unknown) => { db.close(); rmSync(directory, { recursive: true, force: true }); throw error; });
  const { preparations, pipeline } = composition.modules;
  // The pieces of the composition, for module tests that assemble their own `createPipeline({ ...f.dependencies, … })`.
  const dependencies: PipelineDependencies = { storage, preparations, execution, workspaces, observeTools, skills: replacements.ports?.skills ?? completeSkills(), hostName, logFailure };
  async function prepare(target = projectId, deliveryMode: DeliveryMode = 'icr', baseBranch?: string, previousAttemptId?: string, deliveryBranch?: PreparationChoices['overrides']['delivery_branch'],
    cleanupWorkspace?: boolean) {
    const saved = await preparations.createPreparation(target, { issue_id: issue.id, delivery_mode: deliveryMode, guidance: '',
      overrides: { ...(baseBranch ? { base_branch: baseBranch } : {}), ...(deliveryBranch ? { delivery_branch: deliveryBranch } : {}),
        ...(cleanupWorkspace === undefined ? {} : { cleanup_workspace: cleanupWorkspace }) },
      ...(previousAttemptId ? { previous_attempt_id: previousAttemptId } : {}) }, { operationId: randomUUID(), expectedRevision: undefined });
    const p = saved.view.preparation;
    const body: StartAttempt = { preparationId: p.id, preparationRevision: p.revision, authorizedSummaryHash: p.summary_hash, authorized: true };
    return { body, context: { operationId: randomUUID(), expectedRevision: saved.etag }, saved };
  }
  const fixture = { ...parts, composition, preparations, pipeline, dependencies, prepare,
    async close() { try { await composition.close(); } finally { db.close(); rmSync(directory, { recursive: true, force: true }); } } };
  live.current = fixture;
  return fixture;
}

export async function attemptFixture(...args: Parameters<typeof attemptBase>) {
  return composeAttemptFixture(attemptBase(...args));
}
export type AttemptFixture = Awaited<ReturnType<typeof attemptFixture>>;

/** Controlled physical-stop observation; keep SQL occupancy and resource receipts in sync. */
export function confirmTerminalStops(fixture: Pick<AttemptFixture, 'db' | 'persistence'>, attemptId: string, persistence: AttemptFixture['persistence'] = fixture.persistence): void {
  const handles = fixture.db.prepare<[string], { passageId: string}>(`SELECT passage_id AS passageId FROM resources
    WHERE attempt_id=? AND kind='terminal' AND stop_state<>'confirmed' ORDER BY created_at_ms,id`).all(attemptId);
  for (const handle of handles) persistence.recordStop(handle, { passageId: handle.passageId, state: 'confirmed' });
}

/** Models a Reviewer whose OMP stop cannot be confirmed after the given number of healthy review passages. */
export function leaveReviewerStopUnconfirmed(fixture: Pick<AttemptFixture, 'db' | 'persistence' | 'execution'>, healthyReviews = 0): void {
  const seen = new Set<string>();
  vi.mocked(fixture.execution.preparePassageHandoff).mockImplementation(async source => {
    const row = fixture.db.prepare<[string], { role: string }>('SELECT role FROM passages WHERE id=?').get(source.passageId);
    if (row?.role === 'reviewer') {
      seen.add(source.passageId);
      if (seen.size > healthyReviews) throw new Error('Reviewer stop unconfirmed');
    }
    fixture.persistence.recordStop(source, { passageId: source.passageId, state: 'confirmed' });
  });
}
