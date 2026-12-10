import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { Value } from '@sinclair/typebox/value';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ConfigurationOptions, ConfigurationSaved, ConfigurationView, ExecutionCatalog, GitHubSetupOptions, ProjectRegistered, SettingsSaved, ToolOptions,
  SettingsView, type ConfigurationUpdate, type ExecutionProfile, type ProfileChanges, type GitHubProjectDetails, type GitHubProjectSelection, type GitHubQueryResult,
  type OriginInspection, type ProjectDetail, type ProjectPage, type SessionResponse, type SettingsUpdate,
} from '#contracts';
import { loadConfiguration } from '../../apps/controller/src/config.js';
import { openStorage } from '../../apps/controller/src/modules/storage/index.js';
import { createProjectDeletionPersistence } from '../../apps/controller/src/modules/storage/project-deletions.js';
import { type ProjectDependencies } from '../../apps/controller/src/modules/projects/index.js';
import { projectsFolderAt } from '../fixtures/projects-folder.js';
import { createGitHub } from '../../apps/controller/src/modules/github/index.js';
import { appForTest, layered, withExecution, withWorkspaces } from '../fixtures/composition.js';
import type { ToolObserver } from '../../apps/controller/src/modules/tools/index.js';


// New projects are born with automation on; tests that need it off say so explicitly.
function disableAutomation(storage: ReturnType<typeof openStorage>, projectId: string): void {
  const current = storage.getConfiguration(projectId);
  const { id: _id, project_id: _projectId, revision: _revision, created_at_ms: _created, ...configuration } = current.view.configuration;
  storage.saveConfiguration({ operationId: randomUUID(), projectId, expectedRevision: current.etag,
    body: { project_changes: { automation_enabled: false } }, configuration: { ...configuration, automation_enabled: false }, globalChanges: {} });
}
const directories: string[] = [];
const resources: { close(): unknown }[] = [];
const host = '127.0.0.1:4310';
const origin = `http://${host}`;
const bootstrap = { host, origin, 'content-type': 'application/json', 'x-factory-client': 'web' };
const profile: ExecutionProfile = { name: 'Test exact profile', profile_type: 'implementer', executor: 'maestri-omp', provider: 'provider-exact', model: 'model-exact-v2', effort: 'custom-effort', guidance: 'Exact guidance' };
type ProfileInput = ExecutionProfile & { id?: string };
function profileCommands(profiles: readonly ProfileInput[]): ProfileChanges {
  return profiles.map((profile) => {
    if (profile.id) return { action: 'update' as const, id: profile.id, changes: {
      name: profile.name, provider: profile.provider, model: profile.model,
      effort: profile.effort, guidance: profile.guidance,
    } };
    return { action: 'create' as const, profile: {
      name: profile.name, profile_type: profile.profile_type ?? 'implementer', executor: profile.executor,
      provider: profile.provider, model: profile.model, effort: profile.effort, guidance: profile.guidance,
    } };
  });
}
type ProfileChangesInput = ProfileChanges | ProfileInput[];
function normalizeProfileChanges(profiles: ProfileChangesInput | undefined): ProfileChanges | undefined {
  if (profiles === undefined) return undefined;
  if (profiles.length === 0) return [];
  return 'action' in profiles[0]! ? profiles as ProfileChanges : profileCommands(profiles as ProfileInput[]);
}
const profileCatalog: ExecutionCatalog = { state: 'loaded', executor: 'maestri-omp', executor_version: 'fixture', observed_at_ms: 0,
  models: [
    { provider: 'provider-exact', provider_name: 'provider-exact', model: 'model-exact-v2', model_name: 'Exact model', efforts: ['custom-effort', 'changed-exactly', 'updated-exact'] },
    { provider: 'provider-exact', provider_name: 'provider-exact', model: 'must-rollback', model_name: 'Rollback fixture', efforts: ['custom-effort'] },
    { provider: 'provider-exact', provider_name: 'provider-exact', model: 'plain-model', model_name: 'Plain model', efforts: [] },
  ] };
const mapping = { id: 'PVT_test', owner_id: 'OWNER_test', status_field_id: 'FIELD_status', status_option_ids: { backlog: 'OPT_backlog', ready: 'OPT_ready', in_progress: 'OPT_progress', in_review: 'OPT_review', delivered: 'OPT_delivered' } };
const projectDetails: GitHubProjectDetails = { project: { id: mapping.id, owner: { id: mapping.owner_id, login: 'test-org', kind: 'organization' }, number: 1, title: 'Test Project', url: 'https://github.com/orgs/test-org/projects/1', closed: false },
  singleSelectFields: [{ id: mapping.status_field_id, name: 'Status', options: [
    { id: mapping.status_option_ids.backlog, name: 'Backlog' }, { id: mapping.status_option_ids.ready, name: 'Ready' },
    { id: mapping.status_option_ids.in_progress, name: 'In progress' }, { id: mapping.status_option_ids.in_review, name: 'In review' },
    { id: mapping.status_option_ids.delivered, name: 'Done' },
  ] }] };
function complete<T>(data: T): GitHubQueryResult<T> { return { state: 'complete', data, diagnostics: [], retryAtMs: null }; }
async function fixture(realAdapters = false, selectionCallbacks: Pick<ProjectDependencies, 'toolObserver'> = {}, execution: ProjectDependencies['execution'] | null | undefined = undefined, folderOptions: { mounted?: boolean } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'factory-projects-')); directories.push(directory);
  const projectsRoot = join(directory, 'projetos'); const project = join(projectsRoot, 'repo');
  mkdirSync(join(project, '.git'), { recursive: true });
  const projectsFolder = projectsFolderAt(projectsRoot, folderOptions);
  const storage = openStorage({ dataDirectory: directory, busyTimeoutMs: 25 }); resources.push(storage);
  const inspection: OriginInspection = { state: 'identified', source: { kind: 'local', location: project }, local: { root: project, headSha: 'a'.repeat(40), dirty: true }, base: { branch: 'main', sha: 'a'.repeat(40), observedFrom: 'local' }, remote: null,
    diagnostics: [{ code: 'REMOTE_MISSING', message: 'No remote.', recovery: 'Configure remote.' }, { code: 'LOCAL_CHANGES_EXCLUDED', message: 'Dirty excluded.', recovery: 'Use committed base.' }], githubDiagnostics: [], retryAtMs: null, executionReady: false };
  const inspectOrigin = vi.fn(async (): Promise<OriginInspection> => structuredClone(inspection));
  const listBranches = vi.fn(async () => ({branches:['feature/local-only','main'],state:'complete' as const,message:null}));
  const github: ProjectDependencies['github'] = {
    getIdentity: vi.fn(async () => complete({ id: 'ACCOUNT_test', login: 'test-user' })),
    getProjectOwner: vi.fn(async (id) => complete({ ...projectDetails.project.owner, id })),
    listProjects: vi.fn(async () => complete([projectDetails.project])),
    getProject: vi.fn(async () => complete(structuredClone(projectDetails))),
    listProjectItems: vi.fn(async () => complete([])),
    getIssueContextById: vi.fn(async (id: string) => complete({ id, contentId: id, title: 'Issue fixture', url: 'https://github.com/example/repo/issues/1', kind: 'issue' as const, archived: false, executable: true })),
    validateProjectSelection: vi.fn(async (selected: GitHubProjectSelection): Promise<GitHubQueryResult<GitHubProjectDetails>> => {
      const valid = selected.id === mapping.id && selected.statusFieldId === mapping.status_field_id && selected.statusOptionIds.every((id) => Object.values(mapping.status_option_ids).includes(id));
      return valid ? complete(structuredClone(projectDetails)) : { state: 'partial', data: structuredClone(projectDetails), diagnostics: [{ code: 'STATUS_OPTION_INACCESSIBLE', message: 'Invalid mapping.', recovery: 'Select exact IDs.' }], retryAtMs: null };
    }),
  };
  const githubSetup: NonNullable<ProjectDependencies['githubSetup']> = {
    observeExecutable: vi.fn(async () => ({ state: 'not_found' as const, path: null, version: null, diagnostics: [] })),
    getAuthenticationAccounts: vi.fn(async () => ({ state: 'observed' as const, accounts: [], diagnostics: [] })),
  };
  // `null` is a host without an execution context: the composition always has an Execution, so the double reports exactly that unavailability.
  const unavailableExecution: NonNullable<ProjectDependencies['execution']> = { getCatalog: vi.fn(async (): Promise<ExecutionCatalog> => ({ state: 'unavailable', observed_at_ms: 0,
    diagnostics: [{ code: 'EXECUTION_UNAVAILABLE', message: 'O contexto do executor OMP não está disponível.', recovery: 'Inicie a fábrica no terminal-âncora autorizado e consulte novamente.' }] })) };
  const resolvedExecution = execution === undefined ? { getCatalog: vi.fn(async () => structuredClone(profileCatalog)) } : execution ?? unavailableExecution;
  // Complete doubles by name: the real GitHub client and Workspaces with the fixture's calls on top (live). `realAdapters` leaves both real.
  const app = await appForTest({ directory, storage,
    ports: { executionFactory: withExecution(resolvedExecution), ...selectionCallbacks, ...(realAdapters ? {} : { github: layered(createGitHub(), github, githubSetup) }) },
    // `realAdapters` leaves Workspaces to the composition (the real one): no override is the absence of the double.
    overrides: { projectsFolder, ...(realAdapters ? {} : { workspaces: withWorkspaces({ inspectOrigin, listBranches }, { dataDirectory: directory, projectStorage: storage }) }) } }); resources.push(app);
  const db = new Database(join(directory, 'factory.sqlite')); db.pragma('foreign_keys = ON'); resources.push(db);
  createProjectDeletionPersistence(db);
  return { app, storage, db, directory, projectsRoot, project, projectsFolder, github, githubSetup, inspectOrigin,listBranches, inspection, execution: resolvedExecution };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function session(f: Fixture) {
  const r = await f.app.inject({ method: 'POST', url: '/api/v1/session', headers: bootstrap, payload: {} }); expect(r.statusCode).toBe(200);
  return { ...bootstrap, cookie: String(r.headers['set-cookie']).split(';')[0]!, 'x-csrf-token': r.json<SessionResponse>().csrf_token };
}
async function register(f: Fixture, headers: Record<string, string>, name = 'Test project', key = randomUUID()) {
  return f.app.inject({ method: 'POST', url: '/api/v1/projects', headers: { ...headers, 'idempotency-key': key }, payload: { name, source: { kind: 'local', location: f.project }, base_branch: 'main' } });
}
type SettingsTestCommand = Omit<SettingsUpdate, 'profile_changes'> & { profile_changes?: ProfileChangesInput };
async function putSettings(f: Fixture, headers: Record<string, string>, body: SettingsTestCommand, etag = f.storage.getGlobalConfiguration().etag, key = randomUUID()) {
  const profileChanges = normalizeProfileChanges(body.profile_changes);
  const payload = { ...body, ...(profileChanges === undefined ? {} : { profile_changes: profileChanges }) };
  return f.app.inject({ method: 'PUT', url: '/api/v1/settings', headers: { ...headers, 'if-match': etag, 'idempotency-key': key }, payload });
}
describe('GitHub CLI and account observation', () => {
  it('returns sanitized active-account observations without binding or writing settings', async () => {
    const f = await fixture(); const headers = await session(f);
    const before = f.db.pragma('data_version', { simple: true });
    const path = '/opt/github-cli/bin/gh';
    vi.mocked(f.githubSetup.observeExecutable).mockResolvedValueOnce({
      state: 'observed', path, version: '2.70.0', diagnostics: [],
    });
    vi.mocked(f.githubSetup.getAuthenticationAccounts).mockResolvedValueOnce({ state: 'observed', diagnostics: [], accounts: [
      { login: 'test-user', active: true, valid: true },
      { login: 'inactive-user', active: false, valid: true },
      { login: 'invalid-user', active: false, valid: false },
    ] });

    const response = await f.app.inject({ url: '/api/v1/settings/github-options', headers });

    expect(response.statusCode).toBe(200);
    const options = response.json<GitHubSetupOptions>();
    expect(Value.Check(GitHubSetupOptions, options)).toBe(true);
    expect(options).toMatchObject({ executable: { state: 'observed', path, version: '2.70.0' }, linked_account: null,
      observed_account: { id: 'ACCOUNT_test', login: 'test-user' },
      accounts: [
        { id: 'ACCOUNT_test', login: 'test-user', active: true, valid: true, eligible: true },
        { id: 'inactive-user', login: 'inactive-user', active: false, valid: true, eligible: false },
        { id: 'invalid-user', login: 'invalid-user', active: false, valid: false, eligible: false },
      ], diagnostics: [{ code: 'GITHUB_AUTH_NEEDS_ATTENTION' }, { code: 'GITHUB_INACTIVE_ACCOUNTS' }] });
    expect(f.storage.getSettings().account_id).toBeNull();
    expect(f.storage.getSettings().automation_enabled).toBe(false);
    expect(f.db.pragma('data_version', { simple: true })).toBe(before);
  });

  it('keeps the linked account separate from the active account reported by GitHub CLI', async () => {
    const f = await fixture(); const headers = await session(f); const path = '/opt/github-cli/bin/gh';
    f.db.prepare('INSERT INTO accounts(github_account_id,login,observed_at_ms,created_at_ms,updated_at_ms) VALUES (?,?,?,?,?)')
      .run('LINKED_ACCOUNT', 'linked-user', Date.now(), Date.now(), Date.now());
    f.db.prepare("UPDATE factory_settings SET account_id='LINKED_ACCOUNT',revision=revision+1").run();
    vi.mocked(f.githubSetup.observeExecutable).mockResolvedValueOnce({
      state: 'observed', path, version: '2.70.0', diagnostics: [],
    });
    vi.mocked(f.githubSetup.getAuthenticationAccounts).mockResolvedValueOnce({ state: 'observed', diagnostics: [],
      accounts: [{ login: 'test-user', active: true, valid: true }] });

    const response = await f.app.inject({ url: '/api/v1/settings/github-options', headers });

    expect(response.json<GitHubSetupOptions>()).toMatchObject({ linked_account: { id: 'LINKED_ACCOUNT', login: 'linked-user' },
      observed_account: { id: 'ACCOUNT_test', login: 'test-user' },
      accounts: [{ id: 'ACCOUNT_test', login: 'test-user', active: true, valid: true, eligible: true }],
      diagnostics: [{ code: 'GITHUB_ACCOUNT_MISMATCH' }] });
    expect(f.storage.getSettings().account_id).toBe('LINKED_ACCOUNT');
  });

  it('offers no way to save a GitHub executable or tool preferences', async () => {
    const f = await fixture(); const headers = await session(f); const etag = f.storage.getGlobalConfiguration().etag;
    const before = f.storage.getGlobalConfiguration();
    const executable = await putSettings(f, headers, { changes: {}, gh_executable_path: '/opt/tools/github-cli/gh' } as never, etag);
    expect(executable.statusCode).toBe(400);
    const preferences = await putSettings(f, headers, { changes: {}, tool_preferences: { format_version: 1, git: { preferred_path: '/usr/bin/git', last_validated_at_ms: null } } } as never, etag);
    expect(preferences.statusCode).toBe(400);
    const mixed = await putSettings(f, headers, { changes: { automation_enabled: true }, gh_executable_path: '/usr/local/bin/gh' } as never, etag);
    expect(mixed.statusCode).toBe(400);
    expect(f.storage.getGlobalConfiguration()).toEqual(before);
    expect(f.storage.getSettings().automation_enabled).toBe(false);
    expect(f.db.prepare('SELECT count(*) AS count FROM operation_requests').get()).toEqual({ count: 0 });
    expect(f.db.prepare("SELECT count(*) AS count FROM pragma_table_info('factory_settings') WHERE name IN ('gh_executable_path','tool_preferences_json')").get()).toEqual({ count: 0 });
  });
});
type ConfigurationTestCommand = Omit<ConfigurationUpdate, 'profile_changes'> & { profile_changes?: ProfileChangesInput };
async function putConfiguration(f: Fixture, headers: Record<string, string>, id: string, body: ConfigurationTestCommand, etag = f.storage.getConfiguration(id).etag, key = randomUUID()) {
  const profileChanges = normalizeProfileChanges(body.profile_changes);
  const payload = { ...body, ...(profileChanges === undefined ? {} : { profile_changes: profileChanges }) };
  return f.app.inject({ method: 'PUT', url: `/api/v1/projects/${id}/configuration`, headers: { ...headers, 'if-match': etag, 'idempotency-key': key }, payload });
}
async function reopenController(f: Fixture): Promise<void> {
  const previousApp = f.app;
  const previousStorage = f.storage;
  await previousApp.close();
  previousStorage.close();
  for (const resource of [previousApp, previousStorage]) {
    const index = resources.indexOf(resource);
    if (index >= 0) resources.splice(index, 1);
  }
  const storage = openStorage({ dataDirectory: f.directory, busyTimeoutMs: 25 }); resources.push(storage);
  const app = await appForTest({ directory: f.directory, storage, ports: { github: layered(createGitHub(), f.github, f.githubSetup) },
    overrides: { workspaces: withWorkspaces({ inspectOrigin: f.inspectOrigin }, { dataDirectory: f.directory, projectStorage: storage }), projectsFolder: f.projectsFolder } }); resources.push(app);
  f.storage = storage;
  f.app = app;
}
afterEach(async () => {
  for (const r of resources.splice(0).reverse()) await r.close();
  for (const d of directories.splice(0)) rmSync(d, { recursive: true });
  vi.restoreAllMocks();
});

