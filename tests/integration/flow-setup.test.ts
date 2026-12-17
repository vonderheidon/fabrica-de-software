import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  BoardView, GitHubBranch, GitHubQueryResult, GitHubRepository, OriginInspection, RepositoryReference, SessionResponse,
} from '#contracts';
import { createApp } from '../../apps/controller/src/http/app.js';
import { createGitHub, type GitHubContext } from '../../apps/controller/src/modules/github/index.js';
import type { GhRunner } from '../../apps/controller/src/modules/github/transport.js';
import { createOperatorCommandRegistry } from '../../apps/controller/src/modules/board/index.js';
import { openStorage } from '../../apps/controller/src/modules/storage/index.js';
import { createProjectFolderWorkspace } from '../../apps/controller/src/modules/workspaces/project-folder.js';
import type { GitReader } from '../../apps/controller/src/modules/workspaces/git.js';
import { appForTest, layered, withWorkspaces } from '../fixtures/composition.js';
import { projectsFolderAt } from '../fixtures/projects-folder.js';
import { fakeMattPlugin, mattTemplates } from '../fixtures/matt-plugin.js';

interface Repo { id: string; owner: string; name: string; branches: string[]; archived?: boolean }
const repos: Repo[] = [
  { id: 'REPO_1', owner: 'acme', name: 'widgets', branches: ['main', 'develop'] },
];
const urlOf = (repo: Repo) => `https://github.com/${repo.owner}/${repo.name}`;
const findRepo = (reference: RepositoryReference) => repos.find(repo => repo.owner === reference.owner && repo.name === reference.name);
const sha = 'a'.repeat(40);
const complete = <T>(data: T): GitHubQueryResult<T> => ({ state: 'complete', data, diagnostics: [], retryAtMs: null });
const missing = <T>(): GitHubQueryResult<T> => ({ state: 'inaccessible', data: null, diagnostics: [], retryAtMs: null });
const repositoryOf = (repo: Repo): GitHubRepository => ({
  id: repo.id, owner: { id: `OWNER_${repo.owner}`, login: repo.owner }, name: repo.name, url: urlOf(repo),
  defaultBranch: 'main', isArchived: repo.archived === true, isPrivate: true,
});

interface RecordedCommit { sha: string; branch: string; message: string; files: string[] }
interface Marker {
  url: string; head: string | null; branches: string[];
  baseFiles?: Record<string, string>;
  localHeads?: Record<string, string>;
  /** Porcelain entries `git status` reports for the paths asked about. */
  dirty?: string[];
  remoteHeads?: Record<string, string>;
  commits?: RecordedCommit[];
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
  id: string; number: number; title: string; closed?: boolean; ownerId?: string; ownerLogin?: string;
  repositories?: string[];
  fields?: Array<{ id: string; name: string; options: Array<{ id: string; name: string }> }>;
  views?: Array<{ id: string; name: string; layout: string; visibleFieldIds: string[] }>;
}

interface SimIssueInput {
  id: string; number: number; title: string; body: string; state?: 'OPEN' | 'CLOSED';
  labels?: string[]; comments?: Array<{ body: string; authorAssociation: string }>;
  subIssues?: { total: number; completed: number };
  assignees?: Array<{ id: string; login: string }>;
  blockers?: Array<{ id: string; number: number; title: string; url: string; state: 'OPEN' | 'CLOSED' }>;
  statusOptionId?: string | null;
  updatedAt?: string;
}

const ghResponse = (data: unknown) => ({ exitCode: 0, stdout: `HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n\r\n${JSON.stringify({ data })}` });

