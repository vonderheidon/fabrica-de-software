import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GitHubBranch, GitHubQueryResult, GitHubRepository, OriginInspection, ProjectFolderInspection, ProjectImportView, ProjectPage, RepositoryReference, SessionResponse } from '#contracts';
import { createApp } from '../../apps/controller/src/http/app.js';
import { projectsFolderAt } from '../fixtures/projects-folder.js';
import { fakeMattPlugin, mattTemplates } from '../fixtures/matt-plugin.js';
import { createGitHub, type GitHubContext } from '../../apps/controller/src/modules/github/index.js';
import type { GhRunner } from '../../apps/controller/src/modules/github/transport.js';
import { appForTest, layered, withWorkspaces } from '../fixtures/composition.js';
import { openStorage } from '../../apps/controller/src/modules/storage/index.js';
import { createProjectFolderWorkspace } from '../../apps/controller/src/modules/workspaces/project-folder.js';
import type { GitReader } from '../../apps/controller/src/modules/workspaces/git.js';

// A scripted Git (no subprocess in the default suite) plays both the work tree and "GitHub": a clone writes a marker `.git` into the real directory.
interface Repo { id: string; owner: string; name: string; branches: string[]; archived?: boolean }
const repos: Repo[] = [
  { id: 'REPO_1', owner: 'acme', name: 'widgets', branches: ['main', 'develop'] },
  { id: 'REPO_2', owner: 'acme', name: 'other', branches: ['main'] },
  { id: 'REPO_3', owner: 'acme', name: 'archived', branches: ['main'], archived: true },
];
const urlOf = (repo: Repo) => `https://github.com/${repo.owner}/${repo.name}`;
const find = (reference: RepositoryReference) => repos.find(repo => repo.owner === reference.owner && repo.name === reference.name);
const repoForUrl = (url: string) => repos.find(repo => urlOf(repo) === url);
const sha = 'a'.repeat(40);
const complete = <T>(data: T): GitHubQueryResult<T> => ({ state: 'complete', data, diagnostics: [], retryAtMs: null });
const missing = <T>(): GitHubQueryResult<T> => ({ state: 'inaccessible', data: null, diagnostics: [], retryAtMs: null });
const repositoryOf = (repo: Repo): GitHubRepository => ({ id: repo.id, owner: { id: `OWNER_${repo.owner}`, login: repo.owner }, name: repo.name, url: urlOf(repo),
  defaultBranch: 'main', isArchived: repo.archived === true, isPrivate: true });

interface RecordedCommit { sha: string; branch: string; message: string; files: string[] }
interface Marker {
  url: string; head: string | null; branches: string[];
  baseFiles?: Record<string, string>;
  localHeads?: Record<string, string>;
  remoteHeads?: Record<string, string>;
  commits?: RecordedCommit[];
  /** Porcelain entries `git status` reports for the paths asked about. */
  dirty?: string[];
}
const markerPath = (directory: string) => join(directory, '.git', 'fake.json');
function writeMarker(directory: string, marker: Marker): void {
  const localHeads = marker.localHeads ?? Object.fromEntries(marker.branches.map(b => [b, sha]));
  const remoteHeads = marker.remoteHeads ?? Object.fromEntries(marker.branches.map(b => [b, sha]));
  const normalized: Marker = { baseFiles: {}, commits: [], ...marker, localHeads, remoteHeads };
  mkdirSync(join(directory, '.git'), { recursive: true });
  writeFileSync(markerPath(directory), JSON.stringify(normalized));
}
function readMarker(directory: string): Marker | null {
  try { return JSON.parse(readFileSync(markerPath(directory), 'utf8')) as Marker; } catch { return null; }
}