describe('project registration and lightweight catalog', () => {
  it('returns sanitized validation errors keyed to project registration fields', async () => {
    const f = await fixture(); const headers = await session(f);
    const response = await register(f, headers, 'x'.repeat(257));
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'VALIDATION_FAILED', field_errors: [{ field: 'name', message: 'Verifique este campo.' }] });
    expect(response.body).not.toContain('x'.repeat(257));
  });

  it('registers a dirty local origin without remote, persists its initial revision and preserves origin bytes', async () => {
    const f = await fixture(); const headers = await session(f);
    for (const name of ['dirty.txt', 'HEAD', 'index']) writeFileSync(join(f.directory, name), `test bytes ${name} á`);
    const before = ['dirty.txt', 'HEAD', 'index'].map((name) => readFileSync(join(f.directory, name)));
    const r = await register(f, headers); expect(r.statusCode).toBe(201); expect(Value.Check(ProjectRegistered, r.json())).toBe(true);
    const body = r.json<ProjectDetail & { operation_id: string }>();
    expect(body.project.id).not.toBe(f.directory); expect(body.project.current_revision_id).toBeTruthy();
    expect(body.prerequisites.map((p) => p.code)).toEqual(expect.arrayContaining(['REMOTE_UNCONFIRMED', 'PROJECT_REQUIRED', 'PROFILES_REQUIRED', 'LOCAL_CHANGES_EXCLUDED', 'EXECUTION_REVALIDATION_REQUIRED']));
    const configuration = f.storage.getConfiguration(body.project.id).view.configuration;
    expect(configuration).toMatchObject({ correction_limit: 2, default_delivery_mode: 'commit', github_project: null, automation_enabled: true, cleanup_workspace: true });
    expect(configuration).not.toHaveProperty('checks');
    expect(f.db.prepare('SELECT count(*) AS n FROM project_revisions WHERE project_id = ?').get(body.project.id)).toEqual({ n: 1 });
    expect(f.storage.getOperation(body.operation_id)).toMatchObject({ state: 'succeeded', resource: { id: body.project.id } });
    expect(r.headers.location).toBe(`/api/v1/projects/${body.project.id}`);
    const get = await f.app.inject({ url: String(r.headers.location), headers }); expect(get.statusCode).toBe(200); expect(get.headers.etag).toBe(r.headers.etag);
    expect(['dirty.txt', 'HEAD', 'index'].map((name) => readFileSync(join(f.directory, name)))).toEqual(before);
    expect(f.inspectOrigin).toHaveBeenCalledOnce(); expect(f.github.validateProjectSelection).not.toHaveBeenCalled();
  });
  it('lists branches through the authenticated API without persisting an operation',async () => {
    const f=await fixture(); const headers=await session(f);
    const source={kind:'local',location:f.directory};
    const before=f.db.prepare('SELECT count(*) AS n FROM operation_requests').get();
    const denied=await f.app.inject({method:'POST',url:'/api/v1/branches',payload:{source},headers:{...headers,'x-csrf-token':''}});
    expect(denied.statusCode).toBe(403);expect(f.listBranches).not.toHaveBeenCalled();
    const response=await f.app.inject({method:'POST',url:'/api/v1/branches',payload:{source},headers});
    expect(response.statusCode,response.body).toBe(200);
    expect(response.json()).toMatchObject({state:'complete',branches:['feature/local-only','main']});
    expect(f.listBranches).toHaveBeenCalledWith(source);
    expect(f.db.prepare('SELECT count(*) AS n FROM operation_requests').get()).toEqual(before);
  });
  it.each(['new','existing'] as const)('persists the %s Branch de entrega default without a name, and reads an older name as ignored', async kind => {
    const f = await fixture(); const headers = await session(f); const registered = await register(f,headers);
    const project = registered.json<ProjectDetail>().project;
    const before = f.storage.getConfiguration(project.id);
    const delivery_branch = { kind };
    const named = await f.app.inject({ method:'PUT',url:`/api/v1/projects/${project.id}/configuration`,
      headers:{ ...headers,'if-match':before.etag,'idempotency-key':randomUUID() },payload:{ project_changes:{ delivery_branch:{ kind,name:'release/validacao' } } } });
    expect(named.statusCode).toBe(400);
    const response = await f.app.inject({ method:'PUT',url:`/api/v1/projects/${project.id}/configuration`,
      headers:{ ...headers,'if-match':before.etag,'idempotency-key':randomUUID() },payload:{ project_changes:{ delivery_branch } } });
    expect(response.statusCode,response.body).toBe(200);
    const revisionId = f.storage.getConfiguration(project.id).view.configuration.id;
    expect(f.storage.getConfiguration(project.id).view.configuration).toMatchObject({ base_branch:before.view.configuration.base_branch,delivery_branch });
    expect(f.db.prepare('SELECT delivery_branch_json FROM project_revisions WHERE id=?').get(revisionId)).toEqual({ delivery_branch_json:JSON.stringify(delivery_branch) });
    // A revision written before the per-attempt name kept a fixed branch name; revisions are immutable, so the old row is simulated in this disposable database.
    f.db.exec('DROP TRIGGER project_revision_update_immutable');
    f.db.prepare('UPDATE project_revisions SET delivery_branch_json=? WHERE id=?').run(JSON.stringify({ kind,name:'feat/inicio-projeto' }),revisionId);
    expect(f.storage.getConfiguration(project.id).view.configuration.delivery_branch).toEqual(delivery_branch);
  });
  it.each(['remote', 'published_base', 'board'] as const)('requires repository and board identity but permits an unpublished local base: %s', async missing => {
    const f = await fixture(); const headers = await session(f); const registration = await register(f, headers);
    const project = registration.json<ProjectDetail>().project;
    const expectedCode = missing === 'remote' ? 'REMOTE_UNCONFIRMED' : missing === 'published_base' ? 'CODE_NOT_PUBLISHED' : 'PROJECT_REQUIRED';
    const projectFields = missing === 'remote' ? {} : { source: { kind: 'local' as const, location: f.project } };
    if (missing !== 'remote') {
      const repository = { id: 'REPOSITORY_test', name: 'repository', owner: { id: 'OWNER_test', login: 'test-org' },
        url: 'https://github.com/test-org/repository', defaultBranch: 'main', isPrivate: true, isArchived: false };
      f.inspection.remote = { name: 'origin', url: repository.url, confirmed: true, repository,
        branch: missing === 'published_base' ? null : { repositoryId: repository.id, name: 'main', sha: 'a'.repeat(40) } };
      f.inspection.diagnostics = missing === 'published_base'
        ? [{ code: 'BRANCH_NOT_FOUND', message: 'The selected base has no published commit.', recovery: 'Publish the configured base branch.' }]
        : [];
    }
    if (missing === 'published_base') {
      const beforeMapping = f.storage.getConfiguration(project.id);
      const { id: _id, project_id: _projectId, revision: _revision, created_at_ms: _created, ...configuration } = beforeMapping.view.configuration;
      f.storage.saveConfiguration({ operationId: randomUUID(), expectedRevision: beforeMapping.etag, projectId: project.id,
        body: { project_changes: { github_project: mapping } }, configuration: { ...configuration, github_project: mapping }, globalChanges: {} });
    }
    disableAutomation(f.storage, project.id); // new projects are born with automation on; this test enables it
    const current = f.storage.getConfiguration(project.id);
    const eventCount = f.storage.getEvents({}).items.length;
    const etag = f.storage.getConfiguration(project.id).etag;
    const response = await f.app.inject({ method: 'PUT', url: `/api/v1/projects/${project.id}/configuration`,
      headers: { ...headers, 'if-match': etag, 'idempotency-key': randomUUID() },
      payload: { project_changes: { ...projectFields, automation_enabled: true } } });
    if (missing === 'published_base') {
      expect(response.statusCode).toBe(200);
      expect(f.storage.getConfiguration(project.id).view.configuration.automation_enabled).toBe(true);
      return;
    }
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: expectedCode, affected_requirements: ['RF-15'] });
    expect(f.storage.getConfiguration(project.id).view.configuration.automation_enabled).toBe(false);
    expect(f.storage.getConfiguration(project.id).etag).toBe(current.etag);
    expect(f.storage.getEvents({}).items).toHaveLength(eventCount);
  });
  it('registers an existing local project when its GitHub base has no published commit and reports the missing requirement', async () => {
    const f = await fixture(); const headers = await session(f);
    const repository = { id: 'REPOSITORY_test', name: 'repository', owner: { id: 'OWNER_test', login: 'test-org' },
      url: 'https://github.com/test-org/repository', defaultBranch: 'main', isPrivate: true, isArchived: false };
    f.inspection.remote = { name: 'origin', url: repository.url, confirmed: true, repository, branch: null };
    f.inspection.diagnostics = [{ code: 'BRANCH_NOT_FOUND', message: 'The selected base has no published commit.', recovery: 'Publish the configured base branch.' }];
    const response = await register(f, headers, 'Local project awaiting first push');
    expect(response.statusCode).toBe(201);
    expect(response.json<ProjectDetail>().prerequisites).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'CODE_NOT_PUBLISHED', message: expect.stringContaining('branch-base'), recovery: expect.stringContaining('Publique') }),
    ]));
    expect(response.json<ProjectDetail>().prerequisites.map(item => item.code)).not.toContain('REMOTE_UNCONFIRMED');
    expect(f.storage.getConfiguration(response.json<ProjectDetail>().project.id).view.configuration.automation_enabled).toBe(true);
  });
  it('recovers lost registration responses before inspecting again, including after reopen', async () => {
    const f = await fixture(); const headers = await session(f); const key = randomUUID();
    const first = await register(f, headers, 'Stable project', key); const firstBody = first.json<ProjectDetail>();
    f.inspectOrigin.mockRejectedValue(new Error('Inspection must not repeat'));
    expect((await register(f, headers, 'Stable project', key)).json()).toEqual(first.json());
    expect((await register(f, headers, 'Changed project', key)).statusCode).toBe(409);
    expect(f.inspectOrigin).toHaveBeenCalledOnce(); expect(f.storage.getEvents({}).items).toHaveLength(1);
    f.storage.close();
    const reopened = openStorage({ dataDirectory: f.directory }); resources.push(reopened);
    expect(reopened.listProjects({}).items[0]?.id).toBe(firstBody.project.id);
    expect(reopened.getOperation(key)?.state).toBe('succeeded');
  });
  it('never invents a local identity when the authorized Git context is missing', async () => {
    const f = await fixture(true); const headers = await session(f);
    const r = await register(f, headers); expect(r.statusCode).toBe(503); expect(r.json()).toMatchObject({ code: 'ORIGIN_UNAVAILABLE' });
    expect(f.storage.listProjects({}).items).toEqual([]); expect(f.storage.getEvents({}).items).toEqual([]);
  });
  it('stores canonical GitHub identity from inspection rather than trusting caller IDs or folder names', async () => {
    const f = await fixture(); const headers = await session(f);
    f.inspection.source = { kind: 'local', location: f.project };
    f.inspection.remote = { name: 'origin', url: 'git@github.com:test-org/repository.git', confirmed: true, branch: null, repository: { id: 'REPOSITORY_test', name: 'repository', owner: { id: 'OWNER_test', login: 'test-org' }, url: 'https://github.com/test-org/repository', defaultBranch: 'main', isPrivate: true, isArchived: false } };
    const r = await f.app.inject({ method: 'POST', url: '/api/v1/projects', headers: { ...headers, 'idempotency-key': randomUUID() }, payload: { name: 'Unrelated name', source: { kind: 'local', location: f.project }, base_branch: 'main' } });
    expect(r.statusCode).toBe(201); expect(r.json<ProjectDetail>().project.source).toMatchObject({ repository_id: 'REPOSITORY_test', repository_url: 'https://github.com/test-org/repository' });
  });
  it('uses a bounded cursor tied to filters, account, installation and stable name/ID order', async () => {
    const f = await fixture(); const headers = await session(f);
    for (const name of ['Equal', 'Equal', 'Other', 'Literal_%']) expect((await register(f, headers, name)).statusCode).toBe(201);
    const first = f.storage.listProjects({ limit: '1', search: 'Equal' }); expect(first.has_more).toBe(true);
    await register(f, headers, 'Equal'); // New registrations do not enter an existing continuation.
    const second = f.storage.listProjects({ limit: '1', search: 'Equal', cursor: first.next_cursor! });
    expect(second.has_more).toBe(false); expect(second.items[0]?.id).not.toBe(first.items[0]?.id);
    expect(() => f.storage.listProjects({ search: 'Other', cursor: first.next_cursor! })).toThrowError(expect.objectContaining({ code: 'CURSOR_INVALID' }));
    expect(f.storage.listProjects({ search: '_%' }).items).toHaveLength(1);
    const http = await f.app.inject({ url: '/api/v1/projects?limit=2', headers }); expect(http.statusCode).toBe(200);
    expect(http.json<ProjectPage>().items).toHaveLength(2); expect(http.body).not.toMatch(/checks|guidance|headSha|dirty\.txt/);
    expect((await f.app.inject({ url: '/api/v1/projects?limit=101', headers })).statusCode).toBe(400);
    expect((await f.app.inject({ url: '/api/v1/projects?cursor=malformed', headers })).statusCode).toBe(400);
  });
  it('rejects invalid schemas, IDs, missing keys, session and CSRF without writes', async () => {
    const f = await fixture(); const headers = await session(f);
    const body = { name: 'Test', source: { kind: 'local', location: f.project }, base_branch: 'main' };
    for (const [extra, payload, status] of [
      [{ cookie: '' }, body, 401], [{ 'x-csrf-token': '' }, body, 403], [{ 'idempotency-key': '' }, body, 400],
      [{}, { ...body, name: ' ' }, 400], [{}, { ...body, source: { ...body.source, repositoryId: 'forged' } }, 400], [{}, { ...body, unexpected: true }, 400],
    ] as const) expect((await f.app.inject({ method: 'POST', url: '/api/v1/projects', headers: { ...headers, 'idempotency-key': randomUUID(), ...extra }, payload })).statusCode).toBe(status);
    expect((await f.app.inject({ url: '/api/v1/projects/bad', headers })).statusCode).toBe(400);
    expect((await f.app.inject({ url: `/api/v1/projects/${randomUUID()}`, headers })).statusCode).toBe(404);
    expect(f.storage.listProjects({}).items).toEqual([]);
  });
});

