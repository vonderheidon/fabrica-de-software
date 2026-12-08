import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OriginInspection, ProjectDetail, ProjectPage, ProjectsFolderView, SessionResponse, SettingsView } from '#contracts';
import { openStorage } from '../../apps/controller/src/modules/storage/index.js';
import { createProjectsFolder, type ProjectDependencies } from '../../apps/controller/src/modules/projects/index.js';
import { projectsFolderAt } from '../fixtures/projects-folder.js';
import { appForTest, withWorkspaces } from '../fixtures/composition.js';

const directories: string[] = [];
const resources: { close(): unknown }[] = [];
const host = '127.0.0.1:4310';
const bootstrap = { host, origin: `http://${host}`, 'content-type': 'application/json', 'x-factory-client': 'web' };
afterEach(async () => {
  for (const resource of resources.splice(0).reverse()) await resource.close();
  for (const directory of directories.splice(0)) { chmodSync(directory, 0o755); rmSync(directory, { recursive: true, force: true }); }
});

/** `<tmp>/projetos` holds: alpha (checkout), beta (worktree-style `.git` file), Gamma (no .git), delta (symlink to alpha), notes.txt. */
async function fixture(options: { folder?: ProjectDependencies['projectsFolder']; hostPath?: string } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'factory-projects-folder-')); directories.push(directory);
  const projectsRoot = join(directory, 'projetos'); mkdirSync(projectsRoot);
  mkdirSync(join(projectsRoot, 'alpha', '.git'), { recursive: true });
  mkdirSync(join(projectsRoot, 'beta')); writeFileSync(join(projectsRoot, 'beta', '.git'), 'gitdir: ../elsewhere');
  mkdirSync(join(projectsRoot, 'Gamma'));
  mkdirSync(join(projectsRoot, 'alpha', 'nested', '.git'), { recursive: true });
  symlinkSync(join(projectsRoot, 'alpha'), join(projectsRoot, 'delta'));
  writeFileSync(join(projectsRoot, 'notes.txt'), 'not a project');
  const storage = openStorage({ dataDirectory: directory, busyTimeoutMs: 25 }); resources.push(storage);
  const inspectOrigin = vi.fn(async (input: { source: { location: string } }): Promise<OriginInspection> => ({
    state: 'identified', source: { kind: 'local', location: input.source.location }, local: { root: input.source.location, headSha: 'a'.repeat(40), dirty: false },
    base: { branch: 'main', sha: 'a'.repeat(40), observedFrom: 'local' }, remote: null, diagnostics: [], githubDiagnostics: [], retryAtMs: null, executionReady: false }));
  const projectsFolder = options.folder ?? projectsFolderAt(projectsRoot, options.hostPath === undefined ? {} : { hostPath: options.hostPath });
  const workspaces = withWorkspaces({ inspectOrigin, listBranches: async () => ({ branches: ['main'], state: 'complete' as const, message: null }) },
    { dataDirectory: directory, projectStorage: storage });
  const app = await appForTest({ directory, storage, overrides: { workspaces, projectsFolder } });
  resources.push(app);
  return { app, storage, directory, projectsRoot, inspectOrigin };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function session(f: Fixture) {
  const response = await f.app.inject({ method: 'POST', url: '/api/v1/session', headers: bootstrap, payload: {} });
  return { ...bootstrap, cookie: String(response.headers['set-cookie']).split(';')[0]!, 'x-csrf-token': response.json<SessionResponse>().csrf_token };
}
const register = (f: Fixture, headers: Record<string, string>, location: string) => f.app.inject({ method: 'POST', url: '/api/v1/projects',
  headers: { ...headers, 'idempotency-key': randomUUID() }, payload: { name: 'Projeto', source: { kind: 'local', location }, base_branch: 'main' } });