interface SimProjectInput {
  id: string;
  number: number;
  title: string;
  closed?: boolean;
  ownerId?: string;
  ownerLogin?: string;
  repositories?: string[];
  fields?: Array<{ id: string; name: string; options: Array<{ id: string; name: string }> }>;
  views?: Array<{ id: string; name: string; layout: string; visibleFieldIds: string[] }>;
}
interface GitBehavior {
  clone: 'ok' | 'fail' | 'block';
  clones: number;
  release: () => void;
  unconfirmed: boolean;
  remoteFiles?: Record<string, string>;
  remoteLabels?: string[];
  remoteProjects?: SimProjectInput[];
  blockLabelAfter?: number;
  blockedLabels?: number;
  releaseLabels?: () => void;
  blockCreateBoard?: boolean;
  boardCreatedInFlight?: boolean;
  releaseBoard?: () => void;
}
function createBehavior(): GitBehavior { return { clone: 'ok', clones: 0, release: () => {}, unconfirmed: false }; }
const ghResponse = (data: unknown) => ({ exitCode: 0, stdout: `HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n\r\n${JSON.stringify({ data })}` });
function createGhSimulator(behavior: GitBehavior) {
  let currentBehavior = behavior;
  const setBehavior = (next: GitBehavior) => { currentBehavior = next; };
  const labels = new Map<string, Set<string>>([['REPO_1', new Set(behavior.remoteLabels ?? [])], ['REPO_2', new Set()]]);
  const createdLabels: Array<{ repositoryId: string; name: string; color: string; description: string }> = [];
  const projects = new Map<string, SimProjectInput & { createdAt: string; url: string; ownerId: string; ownerLogin: string; closed: boolean; repositories: string[]; fields: Array<{ id: string; name: string; options: Array<{ id: string; name: string }> }>; views: Array<{ id: string; name: string; layout: string; visibleFieldIds: string[] }> }>();
  const createdBoards: string[] = [];
  const nowIso = new Date().toISOString();
  for (const p of behavior.remoteProjects ?? []) {
    const ownerId = p.ownerId ?? 'OWNER_acme';
    const ownerLogin = p.ownerLogin ?? 'acme';
    projects.set(p.id, {
      ...p, ownerId, ownerLogin, closed: p.closed === true, url: `https://github.com/orgs/${ownerLogin}/projects/${p.number}`,
      createdAt: nowIso, repositories: [...(p.repositories ?? ['REPO_1'])],
      fields: p.fields ? structuredClone(p.fields) : [], views: p.views ? structuredClone(p.views) : [],
    });
  }
  const runner: GhRunner = async (input, onSend) => {
    const body = JSON.parse(input) as { query?: string; variables?: Record<string, unknown> };
    const query = body.query ?? '';
    const variables = body.variables ?? {};
    if (query.includes('FactoryRepositoryLabels')) {
      const repoId = String(variables.id ?? 'REPO_1');
      if (!labels.has(repoId)) labels.set(repoId, new Set(currentBehavior.remoteLabels ?? []));
      const nodes = [...(labels.get(repoId) ?? [])].map(name => ({ name }));
      return ghResponse({ viewer: { id: 'ACCOUNT_test' }, node: { id: repoId, labels: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } } });
    }
    if (query.includes('FactoryCreateLabel')) {
      onSend?.();
      const inp = (variables.input ?? {}) as { repositoryId: string; name: string; color: string; description: string; clientMutationId?: string };
      const set = labels.get(inp.repositoryId) ?? new Set<string>();
      set.add(inp.name);
      labels.set(inp.repositoryId, set);
      createdLabels.push({ repositoryId: inp.repositoryId, name: inp.name, color: inp.color, description: inp.description });
      if (currentBehavior.blockLabelAfter !== undefined && createdLabels.length >= currentBehavior.blockLabelAfter) {
        currentBehavior.blockedLabels = createdLabels.length;
        await new Promise<void>(resolve => { currentBehavior.releaseLabels = resolve; });
      }
      return ghResponse({ createLabel: { clientMutationId: inp.clientMutationId ?? null, label: { id: `LBL_${inp.name}`, name: inp.name } } });
    }
    if (query.includes('FactoryRepositoryProjects')) {
      const repoId = String(variables.id ?? '');
      const nodes = [...projects.values()]
        .filter(p => p.repositories.includes(repoId))
        .map(p => ({ id: p.id, number: p.number, title: p.title, url: p.url, closed: p.closed,
          owner: { __typename: 'Organization', id: p.ownerId, login: p.ownerLogin } }));
      return ghResponse({ node: { id: repoId, projectsV2: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } } });
    }
    if (query.includes('FactoryCreationBoards')) {
      const ownerId = String(variables.id ?? 'OWNER_acme');
      const nodes = [...projects.values()]
        .filter(p => p.ownerId === ownerId)
        .map(p => ({ id: p.id, title: p.title, createdAt: p.createdAt, owner: { id: p.ownerId } }));
      return ghResponse({ viewer: { id: 'ACCOUNT_test' }, node: { __typename: 'Organization', id: ownerId, login: 'acme',
        projectsV2: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } } });
    }
    if (query.includes('FactoryCreateBoard')) {
      onSend?.();
      const inp = (variables.input ?? {}) as { ownerId: string; title: string; clientMutationId?: string };
      const number = projects.size + 1;
      const id = `PVT_${number}`;
      projects.set(id, { id, number, title: inp.title, closed: false, ownerId: inp.ownerId, ownerLogin: 'acme',
        url: `https://github.com/orgs/acme/projects/${number}`, createdAt: new Date().toISOString(),
        repositories: [], fields: [], views: [] });
      createdBoards.push(id);
      if (currentBehavior.blockCreateBoard) {
        currentBehavior.boardCreatedInFlight = true;
        await new Promise<void>(resolve => { currentBehavior.releaseBoard = resolve; });
      }
      return ghResponse({ createProjectV2: { clientMutationId: inp.clientMutationId ?? null, projectV2: { id } } });
    }
    if (query.includes('FactoryCreateStatus')) {
      onSend?.();
      const inp = (variables.input ?? {}) as { projectId: string; name: string; singleSelectOptions: Array<{ name: string }>; clientMutationId?: string };
      const p = projects.get(inp.projectId)!;
      const field = { id: `FIELD_${p.id}_STATUS`, name: inp.name,
        options: inp.singleSelectOptions.map((o, idx) => ({ id: `OPT_${p.id}_${idx}`, name: o.name })) };
      p.fields.push(field);
      return ghResponse({ createProjectV2Field: { clientMutationId: inp.clientMutationId ?? null, projectV2Field: field } });
    }
    if (query.includes('FactoryUpdateStatus')) {
      onSend?.();
      const inp = (variables.input ?? {}) as { fieldId: string; singleSelectOptions: Array<{ id?: string; name: string }>; clientMutationId?: string };
      const p = [...projects.values()].find(candidate => candidate.fields.some(f => f.id === inp.fieldId))!;
      const field = p.fields.find(f => f.id === inp.fieldId)!;
      field.options = inp.singleSelectOptions.map((o, idx) => ({ id: o.id ?? `OPT_${p.id}_${idx}`, name: o.name }));
      return ghResponse({ updateProjectV2Field: { clientMutationId: inp.clientMutationId ?? null, projectV2Field: field } });
    }
    if (query.includes('FactoryLinkBoardRepository')) {
      onSend?.();
      const inp = (variables.input ?? {}) as { projectId: string; repositoryId: string; clientMutationId?: string };
      const p = projects.get(inp.projectId)!;
      if (!p.repositories.includes(inp.repositoryId)) p.repositories.push(inp.repositoryId);
      return ghResponse({ linkProjectV2ToRepository: { clientMutationId: inp.clientMutationId ?? null, repository: { id: inp.repositoryId } } });
    }
    if (query.includes('FactoryCreateKanbanView')) {
      onSend?.();
      const inp = (variables.input ?? {}) as { projectId: string; name: string; layout: string; configuration: { visibleFieldIds: string[] }; clientMutationId?: string };
      const p = projects.get(inp.projectId)!;
      const view = { id: `VIEW_${p.id}_KANBAN`, name: inp.name, layout: inp.layout, visibleFieldIds: inp.configuration.visibleFieldIds };
      p.views.push(view);
      return ghResponse({ createProjectV2View: { clientMutationId: inp.clientMutationId ?? null, projectV2View: { id: view.id, name: view.name, layout: view.layout } } });
    }
    if (query.includes('FactoryCreationBoardSnapshot')) {
      const id = String(variables.id ?? '');
      const p = projects.get(id);
      if (!p) return ghResponse({ viewer: { id: 'ACCOUNT_test' }, node: null });
      const statusField = p.fields.find(f => f.name === 'Status');
      const mapFieldRef = (fid: string) => {
        const f = p.fields.find(candidate => candidate.id === fid);
        return f ? { __typename: 'ProjectV2SingleSelectField', id: f.id, options: f.options } : { __typename: 'ProjectV2Field', id: fid };
      };
      return ghResponse({
        viewer: { id: 'ACCOUNT_test' },
        node: {
          __typename: 'ProjectV2', id: p.id, title: p.title, url: p.url, closed: p.closed, createdAt: p.createdAt,
          owner: { __typename: 'Organization', id: p.ownerId, login: p.ownerLogin },
          repositories: { nodes: p.repositories.map(rid => ({ id: rid })), pageInfo: { hasNextPage: false, endCursor: null } },
          fields: { nodes: p.fields.map(f => ({ __typename: 'ProjectV2SingleSelectField', id: f.id, name: f.name, options: f.options })), pageInfo: { hasNextPage: false, endCursor: null } },
          views: {
            nodes: p.views.map(v => ({
              id: v.id, name: v.name, layout: v.layout, createdAt: p.createdAt,
              configuration: { visibleFields: { nodes: v.visibleFieldIds.map(mapFieldRef), pageInfo: { hasNextPage: false, endCursor: null } } },
              verticalGroupByFields: { nodes: statusField && v.visibleFieldIds.includes(statusField.id) ? [mapFieldRef(statusField.id)] : [], pageInfo: { hasNextPage: false, endCursor: null } },
            })),
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      });
    }
    if (query.includes('FactoryProjectFields')) {
      const id = String(variables.id ?? '');
      const p = projects.get(id);
      return ghResponse({
        node: p ? {
          fields: {
            nodes: p.fields.map(f => ({ __typename: 'ProjectV2SingleSelectField', id: f.id, name: f.name, options: f.options })),
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        } : null,
      });
    }
    if (query.includes('FactoryProject(') || query.includes('FactoryProject(') || /query\s+FactoryProject\b/.test(query)) {
      const id = String(variables.id ?? '');
      const p = projects.get(id);
      return ghResponse({
        node: p ? {
          __typename: 'ProjectV2', id: p.id, number: p.number, title: p.title, url: p.url, closed: p.closed,
          owner: { __typename: 'Organization', id: p.ownerId, login: p.ownerLogin },
        } : null,
      });
    }
    throw new Error(`unscripted gh graphql: ${query.slice(0, 80)}`);
  };
  return { runner, setBehavior, createdLabels, labels, projects, createdBoards };
}
const exit1 = { exitCode: 1, stdout: '' };
const output = (stdout: string) => ({ exitCode: 0, stdout });
function createGit(behavior: GitBehavior): GitReader {
  return async (cwd, args, _input) => {
    const marker = readMarker(cwd);
    if (args.includes('clone')) {
      behavior.clones += 1;
      const url = args[args.indexOf('--') + 1] ?? '';
      const base = args[args.indexOf('--branch') + 1] ?? '';
      if (behavior.clone === 'fail') { writeFileSync(join(cwd, 'partial.txt'), 'x'); return { exitCode: 128, stdout: '' }; }
      if (behavior.clone === 'block') {
        writeFileSync(join(cwd, 'partial.txt'), 'x');
        await new Promise<void>(resolve => { behavior.release = resolve; });
        return output('');
      }
      const baseFiles = { ...(behavior.remoteFiles ?? {}) };
      for (const [rel, content] of Object.entries(baseFiles)) {
        const target = join(cwd, rel);
        mkdirSync(join(target, '..'), { recursive: true });
        writeFileSync(target, content, 'utf8');
      }
      writeMarker(cwd, { url, head: base, branches: repoForUrl(url)?.branches ?? [base], baseFiles });
      return output('');
    }
    if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return marker ? output(`${cwd}\n`) : { exitCode: 128, stdout: '' };
    if (args[0] === 'config' && args.includes('--get-all')) return marker ? output(`${marker.url}\0`) : exit1;
    if (args[0] === 'config' && args.includes('--get-regexp')) return exit1;
    if (args[0] === 'config' && args.includes('--get')) return exit1;
    if (args[0] === 'rev-parse' && args.includes('--verify')) {
      const target = args.at(-1) ?? '';
      const localBranch = /^refs\/heads\/(.+)\^\{commit\}$/.exec(target)?.[1];
      if (localBranch) return marker && marker.branches.includes(localBranch) ? output(`${marker.localHeads?.[localBranch] ?? sha}\n`) : exit1;
      const remoteBranch = /^refs\/remotes\/origin\/(.+)\^\{commit\}$/.exec(target)?.[1];
      if (remoteBranch) return marker && marker.branches.includes(remoteBranch) ? output(`${marker.remoteHeads?.[remoteBranch] ?? sha}\n`) : exit1;
      return exit1;
    }
    if (args[0] === 'symbolic-ref') {
      if (!marker?.head) return exit1;
      return output(args.includes('--short') ? `${marker.head}\n` : `refs/heads/${marker.head}\n`);
    }
    if (args[0] === 'ls-tree' && args.includes('--name-only')) {
      if (!marker) return { exitCode: 128, stdout: '' };
      const prefix = args.at(-1) ?? '';
      const matches = Object.keys(marker.baseFiles ?? {}).filter(key => key.startsWith(prefix));
      return output(matches.length ? `${matches.join('\n')}\n` : '');
    }
    if (args[0] === 'show') {
      if (!marker) return { exitCode: 128, stdout: '' };
      const spec = args.at(-1) ?? '';
      const sep = spec.indexOf(':');
      const filePath = sep === -1 ? '' : spec.slice(sep + 1);
      const content = marker.baseFiles?.[filePath];
      return content === undefined ? { exitCode: 128, stdout: '' } : output(content);
    }
    if (args[0] === 'status') return marker ? output((marker.dirty ?? []).map(entry => `${entry}\0`).join('')) : { exitCode: 128, stdout: '' };
    if (args[0] === 'add') return marker ? output('') : { exitCode: 128, stdout: '' };
    if (args.includes('commit')) {
      if (!marker || !marker.head) return { exitCode: 128, stdout: '' };
      const sep = args.indexOf('--');
      const files = sep === -1 ? [] : args.slice(sep + 1);
      const messageIndex = args.indexOf('-m');
      const message = messageIndex === -1 ? '' : (args[messageIndex + 1] ?? '');
      const baseFiles = { ...(marker.baseFiles ?? {}) };
      for (const rel of files) baseFiles[rel] = readFileSync(join(cwd, rel), 'utf8');
      const commits = [...(marker.commits ?? [])];
      const nextSha = `${'b'.repeat(32)}${String(commits.length + 1).padStart(8, '0')}`;
      commits.push({ sha: nextSha, branch: marker.head, message, files });
      writeMarker(cwd, {
        ...marker,
        baseFiles,
        localHeads: { ...(marker.localHeads ?? {}), [marker.head]: nextSha },
        commits,
      });
      return output('');
    }
    if (args[0] === 'rev-list' && args.includes('--count')) {
      if (!marker) return exit1;
      const range = args.at(-1) ?? '';
      const match = /^refs\/remotes\/origin\/(.+)\.\.refs\/heads\/(.+)$/.exec(range);
      if (!match || match[1] !== match[2]) return exit1;
      const branch = match[1]!;
      const ahead = (marker.localHeads?.[branch] ?? sha) !== (marker.remoteHeads?.[branch] ?? sha)
        ? (marker.commits ?? []).filter(c => c.branch === branch).length || 1
        : 0;
      return output(`${ahead}\n`);
    }
    if (args[0] === 'rev-parse' && args[1] === '--git-dir') return marker ? output(`${join(cwd, '.git')}\n`) : { exitCode: 128, stdout: '' };
    if (args[0] === 'read-tree') return marker ? output('') : { exitCode: 128, stdout: '' };
    if (args[0] === 'hash-object') {
      const content = typeof _input?.input === 'string' ? _input.input : _input?.input?.toString('utf8') ?? '';
      const blobMap = (marker as Marker & { stagedBlobs?: Record<string, string> }).stagedBlobs ?? {};
      const blobSha = `${'d'.repeat(32)}${String(Object.keys(blobMap).length + 1).padStart(8, '0')}`;
      blobMap[blobSha] = content;
      if (marker) writeMarker(cwd, { ...marker, ...( { stagedBlobs: blobMap } as Record<string, unknown>) });
      return output(`${blobSha}\n`);
    }
    if (args[0] === 'update-index') {
      const cacheInfo = args.at(-1) ?? '';
      const [, blobSha, filePath] = cacheInfo.split(',');
      const m = marker as Marker & { stagedBlobs?: Record<string, string>; stagedPaths?: Record<string, string> };
      if (m && blobSha && filePath) {
        const stagedPaths = { ...(m.stagedPaths ?? {}), [filePath]: m.stagedBlobs?.[blobSha] ?? '' };
        writeMarker(cwd, { ...m, ...({ stagedPaths } as Record<string, unknown>) });
      }
      return output('');
    }
    if (args[0] === 'write-tree') return output(`${'e'.repeat(40)}\n`);
    if (args.includes('commit-tree')) {
      if (!marker) return { exitCode: 128, stdout: '' };
      const commits = [...(marker.commits ?? [])];
      const nextSha = `${'b'.repeat(32)}${String(commits.length + 1).padStart(8, '0')}`;
      return output(`${nextSha}\n`);
    }
    if (args[0] === 'update-ref') {
      if (!marker) return { exitCode: 128, stdout: '' };
      const ref = args[1] ?? '';
      const commitSha = args[2] ?? '';
      const branch = ref.replace(/^refs\/heads\//, '');
      const m = marker as Marker & { stagedPaths?: Record<string, string> };
      const baseFiles = { ...(marker.baseFiles ?? {}), ...(m.stagedPaths ?? {}) };
      const commits = [...(marker.commits ?? []), { sha: commitSha, branch, message: 'setup', files: Object.keys(m.stagedPaths ?? {}) }];
      writeMarker(cwd, {
        url: marker.url, head: marker.head, branches: marker.branches,
        baseFiles, localHeads: { ...(marker.localHeads ?? {}), [branch]: commitSha },
        ...(marker.remoteHeads ? { remoteHeads: marker.remoteHeads } : {}), commits,
      });
      return output('');
    }
    throw new Error(`unscripted git ${args.join(' ')}`);
  };
}

const unused = vi.fn(async () => { throw new Error('unused in this suite'); });
const github = {
  getRepository: vi.fn(async (reference: RepositoryReference) => { const repo = find(reference); return repo ? complete(repositoryOf(repo)) : missing<GitHubRepository>(); }),
  resolveBranch: vi.fn(async (reference: RepositoryReference, branch: string) => {
    const repo = find(reference);
    return repo?.branches.includes(branch) ? complete<GitHubBranch>({ repositoryId: repo.id, name: branch, sha })
      : { state: 'inaccessible', data: null, diagnostics: [{ code: 'BRANCH_NOT_FOUND', message: 'Branch not found.', recovery: 'Choose an existing branch.' }], retryAtMs: null } satisfies GitHubQueryResult<GitHubBranch>;
  }),
  getIdentity: vi.fn(async () => complete({ id: 'ACCOUNT_test', login: 'test-user' })),
  getProjectOwner: unused, listProjects: unused, listProjectItems: unused, getIssueContextById: unused,
};
const githubSetup = {
  observeExecutable: vi.fn(async () => ({ state: 'not_found' as const, path: null, version: null, diagnostics: [] })),
  getAuthenticationAccounts: vi.fn(),
};

function createInspectOrigin(behavior: GitBehavior) {
  return async (input: { source: { location: string }; baseBranch: string }): Promise<OriginInspection> => {
    const marker = readMarker(input.source.location);
    const repo = marker ? repoForUrl(marker.url) : undefined;
    const confirmed = repo !== undefined && !behavior.unconfirmed;
    return { state: 'identified', source: { kind: 'local', location: input.source.location },
      local: { root: input.source.location, headSha: sha, dirty: false }, base: { branch: input.baseBranch, sha, observedFrom: 'local' },
      remote: confirmed ? { name: 'origin', url: urlOf(repo), confirmed: true, repository: repositoryOf(repo), branch: { repositoryId: repo.id, name: input.baseBranch, sha } } : null,
      diagnostics: confirmed ? [] : [{ code: 'REMOTE_MISSING', message: 'No remote.', recovery: 'Configure remote.' }],
      githubDiagnostics: [], retryAtMs: null, executionReady: false };
  };
}

const directories: string[] = [];
const resources: { close(): unknown }[] = [];
const host = '127.0.0.1:4310';
const bootstrap = { host, origin: `http://${host}`, 'content-type': 'application/json', 'x-factory-client': 'web' };
type App = ReturnType<typeof createApp>;

async function launch(
  directory: string,
  behavior: GitBehavior,
  options: { pluginsDirectory?: string; ghSim?: ReturnType<typeof createGhSimulator> } = {},
) {
  const storage = openStorage({ dataDirectory: directory, busyTimeoutMs: 25 });
  const git = createGit(behavior);
  const ghSim = options.ghSim ?? createGhSimulator(behavior);
  ghSim.setBehavior(behavior);
  const pluginsDirectory = options.pluginsDirectory ?? fakeMattPlugin(directory);
  // One complete GitHub client: the real one with the repository reads and the setup reads of this suite on top. `projectImports` and `projects`
  // receive this same client from the composition, so there is no second `githubSetup` and no fallback to a real adapter.
  const context: GitHubContext = { kind: 'gh_config', cwd: directory, executable: '/usr/local/bin/gh' };
  const realGitHub = createGitHub({ context, runnerFactory: () => ghSim.runner, scaffoldAuthorization: { kind: 'confirmed_plan' } });
  const client = layered(realGitHub, github, githubSetup);
  const workspaces = { ...createProjectFolderWorkspace(github, git), inspectOrigin: createInspectOrigin(behavior) };
  const app = await appForTest({ directory, storage, ports: { github: client }, environment: { FABRICA_OMP_PLUGINS_DIR: pluginsDirectory },
    overrides: { workspaces: withWorkspaces(workspaces, { dataDirectory: directory, projectStorage: storage, github: client }),
      projectsFolder: projectsFolderAt(join(directory, 'projects')) } });
  resources.push(app);
  return { app, storage, pluginsDirectory, ghSim };
}
async function login(app: App) {
  const response = await app.inject({ method: 'POST', url: '/api/v1/session', headers: bootstrap, payload: {} });
  expect(response.statusCode).toBe(200);
  return { ...bootstrap, cookie: String(response.headers['set-cookie']).split(';')[0]!, 'x-csrf-token': response.json<SessionResponse>().csrf_token };
}
async function setup(options: { projectsRoot?: boolean; remoteFiles?: Record<string, string>; remoteLabels?: string[]; remoteProjects?: SimProjectInput[] } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'factory-imports-')); directories.push(directory);
  const root = join(directory, 'projects'); mkdirSync(root);
  const behavior = createBehavior();
  if (options.remoteFiles) behavior.remoteFiles = options.remoteFiles;
  if (options.remoteLabels) behavior.remoteLabels = options.remoteLabels;
  if (options.remoteProjects) behavior.remoteProjects = options.remoteProjects;
  const { app, storage, ghSim } = await launch(directory, behavior);
  if (options.projectsRoot !== false) {
    const settings = storage.getGlobalConfiguration(); const changes = { projects_root: root };
    storage.saveSettings({ operationId: randomUUID(), expectedRevision: settings.etag, body: { changes }, changes });
  }
  return { directory, root, behavior, app, storage, ghSim, headers: await login(app) };
}
type Fixture = Awaited<ReturnType<typeof setup>>;