function createGhSimulator(options: {
  remoteLabels?: string[];
  remoteProjects?: SimProjectInput[];
  issues?: SimIssueInput[];
  loseResponseOnce?: string[];
} = {}) {
  const labels = new Map<string, Map<string, string>>();
  const initialLabelNames = options.remoteLabels ?? [];
  const labelMap = new Map<string, string>();
  initialLabelNames.forEach((name, idx) => labelMap.set(name, `LBL_${idx + 1}`));
  labels.set('REPO_1', labelMap);
  const createdLabels: Array<{ repositoryId: string; name: string; color: string; description: string }> = [];
  const addedIssueLabels: Array<{ issueId: string; labelId: string }> = [];
  const projects = new Map<string, SimProjectInput & {
    createdAt: string; url: string; ownerId: string; ownerLogin: string; closed: boolean; repositories: string[];
    fields: Array<{ id: string; name: string; options: Array<{ id: string; name: string }> }>;
    views: Array<{ id: string; name: string; layout: string; visibleFieldIds: string[] }>;
  }>();
  const createdBoards: string[] = [];
  const nowIso = new Date().toISOString();
  for (const p of options.remoteProjects ?? []) {
    const ownerId = p.ownerId ?? 'OWNER_acme';
    const ownerLogin = p.ownerLogin ?? 'acme';
    projects.set(p.id, {
      ...p, ownerId, ownerLogin, closed: p.closed === true, url: `https://github.com/orgs/${ownerLogin}/projects/${p.number}`,
      createdAt: nowIso, repositories: [...(p.repositories ?? ['REPO_1'])],
      fields: p.fields ? structuredClone(p.fields) : [], views: p.views ? structuredClone(p.views) : [],
    });
  }
  const issues = new Map<string, SimIssueInput>();
  for (const [idx, issue] of (options.issues ?? []).entries()) {
    issues.set(issue.id, { state: 'OPEN', labels: [], comments: [], assignees: [], blockers: [], updatedAt: `2026-01-01T00:00:0${idx}Z`, ...structuredClone(issue) });
  }
  let labelCounter = 100;

  const findLabelNameById = (labelId: string): string | null => {
    for (const map of labels.values()) {
      for (const [name, id] of map.entries()) {
        if (id === labelId) return name;
      }
    }
    return null;
  };

  const handle: GhRunner = async (input, onSend) => {
    const body = JSON.parse(input) as { query?: string; variables?: Record<string, unknown> };
    const query = body.query ?? '';
    const variables = body.variables ?? {};
    if (query.includes('FactoryRepositoryLabels')) {
      const repoId = String(variables.id ?? 'REPO_1');
      const map = labels.get(repoId) ?? new Map<string, string>();
      const nodes = [...map.entries()].map(([name, id]) => ({ id, name }));
      return ghResponse({ viewer: { id: 'ACCOUNT_test' }, node: { id: repoId, labels: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } } });
    }
    if (query.includes('FactoryCreateLabel')) {
      onSend?.();
      const inp = (variables.input ?? {}) as { repositoryId: string; name: string; color: string; description: string; clientMutationId?: string };
      const map = labels.get(inp.repositoryId) ?? new Map<string, string>();
      const id = `LBL_${++labelCounter}`;
      map.set(inp.name, id);
      labels.set(inp.repositoryId, map);
      createdLabels.push({ repositoryId: inp.repositoryId, name: inp.name, color: inp.color, description: inp.description });
      return ghResponse({ createLabel: { clientMutationId: inp.clientMutationId ?? null, label: { id, name: inp.name } } });
    }
    if (query.includes('FactoryRepositoryOpenIssues')) {
      const nodes = [...issues.values()]
        .filter(i => i.state !== 'CLOSED')
        .map(i => ({
          id: i.id, number: i.number, title: i.title, body: i.body, state: 'OPEN',
          url: `https://github.com/acme/widgets/issues/${i.number}`,
          labels: { nodes: (i.labels ?? []).map(name => ({ name })), pageInfo: { hasNextPage: false, endCursor: null } },
          comments: { nodes: (i.comments ?? []).map(c => ({ body: c.body, authorAssociation: c.authorAssociation })), pageInfo: { hasPreviousPage: false } },
          subIssuesSummary: i.subIssues ?? { total: 0, completed: 0 },
        }));
      return ghResponse({ node: { id: 'REPO_1', issues: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } } });
    }
    if (query.includes('FactoryOperatorAddLabel')) {
      onSend?.();
      const inp = (variables.input ?? {}) as { labelableId: string; labelIds: string[]; clientMutationId?: string };
      const issue = issues.get(inp.labelableId);
      if (issue) {
        issue.labels = issue.labels ?? [];
        for (const lid of inp.labelIds) {
          addedIssueLabels.push({ issueId: inp.labelableId, labelId: lid });
          const name = findLabelNameById(lid);
          if (name && !issue.labels.includes(name)) issue.labels.push(name);
        }
        issue.updatedAt = '2026-01-02T00:00:00Z';
      }
      return ghResponse({ addLabelsToLabelable: { clientMutationId: inp.clientMutationId ?? null } });
    }
    if (query.includes('FactoryIssueBriefComments')) {
      const id = String(variables.id ?? '');
      const issue = issues.get(id);
      if (!issue) return ghResponse({ node: null });
      return ghResponse({
        node: {
          __typename: 'Issue',
          id: issue.id,
          comments: { nodes: (issue.comments ?? []).map(c => ({ body: c.body, authorAssociation: c.authorAssociation })), pageInfo: { hasPreviousPage: false } },
        },
      });
    }
    if (query.includes('FactoryBoardIssue')) {
      const id = String(variables.id ?? '');
      const i = issues.get(id);
      if (!i) return ghResponse({ node: null });
      return ghResponse({
        node: {
          __typename: 'Issue',
          id: i.id, number: i.number, title: i.title, body: i.body, state: i.state ?? 'OPEN',
          url: `https://github.com/acme/widgets/issues/${i.number}`,
          updatedAt: i.updatedAt ?? '2026-01-01T00:00:00Z',
          repository: { id: 'REPO_1', name: 'widgets', url: 'https://github.com/acme/widgets', isArchived: false, isPrivate: true, owner: { id: 'OWNER_acme', login: 'acme' }, defaultBranchRef: { name: 'main' } },
          assignees: { nodes: i.assignees ?? [], pageInfo: { hasNextPage: false, endCursor: null } },
          labels: { nodes: (i.labels ?? []).map(name => ({ name })), pageInfo: { hasNextPage: false, endCursor: null } },
          blockedBy: { nodes: i.blockers ?? [], pageInfo: { hasNextPage: false, endCursor: null } },
          subIssuesSummary: i.subIssues ?? { total: 0, completed: 0 },
          parent: null,
        },
      });
    }
    if (query.includes('FactoryIssueObservation')) {
      const id = String(variables.id ?? '');
      const issue = issues.get(id);
      if (!issue) return ghResponse({ viewer: { id: 'ACCOUNT_test', login: 'test-user' }, node: null });
      return ghResponse({
        viewer: { id: 'ACCOUNT_test', login: 'test-user' },
        node: {
          __typename: 'Issue', id: issue.id, number: issue.number, title: issue.title, body: issue.body,
          state: issue.state ?? 'OPEN', url: `https://github.com/acme/widgets/issues/${issue.number}`,
          repository: { id: 'REPO_1', name: 'widgets', url: 'https://github.com/acme/widgets', isArchived: false, isPrivate: true, owner: { id: 'OWNER_acme', login: 'acme' }, defaultBranchRef: { name: 'main' } },
          assignees: { nodes: issue.assignees ?? [], pageInfo: { hasNextPage: false, endCursor: null } },
          labels: { nodes: (issue.labels ?? []).map(name => ({ name })), pageInfo: { hasNextPage: false, endCursor: null } },
          blockedBy: { nodes: issue.blockers ?? [], pageInfo: { hasNextPage: false, endCursor: null } },
          comments: { nodes: (issue.comments ?? []).map(c => ({ body: c.body, authorAssociation: c.authorAssociation })), pageInfo: { hasPreviousPage: false } },
          subIssuesSummary: issue.subIssues ?? { total: 0, completed: 0 },
          projectItems: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
        },
      });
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
      projects.set(id, {
        id, number, title: inp.title, closed: false, ownerId: inp.ownerId, ownerLogin: 'acme',
        url: `https://github.com/orgs/acme/projects/${number}`, createdAt: new Date().toISOString(),
        repositories: [], fields: [], views: [],
      });
      createdBoards.push(id);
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
          fields: { nodes: p.fields.map(f => ({ __typename: 'ProjectV2SingleSelectField', id: f.id, name: f.name, options: f.options })), pageInfo: { hasNextPage: false, endCursor: null } },
        } : null,
      });
    }
    if (/query\s+FactoryProject\b/.test(query)) {
      const id = String(variables.id ?? '');
      const p = projects.get(id);
      return ghResponse({
        node: p ? {
          __typename: 'ProjectV2', id: p.id, number: p.number, title: p.title, url: p.url, closed: p.closed,
          owner: { __typename: 'Organization', id: p.ownerId, login: p.ownerLogin },
        } : null,
      });
    }
    if (query.includes('FactoryBoardItems')) {
      const projectId = String(variables.id ?? '');
      const p = projects.get(projectId);
      const statusField = p?.fields.find(f => f.name === 'Status');
      const backlogOpt = statusField?.options.find(o => o.name === 'Backlog');
      const nodes = [...issues.values()].map(i => ({
        id: `ITEM_${i.number}`,
        isArchived: false,
        updatedAt: i.updatedAt ?? '2026-01-01T00:00:00Z',
        status: statusField ? { optionId: i.statusOptionId ?? backlogOpt?.id ?? null, field: { id: statusField.id } } : null,
        content: {
          __typename: 'Issue',
          id: i.id, number: i.number, title: i.title, body: i.body, state: i.state ?? 'OPEN',
          url: `https://github.com/acme/widgets/issues/${i.number}`,
          updatedAt: i.updatedAt ?? '2026-01-01T00:00:00Z',
          repository: { id: 'REPO_1', name: 'widgets', url: 'https://github.com/acme/widgets', isArchived: false, isPrivate: true, owner: { id: 'OWNER_acme', login: 'acme' }, defaultBranchRef: { name: 'main' } },
          assignees: { nodes: i.assignees ?? [], pageInfo: { hasNextPage: false, endCursor: null } },
          labels: { nodes: (i.labels ?? []).map(name => ({ name })), pageInfo: { hasNextPage: false, endCursor: null } },
          blockedBy: { nodes: i.blockers ?? [], pageInfo: { hasNextPage: false, endCursor: null } },
          subIssuesSummary: i.subIssues ?? { total: 0, completed: 0 },
          parent: null,
          comments: { nodes: (i.comments ?? []).map(c => ({ body: c.body, authorAssociation: c.authorAssociation })), pageInfo: { hasPreviousPage: false } },
        },
      }));
      return ghResponse({ node: { items: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } } });
    }
    throw new Error(`unscripted gh graphql: ${query.slice(0, 100)}`);
  };
  // A lost response: the effect happened on GitHub, but the caller never hears of it.
  const lost = new Set(options.loseResponseOnce ?? []);
  const calls: string[] = [];
  const runner: GhRunner = async (input, onSend) => {
    calls.push(input);
    const response = await handle(input, onSend);
    const name = [...lost].find(candidate => input.includes(candidate));
    if (name) { lost.delete(name); throw new Error('simulated lost response'); }
    return response;
  };
  return { runner, createdLabels, labels, projects, createdBoards, issues, addedIssueLabels, calls };
}