describe('global and aggregate configuration', () => {
  it.each(['designatedHost', 'dataRoot', 'maestriSettings', 'designated_host', 'data_root', 'maestri_settings_json'])('rejects retired editable field %s on both aggregate routes without side effects', async field => {
    const f = await fixture(); const headers = await session(f); const id = (await register(f, headers)).json<ProjectDetail>().project.id;
    const before = f.storage.getConfiguration(id); const events = f.storage.getEvents({});
    const changes = { projects_root: null, [field]: 'forbidden-override' };
    for (const [url, payload, etag] of [
      ['/api/v1/settings', { changes }, f.storage.getGlobalConfiguration().etag],
      [`/api/v1/projects/${id}/configuration`, { project_changes: {}, globalChanges: changes }, before.etag],
    ] as const) {
      const response = await f.app.inject({ method: 'PUT', url, headers: { ...headers, 'if-match': etag, 'idempotency-key': randomUUID() }, payload });
      expect(response.statusCode).toBe(400);
    }
    expect(() => f.storage.saveSettings({ operationId: randomUUID(), expectedRevision: f.storage.getGlobalConfiguration().etag, body: { changes }, changes })).toThrow();
    expect(f.storage.getConfiguration(id)).toEqual(before); expect(f.storage.getEvents({})).toEqual(events);
  });
  it('starts with empty profiles and preserves exact profiles and omitted nested defaults', async () => {
    const f = await fixture(); const headers = await session(f); const initial = f.storage.getGlobalConfiguration(); expect(initial.view.profiles).toEqual([]);
    const first = await putSettings(f, headers, { changes: { time_defaults: { polling_interval_ms: 25000 } }, profile_changes: [profile] });
    expect(first.statusCode).toBe(200); expect(Value.Check(SettingsSaved, first.json())).toBe(true);
    const saved = first.json<SettingsView>(); expect(saved.profiles[0]).toMatchObject(profile);
    expect(saved.settings.time_defaults.passage_active_time_ms).toBe(initial.view.settings.time_defaults.passage_active_time_ms);
    const second = await putSettings(f, headers, { changes: { time_defaults: { passage_active_time_ms: 60000 } } }); expect(second.statusCode).toBe(200);
    expect(second.json<SettingsView>().settings).toMatchObject({ time_defaults: { polling_interval_ms: 25000, passage_active_time_ms: 60000 } });
    expect(second.json<SettingsView>().profiles).toEqual(saved.profiles);
    expect((await f.app.inject({ method: 'PUT', url: '/api/v1/settings', headers: { ...headers, 'idempotency-key': randomUUID(), 'if-match': String(second.headers.etag) }, payload: { changes: {}, profile_changes: [{ ...profile, executor: 'unsupported' }] } })).statusCode).toBe(400);
  });
  it('returns 428/412 for missing/stale ETag and recovers the original accepted receipt before CAS', async () => {
    const f = await fixture(); const headers = await session(f); const etag = f.storage.getGlobalConfiguration().etag; const key = randomUUID();
    const body = { changes: { time_defaults: { polling_interval_ms: 21000 } } };
    const first = await putSettings(f, headers, body, etag, key); expect(first.statusCode).toBe(200);
    expect((await putSettings(f, headers, { changes: { time_defaults: { polling_interval_ms: 22000 } } }, etag)).statusCode).toBe(412);
    expect((await f.app.inject({ method: 'PUT', url: '/api/v1/settings', headers: { ...headers, 'idempotency-key': randomUUID() }, payload: body })).statusCode).toBe(428);
    expect((await putSettings(f, headers, body, etag, key)).json()).toEqual(first.json());
    expect((await putSettings(f, headers, body, first.headers.etag as string, key)).statusCode).toBe(409);
    expect((await putSettings(f, headers, { changes: {} })).statusCode).toBe(409);
    expect(f.storage.getEvents({}).items).toHaveLength(1);
  });
  it.each(['events', 'operation_requests'] as const)('rolls back settings, profile, operation and receipt when %s persistence fails', async (table) => {
    const f = await fixture(); const headers = await session(f); const before = f.storage.getGlobalConfiguration(); const key = randomUUID();
    const body: SettingsUpdate = { changes: { time_defaults: { polling_interval_ms: 23000 } }, profile_changes: profileCommands([profile]) };
    f.db.exec(`CREATE TRIGGER fail_settings_save BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'test failure'); END`);
    const response = await putSettings(f, headers, body, before.etag, key);
    expect(response.statusCode).toBe(503);
    expect(response.body).not.toMatch(/test failure|sqlite|stack/i);
    expect(f.storage.getGlobalConfiguration()).toEqual(before);
    expect(f.storage.getOperation(key)).toBeNull();
    expect(f.db.prepare('SELECT count(*) AS n FROM operation_requests WHERE operation_id = ?').get(key)).toEqual({ n: 0 });
    expect(f.db.prepare('SELECT count(*) AS n FROM events WHERE operation_id = ?').get(key)).toEqual({ n: 0 });
  });
  it('commits one settings operation and event for concurrent requests with the same ID', async () => {
    const f = await fixture(); const headers = await session(f); const before = f.storage.getGlobalConfiguration(); const key = randomUUID();
    const body: SettingsUpdate = { changes: { time_defaults: { polling_interval_ms: 23000 } }, profile_changes: profileCommands([profile]) };
    const [first, second] = await Promise.all([
      putSettings(f, headers, body, before.etag, key),
      putSettings(f, headers, body, before.etag, key),
    ]);
    expect(first.statusCode).toBe(200); expect(second.statusCode).toBe(200);
    expect(first.json<SettingsSaved>().receipt).toEqual(second.json<SettingsSaved>().receipt);
    expect(first.json<SettingsSaved>().operation_id).toBe(key); expect(second.json<SettingsSaved>().operation_id).toBe(key);
    expect(f.storage.getGlobalConfiguration().view.settings.revision).toBe(before.view.settings.revision + 1);
    expect(f.storage.getGlobalConfiguration().view.profiles).toHaveLength(1);
    expect(f.db.prepare('SELECT count(*) AS n FROM operation_requests WHERE operation_id = ?').get(key)).toEqual({ n: 1 });
    expect(f.db.prepare('SELECT count(*) AS n FROM events WHERE operation_id = ?').get(key)).toEqual({ n: 1 });
  });
  it('recovers the original settings receipt after reopen before path validation and stale CAS', async () => {
    const f = await fixture(); const headers = await session(f); const etag = f.storage.getGlobalConfiguration().etag; const key = randomUUID();
    const body: SettingsUpdate = { changes: { projects_root: f.projectsRoot } };
    const first = await putSettings(f, headers, body, etag, key);
    expect(first.statusCode).toBe(200);
    const receipt = first.json<SettingsSaved>().receipt;
    await reopenController(f);
    const currentHeaders = await session(f);
    const replay = await putSettings(f, currentHeaders, body, etag, key);
    expect(replay.statusCode).toBe(200);
    expect(replay.json<SettingsSaved>().receipt).toEqual(receipt);
    expect(replay.json<SettingsSaved>().operation_id).toBe(key);
    const operation = await f.app.inject({ url: `/api/v1/operations/${key}`, headers: currentHeaders });
    expect(operation.statusCode).toBe(200);
    expect(operation.json()).toMatchObject({ operation_id: key, state: 'succeeded', receipt });
    expect(f.db.prepare('SELECT count(*) AS n FROM events WHERE operation_id = ?').get(key)).toEqual({ n: 1 });
  });
  it('includes profile revisions and new profiles in the compound ETag of every project editor', async () => {
    const f = await fixture(); const headers = await session(f); const id = (await register(f, headers)).json<ProjectDetail>().project.id;
    const old = f.storage.getConfiguration(id).etag;
    expect((await putSettings(f, headers, { changes: {}, profile_changes: [profile] })).statusCode).toBe(200);
    expect((await putConfiguration(f, headers, id, { project_changes: { correction_limit: 3 } }, old)).statusCode).toBe(412);
    const stored = f.storage.getGlobalConfiguration().view.profiles[0]!; const etag = f.storage.getConfiguration(id).etag;
    expect((await putSettings(f, headers, { changes: {}, profile_changes: [{ ...profile, id: stored.id, effort: 'changed-exactly' }] })).statusCode).toBe(200);
    expect((await putConfiguration(f, headers, id, { project_changes: { correction_limit: 3 } }, etag)).statusCode).toBe(412);
    expect(f.storage.getGlobalConfiguration().view.profiles[0]).toMatchObject({ revision: 2, effort: 'changed-exactly' });
  });
  it('atomically commits all project fields, explicit globals, profiles, pointer, receipt and event', async () => {
    const f = await fixture(); const headers = await session(f);
    const repository = { id: 'REPOSITORY_test', name: 'repository', owner: { id: 'OWNER_test', login: 'test-org' },
      url: 'https://github.com/test-org/repository', defaultBranch: 'main', isPrivate: true, isArchived: false };
    f.inspection.remote = { name: 'origin', url: repository.url, confirmed: true, repository,
      branch: { repositoryId: repository.id, name: 'main', sha: 'a'.repeat(40) } };
    f.inspection.diagnostics = [{ code: 'LOCAL_CHANGES_EXCLUDED', message: 'Dirty excluded.', recovery: 'Use committed base.' }];
    const id = (await register(f, headers)).json<ProjectDetail>().project.id;
    await putSettings(f, headers, { changes: {}, profile_changes: [profile] });
    const p = f.storage.getGlobalConfiguration().view.profiles[0]!; const old = f.storage.getConfiguration(id);
     const body: ConfigurationUpdate = { project_changes: { github_project: mapping, implementer_profile_id: p.id, reviewer_profile_id: p.id, correction_limit: 5, default_delivery_mode: 'pr', automation_enabled: true, queue_order: { use_board_position: false }, guidance: 'Project instructions' }, global_changes: { time_defaults: { passage_active_time_ms: 123456 } }, profile_changes: profileCommands([{ ...profile, id: p.id, effort: 'updated-exact' }]) };
    const key = randomUUID(); const r = await putConfiguration(f, headers, id, body, old.etag, key); expect(r.statusCode).toBe(200); expect(Value.Check(ConfigurationSaved, r.json())).toBe(true);
    const view = r.json<ConfigurationView>(); expect(view.configuration).toMatchObject({ revision: 2, correction_limit: 5, github_project: mapping, queue_order: { use_board_position: false } });
    expect(view.configuration.queue_order).toEqual({ use_board_position: false });
    const queueJson = f.db.prepare('SELECT queue_order_json FROM project_revisions WHERE id = ?').get(view.configuration.id) as { queue_order_json: string };
    expect(JSON.parse(queueJson.queue_order_json)).toEqual({ useBoardPosition: false });
    expect(view.configuration.id).not.toBe(old.view.configuration.id); expect(view.settings.designated_host).toBe(old.view.settings.designated_host); expect(view.profiles[0]?.effort).toBe('updated-exact');
    expect(f.db.prepare('SELECT correction_limit FROM project_revisions WHERE id = ?').get(old.view.configuration.id)).toEqual({ correction_limit: 2 });
    expect(f.db.prepare('SELECT count(*) AS n FROM events WHERE operation_id = ? AND project_id = ?').get(key, id)).toEqual({ n: 1 });
    expect(f.storage.getOperation(key)).toMatchObject({ state: 'succeeded', receipt: { revision: 2 } });
    vi.mocked(f.github.validateProjectSelection).mockRejectedValue(new Error('Must recover before remote IO'));
    await reopenController(f);
    expect(f.storage.getConfiguration(id).view.configuration.queue_order).toEqual({ use_board_position: false });
    const currentHeaders = await session(f);
    const replay = await putConfiguration(f, currentHeaders, id, body, old.etag, key);
    expect(replay.statusCode).toBe(200); expect(replay.json()).toEqual(r.json());
    expect(f.github.validateProjectSelection).toHaveBeenCalledOnce();
    const operation = await f.app.inject({ url: `/api/v1/operations/${key}`, headers: currentHeaders });
    expect(operation.statusCode).toBe(200); expect(operation.json()).toMatchObject({ operation_id: key, state: 'succeeded', receipt: r.json<ConfigurationSaved>().receipt });
  });
  it('rejects a saved operation ID when the project resource or account context changes', async () => {
    const f = await fixture(); const headers = await session(f);
    const firstId = (await register(f, headers, 'First')).json<ProjectDetail>().project.id;
    const secondId = (await register(f, headers, 'Second')).json<ProjectDetail>().project.id;
    const body: ConfigurationUpdate = { project_changes: { correction_limit: 4 } };
    const key = randomUUID(); const original = f.storage.getConfiguration(firstId);
    const accepted = await putConfiguration(f, headers, firstId, body, original.etag, key);
    expect(accepted.statusCode).toBe(200);
    const eventsBefore = f.db.prepare('SELECT count(*) AS n FROM events').get();
    expect((await putConfiguration(f, headers, secondId, body, f.storage.getConfiguration(secondId).etag, key)).statusCode).toBe(409);
    expect(f.db.prepare('SELECT count(*) AS n FROM events').get()).toEqual(eventsBefore);
    f.db.prepare('INSERT INTO accounts(github_account_id,login,observed_at_ms,created_at_ms,updated_at_ms) VALUES (?,?,?,?,?)')
      .run('ACCOUNT_changed', 'changed-user', Date.now(), Date.now(), Date.now());
    f.db.prepare("UPDATE factory_settings SET account_id='ACCOUNT_changed', revision=revision+1 WHERE id='local'").run();
    expect((await putConfiguration(f, headers, firstId, body, original.etag, key)).statusCode).toBe(409);
    expect(f.db.prepare('SELECT count(*) AS n FROM events').get()).toEqual(eventsBefore);
    expect(f.db.prepare('SELECT count(*) AS n FROM events WHERE operation_id = ?').get(key)).toEqual({ n: 1 });
  });
  it.each(['event', 'operation', 'revision', 'pointer'])('rolls back every aggregate when %s persistence fails', async (kind) => {
    const f = await fixture(); const headers = await session(f); const id = (await register(f, headers)).json<ProjectDetail>().project.id;
    await putSettings(f, headers, { changes: {}, profile_changes: [profile] }); const p = f.storage.getGlobalConfiguration().view.profiles[0]!;
    const before = f.storage.getConfiguration(id); const events = f.storage.getEvents({}); const key = randomUUID();
    const table = kind === 'event' ? 'events' : kind === 'operation' ? 'operation_requests' : kind === 'revision' ? 'project_revisions' : 'projects';
    f.db.exec(`CREATE TRIGGER fail_write BEFORE ${kind === 'pointer' ? 'UPDATE' : 'INSERT'} ON ${table} BEGIN SELECT RAISE(ABORT, 'test failure'); END`);
    const r = await putConfiguration(f, headers, id, { project_changes: { correction_limit: 4 }, global_changes: { time_defaults: { polling_interval_ms: 23000 } }, profile_changes: [{ ...profile, id: p.id, model: 'must-rollback' }] }, before.etag, key);
    expect(r.statusCode).toBe(503); expect(r.body).not.toMatch(/test failure|must-rollback|sqlite|stack/i);
    expect(f.storage.getConfiguration(id)).toEqual(before); expect(f.storage.getEvents({})).toEqual(events); expect(f.storage.getOperation(key)).toBeNull();
    expect(f.db.prepare('SELECT count(*) AS n FROM project_revisions WHERE project_id = ?').get(id)).toEqual({ n: 1 });
  });
  it('rolls back settings on unknown/duplicate profiles and invalid project profile links', async () => {
    const f = await fixture(); const headers = await session(f); const before = f.storage.getGlobalConfiguration();
    const r = await putSettings(f, headers, { changes: { time_defaults: { polling_interval_ms: 23000 } }, profile_changes: [{ ...profile, id: randomUUID() }] }); expect(r.statusCode).toBe(404); expect(f.storage.getGlobalConfiguration()).toEqual(before);
    const repeatedId = randomUUID(); expect((await putSettings(f, headers, { changes: {}, profile_changes: [{ ...profile, id: repeatedId }, { ...profile, id: repeatedId }] })).statusCode).toBe(400);
    const id = (await register(f, headers)).json<ProjectDetail>().project.id; const old = f.storage.getConfiguration(id);
    expect((await putConfiguration(f, headers, id, { project_changes: { implementer_profile_id: randomUUID() }, global_changes: { time_defaults: { polling_interval_ms: 23000 } } })).statusCode).toBe(404);
    expect(f.storage.getConfiguration(id)).toEqual(old);
  });
  it('rejects retired manual check definitions directly, nested and combined before writes or execution', async () => {
    const f = await fixture(); const headers = await session(f); const id = (await register(f, headers)).json<ProjectDetail>().project.id;
    const before = f.storage.getConfiguration(id); const globalBefore = f.storage.getGlobalConfiguration();
    const count = (table: 'events' | 'operation_requests' | 'attempts' | 'preparations' | 'preparation_revisions') =>
      f.db.prepare<[], { n: number }>(`SELECT count(*) AS n FROM ${table}`).get()!.n;
    const beforeCounts = { events: count('events'), operations: count('operation_requests'), attempts: count('attempts'), preparations: count('preparations'), revisions: count('preparation_revisions') };
    const execution = f.execution;
    if (!execution) throw new Error('The controlled execution fixture is required.');
    f.inspectOrigin.mockClear(); vi.mocked(f.github.validateProjectSelection).mockClear(); vi.mocked(execution.getCatalog).mockClear();
    const definitions = [{ id: 'check', command: 'npm.cmd test', cwd_relative: '.' }];
    const payloads: Record<string, unknown>[] = [
      { project_changes: { checks: definitions } },
      { project_changes: { source: { kind: 'local', location: f.project, checks: definitions } } },
      { project_changes: { correction_limit: 4, checks: definitions }, global_changes: { time_defaults: { polling_interval_ms: 23000 }, checks: definitions } },
      { project_changes: { correction_limit: '4' } },
    ];
    for (const payload of payloads) {
      const response = await f.app.inject({ method: 'PUT', url: `/api/v1/projects/${id}/configuration`,
        headers: { ...headers, 'if-match': before.etag, 'idempotency-key': randomUUID() }, payload });
      expect(response.statusCode).toBe(400);
      expect(response.json<{ code: string }>().code).toBe('VALIDATION_FAILED');
    }
    expect(f.storage.getConfiguration(id)).toEqual(before);
    expect(f.storage.getGlobalConfiguration()).toEqual(globalBefore);
    expect({ events: count('events'), operations: count('operation_requests'), attempts: count('attempts'), preparations: count('preparations'), revisions: count('preparation_revisions') }).toEqual(beforeCounts);
    expect(f.inspectOrigin).not.toHaveBeenCalled(); expect(f.github.validateProjectSelection).not.toHaveBeenCalled();
    expect(execution.getCatalog).not.toHaveBeenCalled();
  });
  it('saves and reopens only the remaining project configuration fields', async () => {
    const f = await fixture(); const headers = await session(f); const id = (await register(f, headers)).json<ProjectDetail>().project.id;
    const before = f.storage.getConfiguration(id);
    const response = await putConfiguration(f, headers, id, { project_changes: { base_branch: 'release', correction_limit: 1, guidance: 'Current guidance' } }, before.etag);
    expect(response.statusCode).toBe(200);
    const expected = f.storage.getConfiguration(id).view.configuration;
    expect(expected).toMatchObject({ base_branch: 'release', correction_limit: 1, guidance: 'Current guidance' });
    expect(expected).not.toHaveProperty('checks');
    const columns = f.db.prepare<[], { name: string }>("PRAGMA table_info('project_revisions')").all().map(column => column.name);
    expect(columns).not.toContain('checks_json');
    const revision = f.db.prepare<[string], Record<string, unknown>>('SELECT * FROM project_revisions WHERE id=?').get(expected.id);
    expect(revision).not.toHaveProperty('checks_json');
    await f.app.close(); f.storage.close();
    const reopened = openStorage({ dataDirectory: f.directory });
    try {
      const restored = reopened.getConfiguration(id).view.configuration;
      expect(restored).toEqual(expected);
      expect(restored).not.toHaveProperty('checks');
      expect(JSON.stringify(restored)).not.toContain('"checks"');
    } finally { reopened.close(); }
  });
  it.each([-1, 6, 1.5])('rejects invalid correction limit %s', async (correctionLimit) => {
    const f = await fixture(); const headers = await session(f); const id = (await register(f, headers)).json<ProjectDetail>().project.id;
    expect((await putConfiguration(f, headers, id, { project_changes: { correction_limit: correctionLimit } })).statusCode).toBe(400);
  });
  it('rejects invalid, duplicate, incomplete, inaccessible or wrong-owner Status mappings', async () => {
    const f = await fixture(); const headers = await session(f); const id = (await register(f, headers)).json<ProjectDetail>().project.id;
    for (const selected of [
      { ...mapping, owner_id: 'different' }, { ...mapping, status_field_id: 'different' },
      { ...mapping, status_option_ids: { ...mapping.status_option_ids, ready: 'unknown' } },
      { ...mapping, status_option_ids: { ...mapping.status_option_ids, ready: mapping.status_option_ids.delivered } },
    ]) expect((await putConfiguration(f, headers, id, { project_changes: { github_project: selected } })).statusCode).toBe(400);
    vi.mocked(f.github.validateProjectSelection).mockResolvedValue({ state: 'rate_limited', data: null, diagnostics: [], retryAtMs: Date.now() + 60000 });
    expect((await putConfiguration(f, headers, id, { project_changes: { github_project: mapping } })).statusCode).toBe(503);
    expect(f.storage.getConfiguration(id).view.configuration.github_project).toBeNull();
  });
  it('rejects existing option IDs when observed names, order or mapped identities are incompatible', async () => {
    const f = await fixture(); const headers = await session(f); const id = (await register(f, headers)).json<ProjectDetail>().project.id;
    const validOptions = projectDetails.singleSelectFields[0]!.options;
    const mismatches: GitHubProjectDetails[] = [
      { ...projectDetails, singleSelectFields: [{ ...projectDetails.singleSelectFields[0]!, options: validOptions.map((option, index) => ({ ...option, name: index === 0 ? 'Icebox' : option.name })) }] },
      { ...projectDetails, singleSelectFields: [{ ...projectDetails.singleSelectFields[0]!, options: [...validOptions].reverse() }] },
      { ...projectDetails, singleSelectFields: [{ ...projectDetails.singleSelectFields[0]!, options: validOptions.map((option, index) => ({ ...option, id: validOptions[(index + 1) % validOptions.length]!.id })) }] },
    ];
    for (const details of mismatches) {
      vi.mocked(f.github.validateProjectSelection).mockResolvedValue(complete(details));
      const response = await putConfiguration(f, headers, id, { project_changes: { github_project: mapping } });
      expect(response.statusCode).toBe(400);
      expect(f.storage.getConfiguration(id).view.configuration.github_project).toBeNull();
    }
  });
  it('prevents rewriting history, deleting it, null/missing pointers or linking another project revision', async () => {
    const f = await fixture(); const headers = await session(f); const a = (await register(f, headers, 'A')).json<ProjectDetail>().project; const b = (await register(f, headers, 'B')).json<ProjectDetail>().project;
    expect(() => f.db.prepare('UPDATE project_revisions SET correction_limit = 3 WHERE id = ?').run(a.current_revision_id)).toThrow('IMMUTABLE_RECORD');
    expect(() => f.db.prepare('DELETE FROM project_revisions WHERE id = ?').run(a.current_revision_id)).toThrow('IMMUTABLE_RECORD');
    expect(() => f.db.prepare('UPDATE projects SET current_revision_id = ? WHERE id = ?').run(b.current_revision_id, a.id)).toThrow();
    expect(() => f.db.prepare('UPDATE projects SET current_revision_id = NULL WHERE id = ?').run(a.id)).toThrow();
    expect(() => f.db.prepare('INSERT INTO projects(id, name, current_revision_id, revision, created_at_ms, updated_at_ms) VALUES (?, ?, ?, 1, 0, 0)').run(randomUUID(), 'Orphan', randomUUID())).toThrow();
    expect(f.db.pragma('foreign_key_check')).toEqual([]);
  });
  it('returns real owner/Project fields for an unsaved selection and paginates without silently truncating', async () => {
    const f = await fixture(); const headers = await session(f); const id = (await register(f, headers)).json<ProjectDetail>().project.id;
    vi.mocked(f.github.listProjects).mockResolvedValue(complete([projectDetails.project, { ...projectDetails.project, id: 'ZZ-last' }]));
    const url = `/api/v1/projects/${id}/configuration-options?owner_id=${mapping.owner_id}&github_project_id=${mapping.id}&status_field_id=${mapping.status_field_id}&limit=1`;
    const r = await f.app.inject({ url, headers }); expect(r.statusCode).toBe(200); expect(Value.Check(ConfigurationOptions, r.json())).toBe(true);
    const options = r.json<ConfigurationOptions>(); expect(options.completeness).toBe('complete'); expect(options.status_options).toHaveLength(5); expect(options.projects.has_more).toBe(true);
    expect(f.github.getProjectOwner).toHaveBeenCalledWith(mapping.owner_id); expect(f.github.listProjects).toHaveBeenCalledWith({ kind: 'organization', login: 'test-org' });
    const next = await f.app.inject({ url: `${url}&cursor=${options.projects.next_cursor}`, headers }); expect(next.statusCode).toBe(200); expect(next.json<ConfigurationOptions>().projects.items[0]?.id).toBe('ZZ-last');
    vi.mocked(f.github.listProjects).mockResolvedValue(complete([projectDetails.project]));
    expect((await f.app.inject({ url: `${url}&cursor=${options.projects.next_cursor}`, headers })).statusCode).toBe(409);
    expect(f.storage.getEvents({}).items).toHaveLength(1);
  });
  it('reports unavailable option reads explicitly with the production adapter', async () => {
    const f = await fixture(); const headers = await session(f); const id = (await register(f, headers)).json<ProjectDetail>().project.id;
    await f.app.close();
    const reopened = openStorage({ dataDirectory: f.directory }); const app = await appForTest({ configuration: loadConfiguration({ FACTORY_DATA_DIR: f.directory, FACTORY_LOG_LEVEL: 'silent' }, f.directory), storage: reopened }); resources.push(app);
    const response = await app.inject({ method: 'POST', url: '/api/v1/session', headers: bootstrap, payload: {} });
    const h = { ...bootstrap, cookie: String(response.headers['set-cookie']).split(';')[0]! };
    const r = await app.inject({ url: `/api/v1/projects/${id}/configuration-options`, headers: h }); expect(r.statusCode).toBe(200);
    expect(r.json<ConfigurationOptions>()).toMatchObject({ completeness: 'unavailable', projects: { items: [], has_more: false }, diagnostics: [{ code: 'CONTEXT_UNAVAILABLE' }] });
  });
  it('shows the real version and state of Git, gh, OMP and Maestri read-only, apart from the Maestri connection', async () => {
    const observed = (tool: 'git' | 'gh' | 'omp' | 'maestri', version: string) => ({ tool, state: 'observed' as const, version, cause: null, affectedRequirements: [], observedAtMs: 1 });
    const toolObserver: ToolObserver = { observe: async () => [observed('git', '2.47.3'), observed('gh', '2.70.0'), observed('maestri', 'maestri 1.9.0'),
      { tool: 'omp', state: 'unavailable', version: null, cause: 'TOOL_NOT_FOUND', affectedRequirements: ['RF-01'], observedAtMs: 1 }] };
    const execution: NonNullable<ProjectDependencies['execution']> = {
      getCatalog: vi.fn(async () => structuredClone(profileCatalog)),
      preflight: vi.fn(async () => ({ ready: false, code: 'CONTEXT_MISSING' as const, ompVersion: null })),
    };
    const f = await fixture(false, { toolObserver }, execution); const headers = await session(f);
    const before = f.db.pragma('data_version', { simple: true });

    const response = await f.app.inject({ url: '/api/v1/settings/tool-options', headers });

    expect(response.statusCode).toBe(200);
    const body = response.json<ToolOptions>();
    expect(Value.Check(ToolOptions, body)).toBe(true);
    expect(body.tools).toEqual({
      git: { state: 'observed', version: '2.47.3', diagnostic: null }, gh: { state: 'observed', version: '2.70.0', diagnostic: null },
      maestri: { state: 'observed', version: 'maestri 1.9.0', diagnostic: null }, omp: { state: 'unavailable', version: null, diagnostic: 'TOOL_NOT_FOUND' },
    });
    expect(body.maestri_connection).toEqual({ state: 'unavailable', diagnostic: 'CONTEXT_MISSING' });
    expect(JSON.stringify(body)).not.toMatch(/candidates|selected_path|preferred_path/u);
    expect(f.db.pragma('data_version', { simple: true })).toBe(before);
  });

  it('has no route to choose or save a tool: only the read-only observation exists', async () => {
    const f = await fixture(); const headers = await session(f);
    for (const [method, url] of [['PUT', '/api/v1/settings/tool-options'], ['POST', '/api/v1/settings/tool-options'], ['PUT', '/api/v1/settings/tool-preferences'],
      ['POST', '/api/v1/settings/executables'], ['PUT', '/api/v1/settings/github-executable'], ['POST', '/api/v1/settings/github-options']] as const) {
      const response = await f.app.inject({ method, url, headers, payload: {} });
      expect(response.statusCode, `${method} ${url}`).toBe(404);
    }
    const settings = (await f.app.inject({ url: '/api/v1/settings', headers })).json<Record<string, unknown>>();
    expect(settings).not.toHaveProperty('tool_preferences');
    expect(settings.projects_folder).toEqual({ container_path: f.projectsRoot, host_path: null, state: 'ready', diagnostic: null });
  });

  it('persists the fixed projects folder and separate time and artifact choices', async () => {
    const f = await fixture(); const headers = await session(f);
    const r = await putSettings(f, headers, { changes: { projects_root: f.projectsRoot,
      time_defaults: { question_ttl: { state: 'configured', value: 0, unit: 'ms' } },
      artifact_policy: { automatic_deletion: false } } });
    expect(r.statusCode, r.body).toBe(200); const view = r.json<SettingsView>();
    expect(view.settings.projects_root).toBe(f.projectsRoot);
    expect(view.settings.time_defaults.question_ttl).toEqual({ state: 'configured', value: 0, unit: 'ms' });
    expect(view.settings).not.toHaveProperty('costDefaults'); expect(view.settings.artifact_policy.automatic_deletion).toBe(false);
    expect(f.db.prepare('SELECT projects_root_confirmed_at_ms FROM factory_settings').get()).toMatchObject({ projects_root_confirmed_at_ms: expect.any(Number) });
  });

  it('saving the fixed projects folder leaves registered projects and their data untouched, and any other root is refused', async () => {
    const f = await fixture(); const headers = await session(f);
    writeFileSync(join(f.project, 'existing-project-data.txt'), 'preserve this project data');
    const projectId = (await register(f, headers)).json<ProjectDetail>().project.id;
    const projectBefore = f.storage.getConfiguration(projectId);
    const otherRoot = join(f.directory, 'root café two'); mkdirSync(otherRoot);
    expect((await putSettings(f, headers, { changes: { projects_root: f.projectsRoot } })).statusCode).toBe(200);
    expect(f.storage.getSettings().projects_root).toBe(f.projectsRoot);
    const confirmation = f.db.prepare('SELECT projects_root_confirmed_at_ms FROM factory_settings').get() as { projects_root_confirmed_at_ms: number | null };
    expect(confirmation.projects_root_confirmed_at_ms).not.toBeNull();
    const refused = await putSettings(f, headers, { changes: { projects_root: otherRoot } });
    expect(refused.statusCode).toBe(400); expect(refused.json()).toMatchObject({ code: 'DIRECTORY_INVALID' });
    expect(f.storage.getSettings().projects_root).toBe(f.projectsRoot);
    expect(f.db.prepare('SELECT projects_root_confirmed_at_ms FROM factory_settings').get()).toEqual(confirmation);
    const projectAfter = f.storage.getConfiguration(projectId);
    expect(projectAfter.view.configuration).toEqual(projectBefore.view.configuration);
    expect(projectAfter.view.configuration.source.location).toBe(f.project);
    expect(readFileSync(join(f.project, 'existing-project-data.txt'), 'utf8')).toBe('preserve this project data');
  });
  it.each([['missing-directory'], ['\\\\server\\share'], ['https://example.com'], ['invalid\u0000directory'], [null], ['sibling']])('rejects projects root %s other than the fixed folder without partial save', async (candidate) => {
    const f = await fixture(); const headers = await session(f); const before = f.storage.getGlobalConfiguration();
    const projectsRoot = candidate === 'sibling' ? join(f.directory, 'sibling') : candidate;
    if (candidate === 'sibling') mkdirSync(projectsRoot!);
    const r = await f.app.inject({ method: 'PUT', url: '/api/v1/settings', headers: { ...headers, 'if-match': before.etag, 'idempotency-key': randomUUID() },
      payload: { changes: { time_defaults: { polling_interval_ms: 23000 }, projects_root: projectsRoot }, profile_changes: normalizeProfileChanges([profile]) } });
    expect(r.statusCode).toBe(400); expect(r.json()).toMatchObject({ code: 'DIRECTORY_INVALID' }); expect(f.storage.getGlobalConfiguration()).toEqual(before);
  });
  it('refuses the fixed projects folder while it is not mounted, without partial save', async () => {
    const f = await fixture(false, {}, undefined, { mounted: false }); const headers = await session(f); const before = f.storage.getGlobalConfiguration();
    const r = await putSettings(f, headers, { changes: { time_defaults: { polling_interval_ms: 23000 }, projects_root: f.projectsRoot }, profile_changes: [profile] });
    expect(r.statusCode).toBe(409); expect(r.json()).toMatchObject({ code: 'PROJECTS_FOLDER_NOT_MOUNTED' }); expect(f.storage.getGlobalConfiguration()).toEqual(before);
  });
  it('rechecks composite revisions after asynchronous mapping validation and refuses all requested writes', async () => {
    const f = await fixture(); const headers = await session(f); const id = (await register(f, headers)).json<ProjectDetail>().project.id;
    const before = f.storage.getConfiguration(id); const key = randomUUID();
    vi.mocked(f.github.validateProjectSelection).mockImplementation(async () => {
      f.storage.saveSettings({ operationId: randomUUID(), expectedRevision: f.storage.getGlobalConfiguration().etag, body: { changes: {}, profile_changes: profileCommands([profile]) }, changes: {} });
      return complete(structuredClone(projectDetails));
    });
    const r = await putConfiguration(f, headers, id, { project_changes: { github_project: mapping, correction_limit: 4 }, global_changes: { time_defaults: { polling_interval_ms: 24000 } } }, before.etag, key);
    expect(r.statusCode).toBe(412); expect(f.storage.getConfiguration(id).view.configuration).toEqual(before.view.configuration);
    expect(f.storage.getSettings().time_defaults).toEqual(before.view.settings.time_defaults); expect(f.storage.getOperation(key)).toBeNull();
    expect(f.storage.getGlobalConfiguration().view.profiles).toHaveLength(1);
  });
  it('keeps the confirmed repository when a changed Pasta do projeto is not a clone of it', async () => {
    const f = await fixture(); const headers = await session(f);
    f.inspection.remote = { name: 'origin', url: 'https://github.com/test-org/repository', confirmed: true, branch: null, repository: { id: 'REPOSITORY_test', name: 'repository', owner: { id: 'OWNER_test', login: 'test-org' }, url: 'https://github.com/test-org/repository', defaultBranch: 'main', isPrivate: true, isArchived: false } };
    const id = (await register(f, headers)).json<ProjectDetail>().project.id;
    expect(f.storage.getConfiguration(id).view.configuration.source.repository_id).toBe('REPOSITORY_test');
    f.inspection.remote = null;
    const r = await putConfiguration(f, headers, id, { project_changes: { source: { kind: 'local', location: f.project }, base_branch: 'release' } });
    expect(r.statusCode).toBe(409); expect(r.json<{ code: string }>().code).toBe('PROJECT_FOLDER_NOT_CLONE');
    expect(f.storage.getConfiguration(id).view.configuration.source.repository_id).toBe('REPOSITORY_test');
  });
  it('returns a sanitized unavailable response under a finite SQLite write lock', async () => {
    const f = await fixture(); const headers = await session(f); const id = (await register(f, headers)).json<ProjectDetail>().project.id;
    const before = f.storage.getConfiguration(id); const key = randomUUID();
    f.db.exec('BEGIN IMMEDIATE');
    try {
      const r = await putConfiguration(f, headers, id, { project_changes: { correction_limit: 0 }, global_changes: { time_defaults: { polling_interval_ms: 24000 } } }, before.etag, key);
      expect(r.statusCode).toBe(503); expect(r.body).not.toMatch(/sqlite|locked|must-not-save/i);
    } finally { f.db.exec('ROLLBACK'); }
    expect(f.storage.getConfiguration(id)).toEqual(before); expect(f.storage.getOperation(key)).toBeNull();
    expect((await putConfiguration(f, headers, id, { project_changes: { correction_limit: 0 } })).statusCode).toBe(200);
  });
  it('rejects secret-shaped Maestri settings and credential-bearing origin URLs without retaining the input', async () => {
    const f = await fixture(true); const headers = await session(f); const marker = 'SYNTHETIC_SECRET_CREDENTIAL';
    const settings = await f.app.inject({ method: 'PUT', url: '/api/v1/settings', headers: { ...headers, 'if-match': f.storage.getGlobalConfiguration().etag, 'idempotency-key': randomUUID() }, payload: { changes: { maestriSettings: { token: marker } } } });
    expect(settings.statusCode).toBe(400); expect(settings.body).not.toContain(marker);
    const registration = await f.app.inject({ method: 'POST', url: '/api/v1/projects', headers: { ...headers, 'idempotency-key': randomUUID() }, payload: { name: 'Test', source: { kind: 'github', location: `https://${marker}@github.com/test-org/repository` }, base_branch: 'main' } });
    expect(registration.statusCode).toBe(400); expect(registration.body).not.toContain(marker);
    expect(f.storage.getEvents({}).items).toEqual([]); expect(f.storage.listProjects({}).items).toEqual([]);
    expect(JSON.stringify(f.storage.getGlobalConfiguration())).not.toContain(marker);
  });
  it('enforces explicit aggregate changes in the public storage contract as well as HTTP', async () => {
    const f = await fixture(); const headers = await session(f); const id = (await register(f, headers)).json<ProjectDetail>().project.id;
    const before = f.storage.getConfiguration(id);
    const { id: _id, project_id: _projectId, revision: _revision, created_at_ms: _created, ...configuration } = before.view.configuration;
    const context = { operationId: randomUUID(), expectedRevision: before.etag, projectId: id, body: { project_changes: { correction_limit: 4 } } };
    expect(() => f.storage.saveConfiguration({ ...context, configuration: { ...configuration, correction_limit: 4 }, globalChanges: { time_defaults: { polling_interval_ms: 25000 } } })).toThrowError(expect.objectContaining({ code: 'UNREQUESTED_GLOBAL_CHANGE' }));
    expect(() => f.storage.saveConfiguration({ ...context, configuration: { ...configuration, correction_limit: 4, guidance: 'unrequested' }, globalChanges: {} })).toThrowError(expect.objectContaining({ code: 'UNREQUESTED_PROJECT_CHANGE' }));
    expect(f.storage.getConfiguration(id)).toEqual(before);
  });
});