const request = (name: string, folder: string, extra: Record<string, unknown> = {}) => ({ name, repository_url: 'https://github.com/acme/widgets', folder_name: folder, ...extra });
const postImport = (f: Fixture, body: unknown, key = randomUUID()) => f.app.inject({ method: 'POST', url: '/api/v1/projects/imports', headers: { ...f.headers, 'idempotency-key': key }, payload: body as object });
async function settle(app: App, headers: Record<string, string>, id: string): Promise<ProjectImportView> {
  let view: ProjectImportView | undefined;
  await vi.waitFor(async () => {
    const response = await app.inject({ method: 'GET', url: `/api/v1/projects/imports/${id}`, headers });
    view = response.json<ProjectImportView>();
    expect(['completed', 'failed']).toContain(view.state);
  }, { timeout: 5000, interval: 25 });
  return view!;
}
async function runImport(f: Fixture, body: unknown): Promise<ProjectImportView> {
  const response = await postImport(f, body);
  expect(response.statusCode).toBe(202);
  return settle(f.app, f.headers, response.json<{ resource: { type: string; id: string } }>().resource.id);
}
async function projectCount(f: Fixture): Promise<number> {
  return (await f.app.inject({ method: 'GET', url: '/api/v1/projects', headers: f.headers })).json<ProjectPage>().items.length;
}