const saveRoot = (f: Fixture, headers: Record<string, string>, projects_root: string | null) => f.app.inject({ method: 'PUT', url: '/api/v1/settings',
  headers: { ...headers, 'if-match': f.storage.getGlobalConfiguration().etag, 'idempotency-key': randomUUID() }, payload: { changes: { projects_root } } });

describe('listing of the Pasta dos projetos', () => {
  it('lists only direct subfolders that are Git checkouts, by exact name, with host paths and VS Code attach links', async () => {
    const hostPath = 'C:\\Users\\aluno\\fabrica\\projetos';
    const f = await fixture({ hostPath }); const headers = await session(f);
    const response = await f.app.inject({ url: '/api/v1/projects-folder', headers });
    expect(response.statusCode).toBe(200);
    const view = response.json<ProjectsFolderView>();
    expect(view).toMatchObject({ container_path: f.projectsRoot, host_path: hostPath, state: 'ready', diagnostic: null });
    expect(view.projects.map(entry => entry.name)).toEqual(['alpha', 'beta']);
    expect(view.projects[0]).toMatchObject({ container_path: join(f.projectsRoot, 'alpha'), host_path: `${hostPath}\\alpha` });
  });
  it('marks the folders already registered as a project, by name', async () => {
    const f = await fixture(); const headers = await session(f);
    expect((await register(f, headers, join(f.projectsRoot, 'alpha'))).statusCode).toBe(201);
    const view = (await f.app.inject({ url: '/api/v1/projects-folder', headers })).json<ProjectsFolderView>();
    expect(view.projects.find(entry => entry.name === 'alpha')?.registered_as).toBe('Projeto');
    expect(view.projects.find(entry => entry.name === 'beta')?.registered_as).toBeUndefined();
  });
  it('registers a folder whose GitHub remote cannot be found and names that repository in the prerequisite', async () => {
    const f = await fixture(); const headers = await session(f);
    f.inspectOrigin.mockImplementationOnce(async (input: { source: { location: string } }) => ({
      state: 'identified', source: { kind: 'local', location: input.source.location }, local: { root: input.source.location, headSha: 'a'.repeat(40), dirty: false },
      base: { branch: 'main', sha: 'a'.repeat(40), observedFrom: 'local' },
      remote: { name: 'origin', url: 'https://github.com/acme/sumiu', confirmed: false, repository: null, branch: null },
      diagnostics: [{ code: 'REMOTE_UNCONFIRMED', message: 'x', recovery: 'y' }], githubDiagnostics: [], retryAtMs: null, executionReady: false }));
    const response = await register(f, headers, join(f.projectsRoot, 'alpha'));
    expect(response.statusCode, response.body).toBe(201);
    const remote = response.json<ProjectDetail>().prerequisites.find(item => item.code === 'REMOTE_UNCONFIRMED');
    expect(remote?.message).toBe('O repositório acme/sumiu não foi encontrado no GitHub, ou a conta conectada não tem acesso a ele.');
  });
  it('keeps names that differ only by case apart and never folds them', async () => {
    const f = await fixture(); const headers = await session(f);
    mkdirSync(join(f.projectsRoot, 'ALPHA', '.git'), { recursive: true });
    const view = (await f.app.inject({ url: '/api/v1/projects-folder', headers })).json<ProjectsFolderView>();
    expect(view.projects.map(entry => entry.name)).toEqual(['ALPHA', 'alpha', 'beta']);
  });
});