const exit1 = { exitCode: 1, stdout: '' };
const output = (stdout: string) => ({ exitCode: 0, stdout });
function createGit(): GitReader {
  return async (cwd, args) => {
    const marker = readMarker(cwd);
    if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return marker ? output(`${cwd}\n`) : { exitCode: 128, stdout: '' };
    if (args[0] === 'config' && args.includes('--get-all')) return marker ? output(`${marker.url}\0`) : exit1;
    if (args[0] === 'config' && args.includes('--get')) return exit1;
    if (args[0] === 'rev-parse' && args.includes('--verify')) {
      const target = args.at(-1) ?? '';
      const localBranch = /^refs\/heads\/(.+)\^\{commit\}$/.exec(target)?.[1];
      if (localBranch) return marker && marker.branches.includes(localBranch) ? output(`${marker.localHeads?.[localBranch] ?? sha}\n`) : exit1;
      const remoteBranch = /^refs\/remotes\/origin\/(.+)\^\{commit\}$/.exec(target)?.[1];
      if (remoteBranch) return marker && marker.branches.includes(remoteBranch) ? output(`${marker.remoteHeads?.[remoteBranch] ?? sha}\n`) : exit1;
      return exit1;
    }
    if (args[0] === 'rev-list' && args.includes('--count')) {
      if (!marker) return exit1;
      const range = args.at(-1) ?? '';
      const branch = range.split('..refs/heads/')[1] ?? '';
      const local = marker.localHeads?.[branch];
      const remote = marker.remoteHeads?.[branch];
      return output(local && remote && local !== remote ? '1\n' : '0\n');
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
      const nextSha = (commits.length + 1).toString(16).padStart(40, '0');
      const localHeads = { ...(marker.localHeads ?? {}), [marker.head]: nextSha };
      commits.push({ sha: nextSha, branch: marker.head, message, files });
      writeMarker(cwd, { ...marker, baseFiles, localHeads, commits });
      return output(`[${marker.head} ${nextSha.slice(0, 7)}] ${message}\n`);
    }
    return exit1;
  };
}

const unused = vi.fn(async () => missing<never>());
const baseGitHub = {
  getRepository: vi.fn(async (reference: RepositoryReference) => {
    const repo = findRepo(reference);
    return repo ? complete(repositoryOf(repo)) : missing<GitHubRepository>();
  }),
  resolveBranch: vi.fn(async (reference: RepositoryReference, branch: string) => {
    const repo = findRepo(reference);
    return repo && repo.branches.includes(branch) ? complete<GitHubBranch>({ repositoryId: repo.id, name: branch, sha }) : missing<GitHubBranch>();
  }),
  getIdentity: vi.fn(async () => complete({ id: 'ACCOUNT_test', login: 'test-user' })),
  getProjectOwner: unused, listProjects: unused, listProjectItems: unused, getIssueContextById: unused,
};
const githubSetup = {
  observeExecutable: vi.fn(async () => ({ state: 'not_found' as const, path: null, version: null, diagnostics: [] })),
  getAuthenticationAccounts: vi.fn(),
};

const directories: string[] = [];
const resources: { close(): unknown }[] = [];
const host = '127.0.0.1:4310';
const bootstrap = { host, origin: `http://${host}`, 'content-type': 'application/json', 'x-factory-client': 'web' };
type App = ReturnType<typeof createApp>;

async function login(app: App) {
  const response = await app.inject({ method: 'POST', url: '/api/v1/session', headers: bootstrap, payload: {} });
  expect(response.statusCode).toBe(200);
  return { ...bootstrap, cookie: String(response.headers['set-cookie']).split(';')[0]!, 'x-csrf-token': response.json<SessionResponse>().csrf_token };
}

async function setup(options: {
  baseFiles?: Record<string, string>;
  remoteLabels?: string[];
  remoteProjects?: SimProjectInput[];
  issues?: SimIssueInput[];
  loseResponseOnce?: string[];
  dirty?: string[];
} = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'factory-flow-setup-')); directories.push(directory);
  const root = join(directory, 'projects'); mkdirSync(root);
  const projectDir = join(root, 'widgets');
  mkdirSync(projectDir);
  const baseFiles = { ...(options.baseFiles ?? {}) };
  for (const [rel, content] of Object.entries(baseFiles)) {
    const target = join(projectDir, rel);
    mkdirSync(join(target, '..'), { recursive: true });
    writeFileSync(target, content, 'utf8');
  }
  writeMarker(projectDir, { url: 'https://github.com/acme/widgets', head: 'main', branches: ['main'], baseFiles, ...(options.dirty ? { dirty: options.dirty } : {}) });

  const storage = openStorage({ dataDirectory: directory, busyTimeoutMs: 25 });
  const settings = storage.getGlobalConfiguration();
  storage.saveSettings({ operationId: randomUUID(), expectedRevision: settings.etag, body: { changes: { projects_root: root } }, changes: { projects_root: root } });
  const db = new (await import('better-sqlite3')).default(join(directory, 'factory.sqlite'));
  db.prepare('INSERT OR REPLACE INTO accounts(github_account_id,login,observed_at_ms,created_at_ms,updated_at_ms) VALUES (?,?,?,?,?)').run('ACCOUNT_test', 'test-user', 1, 1, 1);
  db.prepare("UPDATE factory_settings SET account_id='ACCOUNT_test'").run();
  db.close();

  const pluginsDirectory = fakeMattPlugin(directory);
  const ghSim = createGhSimulator(options);
  const context: GitHubContext = { kind: 'gh_config', cwd: directory, executable: '/usr/local/bin/gh' };
  const realGitHub = createGitHub({
    context,
    runnerFactory: () => ghSim.runner,
    scaffoldAuthorization: { kind: 'confirmed_plan' },
    operatorCommandAuthorization: { kind: 'operator_command', registry: createOperatorCommandRegistry(storage) },
  });
  // The read of the "Item closed" workflow the Quadro makes only for what the operator asked: counted here, answered as the real client does.
  const getProjectWorkflows = vi.fn(realGitHub.getProjectWorkflows);
  const client = layered(realGitHub, baseGitHub, githubSetup, { getProjectWorkflows });
  const inspectOrigin = async (input: { source: { location: string }; baseBranch: string }): Promise<OriginInspection> => ({
    state: 'identified',
    source: { kind: 'local', location: input.source.location },
    local: { root: input.source.location, headSha: sha, dirty: false },
    base: { branch: input.baseBranch, sha, observedFrom: 'local' },
    remote: { name: 'origin', url: 'https://github.com/acme/widgets', confirmed: true, repository: repositoryOf(repos[0]!), branch: { repositoryId: 'REPO_1', name: input.baseBranch, sha } },
    diagnostics: [], githubDiagnostics: [], retryAtMs: null, executionReady: false,
  });
  const workspaces = { ...createProjectFolderWorkspace(baseGitHub, createGit()), inspectOrigin };
  const app = await appForTest({
    directory, storage, ports: { github: client }, environment: { FABRICA_OMP_PLUGINS_DIR: pluginsDirectory },
    overrides: {
      workspaces: withWorkspaces(workspaces, { dataDirectory: directory, projectStorage: storage, github: client }),
      projectsFolder: projectsFolderAt(root),
    },
  });
  resources.push(app);

  const registered = storage.registerProject({
    operationId: randomUUID(), expectedRevision: undefined,
    body: { name: 'Widgets', source: { kind: 'local', location: projectDir }, base_branch: 'main' },
    source: { kind: 'local', location: projectDir, repository_id: 'REPO_1', repository_url: 'https://github.com/acme/widgets' },
    originNotes: [],
  });
  const projectId = registered.resource.id;
  return { directory, root, projectDir, projectId, app, storage, ghSim, getProjectWorkflows, headers: await login(app) };
}