afterEach(async () => {
  for (const resource of resources.splice(0).reverse()) await resource.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  vi.clearAllMocks();
});

describe('registration by GitHub URL clones into the Pasta do projeto', () => {
  it('clones into the suggested folder and registers the project from the clone', async () => {
    const f = await setup();
    const response = await postImport(f, request('Widgets', 'widgets'));
    expect(response.statusCode).toBe(202);
    const accepted = response.json<{ operation_id: string; resource: { type: string; id: string } }>();
    expect(accepted.resource.type).toBe('project_import');
    const view = await settle(f.app, f.headers, accepted.resource.id);
    expect(view).toMatchObject({ state: 'completed', adopted: false, repository_id: 'REPO_1', base_branch: 'main', cleanup: 'not_needed', diagnostic: null,
      destination: join(f.root, 'widgets'), repository_url: 'https://github.com/acme/widgets' });
    expect(view.steps.map(step => step.state)).toEqual(['confirmed', 'confirmed', 'confirmed', 'confirmed', 'confirmed', 'confirmed']);
    expect(readMarker(join(f.root, 'widgets'))).toMatchObject({ url: 'https://github.com/acme/widgets', head: 'main' });
    const source = f.storage.getConfiguration(view.project_id!).view.configuration.source;
    expect(source).toMatchObject({ kind: 'local', location: join(f.root, 'widgets'), repository_id: 'REPO_1', repository_url: 'https://github.com/acme/widgets' });
    const operation = await f.app.inject({ method: 'GET', url: `/api/v1/operations/${accepted.operation_id}`, headers: f.headers });
    expect(operation.json<{ state: string }>().state).toBe('succeeded');
    const etag = (await f.app.inject({ method: 'GET', url: `/api/v1/projects/imports/${view.id}`, headers: f.headers })).headers.etag;
    expect(etag).toBe(`"project-import:${view.id}:${view.revision}"`);
  });

  it('clones into an edited folder name on the chosen base branch', async () => {
    const f = await setup();
    const view = await runImport(f, request('Widgets', 'my-widgets', { base_branch: 'develop' }));
    expect(view).toMatchObject({ state: 'completed', base_branch: 'develop', destination: join(f.root, 'my-widgets') });
    expect(readMarker(join(f.root, 'my-widgets'))).toMatchObject({ head: 'develop' });
  });

  it('adopts an existing clone of the same repository without cloning again', async () => {
    const f = await setup();
    writeMarker(join(f.root, 'widgets'), { url: 'https://github.com/acme/widgets', head: 'main', branches: ['main'] });
    const view = await runImport(f, request('Widgets', 'widgets'));
    expect(view).toMatchObject({ state: 'completed', adopted: true });
    expect(view.steps.find(step => step.step === 'clone')?.state).toBe('skipped');
    expect(f.behavior.clones).toBe(0);
    expect(f.storage.getConfiguration(view.project_id!).view.configuration.source.repository_id).toBe('REPO_1');
  });

  it('adopts an existing clone checked out on another branch as long as the base branch exists locally', async () => {
    const f = await setup();
    writeMarker(join(f.root, 'widgets'), { url: 'https://github.com/acme/widgets', head: 'develop', branches: ['main', 'develop'] });
    expect(await runImport(f, request('Widgets', 'widgets'))).toMatchObject({ state: 'completed', adopted: true });
  });

  it('does not write the setup over uncommitted edits of an adopted clone on the base branch: the import stops with a diagnostic and the edit stays', async () => {
    const f = await setup();
    const folder = join(f.root, 'widgets');
    writeMarker(folder, { url: 'https://github.com/acme/widgets', head: 'main', branches: ['main'], baseFiles: { 'CLAUDE.md': '# Meu projeto\n' }, dirty: [' M CLAUDE.md'] });
    writeFileSync(join(folder, 'CLAUDE.md'), '# Meu projeto\n\nEdição ainda não commitada.\n', 'utf8');
    const view = await runImport(f, request('Widgets', 'widgets'));
    expect(view).toMatchObject({ state: 'failed', diagnostic: 'IMPORT_SETUP_WORKTREE_DIRTY' });
    expect(readFileSync(join(folder, 'CLAUDE.md'), 'utf8')).toBe('# Meu projeto\n\nEdição ainda não commitada.\n');
    expect(readMarker(folder)?.commits ?? []).toEqual([]);
    expect(f.ghSim.createdLabels).toEqual([]);
  });

  it('blocks a destination with other content and never touches it', async () => {
    const f = await setup();
    mkdirSync(join(f.root, 'widgets')); writeFileSync(join(f.root, 'widgets', 'notes.txt'), 'mine');
    const view = await runImport(f, request('Widgets', 'widgets'));
    expect(view).toMatchObject({ state: 'failed', diagnostic: 'IMPORT_DESTINATION_OCCUPIED', cleanup: 'not_needed' });
    expect(readdirSync(join(f.root, 'widgets'))).toEqual(['notes.txt']);
    expect(await projectCount(f)).toBe(0);
  });

  it("blocks a destination that is another repository's clone", async () => {
    const f = await setup();
    writeMarker(join(f.root, 'widgets'), { url: 'https://github.com/acme/other', head: 'main', branches: ['main'] });
    const view = await runImport(f, request('Widgets', 'widgets'));
    expect(view).toMatchObject({ state: 'failed', diagnostic: 'IMPORT_DESTINATION_OCCUPIED' });
    expect(readMarker(join(f.root, 'widgets'))?.url).toBe('https://github.com/acme/other');
  });

  it('fails before creating anything when the base branch does not exist on GitHub', async () => {
    const f = await setup();
    const view = await runImport(f, request('Widgets', 'widgets', { base_branch: 'nope' }));
    expect(view).toMatchObject({ state: 'failed', diagnostic: 'IMPORT_BASE_BRANCH_NOT_FOUND', cleanup: 'not_needed' });
    expect(existsSync(join(f.root, 'widgets'))).toBe(false);
    expect(f.behavior.clones).toBe(0);
  });

  it('fails for an unknown or archived repository', async () => {
    const f = await setup();
    expect(await runImport(f, { ...request('Ghost', 'ghost'), repository_url: 'https://github.com/acme/ghost' })).toMatchObject({ state: 'failed', diagnostic: 'IMPORT_REPOSITORY_UNAVAILABLE' });
    expect(await runImport(f, { ...request('Old', 'old'), repository_url: 'https://github.com/acme/archived' })).toMatchObject({ state: 'failed', diagnostic: 'REPOSITORY_ARCHIVED' });
    expect(readdirSync(f.root)).toEqual([]);
  });
});