describe('OMP execution catalog observation', () => {
  it('returns a fresh exact catalog through the protected settings route without persisting it', async () => {
    const catalog: ExecutionCatalog = { state: 'loaded', executor: 'maestri-omp', executor_version: '19.0.0-beta.1', observed_at_ms: 10,
      models: [
        { provider: 'provider-a', provider_name: 'provider-a', model: 'reasoning', model_name: 'Reasoning', efforts: ['low', 'high'] },
        { provider: 'provider-b', provider_name: 'provider-b', model: 'plain', model_name: 'Plain', efforts: [] },
      ] };
    const execution: NonNullable<ProjectDependencies['execution']> = { getCatalog: vi.fn(async () => structuredClone(catalog)) };
    const f = await fixture(false, {}, execution); const headers = await session(f);
    const dataVersion = f.db.pragma('data_version', { simple: true });
    const first = await f.app.inject({ url: '/api/v1/settings/execution-options', headers });
    const second = await f.app.inject({ url: '/api/v1/settings/execution-options', headers });
    expect(first.statusCode).toBe(200); expect(second.statusCode).toBe(200);
    expect(Value.Check(ExecutionCatalog, first.json())).toBe(true);
    expect(first.json()).toEqual(catalog); expect(second.json()).toEqual(catalog);
    expect(execution.getCatalog).toHaveBeenCalledTimes(2);
    expect(f.db.pragma('data_version', { simple: true })).toBe(dataVersion);
    expect(f.storage.getGlobalConfiguration().view.profiles).toEqual([]);
    expect((await f.app.inject({ url: '/api/v1/settings/execution-options?provider=provider-a', headers })).statusCode).toBe(400);
    expect(execution.getCatalog).toHaveBeenCalledTimes(2);
  });

  it('reports missing or failed execution context as unavailable without exposing runtime errors', async () => {
    const absent = await fixture(false, {}, null); const absentHeaders = await session(absent);
    const unavailable = await absent.app.inject({ url: '/api/v1/settings/execution-options', headers: absentHeaders });
    expect(unavailable.statusCode).toBe(200);
    expect(unavailable.json<ExecutionCatalog>()).toMatchObject({ state: 'unavailable', diagnostics: [{ code: 'EXECUTION_UNAVAILABLE' }] });

    const execution: NonNullable<ProjectDependencies['execution']> = { getCatalog: vi.fn(async () => { throw new Error('private runtime output'); }) };
    const failed = await fixture(false, {}, execution); const failedHeaders = await session(failed);
    const response = await failed.app.inject({ url: '/api/v1/settings/execution-options', headers: failedHeaders });
    expect(response.statusCode).toBe(200);
    expect(response.json<ExecutionCatalog>()).toMatchObject({ state: 'unavailable', diagnostics: [{ code: 'OMP_CATALOG_UNAVAILABLE' }] });
    expect(response.body).not.toContain('private runtime output');
  });

  it('creates typed profiles from exact catalog choices, defaults omitted guidance, and returns live counts', async () => {
    const f = await fixture(); const headers = await session(f);
    const response = await putSettings(f, headers, { changes: {}, profile_changes: [{ action: 'create', profile: {
      name: 'Plain reviewer', profile_type: 'reviewer', executor: 'maestri-omp', provider: 'provider-exact', model: 'plain-model', effort: null,
    } }] });
    expect(response.statusCode).toBe(200);
    const saved = response.json<SettingsSaved>();
    expect(saved.profiles[0]).toMatchObject({ name: 'Plain reviewer', profile_type: 'reviewer', guidance: '', effort: null });
    expect(saved.profile_counts).toEqual({ all: 1, implementer: 0, reviewer: 1, guide: 0 });
    expect(saved.profiles[0]).not.toHaveProperty('name_key');
    expect(saved.profiles[0]).not.toHaveProperty('deleted_at_ms');
    if (!f.execution) throw new Error('EXECUTION_FIXTURE_MISSING');
    expect(vi.mocked(f.execution.getCatalog)).toHaveBeenCalledTimes(1);
  });

  it('allows name and guidance patches while the catalog is unavailable, but blocks choice edits', async () => {
    const f = await fixture(); const headers = await session(f);
    expect((await putSettings(f, headers, { changes: {}, profile_changes: [profile] })).statusCode).toBe(200);
    const saved = f.storage.getGlobalConfiguration().view.profiles[0];
    if (!saved) throw new Error('PROFILE_NOT_FOUND');
    if (!f.execution) throw new Error('EXECUTION_FIXTURE_MISSING');
    const calls = vi.mocked(f.execution.getCatalog).mock.calls.length;
    vi.mocked(f.execution.getCatalog).mockResolvedValue({ state: 'unavailable', observed_at_ms: 1,
      diagnostics: [{ code: 'OMP_OFFLINE', message: 'Catalog unavailable.', recovery: 'Restore OMP and retry.' }] });
    const before = f.storage.getGlobalConfiguration();
    const rename: ProfileChanges = [{ action: 'update', id: saved.id, changes: { name: 'Renamed profile', guidance: 'Keep the current model.' } }];
    const accepted = await putSettings(f, headers, { changes: {}, profile_changes: rename }, before.etag);
    expect(accepted.statusCode).toBe(200);
    expect(vi.mocked(f.execution.getCatalog)).toHaveBeenCalledTimes(calls);
    const afterRename = f.storage.getGlobalConfiguration();
    expect(afterRename.view.profiles[0]).toMatchObject({ name: 'Renamed profile', provider: saved.provider, model: saved.model, effort: saved.effort, guidance: 'Keep the current model.' });
    const attemptedChange: ProfileChanges = [{ action: 'update', id: saved.id, changes: { model: 'replacement-model' } }];
    const rejected = await putSettings(f, headers, { changes: {}, profile_changes: attemptedChange }, afterRename.etag);
    expect(rejected.statusCode).toBe(503);
    expect(rejected.body).not.toContain('Catalog unavailable.');
    expect(f.storage.getGlobalConfiguration()).toEqual(afterRename);
  });

  it('preserves a saved combination absent from a loaded catalog on a name patch', async () => {
    const f = await fixture(); const headers = await session(f);
    expect((await putSettings(f, headers, { changes: {}, profile_changes: [profile] })).statusCode).toBe(200);
    const saved = f.storage.getGlobalConfiguration().view.profiles[0];
    if (!saved || !f.execution) throw new Error('PROFILE_FIXTURE_MISSING');
    vi.mocked(f.execution.getCatalog).mockResolvedValue({ state: 'loaded', executor: 'maestri-omp', executor_version: 'fixture-2', observed_at_ms: 2,
      models: [{ provider: 'different-provider', provider_name: 'different-provider', model: 'available-only', model_name: 'Available', efforts: ['medium'] }] });
    const response = await putSettings(f, headers, { changes: {}, profile_changes: [{ action: 'update', id: saved.id, changes: { name: 'Preserved absent model' } }] });
    expect(response.statusCode).toBe(200);
    expect(f.storage.getGlobalConfiguration().view.profiles[0]).toMatchObject({ name: 'Preserved absent model', provider: saved.provider, model: saved.model, effort: saved.effort });
  });

  it('rejects invalid catalog combinations and old replacement-list requests without writes', async () => {
    const f = await fixture(); const headers = await session(f); const before = f.storage.getGlobalConfiguration();
    const invalid: ProfileChanges = [{ action: 'create', profile: { name: 'Invalid effort', profile_type: 'implementer', executor: 'maestri-omp', provider: 'provider-exact', model: 'plain-model', effort: 'high', guidance: '' } }];
    expect((await putSettings(f, headers, { changes: {}, profile_changes: invalid })).statusCode).toBe(400);
    const legacy = await f.app.inject({ method: 'PUT', url: '/api/v1/settings', headers: { ...headers, 'if-match': before.etag, 'idempotency-key': randomUUID() },
      payload: { changes: {}, profile_changes: [{ name: 'Legacy form', executor: 'maestri-omp', provider: 'provider-exact', model: 'model-exact-v2', effort: 'custom-effort', guidance: '' }] } });
    expect(legacy.statusCode).toBe(400);
    expect(f.storage.getGlobalConfiguration()).toEqual(before);
    expect(f.storage.getEvents({}).items).toEqual([]);
  });

  it('serializes equivalent live names under concurrent creates and preserves accents and internal spaces', async () => {
    const f = await fixture(); const headers = await session(f); const etag = f.storage.getGlobalConfiguration().etag;
    const create = (name: string): ProfileChanges => [{ action: 'create', profile: { name, profile_type: 'implementer', executor: 'maestri-omp', provider: 'provider-exact', model: 'model-exact-v2', effort: 'custom-effort', guidance: '' } }];
    const [first, second] = await Promise.all([
      putSettings(f, headers, { changes: {}, profile_changes: create(' Perfil A ') }, etag, randomUUID()),
      putSettings(f, headers, { changes: {}, profile_changes: create('perfil a') }, etag, randomUUID()),
    ]);
    expect([first.statusCode, second.statusCode].filter((status) => status === 200)).toHaveLength(1);
    expect([first.statusCode, second.statusCode].every((status) => status === 200 || status === 409 || status === 412)).toBe(true);
    const afterConcurrent = f.storage.getGlobalConfiguration();
    expect(afterConcurrent.view.profiles).toHaveLength(1);
    const createAccent = await putSettings(f, headers, { changes: {}, profile_changes: create('Revisão  avançada') }, afterConcurrent.etag);
    expect(createAccent.statusCode).toBe(200);
    const afterAccent = f.storage.getGlobalConfiguration();
    const createWithoutAccent = await putSettings(f, headers, { changes: {}, profile_changes: create('revisao  avancada') }, afterAccent.etag);
    expect(createWithoutAccent.statusCode).toBe(200);
    expect(f.storage.getGlobalConfiguration().view.profiles.map((item) => item.name)).toEqual(expect.arrayContaining(['Revisão  avançada', 'revisao  avancada']));
  });

  it('blocks profile type changes and deletion while a current project default still references the profile', async () => {
    const f = await fixture(); const headers = await session(f); expect((await putSettings(f, headers, { changes: {}, profile_changes: [profile] })).statusCode).toBe(200);
    const saved = f.storage.getGlobalConfiguration(); const profileId = saved.view.profiles[0]?.id;
    if (!profileId) throw new Error('PROFILE_NOT_FOUND');
    const projectId = (await register(f, headers)).json<ProjectDetail>().project.id;
    const unconfigured = f.storage.getConfiguration(projectId);
    const assigned = await putConfiguration(f, headers, projectId, { project_changes: { implementer_profile_id: profileId } }, unconfigured.etag);
    expect(assigned.statusCode).toBe(200);

    const currentSettings = f.storage.getGlobalConfiguration();
    const typeChange: ProfileChanges = [{ action: 'update', id: profileId, changes: { profile_type: 'reviewer' } }];
    const typeResponse = await putSettings(f, headers, { changes: {}, profile_changes: typeChange }, currentSettings.etag);
    expect(typeResponse.statusCode).toBe(409);
    expect(typeResponse.json()).toMatchObject({ code: 'PROFILE_TYPE_CHANGE_BLOCKED', facts: { blocking_project_ids: projectId } });
    const afterTypeRejection = f.storage.getGlobalConfiguration();
    const deletion = await putSettings(f, headers, { changes: {}, profile_changes: [{ action: 'delete', id: profileId }] }, afterTypeRejection.etag);
    expect(deletion.statusCode).toBe(409);
    expect(deletion.json()).toMatchObject({ code: 'PROFILE_DELETE_BLOCKED', facts: { blocking_project_ids: projectId } });
    const project = f.storage.getConfiguration(projectId);
    const beforeAggregateRejection = f.storage.getGlobalConfiguration();
    const aggregateDelete = await putConfiguration(f, headers, projectId, { project_changes: { correction_limit: 3 }, profile_changes: [{ action: 'delete', id: profileId }] }, project.etag);
    expect(aggregateDelete.statusCode).toBe(409);
    expect(f.storage.getConfiguration(projectId)).toEqual(project);
    expect(f.storage.getGlobalConfiguration()).toEqual(beforeAggregateRejection);
  });
});