afterEach(async () => {
  for (const resource of resources.splice(0).reverse()) await resource.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  vi.clearAllMocks();
});

describe('Configurar fluxo para projetos já cadastrados', () => {
  it('AC-1: Configurar fluxo num projeto sem setup tem o mesmo resultado do setup do clone', async () => {
    const f = await setup();
    const response = await f.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${f.projectId}/flow-setup`,
      headers: { ...f.headers, 'idempotency-key': randomUUID() },
      payload: {},
    });
    expect(response.statusCode).toBe(200);
    const body = response.json<{
      state: string; commit_sha: string | null; pending_push: boolean;
      files_written: string[]; labels_created: string[]; board_mode: string; board_id: string | null;
    }>();
    expect(body.state).toBe('completed');
    expect(body.commit_sha).toMatch(/^[a-f0-9]{40}$/);
    expect(body.pending_push).toBe(true);
    expect(readMarker(f.projectDir)?.commits).toHaveLength(1);
    expect(readFileSync(join(f.projectDir, 'docs', 'agents', 'issue-tracker.md'), 'utf8')).toBe(mattTemplates['issue-tracker-github.md']);
    expect(readFileSync(join(f.projectDir, 'docs', 'agents', 'triage-labels.md'), 'utf8')).toBe(mattTemplates['triage-labels.md']);
    expect(readFileSync(join(f.projectDir, 'docs', 'agents', 'domain.md'), 'utf8')).toBe(mattTemplates['domain.md']);
    expect(readFileSync(join(f.projectDir, 'AGENTS.md'), 'utf8')).toContain('## Agent skills');
    expect(body.files_written).toContain('.github/workflows/check-ready-for-agent.yaml');
    expect(readFileSync(join(f.projectDir, '.github', 'workflows', 'check-ready-for-agent.yaml'), 'utf8')).toContain('check-ready-for-agent@');
    expect(f.ghSim.createdLabels.map(l => l.name).sort()).toEqual([
      'needs-info', 'needs-triage', 'ready-for-agent', 'ready-for-human',
      'wayfinder:grilling', 'wayfinder:map', 'wayfinder:prototype', 'wayfinder:research', 'wayfinder:task', 'wontfix',
    ]);
    expect(body.board_mode).toBe('create');
    expect(f.ghSim.createdBoards).toHaveLength(1);
    const boardId = f.ghSim.createdBoards[0]!;
    expect(body.board_id).toBe(boardId);
    expect(f.storage.getConfiguration(f.projectId).view.configuration.github_project?.id).toBe(boardId);
  });

  it('AC-2: Configurar fluxo acrescenta o workflow de formato a um projeto cadastrado que já tem o restante e não o duplica depois', async () => {
    const f = await setup({ baseFiles: { 'docs/agents/domain.md': mattTemplates['domain.md'], 'docs/agents/issue-tracker.md': mattTemplates['issue-tracker-github.md'], 'docs/agents/triage-labels.md': mattTemplates['triage-labels.md'] } });
    const run = () => f.app.inject({ method: 'POST', url: `/api/v1/projects/${f.projectId}/flow-setup`, headers: { ...f.headers, 'idempotency-key': randomUUID() }, payload: {} });
    const first = await run();
    expect(first.json<{ files_written: string[] }>().files_written).toContain('.github/workflows/check-ready-for-agent.yaml');
    expect(readMarker(f.projectDir)?.commits?.[0]?.files).toContain('.github/workflows/check-ready-for-agent.yaml');
    const second = await run();
    expect(second.json<{ files_written: string[]; commit_sha: string | null }>()).toMatchObject({ files_written: [], commit_sha: null });
    expect(readMarker(f.projectDir)?.commits).toHaveLength(1);
  });

  it('AC-3: Configurar fluxo não sobrescreve o workflow de formato que já existe, editado à mão', async () => {
    const handEdited = '# editado à mão\nname: meu\n';
    const f = await setup({ baseFiles: { '.github/workflows/check-ready-for-agent.yaml': handEdited } });
    const response = await f.app.inject({ method: 'POST', url: `/api/v1/projects/${f.projectId}/flow-setup`, headers: { ...f.headers, 'idempotency-key': randomUUID() }, payload: {} });
    expect(response.json<{ files_written: string[] }>().files_written).not.toContain('.github/workflows/check-ready-for-agent.yaml');
    expect(readFileSync(join(f.projectDir, '.github', 'workflows', 'check-ready-for-agent.yaml'), 'utf8')).toBe(handEdited);
  });

  it('AC-2: Executar Configurar fluxo duas vezes seguidas não altera nada na segunda', async () => {
    const f = await setup();
    const first = await f.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${f.projectId}/flow-setup`,
      headers: { ...f.headers, 'idempotency-key': randomUUID() },
      payload: {},
    });
    expect(first.statusCode).toBe(200);
    const commitsAfterFirst = readMarker(f.projectDir)?.commits?.length ?? 0;
    const labelsAfterFirst = f.ghSim.createdLabels.length;
    const boardsAfterFirst = f.ghSim.createdBoards.length;
    const revisionAfterFirst = f.storage.getConfiguration(f.projectId).view.configuration.revision;

    const second = await f.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${f.projectId}/flow-setup`,
      headers: { ...f.headers, 'idempotency-key': randomUUID() },
      payload: {},
    });
    expect(second.statusCode).toBe(200);
    const body = second.json<{
      state: string; commit_sha: string | null; files_written: string[];
      labels_created: string[]; board_mode: string; ready_for_agent_applied: unknown[];
    }>();
    expect(body).toMatchObject({
      state: 'completed',
      commit_sha: null,
      files_written: [],
      labels_created: [],
      board_mode: 'configured',
      ready_for_agent_applied: [],
    });
    expect(readMarker(f.projectDir)?.commits).toHaveLength(commitsAfterFirst);
    expect(f.ghSim.createdLabels).toHaveLength(labelsAfterFirst);
    expect(f.ghSim.createdBoards).toHaveLength(boardsAfterFirst);
    expect(f.storage.getConfiguration(f.projectId).view.configuration.revision).toBe(revisionAfterFirst);
  });

  it('AC-1 (multiple projects): pauses in awaiting_choice and associates the chosen Project on confirmation', async () => {
    const f = await setup({
      remoteProjects: [
        { id: 'PVT_A', number: 10, title: 'Roadmap A' },
        { id: 'PVT_B', number: 11, title: 'Sprint B' },
      ],
    });
    const preview = await f.app.inject({ method: 'GET', url: `/api/v1/projects/${f.projectId}/flow-setup`, headers: f.headers });
    expect(preview.statusCode).toBe(200);
    expect(preview.json<{ board_mode: string; board_candidates: Array<{ id: string }> }>()).toMatchObject({
      board_mode: 'awaiting_choice',
      board_candidates: [{ id: 'PVT_A' }, { id: 'PVT_B' }],
    });

    const first = await f.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${f.projectId}/flow-setup`,
      headers: { ...f.headers, 'idempotency-key': randomUUID() },
      payload: {},
    });
    expect(first.statusCode).toBe(200);
    expect(first.json<{ state: string; board_mode: string; board_id: string | null }>()).toMatchObject({
      state: 'awaiting_choice',
      board_mode: 'awaiting_choice',
      board_id: null,
    });
    expect(f.ghSim.createdBoards).toHaveLength(0);

    const chosen = await f.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${f.projectId}/flow-setup`,
      headers: { ...f.headers, 'idempotency-key': randomUUID() },
      payload: { github_project_id: 'PVT_B' },
    });
    expect(chosen.statusCode).toBe(200);
    expect(chosen.json<{ state: string; board_mode: string; board_id: string }>()).toMatchObject({
      state: 'completed',
      board_mode: 'associate',
      board_id: 'PVT_B',
    });
    expect(f.storage.getConfiguration(f.projectId).view.configuration.github_project?.id).toBe('PVT_B');
    expect(f.ghSim.createdBoards).toHaveLength(0);
  });

  it('AC-3: Arquivos idênticos aos modelos antigos da Fábrica são substituídos só depois da confirmação; arquivos diferentes deles não são tocados', async () => {
    const legacyDomain = [
      '# Domain docs',
      '',
      'Before exploring a domain, read `GLOSSARY.md` at the repository root. If `GLOSSARY-MAP.md` exists, follow it to the glossaries relevant to the task. Read related decisions in `docs/adr/` and, for multiple contexts, `src/<context>/docs/adr/`.',
      '',
      'Proceed when these documents do not exist. Create terminology and decisions lazily as they are resolved. Use glossary terms in code discussions, tickets and proposals; surface conflicts with an existing ADR before changing its decision.',
      '',
      'The initial layout is single-context: root `GLOSSARY.md` and `docs/adr/`. The scaffold provides these consumer rules without inventing domain terms or decisions.',
      '',
    ].join('\n');
    const legacyTracker = [
      '# Issue tracker: GitHub',
      '',
      'Issues and specifications live in GitHub Issues. Use the `gh` CLI in this repository; resolve the repository from its configured GitHub remote. If no remote exists, ask the operator to configure it before tracker operations.',
      '',
      '- Read: `gh issue view <number> --json number,title,body,labels,comments`.',
      '- List: `gh issue list --state open --json number,title,body,labels`.',
      '- Publishing a ticket means creating a GitHub issue, with authorization for that write. Pass multiline content using `--body-file`.',
      '- Use native sub-issues and blocking dependencies when available; otherwise record `Part of #<parent>` and `Blocked by: #<number>` explicitly in the issue body.',
      '- Claiming, commenting, applying labels and closing issues are remote writes and require the corresponding authorization.',
      '',
      '## Pull requests as a triage surface',
      '',
      '**PRs as a request surface: no.**',
      '',
      'Triage labels do not replace the factory\'s Ready, exclusive assignee and Project membership requirements. Scaffold does not create labels, issues or Projects.',
      '',
    ].join('\n');
    const editedTriage = '# Triage labels\n\nCustomizado pelo time.\n';
    const f = await setup({
      baseFiles: {
        'docs/agents/domain.md': legacyDomain,
        'docs/agents/issue-tracker.md': legacyTracker,
        'docs/agents/triage-labels.md': editedTriage,
      },
    });

    const preview = await f.app.inject({ method: 'GET', url: `/api/v1/projects/${f.projectId}/flow-setup`, headers: f.headers });
    expect(preview.statusCode).toBe(200);
    expect(preview.json<{ legacy_files: string[] }>().legacy_files).toEqual([
      'docs/agents/domain.md',
      'docs/agents/issue-tracker.md',
    ]);

    const withoutConfirm = await f.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${f.projectId}/flow-setup`,
      headers: { ...f.headers, 'idempotency-key': randomUUID() },
      payload: {},
    });
    expect(withoutConfirm.statusCode).toBe(200);
    expect(withoutConfirm.json<{ legacy_files_remaining: string[] }>().legacy_files_remaining).toEqual([
      'docs/agents/domain.md',
      'docs/agents/issue-tracker.md',
    ]);
    expect(readFileSync(join(f.projectDir, 'docs', 'agents', 'domain.md'), 'utf8')).toBe(legacyDomain);
    expect(readFileSync(join(f.projectDir, 'docs', 'agents', 'issue-tracker.md'), 'utf8')).toBe(legacyTracker);
    expect(readFileSync(join(f.projectDir, 'docs', 'agents', 'triage-labels.md'), 'utf8')).toBe(editedTriage);

    const withConfirm = await f.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${f.projectId}/flow-setup`,
      headers: { ...f.headers, 'idempotency-key': randomUUID() },
      payload: {
        replace_legacy_files: ['docs/agents/domain.md', 'docs/agents/issue-tracker.md', 'docs/agents/triage-labels.md'],
      },
    });
    expect(withConfirm.statusCode).toBe(200);
    expect(withConfirm.json<{ legacy_files_remaining: string[]; files_written: string[] }>()).toMatchObject({
      legacy_files_remaining: [],
      files_written: ['docs/agents/domain.md', 'docs/agents/issue-tracker.md'],
    });
    expect(readFileSync(join(f.projectDir, 'docs', 'agents', 'domain.md'), 'utf8')).toBe(mattTemplates['domain.md']);
    expect(readFileSync(join(f.projectDir, 'docs', 'agents', 'issue-tracker.md'), 'utf8')).toBe(mattTemplates['issue-tracker-github.md']);
    expect(readFileSync(join(f.projectDir, 'docs', 'agents', 'triage-labels.md'), 'utf8')).toBe(editedTriage);
  });

  it('AC-4: A lista de issues para ready-for-agent contém só issues abertas com critérios válidos e sem o rótulo; nada é aplicado sem confirmação', async () => {
    const validBody = '## Objetivo\nImplementar busca.\n\n## Critérios de aceite\n- [ ] Retorna resultados filtrados\n';
    const f = await setup({
      issues: [
        { id: 'I_1', number: 1, title: 'Com critérios no corpo', body: validBody, labels: ['bug'] },
        {
          id: 'I_2', number: 2, title: 'Com critérios no Agent Brief', body: 'Rascunho inicial.',
          comments: [{ body: `## Agent Brief\n\n${validBody}`, authorAssociation: 'MEMBER' }],
        },
        { id: 'I_3', number: 3, title: 'Já pronta', body: validBody, labels: ['ready-for-agent'] },
        { id: 'I_4', number: 4, title: 'Sem critérios', body: 'Só uma ideia.' },
        { id: 'I_5', number: 5, title: 'Fechada', body: validBody, state: 'CLOSED' },
        { id: 'I_6', number: 6, title: 'Para humano', body: validBody, labels: ['ready-for-human'] },
        { id: 'I_7', number: 7, title: 'Wayfinder', body: validBody, labels: ['wayfinder:task'] },
        { id: 'I_8', number: 8, title: 'Spec', body: validBody, subIssues: { total: 2, completed: 0 } },
      ],
    });

    const preview = await f.app.inject({ method: 'GET', url: `/api/v1/projects/${f.projectId}/flow-setup`, headers: f.headers });
    expect(preview.statusCode).toBe(200);
    const previewBody = preview.json<{ ready_for_agent_candidates: Array<{ id: string; number: number }> }>();
    expect(previewBody.ready_for_agent_candidates.map(item => item.id)).toEqual(['I_1', 'I_2']);
    expect(f.ghSim.addedIssueLabels).toHaveLength(0);

    const withoutConfirm = await f.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${f.projectId}/flow-setup`,
      headers: { ...f.headers, 'idempotency-key': randomUUID() },
      payload: {},
    });
    expect(withoutConfirm.statusCode).toBe(200);
    expect(withoutConfirm.json<{ ready_for_agent_applied: unknown[]; ready_for_agent_remaining: Array<{ id: string }> }>()).toMatchObject({
      ready_for_agent_applied: [],
      ready_for_agent_remaining: [{ id: 'I_1' }, { id: 'I_2' }],
    });
    expect(f.ghSim.addedIssueLabels).toHaveLength(0);
  });

  it('AC-5: Depois de aplicar, essas issues voltam a ser Disponíveis no Quadro', async () => {
    const validBody = '## Objetivo\nImplementar busca.\n\n## Critérios de aceite\n- [ ] Retorna resultados filtrados\n';
    const f = await setup({
      remoteProjects: [
        {
          id: 'PVT_EXISTING', number: 2, title: 'Widgets Board',
          fields: [{ id: 'FIELD_OLD', name: 'Status', options: [{ id: 'O1', name: 'Todo' }, { id: 'O2', name: 'In Progress' }, { id: 'O3', name: 'Done' }] }],
        },
      ],
      issues: [
        { id: 'I_1', number: 1, title: 'Com critérios no corpo', body: validBody },
        {
          id: 'I_2', number: 2, title: 'Com critérios no Agent Brief', body: 'Rascunho inicial.',
          comments: [{ body: `## Agent Brief\n\n${validBody}`, authorAssociation: 'OWNER' }],
        },
      ],
    });

    // Simulate a project that already had a configured GitHub Project and an active Board snapshot in Triagem before Configurar fluxo.
    await f.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${f.projectId}/flow-setup`,
      headers: { ...f.headers, 'idempotency-key': randomUUID() },
      payload: {},
    });
    const beforeBoard = await f.app.inject({ method: 'POST', url: `/api/v1/projects/${f.projectId}/board/sync`, headers: f.headers, payload: {} });
    expect(beforeBoard.statusCode).toBe(200);
    expect(beforeBoard.json<BoardView>().columns.triage.map(card => card.issue_id)).toEqual(['I_1', 'I_2']);

    const opId = randomUUID();
    const apply = await f.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${f.projectId}/flow-setup`,
      headers: { ...f.headers, 'idempotency-key': opId },
      payload: { ready_for_agent_issue_ids: ['I_1', 'I_2'] },
    });
    expect(apply.statusCode).toBe(200);
    expect(apply.json<{
      operation_id: string;
      ready_for_agent_applied: Array<{ id: string }>;
      ready_for_agent_remaining: unknown[];
    }>()).toMatchObject({
      operation_id: opId,
      ready_for_agent_applied: [{ id: 'I_1' }, { id: 'I_2' }],
      ready_for_agent_remaining: [],
    });
    expect(f.ghSim.addedIssueLabels).toHaveLength(2);

    // Replaying the same Idempotency-Key returns the same result without repeating mutations; a different body conflicts.
    const replay = await f.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${f.projectId}/flow-setup`,
      headers: { ...f.headers, 'idempotency-key': opId },
      payload: { ready_for_agent_issue_ids: ['I_1', 'I_2'] },
    });
    expect(replay.statusCode).toBe(200);
    expect(f.ghSim.addedIssueLabels).toHaveLength(2);
    const conflict = await f.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${f.projectId}/flow-setup`,
      headers: { ...f.headers, 'idempotency-key': opId },
      payload: {},
    });
    expect(conflict.statusCode).toBe(409);

    const op = await f.app.inject({ method: 'GET', url: `/api/v1/operations/${opId}`, headers: f.headers });
    expect(op.statusCode).toBe(200);
    expect(op.json<{ kind: string; state: string }>()).toMatchObject({ kind: 'project.flow_setup', state: 'succeeded' });

    const board = await f.app.inject({ method: 'GET', url: `/api/v1/projects/${f.projectId}/board`, headers: f.headers });
    expect(board.statusCode).toBe(200);
    const boardView = board.json<BoardView>();
    expect(boardView.sync).toMatchObject({ state: 'synced' });
    expect(boardView.columns.triage).toHaveLength(0);
    expect(boardView.columns.backlog.map(card => ({ id: card.issue_id, code: card.situation.code }))).toEqual([
      { id: 'I_1', code: 'available' },
      { id: 'I_2', code: 'available' },
    ]);
  });

  it('AC-4 (operator command guard): recusa escrita de add_label sem autorização do operador ou sem operação registrada', async () => {
    const f = await setup();
    const ungranted = createGitHub({
      context: { kind: 'gh_config', cwd: f.directory, executable: '/usr/local/bin/gh' },
      runnerFactory: () => f.ghSim.runner,
    });
    const denied = await ungranted.mutateOperatorCommand({
      command: { kind: 'add_label', issueId: 'I_1', labelId: 'LBL_1' },
      operationId: randomUUID(),
      accountId: 'ACCOUNT_test',
      authorize: async () => undefined,
    });
    expect(denied).toMatchObject({ sent: false, reason: 'MUTATION_NOT_AUTHORIZED' });

    const granted = createGitHub({
      context: { kind: 'gh_config', cwd: f.directory, executable: '/usr/local/bin/gh' },
      runnerFactory: () => f.ghSim.runner,
      operatorCommandAuthorization: { kind: 'operator_command', registry: createOperatorCommandRegistry(f.storage) },
    });
    const unregistered = await granted.mutateOperatorCommand({
      command: { kind: 'add_label', issueId: 'I_1', labelId: 'LBL_1' },
      operationId: randomUUID(),
      accountId: 'ACCOUNT_test',
      authorize: async () => undefined,
    });
    expect(unregistered).toMatchObject({ sent: false, reason: 'OPERATION_NOT_REGISTERED' });
    expect(f.ghSim.addedIssueLabels).toHaveLength(0);
  });
});