describe('atomicity and cleanup', () => {
  it('removes only the folder it created after a failed clone', async () => {
    const f = await setup();
    f.behavior.clone = 'fail';
    const view = await runImport(f, request('Widgets', 'widgets'));
    expect(view).toMatchObject({ state: 'failed', diagnostic: 'IMPORT_CLONE_FAILED', cleanup: 'removed', project_id: null });
    expect(existsSync(join(f.root, 'widgets'))).toBe(false);
    expect(await projectCount(f)).toBe(0);
  });

  it('keeps a pre-existing empty folder after a failed clone', async () => {
    const f = await setup();
    mkdirSync(join(f.root, 'widgets'));
    f.behavior.clone = 'fail';
    const view = await runImport(f, request('Widgets', 'widgets'));
    expect(view).toMatchObject({ state: 'failed', diagnostic: 'IMPORT_CLONE_FAILED', cleanup: 'not_needed' });
    expect(existsSync(join(f.root, 'widgets'))).toBe(true);
  });

  it('leaves no project and no folder when registration fails after the clone', async () => {
    const f = await setup();
    f.behavior.unconfirmed = true;
    const view = await runImport(f, request('Widgets', 'widgets'));
    expect(view).toMatchObject({ state: 'failed', diagnostic: 'IMPORT_REGISTRATION_FAILED', cleanup: 'removed', project_id: null });
    expect(existsSync(join(f.root, 'widgets'))).toBe(false);
    expect(await projectCount(f)).toBe(0);
  });

  it('never removes an adopted folder when registration fails', async () => {
    const f = await setup();
    writeMarker(join(f.root, 'widgets'), { url: 'https://github.com/acme/widgets', head: 'main', branches: ['main'] });
    f.behavior.unconfirmed = true;
    const view = await runImport(f, request('Widgets', 'widgets'));
    expect(view).toMatchObject({ state: 'failed', diagnostic: 'IMPORT_REGISTRATION_FAILED', cleanup: 'not_needed' });
    expect(readMarker(join(f.root, 'widgets'))).not.toBeNull();
  });

  it('treats an already removed created folder as cleaned', async () => {
    const { removeCreatedProjectFolder } = createProjectFolderWorkspace(github, createGit(createBehavior()));
    await expect(removeCreatedProjectFolder(tmpdir(), join(tmpdir(), `factory-gone-${randomUUID()}`), '1:2:3')).resolves.toBeUndefined();
  });
});