describe('onboarding facts and durable completion', () => {
  function observeEligibleAccount(f: Fixture): void {
    vi.mocked(f.githubSetup.observeExecutable).mockResolvedValue({ state: 'observed', path: '/opt/tools/github-cli/gh', version: '2.70.0', diagnostics: [] });
    vi.mocked(f.githubSetup.getAuthenticationAccounts).mockResolvedValue({ state: 'observed', diagnostics: [],
      accounts: [{ login: 'test-user', active: true, valid: true }] });
  }

  async function prepareCompletion(f: Fixture, headers: Record<string, string>): Promise<void> {
    observeEligibleAccount(f);
    const binding = await putSettings(f, headers, { changes: {}, account_binding: { action: 'bind', account_id: 'ACCOUNT_test' } });
    expect(binding.statusCode).toBe(200);
    expect(f.storage.getGlobalConfiguration().view.onboarding.first_incomplete_step).toBe('projects_root');
    const directory = await putSettings(f, headers, { changes: { projects_root: f.projectsRoot } });
    expect(directory.statusCode).toBe(200);
    expect(f.storage.getGlobalConfiguration().view.onboarding.first_incomplete_step).toBe('profiles');
    const reviewer: ExecutionProfile = { ...profile, name: 'Test exact reviewer', profile_type: 'reviewer' };
    const guide: ExecutionProfile = { ...profile, name: 'Test exact guide', profile_type: 'guide' };
    const profiles = await putSettings(f, headers, { changes: {}, profile_changes: [profile, reviewer, guide] });
    expect(profiles.statusCode).toBe(200);
    expect(f.storage.getGlobalConfiguration().view).toMatchObject({
      profile_counts: { all: 3, implementer: 1, reviewer: 1, guide: 1 }, onboarding: { first_incomplete_step: null },
    });
    expect(f.storage.getGlobalConfiguration().view.onboarding.prerequisites).toEqual([]);
  }

  it('derives the first incomplete step and the projects folder state without GitHub or OMP reads', async () => {
    const f = await fixture(false); const headers = await session(f);
    const before = f.db.pragma('data_version', { simple: true });
    const response = await f.app.inject({ url: '/api/v1/settings', headers });
    expect(response.statusCode).toBe(200);
    expect(Value.Check(SettingsView, response.json())).toBe(true);
    expect(response.json<SettingsView>()).toMatchObject({
      profile_counts: { all: 0, implementer: 0, reviewer: 0, guide: 0 },
      onboarding: { suppressed: false, completed_at_ms: null, first_incomplete_step: 'github' },
      projects_folder: { container_path: f.projectsRoot, host_path: null, state: 'ready', diagnostic: null },
      event_cursor: expect.any(String),
    });
    expect(response.json<SettingsView>().onboarding.prerequisites.map(({ code }) => code)).toEqual([
      'ACCOUNT_UNOBSERVED', 'PROJECTS_ROOT_REQUIRED', 'IMPLEMENTER_PROFILE_REQUIRED', 'REVIEWER_PROFILE_REQUIRED', 'GUIDE_PROFILE_REQUIRED',
    ]);
    expect(f.github.getIdentity).not.toHaveBeenCalled();
    expect(f.githubSetup.observeExecutable).not.toHaveBeenCalled();
    expect(f.githubSetup.getAuthenticationAccounts).not.toHaveBeenCalled();
    expect(f.execution?.getCatalog).not.toHaveBeenCalled();
    expect(f.db.pragma('data_version', { simple: true })).toBe(before);

    const project = await register(f, headers);
    const projectId = project.json<ProjectDetail>().project.id;
    const configuration = await f.app.inject({ url: `/api/v1/projects/${projectId}/configuration`, headers });
    expect(configuration.statusCode).toBe(200);
    expect(Value.Check(ConfigurationView, configuration.json())).toBe(true);
    expect(configuration.json<ConfigurationView>()).toMatchObject({ onboarding: { first_incomplete_step: 'github' },
      projects_folder: { container_path: f.projectsRoot, host_path: null, state: 'ready', diagnostic: null } });
  });

  it('persists suppression independently and rejects client supplied completion facts', async () => {
    const f = await fixture(); const headers = await session(f);
    const suppressed = await putSettings(f, headers, { changes: {}, onboarding_changes: { suppressed: true } });
    expect(suppressed.statusCode).toBe(200);
    expect(suppressed.json<SettingsSaved>().onboarding).toMatchObject({ suppressed: true, completed_at_ms: null, first_incomplete_step: 'github' });
    expect(suppressed.json<SettingsSaved>().onboarding.prerequisites.map(({ code }) => code)).toEqual([
      'ACCOUNT_UNOBSERVED', 'PROJECTS_ROOT_REQUIRED', 'IMPLEMENTER_PROFILE_REQUIRED', 'REVIEWER_PROFILE_REQUIRED', 'GUIDE_PROFILE_REQUIRED',
    ]);
    const operationCount = f.db.prepare('SELECT count(*) AS count FROM operation_requests').get() as { count: number };
    const eventCount = f.db.prepare('SELECT count(*) AS count FROM events').get() as { count: number };
    for (const onboarding_changes of [
      { completed_at_ms: 0 }, { first_incomplete_step: 'profiles' }, { ready: true }, { complete: false }, {},
    ]) {
      const invalid = await f.app.inject({ method: 'PUT', url: '/api/v1/settings', headers: { ...headers,
        'if-match': f.storage.getGlobalConfiguration().etag, 'idempotency-key': randomUUID() }, payload: { changes: {}, onboarding_changes } });
      expect(invalid.statusCode).toBe(400);
    }
    expect(f.db.prepare('SELECT count(*) AS count FROM operation_requests').get()).toEqual(operationCount);
    expect(f.db.prepare('SELECT count(*) AS count FROM events').get()).toEqual(eventCount);
    const reopenedView = await f.app.inject({ url: '/api/v1/settings', headers });
    expect(reopenedView.json<SettingsView>().onboarding).toMatchObject({ suppressed: true, completed_at_ms: null, first_incomplete_step: 'github' });
  });

  it('revalidates account and writable root, completes atomically, and recovers the original receipt without another validation', async () => {
    const f = await fixture(); const headers = await session(f); await prepareCompletion(f, headers);
    if (!f.execution) throw new Error('EXECUTION_FIXTURE_INCOMPLETE');
    const catalogCalls = vi.mocked(f.execution.getCatalog).mock.calls.length;
    vi.mocked(f.execution.getCatalog).mockResolvedValue({ state: 'unavailable', observed_at_ms: 50,
      diagnostics: [{ code: 'OMP_OFFLINE', message: 'Unavailable after profile save.', recovery: 'Retry catalog observation.' }] });
    const before = {
      projects: (f.db.prepare('SELECT count(*) AS count FROM projects').get() as { count: number }).count,
      projectCreations: (f.db.prepare('SELECT count(*) AS count FROM project_creations').get() as { count: number }).count,
      attempts: (f.db.prepare('SELECT count(*) AS count FROM attempts').get() as { count: number }).count,
      queueConsumptions: (f.db.prepare('SELECT count(*) AS count FROM queue_consumptions').get() as { count: number }).count,
      passages: (f.db.prepare('SELECT count(*) AS count FROM passages').get() as { count: number }).count,
      resources: (f.db.prepare('SELECT count(*) AS count FROM resources').get() as { count: number }).count,
      publicationRequests: (f.db.prepare('SELECT count(*) AS count FROM publication_requests').get() as { count: number }).count,
      publicationUpgrades: (f.db.prepare('SELECT count(*) AS count FROM publication_upgrades').get() as { count: number }).count,
      effects: (f.db.prepare('SELECT count(*) AS count FROM effects').get() as { count: number }).count,
      operations: (f.db.prepare('SELECT count(*) AS count FROM operation_requests').get() as { count: number }).count,
      automationEnabled: f.storage.getSettings().automation_enabled,
    };
    expect(before).toMatchObject({ projects: 0, projectCreations: 0, attempts: 0, queueConsumptions: 0,
      passages: 0, resources: 0, publicationRequests: 0, publicationUpgrades: 0, effects: 0, automationEnabled: false });
    const etag = f.storage.getGlobalConfiguration().etag;
    const key = randomUUID(); const command: SettingsUpdate = { changes: {}, onboarding_changes: { complete: true } };
    const completed = await putSettings(f, headers, command, etag, key);
    expect(completed.statusCode).toBe(200);
    expect(Value.Check(SettingsSaved, completed.json())).toBe(true);
    const saved = completed.json<SettingsSaved>();
    expect(saved.onboarding).toMatchObject({ suppressed: false, first_incomplete_step: null, completed_at_ms: expect.any(Number), prerequisites: [] });
    expect(saved.operation_id).toBe(key);
    expect(f.execution.getCatalog).toHaveBeenCalledTimes(catalogCalls);
    expect(f.githubSetup.getAuthenticationAccounts).toHaveBeenCalled();
    expect(f.github.getIdentity).toHaveBeenCalled();
    expect(f.storage.getSettings().automation_enabled).toBe(true);
    expect((f.db.prepare('SELECT count(*) AS count FROM projects').get() as { count: number }).count).toBe(before.projects);
    expect((f.db.prepare('SELECT count(*) AS count FROM project_creations').get() as { count: number }).count).toBe(before.projectCreations);
    expect((f.db.prepare('SELECT count(*) AS count FROM attempts').get() as { count: number }).count).toBe(before.attempts);
    expect((f.db.prepare('SELECT count(*) AS count FROM queue_consumptions').get() as { count: number }).count).toBe(before.queueConsumptions);
    expect((f.db.prepare('SELECT count(*) AS count FROM passages').get() as { count: number }).count).toBe(before.passages);
    expect((f.db.prepare('SELECT count(*) AS count FROM resources').get() as { count: number }).count).toBe(before.resources);
    expect((f.db.prepare('SELECT count(*) AS count FROM publication_requests').get() as { count: number }).count).toBe(before.publicationRequests);
    expect((f.db.prepare('SELECT count(*) AS count FROM publication_upgrades').get() as { count: number }).count).toBe(before.publicationUpgrades);
    expect((f.db.prepare('SELECT count(*) AS count FROM effects').get() as { count: number }).count).toBe(before.effects);
    expect((f.db.prepare('SELECT count(*) AS count FROM operation_requests').get() as { count: number }).count).toBe(before.operations + 1);

    const authCalls = vi.mocked(f.githubSetup.getAuthenticationAccounts).mock.calls.length;
    const identityCalls = vi.mocked(f.github.getIdentity).mock.calls.length;
    const replay = await putSettings(f, headers, command, etag, key);
    expect(replay.statusCode).toBe(200);
    expect(replay.json<SettingsSaved>().receipt).toEqual(saved.receipt);
    expect(replay.json<SettingsSaved>().operation_id).toBe(saved.operation_id);
    expect(vi.mocked(f.githubSetup.getAuthenticationAccounts)).toHaveBeenCalledTimes(authCalls);
    expect(vi.mocked(f.github.getIdentity)).toHaveBeenCalledTimes(identityCalls);
    expect(f.execution.getCatalog).toHaveBeenCalledTimes(catalogCalls);
  });

  it('keeps a failed completion uncommitted when account or folder validation fails', async () => {
    const f = await fixture(); const headers = await session(f); await prepareCompletion(f, headers);
    const etag = f.storage.getGlobalConfiguration().etag;
    vi.mocked(f.github.getIdentity).mockResolvedValue(complete({ id: 'OTHER_ACCOUNT', login: 'other-user' }));
    const accountFailure = await putSettings(f, headers, { changes: {}, onboarding_changes: { complete: true } }, etag);
    expect(accountFailure.statusCode).toBe(409);
    expect(f.storage.getGlobalConfiguration().view.onboarding.completed_at_ms).toBeNull();
    expect(f.db.prepare("SELECT count(*) AS count FROM operation_requests WHERE operation_kind='settings.onboarding.update'").get()).toEqual({ count: 0 });

    vi.mocked(f.github.getIdentity).mockResolvedValue(complete({ id: 'ACCOUNT_test', login: 'test-user' }));
    rmSync(f.projectsRoot, { recursive: true });
    const folderFailure = await putSettings(f, headers, { changes: {}, onboarding_changes: { complete: true } }, etag);
    expect(folderFailure.statusCode).toBe(409);
    expect(f.storage.getGlobalConfiguration().view.onboarding.completed_at_ms).toBeNull();
    expect(f.db.prepare("SELECT count(*) AS count FROM operation_requests WHERE operation_kind='settings.onboarding.update'").get()).toEqual({ count: 0 });
  });

  it('rejects completion when the shared settings revision changes during external validation', async () => {
    const f = await fixture(); const headers = await session(f); await prepareCompletion(f, headers);
    const etag = f.storage.getGlobalConfiguration().etag;
    vi.mocked(f.github.getIdentity).mockImplementationOnce(async () => {
      const concurrentSave = await putSettings(f, headers, { changes: { projects_root: f.projectsRoot } });
      expect(concurrentSave.statusCode).toBe(200);
      return complete({ id: 'ACCOUNT_test', login: 'test-user' });
    });
    const completion = await putSettings(f, headers, { changes: {}, onboarding_changes: { complete: true } }, etag);
    expect(completion.statusCode).toBe(412);
    expect(f.storage.getGlobalConfiguration().view.onboarding.completed_at_ms).toBeNull();
    expect(f.db.prepare("SELECT count(*) AS count FROM operation_requests WHERE operation_kind='settings.onboarding.update'").get()).toEqual({ count: 0 });
  });

  it('rolls back the completion marker and receipt when the event cannot be committed', async () => {
    const f = await fixture(); const headers = await session(f); await prepareCompletion(f, headers);
    f.db.exec(`CREATE TRIGGER fail_onboarding_event BEFORE INSERT ON events WHEN NEW.event_type='settings.onboarding.updated'
      BEGIN SELECT RAISE(ABORT, 'fixture event failure'); END`);
    const beforeRevision = f.storage.getSettings().revision;
    const beforeOperations = f.db.prepare('SELECT count(*) AS count FROM operation_requests').get();
    const beforeEvents = f.db.prepare('SELECT count(*) AS count FROM events').get();
    const response = await putSettings(f, headers, { changes: {}, onboarding_changes: { complete: true } });
    expect(response.statusCode).toBe(503);
    expect(f.storage.getSettings().revision).toBe(beforeRevision);
    expect(f.storage.getGlobalConfiguration().view.onboarding.completed_at_ms).toBeNull();
    expect(f.db.prepare('SELECT count(*) AS count FROM operation_requests').get()).toEqual(beforeOperations);
    expect(f.db.prepare('SELECT count(*) AS count FROM events').get()).toEqual(beforeEvents);
  });

  it('keeps completion historical and reports later account, folder, and profile pendencies', async () => {
    const f = await fixture(); const headers = await session(f); await prepareCompletion(f, headers);
    const completed = await putSettings(f, headers, { changes: {}, onboarding_changes: { complete: true } });
    expect(completed.statusCode).toBe(200);
    const completionTime = completed.json<SettingsSaved>().onboarding.completed_at_ms;
    rmSync(f.projectsRoot, { recursive: true });
    const folderCheck = await f.app.inject({ method: 'POST', url: '/api/v1/diagnostics?scope=host',
      headers: { ...headers, 'idempotency-key': randomUUID() }, payload: { checks: ['configuration'] } });
    expect(folderCheck.statusCode).toBe(202);
    const folderOperation = folderCheck.json<{ operation_id: string }>();
    await vi.waitFor(() => expect(f.storage.getOperation(folderOperation.operation_id)?.state).toBe('succeeded'));
    const folderReport = await f.app.inject({ url: '/api/v1/diagnostics?scope=host', headers });
    expect(folderReport.json<{ reports: Array<{ diagnostics: Array<{ code: string; state: string }> }> }>().reports[0]?.diagnostics)
      .toMatchObject([{ code: 'PROJECTS_ROOT_UNAVAILABLE', state: 'blocked' }]);
    const profiles = f.storage.getGlobalConfiguration().view.profiles;
    const profileDeletion = await putSettings(f, headers, { changes: {}, profile_changes: profiles.map(({ id }) => ({ action: 'delete' as const, id })) });
    expect(profileDeletion.statusCode).toBe(200);
    const rootChanges = { projects_root: null, automation_enabled: false };
    f.storage.saveSettings({ operationId: randomUUID(), expectedRevision: f.storage.getGlobalConfiguration().etag, body: { changes: rootChanges }, changes: rootChanges });
    const current = await f.app.inject({ url: '/api/v1/settings', headers });
    expect(current.json<SettingsView>().onboarding).toEqual({ suppressed: false, completed_at_ms: completionTime, first_incomplete_step: null, prerequisites: [] });
    expect(current.json<SettingsView>().profile_counts).toEqual({ all: 0, implementer: 0, reviewer: 0, guide: 0 });

    const diagnostics = await f.app.inject({ url: '/api/v1/diagnostics?scope=host', headers });
    expect(diagnostics.statusCode).toBe(200);
    const diagnosticView = diagnostics.json<{ diagnostics: Array<{ code: string }> }>();
    expect(diagnosticView.diagnostics.map((item) => item.code)).toEqual(expect.arrayContaining([
      'ONBOARDING_PROJECTS_ROOT_REQUIRED', 'ONBOARDING_IMPLEMENTER_PROFILE_REQUIRED', 'ONBOARDING_REVIEWER_PROFILE_REQUIRED',
    ]));
    vi.mocked(f.github.getIdentity).mockResolvedValue(complete({ id: 'OTHER_ACCOUNT', login: 'other-user' }));
    const identity = await f.app.inject({ method: 'POST', url: '/api/v1/diagnostics?scope=host',
      headers: { ...headers, 'idempotency-key': randomUUID() }, payload: { checks: ['github_identity'] } });
    expect(identity.statusCode).toBe(202);
    const accepted = identity.json<{ operation_id: string }>();
    await vi.waitFor(() => expect(f.storage.getOperation(accepted.operation_id)?.state).toBe('succeeded'));
    const report = await f.app.inject({ url: '/api/v1/diagnostics?scope=host', headers });
    expect(report.json().reports[0]?.diagnostics).toMatchObject([{ code: 'ACCOUNT_MISMATCH', state: 'blocked' }]);
    expect(f.storage.getGlobalConfiguration().view.onboarding.completed_at_ms).toBe(completionTime);
    expect(f.storage.getGlobalConfiguration().view.onboarding.first_incomplete_step).toBeNull();
  });
});