describe('Configurar fluxo: efeitos no GitHub Project com recibo persistido', () => {
  const post = (f: Awaited<ReturnType<typeof setup>>) => f.app.inject({
    method: 'POST', url: `/api/v1/projects/${f.projectId}/flow-setup`, headers: { ...f.headers, 'idempotency-key': randomUUID() }, payload: {},
  });
  const kinds = (f: Awaited<ReturnType<typeof setup>>) => f.storage.listFlowBoardOperations(f.projectId).map(operation => `${operation.kind}:${operation.state}`);

  it('uma resposta perdida no meio da criação do Project não cria um segundo Project na tentativa seguinte, nem depois de reiniciar', async () => {
    const f = await setup({ loseResponseOnce: ['FactoryLinkBoardRepository'] });
    const first = await post(f);
    expect(first.statusCode).toBeGreaterThanOrEqual(400);
    expect(f.ghSim.createdBoards).toHaveLength(1);
    expect(f.storage.getConfiguration(f.projectId).view.configuration.github_project).toBeNull();
    // The effects reached GitHub and were recorded before being sent: the link is the one whose result is not known.
    expect(kinds(f)).toEqual(['create_board:confirmed', 'configure_status:confirmed', 'link_repository:unknown']);

    // A restart finds nothing running and forgets nothing.
    f.storage.interruptCreations();
    expect(kinds(f)).toEqual(['create_board:confirmed', 'configure_status:confirmed', 'link_repository:unknown']);

    const second = await post(f);
    expect(second.statusCode).toBe(200);
    expect(f.ghSim.createdBoards).toHaveLength(1);
    expect(second.json<{ state: string; board_id: string | null }>()).toMatchObject({ state: 'completed', board_id: f.ghSim.createdBoards[0] });
    expect(f.storage.getConfiguration(f.projectId).view.configuration.github_project?.id).toBe(f.ghSim.createdBoards[0]);
    expect(kinds(f).every(item => item.endsWith(':confirmed'))).toBe(true);
    expect(f.ghSim.projects.get(f.ghSim.createdBoards[0]!)?.repositories).toEqual(['REPO_1']);
  });

  it('um efeito em voo quando o controlador cai fica desconhecido e é conferido no GitHub, nunca reenviado às cegas', async () => {
    const f = await setup();
    const operationId = randomUUID();
    f.storage.registerFlowSetupCommand({ operationId, projectId: f.projectId, body: {} });
    const authorization = {
      format_version: 1 as const, source_operation_id: operationId, plan_hash: 'a'.repeat(64), account_id: 'ACCOUNT_test', creation_id: f.projectId,
      actions: ['create_board', 'configure_status', 'link_repository', 'configure_view', 'verify_board'] as ('create_board' | 'configure_status' | 'link_repository' | 'configure_view' | 'verify_board')[],
    };
    const expectedIdentity = {
      format_version: 1 as const, owner_id: 'OWNER_acme', board_name: 'Widgets', marker: `Factory-FlowSetupBoard:${f.projectId}:${'a'.repeat(64)}`, repository_id: 'REPO_1',
      project_id: null, status_field_id: null, expected_status_names: ['Backlog', 'Ready', 'In progress', 'In review', 'Done'], view_id: null, view_name: 'Kanban', view_layout: 'BOARD_LAYOUT' as const,
    };
    const intent = f.storage.recordFlowBoardIntent({ projectId: f.projectId, operationId: randomUUID(), kind: 'create_board', scopeKey: 'board', authorization, expectedIdentity });
    const claimed = f.storage.claimFlowBoardOperation(intent.operation_id, intent.revision)!;
    f.storage.markFlowBoardOperationSent(claimed.operation_id, claimed.revision);
    expect(kinds(f)).toEqual(['create_board:running']);

    f.storage.interruptCreations();
    expect(f.storage.listFlowBoardOperations(f.projectId)).toMatchObject([{ operation_id: intent.operation_id, state: 'unknown', reason: 'IMPORT_INTERRUPTED' }]);
    expect(f.storage.getOperation(intent.operation_id)).toMatchObject({ kind: 'project.flow_board.effect', resource: { type: 'project', id: f.projectId }, state: 'unknown' });
  });

  it('um efeito que falhou com resultado conhecido não é retomado: a tentativa seguinte registra uma nova intenção e mantém o que já foi confirmado', async () => {
    const f = await setup();
    const operationId = randomUUID();
    f.storage.registerFlowSetupCommand({ operationId, projectId: f.projectId, body: {} });
    const actions = ['create_board', 'configure_status', 'link_repository', 'configure_view', 'verify_board'] as ('create_board' | 'configure_status' | 'link_repository' | 'configure_view' | 'verify_board')[];
    const authorization = { format_version: 1 as const, source_operation_id: operationId, plan_hash: 'b'.repeat(64), account_id: 'ACCOUNT_test', creation_id: f.projectId, actions };
    const expectedIdentity = {
      format_version: 1 as const, owner_id: 'OWNER_acme', board_name: 'Widgets', marker: `Factory-FlowSetupBoard:${f.projectId}:${'b'.repeat(64)}`, repository_id: 'REPO_1',
      project_id: null, status_field_id: null, expected_status_names: ['Backlog', 'Ready', 'In progress', 'In review', 'Done'], view_id: null, view_name: 'Kanban', view_layout: 'BOARD_LAYOUT' as const,
    };
    const record = () => f.storage.recordFlowBoardIntent({ projectId: f.projectId, operationId: randomUUID(), kind: 'create_board', scopeKey: 'board', authorization, expectedIdentity });
    const first = record();
    expect(record().operation_id).toBe(first.operation_id);
    const claimed = f.storage.claimFlowBoardOperation(first.operation_id, first.revision)!;
    f.storage.finishFlowBoardOperation(claimed.operation_id, claimed.revision, 'failed_known', null, 'BOARD_TARGET_NOT_AUTHORIZED');
    expect(f.storage.listFlowBoardOperations(f.projectId)).toEqual([]);
    const retried = record();
    expect(retried.operation_id).not.toBe(first.operation_id);
    expect(retried.scope_key).toBe('board#2');
    expect(f.storage.listFlowBoardOperations(f.projectId).map(operation => operation.operation_id)).toEqual([retried.operation_id]);
  });

  it('as operações de Project do fluxo pertencem ao projeto: entram no inventário de exclusão com seus recibos', async () => {
    const f = await setup();
    expect((await post(f)).statusCode).toBe(200);
    const inventory = f.storage.getProjectDeletionInventory(f.projectId);
    const operations = f.storage.listFlowBoardOperations(f.projectId);
    expect(operations).toHaveLength(5);
    expect(inventory.keys.project_flow_board_operations).toEqual(operations.map(operation => JSON.stringify([operation.operation_id])).sort());
    for (const operation of operations) expect(inventory.keys.operation_requests).toContain(JSON.stringify([operation.operation_id]));
  });
});