describe('acceptance rules', () => {
  it('replays the same key and body as the same operation, and rejects a different body', async () => {
    const f = await setup();
    const key = randomUUID();
    const first = await postImport(f, request('Widgets', 'widgets'), key);
    const second = await postImport(f, request('Widgets', 'widgets'), key);
    expect([first.statusCode, second.statusCode]).toEqual([202, 202]);
    expect(second.json<{ operation_id: string }>().operation_id).toBe(first.json<{ operation_id: string }>().operation_id);
    const view = await settle(f.app, f.headers, first.json<{ resource: { id: string } }>().resource.id);
    expect(view.state).toBe('completed');
    expect(f.behavior.clones).toBe(1);
    const replay = await postImport(f, request('Widgets', 'widgets'), key);
    expect(replay.statusCode).toBe(202);
    expect(await projectCount(f)).toBe(1);
    const conflict = await postImport(f, request('Widgets', 'other-folder'), key);
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json<{ code: string }>().code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('refuses a destination already used by a registered project', async () => {
    const f = await setup();
    await runImport(f, request('Widgets', 'widgets'));
    const again = await postImport(f, request('Widgets again', 'widgets'));
    expect(again.statusCode).toBe(409);
    expect(again.json<{ code: string }>().code).toBe('IMPORT_DESTINATION_RESERVED');
  });

  it.each([
    ['IMPORT_URL_INVALID', { ...request('X', 'x'), repository_url: 'https://example.com/acme/widgets' }],
    ['IMPORT_URL_INVALID', { ...request('X', 'x'), repository_url: 'https://token@github.com/acme/widgets' }],
    ['IMPORT_FOLDER_INVALID', request('X', '..')],
    ['IMPORT_FOLDER_INVALID', request('X', 'a/b')],
    ['IMPORT_FOLDER_INVALID', request('X', 'a\\b')],
    ['IMPORT_FOLDER_INVALID', request('X', 'CON')],
    ['IMPORT_FOLDER_INVALID', request('X', 'trailing.')],
    ['BASE_BRANCH_INVALID', request('X', 'x', { base_branch: 'bad..branch' })],
  ])('rejects %s synchronously', async (code, body) => {
    const f = await setup();
    const response = await postImport(f, body);
    expect(response.statusCode).toBe(400);
    expect(response.json<{ code: string }>().code).toBe(code);
    expect(readdirSync(f.root)).toEqual([]);
  });

  it('requires a configured projects root', async () => {
    const f = await setup({ projectsRoot: false });
    const response = await postImport(f, request('Widgets', 'widgets'));
    expect(response.statusCode).toBe(409);
    expect(response.json<{ code: string }>().code).toBe('PROJECTS_ROOT_REQUIRED');
  });

  it('answers 404 for an unknown import', async () => {
    const f = await setup();
    const response = await f.app.inject({ method: 'GET', url: `/api/v1/projects/imports/${randomUUID()}`, headers: f.headers });
    expect(response.statusCode).toBe(404);
    expect(response.json<{ code: string }>().code).toBe('PROJECT_IMPORT_NOT_FOUND');
  });
});

describe('restart', () => {
  it('resumes an import interrupted during the clone and wipes only what it created', async () => {
    const f = await setup();
    f.behavior.clone = 'block';
    const response = await postImport(f, request('Widgets', 'widgets'));
    const id = response.json<{ resource: { id: string } }>().resource.id;
    await vi.waitFor(() => expect(f.behavior.clones).toBe(1), { timeout: 5000, interval: 10 });
    expect(existsSync(join(f.root, 'widgets', 'partial.txt'))).toBe(true);
    // Simulate the crash: the connection dies while the worker is still inside the clone.
    f.storage.close();

    const second = await launch(f.directory, createBehavior());
    await second.app.ready();
    const view = await settle(second.app, await login(second.app), id);
    expect(view).toMatchObject({ state: 'completed', adopted: false, cleanup: 'not_needed' });
    expect(existsSync(join(f.root, 'widgets', 'partial.txt'))).toBe(false);
    expect(readMarker(join(f.root, 'widgets'))).toMatchObject({ head: 'main' });
    expect(second.storage.getConfiguration(view.project_id!).view.configuration.source.repository_id).toBe('REPO_1');
    // Let the first process's stranded worker finish; its storage is gone, so it can change nothing.
    f.behavior.release();
    await f.app.close();
  });
});

describe('Configurar projeto', () => {
  async function importedProject(f: Fixture): Promise<string> {
    const view = await runImport(f, request('Widgets', 'widgets'));
    return view.project_id!;
  }
  const inspect = (f: Fixture, projectId: string, location: string) => f.app.inject({ method: 'POST', url: `/api/v1/projects/${projectId}/folder-inspection`, headers: f.headers, payload: { location } });
  async function changeFolder(f: Fixture, projectId: string, location: string) {
    const current = await f.app.inject({ method: 'GET', url: `/api/v1/projects/${projectId}/configuration`, headers: f.headers });
    return f.app.inject({ method: 'PUT', url: `/api/v1/projects/${projectId}/configuration`,
      headers: { ...f.headers, 'if-match': String(current.headers.etag), 'idempotency-key': randomUUID() }, payload: { project_changes: { source: { kind: 'local', location } } } });
  }

  it('labels a candidate folder: same repository, other repository, not a clone, unavailable', async () => {
    const f = await setup();
    const projectId = await importedProject(f);
    const same = join(f.root, 'widgets');
    const other = join(f.root, 'other'); writeMarker(other, { url: 'https://github.com/acme/other', head: 'main', branches: ['main'] });
    const detached = join(f.root, 'detached'); writeMarker(detached, { url: 'https://github.com/acme/widgets', head: null, branches: ['main'] });
    const plain = join(f.root, 'plain'); mkdirSync(plain);
    const read = async (location: string) => { const r = await inspect(f, projectId, location); expect(r.statusCode).toBe(200); return r.json<ProjectFolderInspection>(); };
    expect(await read(same)).toMatchObject({ clone: 'same_repository', repository: 'acme/widgets', checkout: { kind: 'branch', name: 'main' }, diagnostic: null });
    expect(await read(other)).toMatchObject({ clone: 'other_repository', repository: 'acme/widgets', checkout: { kind: 'branch', name: 'main' } });
    expect(await read(detached)).toMatchObject({ clone: 'same_repository', checkout: { kind: 'detached' } });
    expect(await read(plain)).toMatchObject({ clone: 'not_clone', checkout: null });
    expect(await read(join(f.root, 'absent'))).toMatchObject({ clone: 'unavailable', diagnostic: 'FOLDER_UNAVAILABLE' });
    expect(await read(join(f.root, '..'))).toMatchObject({ clone: 'unavailable', diagnostic: 'PROJECT_FOLDER_INVALID' });
    expect(await read(`${same}/`)).toMatchObject({ clone: 'unavailable', diagnostic: 'PROJECT_FOLDER_INVALID' });
  });

  it("rejects another repository's folder and accepts another clone of the same repository", async () => {
    const f = await setup();
    const projectId = await importedProject(f);
    const other = join(f.root, 'other'); writeMarker(other, { url: 'https://github.com/acme/other', head: 'main', branches: ['main'] });
    const rejected = await changeFolder(f, projectId, other);
    expect(rejected.statusCode).toBe(409);
    expect(rejected.json<{ code: string; message: string }>()).toMatchObject({ code: 'PROJECT_FOLDER_NOT_CLONE', message: expect.stringContaining('acme/widgets') });
    const second = join(f.root, 'widgets-2'); writeMarker(second, { url: 'https://github.com/acme/widgets', head: 'main', branches: ['main'] });
    const accepted = await changeFolder(f, projectId, second);
    expect(accepted.statusCode).toBe(200);
    expect(f.storage.getConfiguration(projectId).view.configuration.source).toMatchObject({ location: second, repository_id: 'REPO_1' });
  });

  it('rejects a github source kind on new registrations and configuration changes', async () => {
    const f = await setup();
    const projectId = await importedProject(f);
    const registration = await f.app.inject({ method: 'POST', url: '/api/v1/projects', headers: { ...f.headers, 'idempotency-key': randomUUID() },
      payload: { name: 'Legacy', source: { kind: 'github', location: 'https://github.com/acme/widgets' }, base_branch: 'main' } });
    expect(registration.statusCode).toBe(400);
    expect(registration.json<{ code: string }>().code).toBe('SOURCE_KIND_UNSUPPORTED');
    const current = await f.app.inject({ method: 'GET', url: `/api/v1/projects/${projectId}/configuration`, headers: f.headers });
    const change = await f.app.inject({ method: 'PUT', url: `/api/v1/projects/${projectId}/configuration`,
      headers: { ...f.headers, 'if-match': String(current.headers.etag), 'idempotency-key': randomUUID() },
      payload: { project_changes: { source: { kind: 'github', location: 'https://github.com/acme/widgets' } } } });
    expect(change.statusCode).toBe(400);
    expect(change.json<{ code: string }>().code).toBe('SOURCE_KIND_UNSUPPORTED');
  });

  it('flags a legacy github-sourced project with PROJECT_FOLDER_MISSING', async () => {
    const f = await setup();
    const location = 'https://github.com/acme/widgets';
    const operation = f.storage.registerProject({ operationId: randomUUID(), expectedRevision: undefined,
      body: { name: 'Legacy', base_branch: 'main', source: { kind: 'github', location } },
      source: { kind: 'github', location, repository_id: 'REPO_1', repository_url: location }, originNotes: [] });
    expect(f.storage.getConfiguration(operation.resource.id).view.prerequisites.map(item => item.code)).toContain('PROJECT_FOLDER_MISSING');
  });
});

describe('setup do projeto no clone', () => {
  it('AC-1: cloning a repository without docs/agents/ leaves the plugin files and the format workflow in a local commit on the base branch without pushing, and warns about the pending commit', async () => {
    const f = await setup();
    const view = await runImport(f, request('Widgets', 'widgets'));
    expect(view.state).toBe('completed');
    expect(view.steps.find(step => step.step === 'setup')?.state).toBe('confirmed');
    expect(view.setup.files_done).toBe(true);
    expect(view.setup.pending_push).toBe(true);
    expect(view.setup.commit_sha).toMatch(/^[a-f0-9]{40}$/);
    const clone = join(f.root, 'widgets');
    expect(readMarker(clone)?.commits).toHaveLength(1);
    expect(readMarker(clone)?.commits?.[0]?.branch).toBe('main');
    expect(readFileSync(join(clone, 'docs', 'agents', 'issue-tracker.md'), 'utf8')).toBe(mattTemplates['issue-tracker-github.md']);
    expect(readFileSync(join(clone, 'docs', 'agents', 'triage-labels.md'), 'utf8')).toBe(mattTemplates['triage-labels.md']);
    expect(readFileSync(join(clone, 'docs', 'agents', 'domain.md'), 'utf8')).toBe(mattTemplates['domain.md']);
    expect(readFileSync(join(clone, 'AGENTS.md'), 'utf8')).toContain('## Agent skills');
    expect(readFileSync(join(clone, '.github', 'workflows', 'check-ready-for-agent.yaml'), 'utf8')).toContain('check-ready-for-agent@');
    expect(readMarker(clone)?.commits?.[0]?.files).toContain('.github/workflows/check-ready-for-agent.yaml');
    const detail = (await f.app.inject({ method: 'GET', url: `/api/v1/projects/${view.project_id}`, headers: f.headers })).json<{
      project: { folder?: { pending_push?: boolean }; prerequisites: Array<{ code: string }> };
      prerequisites: Array<{ code: string }>;
    }>();
    expect(detail.project.folder?.pending_push).toBe(true);
    expect(detail.prerequisites.map(item => item.code)).toContain('LOCAL_COMMIT_PENDING_PUSH');
  });

  it('AC-2: cloning a repository that already has docs/agents/ and the format workflow creates no commit and never alters those files', async () => {
    const customDomain = '# Custom domain docs\nDo not overwrite.\n';
    const handEdited = '# editado à mão\nname: meu\n';
    const f = await setup({ remoteFiles: { 'docs/agents/domain.md': customDomain, 'docs/agents/notes.md': 'existing team rules\n', '.github/workflows/check-ready-for-agent.yaml': handEdited } });
    const view = await runImport(f, request('Widgets', 'widgets'));
    expect(view.state).toBe('completed');
    expect(view.setup.files_done).toBe(true);
    expect(view.setup.commit_sha).toBeNull();
    expect(view.setup.pending_push).toBe(false);
    const clone = join(f.root, 'widgets');
    expect(readMarker(clone)?.commits).toEqual([]);
    expect(readFileSync(join(clone, 'docs', 'agents', 'domain.md'), 'utf8')).toBe(customDomain);
    expect(readFileSync(join(clone, '.github', 'workflows', 'check-ready-for-agent.yaml'), 'utf8')).toBe(handEdited);
    expect(existsSync(join(clone, 'docs', 'agents', 'issue-tracker.md'))).toBe(false);
    const detail = (await f.app.inject({ method: 'GET', url: `/api/v1/projects/${view.project_id}`, headers: f.headers })).json<{
      project: { folder?: { pending_push?: boolean } };
      prerequisites: Array<{ code: string }>;
    }>();
    expect(detail.project.folder?.pending_push).toBeUndefined();
    expect(detail.prerequisites.map(item => item.code)).not.toContain('LOCAL_COMMIT_PENDING_PUSH');
  });

  it('AC-1: cloning a repository that already has docs/agents/ but no format workflow commits only the workflow', async () => {
    const customDomain = '# Custom domain docs\nDo not overwrite.\n';
    const f = await setup({ remoteFiles: { 'docs/agents/domain.md': customDomain } });
    const view = await runImport(f, request('Widgets', 'widgets'));
    expect(view.state).toBe('completed');
    const clone = join(f.root, 'widgets');
    expect(readMarker(clone)?.commits).toHaveLength(1);
    expect(readMarker(clone)?.commits?.[0]?.files).toEqual(['.github/workflows/check-ready-for-agent.yaml']);
    expect(readFileSync(join(clone, 'docs', 'agents', 'domain.md'), 'utf8')).toBe(customDomain);
    expect(existsSync(join(clone, 'docs', 'agents', 'issue-tracker.md'))).toBe(false);
  });

  it('AC-4: creates only the missing triage and wayfinder labels on GitHub', async () => {
    const f = await setup({ remoteLabels: ['needs-triage', 'wontfix'] });
    const view = await runImport(f, request('Widgets', 'widgets'));
    expect(view.state).toBe('completed');
    expect(view.setup.labels_done).toBe(true);
    const created = f.ghSim.createdLabels.map(label => label.name).sort();
    expect(created).toEqual([
      'needs-info', 'ready-for-agent', 'ready-for-human',
      'wayfinder:grilling', 'wayfinder:map', 'wayfinder:prototype', 'wayfinder:research', 'wayfinder:task',
    ]);
  });

  it('AC-3 (0 projects): creates a new Project with Status and Kanban view and links it to the repository', async () => {
    const f = await setup({ remoteProjects: [{ id: 'PVT_CLOSED', number: 99, title: 'Old Closed', closed: true }] });
    const view = await runImport(f, request('Widgets', 'widgets'));
    expect(view.state).toBe('completed');
    expect(view.setup.board_mode).toBe('create');
    expect(f.ghSim.createdBoards).toHaveLength(1);
    const boardId = f.ghSim.createdBoards[0]!;
    expect(view.setup.board_id).toBe(boardId);
    const createdProject = f.ghSim.projects.get(boardId)!;
    expect(createdProject.repositories).toContain('REPO_1');
    expect(createdProject.fields.find(field => field.name === 'Status')?.options.map(option => option.name))
      .toEqual(['Backlog', 'Ready', 'In progress', 'In review', 'Done']);
    expect(createdProject.views.find(v => v.name === 'Kanban')?.layout).toBe('BOARD_LAYOUT');
    const config = f.storage.getConfiguration(view.project_id!).view.configuration;
    expect(config.github_project?.id).toBe(boardId);
  });

  it('AC-3 (1 project): associates the single open Project linked to the repository without creating a new Project', async () => {
    const f = await setup({
      remoteProjects: [
        { id: 'PVT_CLOSED', number: 1, title: 'Closed Board', closed: true },
        { id: 'PVT_EXISTING', number: 2, title: 'Widgets Board', fields: [{ id: 'FIELD_OLD', name: 'Status', options: [{ id: 'O1', name: 'Todo' }, { id: 'O2', name: 'In Progress' }, { id: 'O3', name: 'Done' }] }] },
      ],
    });
    const view = await runImport(f, request('Widgets', 'widgets'));
    expect(view.state).toBe('completed');
    expect(view.setup.board_mode).toBe('associate');
    expect(view.setup.board_id).toBe('PVT_EXISTING');
    expect(f.ghSim.createdBoards).toHaveLength(0);
    const board = f.ghSim.projects.get('PVT_EXISTING')!;
    expect(board.fields.find(field => field.name === 'Status')?.options.map(option => option.name))
      .toEqual(['Backlog', 'Ready', 'In progress', 'In review', 'Done']);
    expect(board.views.find(v => v.name === 'Kanban')?.layout).toBe('BOARD_LAYOUT');
    const config = f.storage.getConfiguration(view.project_id!).view.configuration;
    expect(config.github_project?.id).toBe('PVT_EXISTING');
  });

  it('AC-3 (multiple projects): pauses in awaiting_choice for operator selection and associates the chosen Project', async () => {
    const f = await setup({
      remoteProjects: [
        { id: 'PVT_A', number: 10, title: 'Roadmap A' },
        { id: 'PVT_B', number: 11, title: 'Sprint B' },
      ],
    });
    const started = await postImport(f, request('Widgets', 'widgets'));
    expect(started.statusCode).toBe(202);
    const importId = started.json<{ resource: { id: string } }>().resource.id;
    let awaiting: ProjectImportView | undefined;
    await vi.waitFor(async () => {
      const poll = await f.app.inject({ method: 'GET', url: `/api/v1/projects/imports/${importId}`, headers: f.headers });
      awaiting = poll.json<ProjectImportView>();
      expect(awaiting.state).toBe('awaiting_choice');
    }, { timeout: 5000, interval: 25 });
    expect(awaiting!.setup.board_mode).toBe('awaiting_choice');
    expect(awaiting!.setup.board_candidates.map(candidate => candidate.id).sort()).toEqual(['PVT_A', 'PVT_B']);
    expect(f.ghSim.createdBoards).toHaveLength(0);

    const chosen = await f.app.inject({
      method: 'POST',
      url: `/api/v1/projects/imports/${importId}/project`,
      headers: { ...f.headers, 'idempotency-key': randomUUID() },
      payload: { github_project_id: 'PVT_B' },
    });
    expect(chosen.statusCode).toBe(202);
    const completed = await settle(f.app, f.headers, importId);
    expect(completed.state).toBe('completed');
    expect(completed.setup.board_mode).toBe('associate');
    expect(completed.setup.board_id).toBe('PVT_B');
    expect(f.ghSim.createdBoards).toHaveLength(0);
    const config = f.storage.getConfiguration(completed.project_id!).view.configuration;
    expect(config.github_project?.id).toBe('PVT_B');
  });

  it('AC-5 (mid-labels): resumes after a restart following commit and partial label creation without duplicating commit, labels, or Project', async () => {
    const f = await setup();
    f.behavior.blockLabelAfter = 2;
    const started = await postImport(f, request('Widgets', 'widgets'));
    expect(started.statusCode).toBe(202);
    const importId = started.json<{ resource: { id: string } }>().resource.id;
    await vi.waitFor(() => expect(f.behavior.blockedLabels).toBe(2), { timeout: 5000, interval: 10 });
    expect(readMarker(join(f.root, 'widgets'))?.commits).toHaveLength(1);
    f.storage.close();

    const second = await launch(f.directory, createBehavior(), { ghSim: f.ghSim });
    await second.app.ready();
    const view = await settle(second.app, await login(second.app), importId);
    expect(view.state).toBe('completed');
    expect(readMarker(join(f.root, 'widgets'))?.commits).toHaveLength(1);
    expect(f.ghSim.createdLabels).toHaveLength(10);
    expect(f.ghSim.createdBoards).toHaveLength(1);
    f.behavior.releaseLabels?.();
    await f.app.close();
  });

  it('AC-5 (mid-create_board): resumes after a restart mid-create_board via reconciliation without duplicating commit, labels, or Project', async () => {
    const f = await setup();
    f.behavior.blockCreateBoard = true;
    const started = await postImport(f, request('Widgets', 'widgets'));
    expect(started.statusCode).toBe(202);
    const importId = started.json<{ resource: { id: string } }>().resource.id;
    await vi.waitFor(() => expect(f.behavior.boardCreatedInFlight).toBe(true), { timeout: 5000, interval: 10 });
    expect(f.ghSim.createdBoards).toHaveLength(1);
    f.storage.close();

    const second = await launch(f.directory, createBehavior(), { ghSim: f.ghSim });
    await second.app.ready();
    const view = await settle(second.app, await login(second.app), importId);
    expect(view.state).toBe('completed');
    expect(readMarker(join(f.root, 'widgets'))?.commits).toHaveLength(1);
    expect(f.ghSim.createdLabels).toHaveLength(10);
    expect(f.ghSim.createdBoards).toHaveLength(1);
    expect(view.setup.board_id).toBe(f.ghSim.createdBoards[0]);
    expect(second.storage.getConfiguration(view.project_id!).view.configuration.github_project?.id).toBe(f.ghSim.createdBoards[0]);
    f.behavior.releaseBoard?.();
    await f.app.close();
  });
});