describe('Pasta dos projetos not mounted or not writable', () => {
  it('reports a missing mount with a diagnostic, lists nothing and blocks the initial setup step', async () => {
    const f = await fixture({ folder: projectsFolderAt(join(tmpdir(), 'projetos-ausente'), { mounted: false }) }); const headers = await session(f);
    const view = (await f.app.inject({ url: '/api/v1/projects-folder', headers })).json<ProjectsFolderView>();
    expect(view).toMatchObject({ state: 'not_mounted', projects: [], diagnostic: { code: 'PROJECTS_FOLDER_NOT_MOUNTED' } });
    expect(view.diagnostic?.recovery).toContain('./projetos:/projetos');
    const settings = (await f.app.inject({ url: '/api/v1/settings', headers })).json<SettingsView>();
    expect(settings.projects_folder).toMatchObject({ state: 'not_mounted', diagnostic: { code: 'PROJECTS_FOLDER_NOT_MOUNTED' } });
    const rejected = await saveRoot(f, headers, join(tmpdir(), 'projetos-ausente'));
    expect(rejected.statusCode).toBe(409);
    expect(rejected.json()).toMatchObject({ code: 'PROJECTS_FOLDER_NOT_MOUNTED' });
    expect(f.storage.getSettings().projects_root).toBeNull();
  });
  it('does not count a plain directory as a mount, as the real mount lookup sees it', async () => {
    const f = await fixture({ folder: createProjectsFolder({ path: '/nonexistent-projetos-for-test' }) }); const headers = await session(f);
    expect((await f.app.inject({ url: '/api/v1/projects-folder', headers })).json<ProjectsFolderView>()).toMatchObject({ state: 'not_mounted', projects: [] });
    const plainPath = mkdtempSync(join(tmpdir(), 'factory-plain-folder-')); directories.push(plainPath);
    const plain = await fixture({ folder: createProjectsFolder({ path: plainPath }) });
    expect((await plain.app.inject({ url: '/api/v1/projects-folder', headers: await session(plain) })).json<ProjectsFolderView>().state).toBe('not_mounted');
  });
  it.skipIf(process.getuid?.() === 0)('reports a mounted folder the factory cannot write to', async () => {
    const f = await fixture(); const headers = await session(f);
    chmodSync(f.projectsRoot, 0o555);
    const view = (await f.app.inject({ url: '/api/v1/projects-folder', headers })).json<ProjectsFolderView>();
    expect(view).toMatchObject({ state: 'not_writable', projects: [], diagnostic: { code: 'PROJECTS_FOLDER_NOT_WRITABLE' } });
    expect((await saveRoot(f, headers, f.projectsRoot)).json()).toMatchObject({ code: 'PROJECTS_FOLDER_NOT_WRITABLE' });
    chmodSync(f.projectsRoot, 0o755);
  });
  it('confirms the fixed folder once it is ready', async () => {
    const f = await fixture(); const headers = await session(f);
    const saved = await saveRoot(f, headers, f.projectsRoot);
    expect(saved.statusCode).toBe(200);
    expect(saved.json<SettingsView>()).toMatchObject({ settings: { projects_root: f.projectsRoot }, projects_folder: { state: 'ready' } });
  });
});