describe('Configurar fluxo: setup sobre alterações não commitadas', () => {
  it('recusa, nomeando os arquivos, quando o setup gravaria sobre uma edição não commitada na branch em checkout, antes de qualquer escrita no GitHub', async () => {
    const f = await setup({ baseFiles: { 'CLAUDE.md': '# Meu projeto\n' }, dirty: [' M CLAUDE.md'] });
    writeFileSync(join(f.projectDir, 'CLAUDE.md'), '# Meu projeto\n\nEdição ainda não commitada.\n', 'utf8');
    const response = await f.app.inject({ method: 'POST', url: `/api/v1/projects/${f.projectId}/flow-setup`, headers: { ...f.headers, 'idempotency-key': randomUUID() }, payload: {} });
    expect(response.statusCode).toBe(409);
    expect(response.json<{ code: string; message: string; recovery?: string }>()).toMatchObject({ code: 'FLOW_SETUP_WORKTREE_DIRTY', message: expect.stringContaining('CLAUDE.md') });
    expect(readFileSync(join(f.projectDir, 'CLAUDE.md'), 'utf8')).toBe('# Meu projeto\n\nEdição ainda não commitada.\n');
    expect(readMarker(f.projectDir)?.commits).toEqual([]);
    expect(f.ghSim.createdLabels).toEqual([]);
    expect(f.ghSim.createdBoards).toEqual([]);
  });
});

