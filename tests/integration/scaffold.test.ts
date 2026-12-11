import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import * as directoryFs from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Value } from '@sinclair/typebox/value';
import { HttpCreationView, HttpScaffoldOptions, CreationView, ScaffoldOptions, ScaffoldPlanned, type CreateScaffold, type ScaffoldInput, type SessionResponse } from '#contracts';
import { toHttpScaffoldPlan, toHttpCreationView } from '../../apps/controller/src/http/observation-views.js';
import { createScaffold, type ScaffoldDependencies } from '../../apps/controller/src/modules/projects/index.js';
import { projectsFolderAt } from '../fixtures/projects-folder.js';
import { loadScaffoldCatalog, renderEngineering, renderScaffoldReadme } from '../../apps/controller/src/modules/projects/scaffold-resources.js';
import { loadSetupTemplates, setupLabels } from '../../apps/controller/src/modules/projects/matt-setup.js';
import { fakeMattPlugin, mattTemplatePath, mattTemplates } from '../fixtures/matt-plugin.js';
import { createLocalScaffolder } from '../../apps/controller/src/modules/workspaces/scaffold.js';
import { ScaffoldWorkspaceError } from '../../apps/controller/src/modules/workspaces/scaffold-path-guard.js';
import { GitReadError, type GitReader } from '../../apps/controller/src/modules/workspaces/git.js';
import { openStorage } from '../../apps/controller/src/modules/storage/index.js';
import { appForTest, withGitHub, withWorkspaces } from '../fixtures/composition.js';