describe('exact POSIX path comparisons', () => {
  it.each([
    ['a different case', (root: string) => `${root}/ALPHA`],
    ['a trailing slash', (root: string) => `${root}/alpha/`],
    ['a dot segment', (root: string) => `${root}/./alpha`],
    ['a parent segment', (root: string) => `${root}/alpha/../alpha`],
    ['a nested checkout', (root: string) => `${root}/alpha/nested`],
    ['the folder itself', (root: string) => root],
    ['a folder that is not a checkout', (root: string) => `${root}/Gamma`],
    ['a symlink to a checkout', (root: string) => `${root}/delta`],
    ['a Windows drive path', () => 'C:\\projetos\\alpha'],
    ['a path outside the folder', () => '/tmp/alpha'],
  ])('refuses to register %s', async (_label, locate) => {
    const f = await fixture(); const headers = await session(f);
    const response = await register(f, headers, locate(f.projectsRoot));
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'PROJECT_FOLDER_INVALID' });
    expect(f.inspectOrigin).not.toHaveBeenCalled();
    expect(f.storage.listProjects({}).items).toHaveLength(0);
  });
  it('registers the exact direct checkout, and a checkout whose `.git` is a file', async () => {
    const f = await fixture(); const headers = await session(f);
    for (const name of ['alpha', 'beta']) {
      const response = await register(f, headers, join(f.projectsRoot, name));
      expect(response.statusCode).toBe(201);
      expect(response.json<ProjectDetail>().project.source.location).toBe(join(f.projectsRoot, name));
    }
  });
  it.each([
    ['a trailing slash', (root: string) => `${root}/`],
    ['a parent segment', (root: string) => `${root}/../projetos`],
    ['a subfolder', (root: string) => `${root}/alpha`],
    ['a relative path', () => 'projetos'],
    ['a Windows drive path', () => 'C:\\projetos'],
    ['null', () => null],
  ])('keeps the folder fixed: projects_root as %s is not the folder', async (_label, locate) => {
    const f = await fixture(); const headers = await session(f);
    const response = await saveRoot(f, headers, locate(f.projectsRoot));
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'DIRECTORY_INVALID' });
    expect(f.storage.getSettings().projects_root).toBeNull();
  });
  it('treats a path that differs only by case as another folder for projects_root', async () => {
    const f = await fixture(); const headers = await session(f);
    const response = await saveRoot(f, headers, f.projectsRoot.toUpperCase());
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'DIRECTORY_INVALID' });
  });
});

describe('project folder that disappeared', () => {
  it('reads as "Pasta do projeto indisponível" in the list and in the detail, and recovers when the folder returns', async () => {
    const f = await fixture({ hostPath: '/home/aluno/projetos' }); const headers = await session(f);
    const location = join(f.projectsRoot, 'alpha');
    const id = (await register(f, headers, location)).json<ProjectDetail>().project.id;
    const read = async () => ({
      list: (await f.app.inject({ url: '/api/v1/projects', headers })).json<ProjectPage>().items[0]!,
      detail: (await f.app.inject({ url: `/api/v1/projects/${id}`, headers })).json<ProjectDetail>(),
    });
    let observed = await read();
    expect(observed.list.folder).toMatchObject({ container_path: location, host_path: '/home/aluno/projetos/alpha', available: true });
    expect(observed.list.prerequisites.map(item => item.code)).not.toContain('PROJECT_FOLDER_UNAVAILABLE');
    rmSync(location, { recursive: true });
    observed = await read();
    for (const project of [observed.list, observed.detail.project]) {
      expect(project.folder).toMatchObject({ available: false, container_path: location });
      expect(project.prerequisites).toContainEqual(expect.objectContaining({ code: 'PROJECT_FOLDER_UNAVAILABLE', message: 'Pasta do projeto indisponível' }));
    }
    expect(observed.detail.prerequisites.map(item => item.code)).toContain('PROJECT_FOLDER_UNAVAILABLE');
    mkdirSync(join(location, '.git'), { recursive: true });
    expect((await read()).list.folder?.available).toBe(true);
  });
  it('keeps a project registered outside the fixed folder unavailable instead of trusting its stored path', async () => {
    const f = await fixture(); const headers = await session(f);
    const id = (await register(f, headers, join(f.projectsRoot, 'alpha'))).json<ProjectDetail>().project.id;
    const outside = join(f.directory, 'elsewhere'); mkdirSync(join(outside, '.git'), { recursive: true });
    const current = f.storage.getConfiguration(id);
    const { id: _id, project_id: _project, revision: _revision, created_at_ms: _created, ...fields } = current.view.configuration;
    f.storage.saveConfiguration({ operationId: randomUUID(), projectId: id, expectedRevision: current.etag, body: { project_changes: { source: { kind: 'local', location: outside } } },
      configuration: { ...fields, source: { ...fields.source, location: outside } }, globalChanges: {} });
    const detail = (await f.app.inject({ url: `/api/v1/projects/${id}`, headers })).json<ProjectDetail>();
    expect(detail.project.folder).toMatchObject({ container_path: outside, available: false, host_path: null });
  });
});