describe('Configurar fluxo: resultado da execução', () => {
  const allLabels = [
    'needs-info', 'needs-triage', 'ready-for-agent', 'ready-for-human',
    'wayfinder:grilling', 'wayfinder:map', 'wayfinder:prototype', 'wayfinder:research', 'wayfinder:task', 'wontfix',
  ];

  it('o resultado lista os arquivos gravados e os rótulos criados nesta execução, e a repetição da mesma operação devolve o mesmo resultado', async () => {
    const f = await setup();
    const key = randomUUID();
    const send = () => f.app.inject({ method: 'POST', url: `/api/v1/projects/${f.projectId}/flow-setup`, headers: { ...f.headers, 'idempotency-key': key }, payload: {} });
    const first = await send();
    expect(first.statusCode).toBe(200);
    const body = first.json<{ files_written: string[]; labels_created: string[]; commit_sha: string | null }>();
    expect(body.files_written).toContain('.github/workflows/check-ready-for-agent.yaml');
    expect(body.files_written.length).toBeGreaterThan(1);
    expect([...body.labels_created].sort()).toEqual(allLabels);
    expect(body.commit_sha).toMatch(/^[a-f0-9]{40}$/);

    const replay = await send();
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual(first.json());
  });

  it('repetir a chave de uma tentativa que falhou não devolve um sucesso vazio: informa a falha, e uma nova operação executa de novo', async () => {
    const f = await setup({ loseResponseOnce: ['FactoryLinkBoardRepository'] });
    const key = randomUUID();
    const send = (idempotencyKey: string) => f.app.inject({ method: 'POST', url: `/api/v1/projects/${f.projectId}/flow-setup`, headers: { ...f.headers, 'idempotency-key': idempotencyKey }, payload: {} });
    const failed = await send(key);
    expect(failed.statusCode).toBeGreaterThanOrEqual(400);
    // The failed attempt already wrote the files and created the labels.
    expect(f.ghSim.createdLabels.map(l => l.name).sort()).toEqual(allLabels);

    const sameKey = await send(key);
    expect(sameKey.statusCode).toBe(409);
    expect(JSON.stringify(sameKey.json())).toContain('FLOW_SETUP_PREVIOUS_ATTEMPT_FAILED');

    const next = await send(randomUUID());
    expect(next.statusCode).toBe(200);
    expect(next.json<{ state: string; board_id: string | null }>()).toMatchObject({ state: 'completed', board_id: f.ghSim.createdBoards[0] });
  });
});