vi.mock('node:fs/promises', async importOriginal => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return { ...original, realpath: vi.fn(async (path: string) => resolve(path)) };
});
const directories: string[] = [];
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  for (const directory of directories.splice(0)) rmSync(directory,{ recursive: true });
  vi.mocked(directoryFs.realpath).mockImplementation(async path => resolve(String(path)));
  vi.clearAllMocks();
});
function fixture(options: { commitIdentity?: () => Promise<{ name: string; email: string } | null> } = {}) {
  const cache = resolve('.cache'); mkdirSync(cache,{ recursive: true }); const directory = mkdtempSync(join(cache,'scaffold-test-')); directories.push(directory);
  const projectsRoot = join(directory,'projects'); mkdirSync(projectsRoot); const pluginsDirectory = fakeMattPlugin(directory);
  const storageOptions = { dataDirectory: join(directory,'data'), busyTimeoutMs: 20 };
  const storage = openStorage(storageOptions);
  cleanup.push(() => storage.close());
  storage.saveSettings({ operationId: randomUUID(), expectedRevision: storage.getGlobalConfiguration().etag, body: { changes: { projects_root: projectsRoot } }, changes: { projects_root: projectsRoot } });
  let login = 'fixture-user'; let branch = 'main'; let failGit = false; let missingIdentity = false;
  let configExit = 0; let configError: Error | undefined;
  const calls: string[][] = [];
  const git: GitReader = async (cwd, args) => {
    if (args[0] === 'config') {
      if (configError) throw configError;
      if (configExit) return { exitCode: configExit, stdout: '' };
      return missingIdentity ? { exitCode: 1, stdout: '' } : { exitCode: 0, stdout: args.at(-1) === 'user.name' ? 'Pessoa operadora' : 'operator@example.test' };
    }
    calls.push([...args]);
    expect(storage.getEvents({}).items.some(e => e.eventType === 'creation.accepted')).toBe(true);
    if (args[0] === 'init') { mkdirSync(join(cwd,'.git')); branch = args.find(a => a.startsWith('--initial-branch='))!.split('=')[1]!; }
    if (failGit && args.includes('commit')) return { exitCode: 1, stdout: '' };
    return { exitCode: 0, stdout: ['rev-parse','rev-list'].includes(args[0]!) ? 'a'.repeat(40) : args[0] === 'symbolic-ref' ? `refs/heads/${branch}` : '' };
  };
  // The deterministic suite controls directory pinning; the compiled Windows
  // smoke exercises the actual sharing modes and ancestor replacement attempt.
  const guard = {
    createDirectory: vi.fn(async (path: string, exclusive: boolean) => {
      try { await directoryFs.mkdir(path); }
      catch (error) { if (exclusive || !(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error; }
    }),
    assertHeld: vi.fn(() => {}),
    close: vi.fn(async () => {}),
  };
  const acquireGuard = vi.fn(async (_parent: string) => guard);
  const confirmed = (effect: import('#contracts').EffectView): import('#contracts').GitHubMutationResult => ({
    state: 'confirmed', reason: null, retryAtMs: null, receipt: { id: effect.kind === 'baseline_push' ? 'a'.repeat(40) : 'R_created',
      repositoryId: 'R_created', ownerId: 'OWNER_test', repositoryName: 'repositorio', visibility: 'private',
      url: 'https://github.com/fixture-user/repositorio', operationId: effect.operationId,
      ...(effect.kind === 'create_repository' ? {} : { commitSha: 'a'.repeat(40), branchRef: 'refs/heads/feature/baseline' }) },
  });
  const workspaces = { ...createLocalScaffolder(git, acquireGuard, options.commitIdentity),
    executeScaffoldGit: vi.fn<NonNullable<ScaffoldDependencies['workspaces']['executeScaffoldGit']>>(async (_plan, effect, _account, authorize) => { await authorize(); return confirmed(effect); }),
    reconcileScaffoldGit: vi.fn<NonNullable<ScaffoldDependencies['workspaces']['reconcileScaffoldGit']>>(async (_plan, effect) => confirmed(effect)),
  };
  const boardResult = (operation: import('#contracts').CreationBoardOperation): import('#contracts').CreationBoardMutationResult => ({
    state: 'confirmed', reason: null, receipt: { format_version: 1, observed_at_ms: 1,
      project_id: 'PVT_board', owner_id: 'OWNER_test',
      ...(['create_board', 'verify_board'].includes(operation.kind) ? { title: operation.expected_identity.board_name, project_url: 'https://github.com/users/fixture-user/projects/1' } : {}),
      ...(['link_repository', 'verify_board'].includes(operation.kind) ? { repository_ids: ['R_created'] } : {}),
      ...(['configure_status', 'configure_view', 'verify_board'].includes(operation.kind) ? { status_field_id: 'FIELD_status', status_field_name: 'Status',
        status_options: ['Backlog', 'Ready', 'In progress', 'In review', 'Done'].map((name, index) => ({ name, id: `OPTION_${index}` })) } : {}),
      ...(['configure_view', 'verify_board'].includes(operation.kind) ? { view_id: 'VIEW_kanban', view_name: 'Kanban', view_layout: 'BOARD_LAYOUT' as const, visible_field_ids: ['FIELD_status'], group_by_field_ids: ['FIELD_status'] } : {}) },
  });
  const github = { getIdentity: vi.fn(async () => ({ state: 'complete' as const, data: { id: login, login }, diagnostics: [], retryAtMs: null })),
    scaffoldRemoteCapability: () => ({ available: true, reason_code: 'CREATION_TARGET_NOT_AUTHORIZED' }), scaffoldBoardCapability: () => ({ available: true, reason_code: 'BOARD_TARGET_NOT_AUTHORIZED' }),
    inspectScaffoldRemote: vi.fn(async () => ({ state: 'complete' as const, data: { ownerLogin: 'fixture-user', repositoryId: null }, diagnostics: [], retryAtMs: null })),
    createScaffoldRepository: vi.fn<NonNullable<ScaffoldDependencies['github']['createScaffoldRepository']>>(async (effect, _account, authorize) => { await authorize(); return confirmed(effect); }),
    reconcileScaffoldRepository: vi.fn<NonNullable<ScaffoldDependencies['github']['reconcileScaffoldRepository']>>(async effect => confirmed(effect)),
    ensureScaffoldLabels: vi.fn<NonNullable<ScaffoldDependencies['github']['ensureScaffoldLabels']>>(async (effect, _account, _labels, authorize) => { await authorize(); return confirmed(effect); }),
    createBoardOperation: vi.fn<NonNullable<ScaffoldDependencies['github']['createBoardOperation']>>(async (operation, _target, _repository, _account, authorize, markSent) => { if (operation.kind !== 'verify_board') { await authorize(); markSent(); } return boardResult(operation); }),
    reconcileBoardOperation: vi.fn<NonNullable<ScaffoldDependencies['github']['reconcileBoardOperation']>>(async operation => boardResult(operation)),
  };
  const logFailure = vi.fn(); const scaffold = createScaffold({ storage, github, workspaces, projectsFolder: projectsFolderAt(projectsRoot), logFailure, pluginsDirectory }); cleanup.push(() => scaffold.close());
  const db = new Database(join(directory,'data','factory.sqlite')); cleanup.push(() => { db.close(); });
  db.prepare('INSERT INTO accounts(github_account_id,login,observed_at_ms,created_at_ms,updated_at_ms) VALUES (?,?,1,1,1)').run(login, login);
  db.prepare('UPDATE factory_settings SET account_id=?').run(login);
  return { directory, projectsRoot, pluginsDirectory, storage, scaffold, workspaces, github, calls, db, logFailure, guard, acquireGuard, changeAccount: () => { login = 'other-user'; }, failGit: () => { failGit = true; }, clearIdentity: () => { missingIdentity = true; },
    restoreAccount: () => { login = 'fixture-user'; }, failConfig: (exitCode: number) => { configExit = exitCode; }, rejectConfig: (error: Error) => { configError = error; } };
}
async function choices(f: ReturnType<typeof fixture>, destinationRelative = 'new-project'): Promise<ScaffoldInput> {
  const options = await f.scaffold.getOptions(); const template = options.templates[0]!;
  return { name: 'Projeto á', boardName: 'Quadro do projeto', templateId: template.id, templateDigest: template.digest, destinationRelative, creationMode: 'remote_push', baseBranch: 'feature/baseline', triageEnabled: false,
    remote: { ownerId: 'OWNER_test', name: 'repositorio', visibility: 'private' } };
}
async function authorized(f: ReturnType<typeof fixture>): Promise<CreateScaffold> { const p = await f.scaffold.plan(await choices(f)); return { planHash: p.planHash, plan: p.plan, authorized: true }; }
async function customTemplate(f: ReturnType<typeof fixture>, files: { path: string; content: string }[]) {
  const resourcesDirectory = join(f.directory, 'resources'); mkdirSync(resourcesDirectory, { recursive: true });
  const catalogPath = join(resourcesDirectory, 'catalog.v1.json');
  writeFileSync(catalogPath, JSON.stringify({ formatVersion: 1, id: 'factory.engineering', templates: [{ id: 'custom.v1', label: 'Custom', files }] }), 'utf8');
  const scaffold = createScaffold({ storage: f.storage, github: f.github, workspaces: f.workspaces, projectsFolder: projectsFolderAt(f.projectsRoot), logFailure: f.logFailure, resourcesDirectory, pluginsDirectory: f.pluginsDirectory });
  cleanup.push(() => scaffold.close());
  return { scaffold, resourcesDirectory, catalogPath };
}

describe('local scaffold planning and durable creation (controlled Git and canonicalization)', () => {
  it('requires a configured Git identity before creating any files', async () => {
    const f = fixture(); const body = await authorized(f); f.clearIdentity();
    const operation = await f.scaffold.create(body,randomUUID()); await f.scaffold.drain();
    expect(existsSync(body.plan.destination)).toBe(false);
    expect(f.scaffold.getCreation(operation.resource.id).creation.diagnostic).toBe('SCAFFOLD_GIT_IDENTITY_REQUIRED');
    expect(f.calls).toEqual([]);
  });
  it('authors the initial commit with the linked GitHub account when the Git config has no identity', async () => {
    const f = fixture({ commitIdentity: async () => ({ name: 'vonderheidon', email: '123+vonderheidon@users.noreply.github.com' }) });
    const body = await authorized(f); f.clearIdentity();
    const operation = await f.scaffold.create(body, randomUUID()); await f.scaffold.drain();
    expect(f.scaffold.getCreation(operation.resource.id).creation.state).toBe('completed');
    const commit = f.calls.find(args => args.includes('commit'))!;
    expect(commit).toContain('user.name=vonderheidon'); expect(commit).toContain('user.email=123+vonderheidon@users.noreply.github.com');
  });
  it('stops before any file when the linked account identity cannot be confirmed', async () => {
    const f = fixture({ commitIdentity: async () => { throw new Error('COMMIT_IDENTITY_UNAVAILABLE'); } });
    const body = await authorized(f);
    const operation = await f.scaffold.create(body, randomUUID()); await f.scaffold.drain();
    expect(f.scaffold.getCreation(operation.resource.id).creation).toMatchObject({ state: 'failed', diagnostic: 'COMMIT_IDENTITY_UNAVAILABLE' });
    expect(existsSync(body.plan.destination)).toBe(false); expect(f.calls).toEqual([]);
  });
  it.each([3, 128, 129])('preserves git config failure exit %i instead of reporting a missing identity', async exitCode => {
    const f = fixture(); const body = await authorized(f); f.failConfig(exitCode);
    const operation = await f.scaffold.create(body, randomUUID()); await f.scaffold.drain();
    expect(f.scaffold.getCreation(operation.resource.id).creation).toMatchObject({ state: 'failed', diagnostic: `SCAFFOLD_GIT_CONFIG_FAILED_EXIT_${exitCode}` });
    expect(existsSync(body.plan.destination)).toBe(false); expect(f.calls).toEqual([]); expect(f.acquireGuard).not.toHaveBeenCalled();
  });
  it.each([
    { error: new GitReadError('GIT_UNAVAILABLE'), diagnostic: 'GIT_UNAVAILABLE' },
    { error: new Error('synthetic-private-process-output'), diagnostic: 'SCAFFOLD_GIT_CONFIG_FAILED' },
  ])('keeps process failures separate from identity absence ($diagnostic)', async ({ error, diagnostic }) => {
    const f = fixture(); const body = await authorized(f); f.rejectConfig(error);
    const operation = await f.scaffold.create(body, randomUUID()); await f.scaffold.drain();
    const view = f.scaffold.getCreation(operation.resource.id);
    expect(view.creation).toMatchObject({ state: 'failed', diagnostic });
    expect(JSON.stringify(view)).not.toContain('synthetic-private-process-output');
    expect(existsSync(body.plan.destination)).toBe(false); expect(f.calls).toEqual([]);
  });
  it('allows a newly authorized plan at a failed destination without deleting its creation, receipt or events', async () => {
    const f = fixture(); const body = await authorized(f);
    f.acquireGuard.mockRejectedValueOnce(new ScaffoldWorkspaceError('SCAFFOLD_PATH_GUARD_UNAVAILABLE'));
    const first = await f.scaffold.create(body, randomUUID()); await f.scaffold.drain();
    const original = f.scaffold.getCreation(first.resource.id);
    const receipt = f.storage.getOperation(first.operation_id);
    const events = f.storage.getEvents({}).items.filter(item => item.entityId === first.resource.id);
    expect(toHttpCreationView(original).next_action).toBe('create_new_plan');
    const freshPlan = await f.scaffold.plan(body.plan.input);
    const second = await f.scaffold.create({ planHash: freshPlan.planHash, plan: freshPlan.plan, authorized: true }, randomUUID());
    await f.scaffold.drain();
    expect(second.resource.id).not.toBe(first.resource.id);
    expect(f.scaffold.getCreation(second.resource.id).creation.state).toBe('completed');
    expect(f.scaffold.getCreation(first.resource.id).creation).toEqual(original.creation);
    expect(f.storage.getOperation(first.operation_id)).toEqual(receipt);
    expect(f.storage.getEvents({}).items.filter(item => item.entityId === first.resource.id)).toEqual(events);
    expect(f.db.prepare('SELECT count(*) AS n FROM project_creations WHERE destination=?').get(body.plan.destination)).toEqual({ n: 2 });
  });
  it.each(['pending', 'running', 'unknown', 'confirmed'] as const)('keeps a destination reserved after %s authority or effect evidence', async evidence => {
    const f = fixture(); const body = await authorized(f);
    const accepted = f.storage.acceptCreation({ operationId: randomUUID(), body });
    const id = accepted.operation.resource.id;
    if (evidence !== 'pending') {
      f.storage.recordCreationStep(id, 'directory', 'running');
      if (evidence === 'confirmed') f.storage.recordCreationStep(id, 'directory', 'confirmed');
      if (evidence !== 'running') f.storage.failCreation(id, 'SCAFFOLD_CREATION_FAILED');
    }
    expect(() => f.storage.acceptCreation({ operationId: randomUUID(), body })).toThrow(expect.objectContaining({ code: 'SCAFFOLD_DESTINATION_RESERVED' }));
    expect(f.storage.getCreation(id).creation.state).toBe(evidence === 'unknown' || evidence === 'confirmed' ? 'partial' : evidence);
    expect(f.db.prepare('SELECT count(*) AS n FROM project_creations').get()).toEqual({ n: 1 });
    expect(f.calls).toEqual([]);
  });
  it('renders a Portuguese README consistent with the complete remote_push plan', async () => {
    const f = fixture(); const input = await choices(f);
    const readme = renderScaffoldReadme([{ path: 'README.md', content: '' }],input)[0]!.content;
    expect(readme).toContain('# Projeto á'); expect(readme).toContain('GitHub Project');
    expect(readme).not.toContain('associe um remoto GitHub'); expect(readme).toContain('associado como `origin`');
    expect(readme).toContain('commit inicial publicado');
  });
  it('returns versioned options and a deterministic plan with no destination or Git effects', async () => {
    const f = fixture(); const before = f.storage.getEvents({}); const options = await f.scaffold.getOptions(); expect(Value.Check(ScaffoldOptions,options)).toBe(true);
    expect(options.creationModes.map(m => m.capability.available)).toEqual([true]);
    const input = await choices(f); const first = await f.scaffold.plan(input); const second = await f.scaffold.plan(input);
    expect(Value.Check(ScaffoldPlanned,first)).toBe(true); expect(first).toEqual(second);
    expect(first.plan).toMatchObject({ destination: join(f.projectsRoot,'new-project'), ownerId: 'OWNER_test', engineering: { tracker: 'github', instructionFile: 'AGENTS.md', installsSkills: false, createsLabels: true }, account: { id: 'fixture-user' } });
    expect(first.plan.files.map(f => f.path)).toContain('AGENTS.md');
    expect(first.plan.engineering.triageEnabled).toBe(true);
    expect(first.plan.files.map(f => f.path)).toContain('docs/agents/triage-labels.md');
    expect(existsSync(first.plan.destination)).toBe(false); expect(f.calls).toEqual([]); expect(f.storage.getEvents({})).toEqual(before);
    expect(f.acquireGuard).not.toHaveBeenCalled();
  });
  it('persists intent before files/Git, finishes with baseline and a configurable project on the same branch', async () => {
    const f = fixture(); const body = await authorized(f); const operationId = randomUUID();
    const operation = await f.scaffold.create(body,operationId); expect(operation.resource.type).toBe('creation'); expect(operation.receipt).toBeDefined();
    await f.scaffold.drain(); const view = f.scaffold.getCreation(operation.resource.id); expect(Value.Check(CreationView,view)).toBe(true);
    expect(view.creation, JSON.stringify(view)).toMatchObject({ state: 'completed', baselineSha: 'a'.repeat(40), baselineRef: 'refs/heads/feature/baseline' });
    expect(view.confirmedEffects.map(e => e.step)).toEqual(['directory','files','git','baseline','registration']); expect(view.pendingEffects).toEqual([]);
    const project = f.storage.getConfiguration(view.creation.projectId!).view;
    expect(project.configuration).toMatchObject({ base_branch: 'feature/baseline', source: { kind: 'local', location: body.plan.destination, repository_id: 'R_created' },
      github_project: { id: 'PVT_board', status_option_ids: { backlog: 'OPTION_0', ready: 'OPTION_1', in_progress: 'OPTION_2', in_review: 'OPTION_3', delivered: 'OPTION_4' } }, automation_enabled: true, default_delivery_mode: 'commit', cleanup_workspace: true });
    expect(project.prerequisites.map(p => p.code)).not.toEqual(expect.arrayContaining(['REMOTE_UNCONFIRMED','PROJECT_REQUIRED']));
    expect(f.storage.getOperation(operationId)?.state).toBe('succeeded');
    expect(readFileSync(join(body.plan.destination,'AGENTS.md'),'utf8')).toContain('docs/agents/domain.md');
    expect(readFileSync(join(body.plan.destination,'README.md'),'utf8')).toContain('# Projeto á');
    const commit = f.calls.find(args => args.includes('commit'))!;
    expect(commit).toContain('user.name=Pessoa operadora'); expect(commit).toContain('user.email=operator@example.test');
    expect(commit).toContain('chore: configura engenharia inicial do projeto');
    expect(f.acquireGuard).toHaveBeenCalledExactlyOnceWith(dirname(body.plan.destination));
    expect(f.guard.createDirectory).toHaveBeenCalledWith(body.plan.destination, true);
    expect(f.guard.createDirectory).toHaveBeenCalledWith(join(body.plan.destination, 'docs', 'agents'), false);
    expect(f.guard.createDirectory).toHaveBeenCalledWith(join(body.plan.destination, '.git', 'factory-hooks'), true);
    expect(f.guard.assertHeld).toHaveBeenCalled(); expect(f.guard.close).toHaveBeenCalledTimes(1);
    expect(existsSync(join(body.plan.destination,'.agents'))).toBe(false);
    expect(f.db.prepare('SELECT count(*) AS n FROM attempts').get()).toEqual({ n: 0 });
    const previous = f.calls.length; const replay = await f.scaffold.create(body,operationId); await f.scaffold.drain();
    expect(replay.resource).toEqual(operation.resource); expect(replay.receipt).toEqual(operation.receipt); expect(f.calls).toHaveLength(previous);
    const stored = JSON.stringify(f.db.prepare('SELECT * FROM project_creations').all()); expect(stored).not.toContain('Engineering configuration generated');
    expect(() => f.db.prepare("UPDATE project_creations SET plan_hash=?,revision=revision+1").run('b'.repeat(64))).toThrow();
  });
  it.each(['../escape', '/absolute', 'C:/drive', 'link\\escape', 'NUL', 'bad:stream', 'trail.'])('rejects unsafe destination %s before writing', async destination => {
    const f = fixture(); await expect(f.scaffold.plan(await choices(f,destination))).rejects.toMatchObject({ code: 'SCAFFOLD_PATH_INVALID' }); expect(f.calls).toEqual([]);
  });
  it('refuses existing destination, changed account/configuration, changed branch and stale template without effects', async () => {
    const f = fixture(); const body = await authorized(f); mkdirSync(body.plan.destination);
    await expect(f.scaffold.create(body,randomUUID())).rejects.toMatchObject({ code: 'SCAFFOLD_DESTINATION_EXISTS' });
    const other = await f.scaffold.plan(await choices(f,'other')); f.changeAccount();
    await expect(f.scaffold.create({ planHash: other.planHash, plan: other.plan, authorized: true },randomUUID())).rejects.toMatchObject({ code: 'SCAFFOLD_ACCOUNT_CHANGED' });
    f.restoreAccount();
    const third = await f.scaffold.plan(await choices(f,'third'));
    await expect(f.scaffold.create({ ...third, authorized: true, plan: { ...third.plan, input: { ...third.plan.input, baseBranch: 'another' } } },randomUUID())).rejects.toMatchObject({ code: 'SCAFFOLD_COMMAND_INVALID' });
    f.storage.saveTimeDefaults({ operationId: randomUUID(), expectedRevision: f.storage.getSettingsETag(), timeDefaults: { ...f.storage.getSettings().time_defaults, polling_interval_ms: 13000 } });
    await expect(f.scaffold.create({ planHash: third.planHash, plan: third.plan, authorized: true },randomUUID())).rejects.toMatchObject({ code: 'SCAFFOLD_PLAN_CHANGED' });
    await expect(f.scaffold.plan({ ...await choices(f,'fourth'), templateDigest: 'b'.repeat(64) })).rejects.toMatchObject({ code: 'SCAFFOLD_TEMPLATE_CHANGED' });
    expect(f.calls).toEqual([]); expect(f.db.prepare('SELECT count(*) AS n FROM project_creations').get()).toEqual({ n: 0 });
  });
  it('refuses canonical redirection and missing parent before writes', async () => {
    const f = fixture(); const input = await choices(f,'missing/child'); await expect(f.scaffold.plan(input)).rejects.toMatchObject({ code: 'SCAFFOLD_DESTINATION_UNAVAILABLE' });
    const safeInput = await choices(f); vi.mocked(directoryFs.realpath).mockImplementationOnce(async () => resolve('.cache'));
    await expect(f.scaffold.plan(safeInput)).rejects.toMatchObject({ code: 'SCAFFOLD_PATH_REDIRECTED' }); expect(f.calls).toEqual([]);
    vi.mocked(directoryFs.realpath).mockImplementation(async path => resolve(String(path)));
  });
  it('rejects a junction or symlink redirected project root after authorization and before writes', async () => {
    const f = fixture(); const body = await authorized(f);
    const outside = join(f.directory, 'outside-root'); mkdirSync(outside);
    vi.mocked(directoryFs.realpath).mockImplementation(async path => {
      const candidate = resolve(String(path));
      return candidate === resolve(f.projectsRoot) ? outside : candidate;
    });
    await expect(f.scaffold.create(body, randomUUID())).rejects.toMatchObject({ code: 'SCAFFOLD_PATH_REDIRECTED' });
    expect(readdirSync(outside)).toEqual([]);
    expect(f.calls).toEqual([]);
    expect(f.db.prepare('SELECT count(*) AS n FROM project_creations').get()).toEqual({ n: 0 });
  });
  it.each(['docs', 'docs/agents', 'DOCS/AGENTS', 'docs/agents/domain.md/notes', 'docs/agents/triage-labels.md/notes', 'AGENTS.md/notes', '.gitignore/notes'])('rejects generated file collision %s before accepting intent or creating the destination', async path => {
    const f = fixture(); const custom = await customTemplate(f, [{ path, content: 'Keep this template file.' }]);
    const input = await choices(f);
    await expect(custom.scaffold.getOptions()).rejects.toMatchObject({ code: 'SCAFFOLD_RESOURCE_INVALID' });
    await expect(custom.scaffold.plan(input)).rejects.toMatchObject({ code: 'SCAFFOLD_RESOURCE_INVALID' });
    expect(existsSync(join(f.projectsRoot, input.destinationRelative))).toBe(false);
    expect(f.db.prepare('SELECT count(*) AS n FROM project_creations').get()).toEqual({ n: 0 }); expect(f.calls).toEqual([]);
  });
  it.each(['template', 'plugin_template'])('invalidates authorization when a distributed %s changes before creation', async change => {
    const f = fixture(); const custom = await customTemplate(f, [{ path: 'README.md', content: 'Original template.' }]);
    const options = await custom.scaffold.getOptions(); const template = options.templates[0]!;
    const planned = await custom.scaffold.plan({ ...await choices(f), templateId: template.id, templateDigest: template.digest });
    if (change === 'template') writeFileSync(custom.catalogPath, readFileSync(custom.catalogPath, 'utf8').replace('Original template.', 'Changed template.'), 'utf8');
    else unlinkSync(mattTemplatePath(f.pluginsDirectory, 'domain.md'));
    await expect(custom.scaffold.create({ planHash: planned.planHash, plan: planned.plan, authorized: true }, randomUUID())).rejects.toMatchObject({ code: change === 'template' ? 'SCAFFOLD_TEMPLATE_CHANGED' : 'SETUP_TEMPLATES_UNAVAILABLE' });
    expect(existsSync(planned.plan.destination)).toBe(false); expect(f.calls).toEqual([]);
    expect(f.db.prepare('SELECT count(*) AS n FROM project_creations').get()).toEqual({ n: 0 });
  });
  it('preserves partial files and uncertain baseline, with no blind replay or registration', async () => {
    const f = fixture(); f.failGit(); const body = await authorized(f); const id = randomUUID(); const op = await f.scaffold.create(body,id); await f.scaffold.drain();
    expect(f.scaffold.getCreation(op.resource.id)).toMatchObject({ creation: { state: 'partial', projectId: null, diagnostic: 'SCAFFOLD_GIT_FAILED' }, pendingEffects: [{ step: 'baseline',state: 'unknown' },{ step: 'registration',state: 'not_started' }] });
    expect(existsSync(join(body.plan.destination,'AGENTS.md'))).toBe(true); const count = f.calls.length;
    expect((await f.scaffold.create(body,id)).state).toBe('unknown'); await f.scaffold.drain(); expect(f.calls).toHaveLength(count);
    expect(f.storage.listProjects({}).items).toEqual([]);
    expect(f.guard.close).toHaveBeenCalledTimes(1);
  });
  it('refuses an unavailable path guard before any filesystem or Git effects', async () => {
    const f = fixture(); const body = await authorized(f);
    f.acquireGuard.mockRejectedValueOnce(new ScaffoldWorkspaceError('SCAFFOLD_PATH_GUARD_UNAVAILABLE'));
    const operation = await f.scaffold.create(body, randomUUID()); await f.scaffold.drain();
    expect(f.scaffold.getCreation(operation.resource.id).creation).toMatchObject({ state: 'failed', diagnostic: 'SCAFFOLD_PATH_GUARD_UNAVAILABLE', projectId: null });
    expect(existsSync(body.plan.destination)).toBe(false); expect(f.calls).toEqual([]);
    expect(f.guard.createDirectory).not.toHaveBeenCalled(); expect(f.guard.close).not.toHaveBeenCalled();
  });
  it('revalidates the authorized destination while holding the guard and releases it on refusal', async () => {
    const f = fixture(); const body = await authorized(f);
    f.acquireGuard.mockImplementationOnce(async () => { mkdirSync(body.plan.destination); return f.guard; });
    const operation = await f.scaffold.create(body, randomUUID()); await f.scaffold.drain();
    expect(f.scaffold.getCreation(operation.resource.id).creation).toMatchObject({ state: 'failed', diagnostic: 'SCAFFOLD_DESTINATION_EXISTS', projectId: null });
    expect(f.guard.createDirectory).not.toHaveBeenCalled(); expect(f.calls).toEqual([]);
    expect(f.guard.close).toHaveBeenCalledTimes(1);
  });
  it('preserves the created directory and stops writes when the path guard is lost', async () => {
    const f = fixture(); const body = await authorized(f);
    f.guard.assertHeld.mockImplementation(() => {
      if (existsSync(body.plan.destination)) throw new ScaffoldWorkspaceError('SCAFFOLD_PATH_GUARD_UNAVAILABLE');
    });
    const operation = await f.scaffold.create(body, randomUUID()); await f.scaffold.drain();
    expect(f.scaffold.getCreation(operation.resource.id).creation).toMatchObject({ state: 'partial', diagnostic: 'SCAFFOLD_PATH_GUARD_UNAVAILABLE', projectId: null });
    expect(existsSync(body.plan.destination)).toBe(true); expect(existsSync(join(body.plan.destination, 'AGENTS.md'))).toBe(false);
    expect(f.calls).toEqual([]); expect(f.guard.close).toHaveBeenCalledTimes(1);
  });
  it('rolls back acceptance when its event cannot be persisted, before filesystem work', async () => {
    const f = fixture(); const body = await authorized(f);
    f.db.exec("CREATE TRIGGER fail_creation BEFORE INSERT ON events WHEN NEW.event_type='creation.accepted' BEGIN SELECT RAISE(ABORT,'TEST_FAILURE'); END");
    await expect(f.scaffold.create(body,randomUUID())).rejects.toThrow(); await f.scaffold.drain();
    expect(f.db.prepare('SELECT count(*) AS n FROM project_creations').get()).toEqual({ n: 0 }); expect(existsSync(body.plan.destination)).toBe(false); expect(f.calls).toEqual([]);
  });
  it('preserves baseline when registration fails and rolls back the entire project aggregate', async () => {
    const f = fixture(); const body = await authorized(f);
    f.db.exec("CREATE TRIGGER fail_registration BEFORE INSERT ON project_revisions BEGIN SELECT RAISE(ABORT,'TEST_FAILURE'); END");
    const op = await f.scaffold.create(body,randomUUID()); await f.scaffold.drain();
    expect(f.scaffold.getCreation(op.resource.id).creation).toMatchObject({ state: 'partial', baselineSha: 'a'.repeat(40), projectId: null });
    expect(f.storage.listProjects({}).items).toEqual([]); expect(existsSync(body.plan.destination)).toBe(true);
  });
  it('marks unfinished intentions interrupted on restart and recovers receipts without launching', async () => {
    const f = fixture(); const body = await authorized(f); const operationId = randomUUID(); const accepted = f.storage.acceptCreation({ operationId,body });
    f.storage.interruptCreations(); expect(f.storage.getCreation(accepted.operation.resource.id).creation.diagnostic).toBe('CREATION_INTERRUPTED');
    expect((await f.scaffold.create(body,operationId)).state).toBe('failed'); expect(f.calls).toEqual([]);
  });
  it('deduplicates concurrent identical commands and conflicts with changed content', async () => {
    const f = fixture(); const body = await authorized(f); const operationId = randomUUID();
    const operations = await Promise.all([f.scaffold.create(body,operationId),f.scaffold.create(body,operationId)]); await f.scaffold.drain();
    expect(operations[0]!.resource).toEqual(operations[1]!.resource); expect(f.calls.filter(a => a.includes('commit'))).toHaveLength(1);
    const other = await f.scaffold.plan(await choices(f,'other-project'));
    await expect(f.scaffold.create({ planHash: other.planHash,plan: other.plan,authorized: true },operationId)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });
  it.each(['HEAD','bad..name','bad.lock','-option','bad name','nested/.hidden'])('rejects invalid branch %s before any write', async baseBranch => {
    const f = fixture(); await expect(f.scaffold.plan({ ...await choices(f),baseBranch })).rejects.toMatchObject({ code: 'SCAFFOLD_BRANCH_INVALID' }); expect(f.calls).toEqual([]);
  });
  it('commits metadata only after each durable step and preserves files when the next step cannot be recorded', async () => {
    const f = fixture(); const body = await authorized(f);
    f.db.exec("CREATE TRIGGER fail_files_confirmed BEFORE INSERT ON events WHEN NEW.event_type='creation.files.confirmed' BEGIN SELECT RAISE(ABORT,'TEST_FAILURE'); END");
    const operation = await f.scaffold.create(body,randomUUID()); await f.scaffold.drain();
    const view = f.storage.getCreation(operation.resource.id);
    expect(view.creation.state).toBe('partial'); expect(view.pendingEffects).toContainEqual({ step: 'files',state: 'unknown' });
    expect(existsSync(join(body.plan.destination,'AGENTS.md'))).toBe(true); expect(f.calls).toEqual([]); expect(f.storage.listProjects({}).items).toEqual([]);
    expect(f.guard.close).toHaveBeenCalledTimes(1);
  });
  it('serves only the complete mode and rejects legacy creation input at the HTTP boundary', async () => {
    const f = fixture();
    const app = await appForTest({ directory: join(f.directory,'data'), storage: f.storage, ports: { github: withGitHub(f.github) },
    overrides: { workspaces: withWorkspaces(f.workspaces, { dataDirectory: join(f.directory,'data'), projectStorage: f.storage }) } }); cleanup.push(() => app.close());
    expect((await app.inject({ url: '/api/v1/scaffold/options',headers: { host: '127.0.0.1:4310' } })).statusCode).toBe(401);
    const headers = { host: '127.0.0.1:4310',origin: 'http://127.0.0.1:4310','content-type': 'application/json','x-factory-client': 'web' };
    const session = await app.inject({ method: 'POST',url: '/api/v1/session',headers,payload: {} });
    const authenticated = { ...headers,cookie: String(session.headers['set-cookie']).split(';')[0]!, 'x-csrf-token': session.json<SessionResponse>().csrf_token };
    const options = await app.inject({ url: '/api/v1/scaffold/options',headers: authenticated }); expect(options.statusCode).toBe(200); expect(Value.Check(HttpScaffoldOptions, options.json())).toBe(true);
    expect(options.json<HttpScaffoldOptions>().creation_modes.map(item => item.mode)).toEqual(['remote_push']);
    const priorOperations = f.db.prepare('SELECT count(*) AS n FROM operation_requests').get();
    const local = await choices(f);
    const planned = await app.inject({ method: 'POST',url: '/api/v1/scaffold/plans',headers: authenticated,payload: {
      name: local.name,template_id: local.templateId,template_digest: local.templateDigest,destination_relative: local.destinationRelative,
      creation_mode: 'local',base_branch: local.baseBranch,triage_enabled: true,
    } });
    expect(planned.statusCode).toBe(400);
    expect(f.db.prepare('SELECT count(*) AS n FROM project_creations').get()).toEqual({ n: 0 });
    expect(f.db.prepare('SELECT count(*) AS n FROM operation_requests').get()).toEqual(priorOperations);
  });
});

describe('engineering files of a new project', () => {
  const plugin = () => loadSetupTemplates(fakeMattPlugin(mkdtempSync(resolve('.cache/scaffold-plugin-'))));
  it.each(['  ## Agent Skills ##\r\n', 'Agent skills\n------------\n'])('updates an existing Markdown section %j while preserving code examples and surrounding instructions', async heading => {
    const templates = await plugin();
    const example = '```markdown\n## Agent skills\n### Issue tracker\n```\n';
    const original = `# Existing\n\n${example}\n${heading}\nCustom guidance.\n\n  ### Domain docs ###\n\nKeep domain guidance.\n\n# Other\n\nKeep other byte for byte.\n`;
    const { files } = renderEngineering([{ path: 'AGENTS.md', content: original }], templates);
    const agents = files.find(file => file.path === 'AGENTS.md')!.content;
    expect(agents).toContain(example); expect(agents).toContain(heading); expect(agents).toContain('Keep domain guidance.');
    expect(agents).toContain('# Other\n\nKeep other byte for byte.\n');
    expect(agents).not.toMatch(/^### Domain docs$/m); expect(agents).toContain('docs/agents/domain.md');
    expect(agents.slice(agents.indexOf('# Other'))).not.toContain('docs/agents/');
    const again = renderEngineering(files.filter(file => !file.path.startsWith('docs/agents/')), templates).files;
    expect(again.find(file => file.path === 'AGENTS.md')!.content).toBe(agents);
  });
  it('rejects duplicate recognized instruction sections instead of creating ambiguous pointers', async () => {
    const templates = await plugin();
    for (const content of ['## Agent skills\n\n  ## Agent skills ##\n', '## Agent skills\n\n### Domain docs\n\n### Domain docs ###\n']) {
      expect(() => renderEngineering([{ path: 'AGENTS.md', content }], templates)).toThrow();
    }
  });
  it('places mandatory ignores after template exceptions, keeps examples versionable and remains stable on a second render', async () => {
    const templates = await plugin(); const original = '.env\nnode_modules/\n*.key\n!.env\n!node_modules/\n!private.key\n';
    const { files } = renderEngineering([{ path: '.gitignore', content: original }, { path: '.env.example', content: 'PUBLIC_OPTION=value\n' }], templates);
    const ignore = files.find(file => file.path === '.gitignore')!.content;
    expect(ignore.startsWith(original)).toBe(true);
    for (const pattern of ['.env', 'node_modules/', '*.key']) expect(ignore.lastIndexOf(`\n${pattern}\n`)).toBeGreaterThan(ignore.indexOf(`\n!${pattern}`));
    expect(ignore).toContain('!.env.example\n!.env.*.example'); expect(ignore).toContain('credentials\ncredentials.*\nid_rsa\n');
    expect(files.find(file => file.path === '.env.example')!.content).toBe('PUBLIC_OPTION=value\n');
    const again = renderEngineering(files.filter(file => !file.path.startsWith('docs/agents/')), templates).files;
    expect(again.find(file => file.path === '.gitignore')!.content).toBe(ignore);
  });
  it('AC-2: with both instruction files, CLAUDE.md receives the block and AGENTS.md stays exactly as it is; the triage files are always included', async () => {
    const templates = await plugin(); const original = '# Existing\n\nKeep this.\n\n## Agent skills\n\nCustom guidance.\n\n### Domain docs\n\nCustom domain guidance.\n\n## Other\n\nKeep other.\n';
    const { files: rendered, instructionFile } = renderEngineering([{ path: 'CLAUDE.md', content: original }, { path: 'AGENTS.md', content: 'Keep agents exactly.\n' }], templates);
    const claude = rendered.find(f => f.path === 'CLAUDE.md')!.content; expect(instructionFile).toBe('CLAUDE.md');
    expect(claude).toContain('Custom guidance.'); expect(claude).toContain('Custom domain guidance.'); expect(claude).toContain('Keep other.');
    expect(claude.match(/^## Agent skills$/gm)).toHaveLength(1); expect(claude.match(/^### Domain docs$/gm)).toHaveLength(1);
    expect(rendered.find(f => f.path === 'AGENTS.md')?.content).toBe('Keep agents exactly.\n'); expect(rendered.some(f => f.path.endsWith('triage-labels.md'))).toBe(true);
    const second = renderEngineering(rendered.filter(f => !f.path.startsWith('docs/agents/')), templates).files;
    expect(second.find(f => f.path === 'CLAUDE.md')?.content).toBe(claude);
  });
  it('refuses a missing catalog, unsafe template files and duplicate Agent skills blocks', async () => {
    const directory = mkdtempSync(resolve('.cache/scaffold-resources-')); directories.push(directory);
    await expect(loadScaffoldCatalog(directory)).rejects.toMatchObject({ code: 'SCAFFOLD_RESOURCE_INVALID' });
    for (const path of ['../escape','.env','.agents/skills/copied.md','docs','docs/file.md']) {
      writeFileSync(join(directory,'catalog.v1.json'),JSON.stringify({ formatVersion: 1,id: 'factory.engineering',templates: [{ id: 'bad',label: 'Bad',files: [{ path,content: 'x' }, ...(path === 'docs' ? [{ path: 'docs/file.md',content: 'x' }] : [])] }] }));
      if (path !== 'docs/file.md') await expect(loadScaffoldCatalog(directory)).rejects.toMatchObject({ code: 'SCAFFOLD_RESOURCE_INVALID' });
    }
    expect(() => renderEngineering([{ path: 'AGENTS.md',content: '## Agent skills\n\n## Agent skills\n' }], { issueTracker: 'a', triageLabels: 'b', domain: 'c', formatWorkflow: 'd' })).toThrow();
  });
});

describe('setup of the Matt Pocock skills in a created project', () => {
  it('AC-1: the project created by the scaffold has docs/agents/*.md identical to the templates of the installed plugin and the format workflow', async () => {
    const f = fixture(); const body = await authorized(f);
    const operation = await f.scaffold.create(body, randomUUID()); await f.scaffold.drain();
    expect(f.scaffold.getCreation(operation.resource.id).creation.state).toBe('completed');
    const read = (name: string) => readFileSync(join(body.plan.destination, 'docs', 'agents', name), 'utf8');
    expect(read('issue-tracker.md')).toBe(mattTemplates['issue-tracker-github.md']);
    expect(read('triage-labels.md')).toBe(mattTemplates['triage-labels.md']);
    expect(read('domain.md')).toBe(mattTemplates['domain.md']);
    expect(readFileSync(join(body.plan.destination, '.github', 'workflows', 'check-ready-for-agent.yaml'), 'utf8')).toContain('uses: vonderheidon/fabrica-de-software/.github/actions/check-ready-for-agent@');
    expect(body.plan.files.map(file => file.path)).toEqual(expect.arrayContaining(['.github/workflows/check-ready-for-agent.yaml', 'docs/agents/domain.md', 'docs/agents/issue-tracker.md', 'docs/agents/triage-labels.md']));
    expect(body.plan.files.find(file => file.path === 'docs/agents/domain.md')!.bytes).toBe(Buffer.byteLength(mattTemplates['domain.md']));
  });
  it('AC-1: a plugin template that changes after the plan invalidates the authorization before anything is created', async () => {
    const f = fixture(); const planned = await f.scaffold.plan(await choices(f));
    writeFileSync(mattTemplatePath(f.pluginsDirectory, 'domain.md'), 'Outro conteúdo.\n');
    await expect(f.scaffold.create({ planHash: planned.planHash, plan: planned.plan, authorized: true }, randomUUID())).rejects.toMatchObject({ code: 'SCAFFOLD_PLAN_CHANGED' });
    expect(existsSync(planned.plan.destination)).toBe(false); expect(f.calls).toEqual([]);
  });
  it('AC-1: without the plugin templates the options report the missing prerequisite and the plan is refused', async () => {
    const f = fixture(); unlinkSync(mattTemplatePath(f.pluginsDirectory, 'issue-tracker-github.md'));
    expect((await f.scaffold.getOptions()).prerequisites.map(item => item.code)).toContain('SETUP_TEMPLATES_UNAVAILABLE');
    await expect(f.scaffold.plan(await choices(f))).rejects.toMatchObject({ code: 'SETUP_TEMPLATES_UNAVAILABLE' });
  });
  it('AC-2: the created project holds the Agent skills block in AGENTS.md when the template has no CLAUDE.md', async () => {
    const f = fixture(); const body = await authorized(f);
    await f.scaffold.create(body, randomUUID()); await f.scaffold.drain();
    const agents = readFileSync(join(body.plan.destination, 'AGENTS.md'), 'utf8');
    expect(agents).toMatch(/^## Agent skills$/m); expect(agents).toContain('docs/agents/triage-labels.md');
    expect(existsSync(join(body.plan.destination, 'CLAUDE.md'))).toBe(false);
  });
  it('AC-2: with a CLAUDE.md in the template the block goes there and no AGENTS.md is created', async () => {
    const f = fixture(); const custom = await customTemplate(f, [{ path: 'CLAUDE.md', content: '# Meu projeto\n' }]);
    const options = await custom.scaffold.getOptions(); const template = options.templates[0]!;
    const planned = await custom.scaffold.plan({ ...await choices(f), templateId: template.id, templateDigest: template.digest });
    expect(planned.plan.engineering.instructionFile).toBe('CLAUDE.md');
    await custom.scaffold.create({ planHash: planned.planHash, plan: planned.plan, authorized: true }, randomUUID()); await custom.scaffold.drain();
    expect(readFileSync(join(planned.plan.destination, 'CLAUDE.md'), 'utf8')).toMatch(/^# Meu projeto\n[\s\S]*## Agent skills/);
    expect(existsSync(join(planned.plan.destination, 'AGENTS.md'))).toBe(false);
  });
  it('AC-4: after the repository exists and before the board, the scaffold asks for the ten labels and says so in the plan', async () => {
    const f = fixture(); const body = await authorized(f);
    expect(body.plan.engineering.createsLabels).toBe(true); expect(body.plan.effects).toContain('create_labels');
    const operation = await f.scaffold.create(body, randomUUID()); await f.scaffold.drain();
    expect(f.scaffold.getCreation(operation.resource.id).creation.state).toBe('completed');
    expect(f.github.ensureScaffoldLabels).toHaveBeenCalledOnce();
    const asked = f.github.ensureScaffoldLabels.mock.calls[0]![2].map(label => label.name);
    expect(asked).toEqual(setupLabels.map(label => label.name));
    expect([...asked].sort()).toEqual(['needs-info', 'needs-triage', 'ready-for-agent', 'ready-for-human', 'wayfinder:grilling', 'wayfinder:map', 'wayfinder:prototype', 'wayfinder:research', 'wayfinder:task', 'wontfix']);
    expect(f.github.ensureScaffoldLabels.mock.invocationCallOrder[0]!).toBeLessThan(f.github.createBoardOperation.mock.invocationCallOrder[0]!);
  });
  it('AC-4: a labels failure keeps the creation partial, before the board, and a reconciliation finishes it', async () => {
    const f = fixture(); const body = await authorized(f);
    f.github.ensureScaffoldLabels.mockResolvedValueOnce({ state: 'unknown', receipt: null, reason: 'CREATION_LABELS_UNCONFIRMED', retryAtMs: null });
    const operation = await f.scaffold.create(body, randomUUID()); await f.scaffold.drain();
    const partial = f.scaffold.getCreation(operation.resource.id);
    expect(partial.creation).toMatchObject({ state: 'partial', diagnostic: 'CREATION_LABELS_UNCONFIRMED' });
    expect(f.github.createBoardOperation).not.toHaveBeenCalled();
    await f.scaffold.reconcile(operation.resource.id, randomUUID(), `"creation:${operation.resource.id}:${partial.creation.revision}"`); await f.scaffold.drain();
    expect(f.scaffold.getCreation(operation.resource.id).creation.state).toBe('completed');
    expect(f.github.ensureScaffoldLabels).toHaveBeenCalledTimes(2);
  });
  it('AC-5: the Fábrica ships no templates of its own for docs/agents', () => {
    expect(existsSync(resolve('resources/templates/engineering'))).toBe(false);
    const catalog = JSON.parse(readFileSync(resolve('resources/templates/catalog.v1.json'), 'utf8')) as { templates: { files: { path: string }[] }[] };
    expect(catalog.templates.flatMap(template => template.files.map(file => file.path)).filter(path => path.startsWith('docs/'))).toEqual([]);
  });
});

it('rejects a retired command while preserving a completed current creation and its receipt', async () => {
  const f = fixture(); const input = { ...await choices(f), name: 'templateId and ownerId literal 😀' };
  const planned = await f.scaffold.plan(input); const body: CreateScaffold = { planHash: planned.planHash, plan: planned.plan, authorized: true };
  const id = randomUUID(); const accepted = await f.scaffold.create(body, id); await f.scaffold.drain();
  const app = await appForTest({ directory: join(f.directory,'data'), storage: f.storage, ports: { github: withGitHub(f.github) },
    overrides: { workspaces: withWorkspaces(f.workspaces, { dataDirectory: join(f.directory,'data'), projectStorage: f.storage }) } }); cleanup.push(() => app.close());
  const base = { host: '127.0.0.1:4310', origin: 'http://127.0.0.1:4310', 'content-type': 'application/json', 'x-factory-client': 'web' };
  const session = await app.inject({ method: 'POST', url: '/api/v1/session', headers: base, payload: {} });
  const headers = { ...base, cookie: String(session.headers['set-cookie']).split(';')[0]!, 'x-csrf-token': session.json<SessionResponse>().csrf_token, 'idempotency-key': id };
  const snapshot = () => ({ creations: f.db.prepare('SELECT * FROM project_creations').all(), operations: f.db.prepare('SELECT * FROM operation_requests ORDER BY operation_id').all(), effects: f.db.prepare('SELECT * FROM effects ORDER BY operation_id').all() });
  const before = snapshot(); const calls = f.calls.length; const changes = f.db.prepare('SELECT total_changes() AS n').get();
  const currentPlan = toHttpScaffoldPlan(body.plan);
  const { board_name: _board, remote: _remote, ...retiredInput } = currentPlan.input;
  const legacyCommand = { plan_hash: body.planHash, plan: { ...currentPlan, input: { ...retiredInput, creation_mode: 'local' } }, authorized: true };
  const rejected = await app.inject({ method: 'POST', url: '/api/v1/scaffold/creations', headers, payload: legacyCommand });
  expect(rejected.statusCode).toBe(400);
  const read = await app.inject({ url: '/api/v1/scaffold/creations/'+accepted.resource.id, headers });
  expect(Value.Check(HttpCreationView, read.json())).toBe(true);
  const view = read.json<HttpCreationView>();
  expect(view.creation).toMatchObject({ operation_id: id, plan_hash: planned.planHash, plan: { format_version: 1, input: { name: input.name }, settings_e_tag: body.plan.settingsETag } });
  expect(view.creation.plan.input).toHaveProperty('board_name', input.boardName); expect(view.board_name).toBe(input.boardName);
  expect(snapshot()).toEqual(before); expect(f.calls).toHaveLength(calls); expect(f.db.prepare('SELECT total_changes() AS n').get()).toEqual(changes);
  const raw = f.db.prepare<[string], { plan_json: string }>('SELECT plan_json FROM project_creations WHERE id=?').get(accepted.resource.id)!;
  expect(JSON.parse(raw.plan_json)).toEqual(body.plan);
  expect(raw.plan_json).toContain('templateId'); expect(raw.plan_json).not.toContain('template_id');
  await app.close();
  const reopened = openStorage({ dataDirectory: join(f.directory, 'data') });
  cleanup.push(() => reopened.close());
  expect(reopened.getCreation(accepted.resource.id).creation.plan).toEqual(body.plan);
  expect(snapshot()).toEqual(before);
  expect(snapshot()).toEqual(before);
});