describe('Configurar fluxo só aparece quando falta setup', () => {
  const pending = async (f: Awaited<ReturnType<typeof setup>>) => {
    const response = await f.app.inject({ url: '/api/v1/projects', headers: f.headers });
    expect(response.statusCode).toBe(200);
    return response.json<{ items: Array<{ id: string; flow_setup_pending?: boolean | null }> }>().items.find(item => item.id === f.projectId)?.flow_setup_pending;
  };
  const configure = (f: Awaited<ReturnType<typeof setup>>) => f.app.inject({ method: 'POST', url: `/api/v1/projects/${f.projectId}/flow-setup`, headers: { ...f.headers, 'idempotency-key': randomUUID() }, payload: {} });

  it('AC-6: Configurar fluxo lê o workflow "Item closed" do Project depois de configurar; a listagem de Projetos não lê', async () => {
    const f = await setup();
    expect(f.getProjectWorkflows).not.toHaveBeenCalled();
    expect((await configure(f)).json<{ state: string }>().state).toBe('completed');
    expect(f.getProjectWorkflows).toHaveBeenCalledTimes(1);
    await pending(f);
    expect(f.getProjectWorkflows).toHaveBeenCalledTimes(1);
  });

  it('AC-1: um projeto com os arquivos do setup e o Project configurado não tem setup pendente na lista', async () => {
    const f = await setup();
    expect((await configure(f)).json<{ state: string }>().state).toBe('completed');
    expect(await pending(f)).toBe(false);
  });

  it('AC-2: um projeto sem os arquivos do setup tem setup pendente', async () => {
    const f = await setup();
    expect(await pending(f)).toBe(true);
  });

  it('AC-2: um projeto configurado a que falta o workflow da Action de formato tem setup pendente', async () => {
    const f = await setup();
    await configure(f);
    const marker = readMarker(f.projectDir)!;
    const { '.github/workflows/check-ready-for-agent.yaml': _workflow, ...rest } = marker.baseFiles ?? {};
    writeMarker(f.projectDir, { ...marker, baseFiles: rest });
    expect(await pending(f)).toBe(true);
  });

  it('AC-2: um projeto com os arquivos do setup, mas sem o GitHub Project configurado, tem setup pendente', async () => {
    const f = await setup({ remoteProjects: [{ id: 'PVT_A', number: 10, title: 'Roadmap A' }, { id: 'PVT_B', number: 11, title: 'Sprint B' }] });
    expect((await configure(f)).json<{ state: string }>().state).toBe('awaiting_choice');
    expect(Object.keys(readMarker(f.projectDir)?.baseFiles ?? {})).toContain('.github/workflows/check-ready-for-agent.yaml');
    expect(await pending(f)).toBe(true);
  });

  it('AC-4: depois de executar Configurar fluxo a próxima listagem já não marca setup pendente', async () => {
    const f = await setup();
    expect(await pending(f)).toBe(true);
    await configure(f);
    expect(await pending(f)).toBe(false);
  });

  it('AC-5: a listagem de Projetos não faz chamadas ao GitHub para calcular o estado do setup', async () => {
    const f = await setup();
    await configure(f);
    const count = () => f.ghSim.calls.length + baseGitHub.getRepository.mock.calls.length + baseGitHub.getIdentity.mock.calls.length + baseGitHub.resolveBranch.mock.calls.length;
    const before = count();
    expect(await pending(f)).toBe(false);
    expect(count()).toBe(before);
  });
});
