import { Value } from '@sinclair/typebox/value';
import { Type } from '@sinclair/typebox';
import type { Static, TSchema } from '@sinclair/typebox';
import {
  BoardIssue, BoardItem, GitHubAccount, GitHubBranch, GitHubProject, GitHubProjectDetails, GitHubRepository,
  GitHubId, GitHubIssueReference, GitHubProjectOwner, GitHubProjectSelection,
  IssueBlocker, IssueComment, IssueContext, IssueMembership, MapChild, ProjectItem, RepositoryReference, StatusField, SubIssuesProgress,
  V3StatusMapping, type GitHubQueryResult, type MapChildren,
} from '#contracts';
import { GraphQLReader, collect, object, result, string } from './transport.js';
import * as queries from './queries.js';
import { agentBriefOf } from './agent-brief.js';

const CommitIdentitySource = Type.Object({ ...GitHubAccount.properties, databaseId: Type.Integer({ minimum: 1 }) }, { additionalProperties: false });
export type CommitIdentitySource = Static<typeof CommitIdentitySource>;
export function checked<T extends TSchema>(schema: T, value: unknown): Static<T> {
  if (!Value.Check(schema, value)) throw new Error('RESPONSE_INVALID');
  return value;
}
function validBranch(branch: unknown): branch is string {
  return typeof branch === 'string' && branch.length > 0 && branch.length <= 1024 &&
    !/[\x00-\x20\x7f~^:?*\[\\]/.test(branch) && !branch.startsWith('-') && !branch.startsWith('/') &&
    !branch.endsWith('/') && !branch.endsWith('.') && !branch.includes('..') && !branch.includes('@{') &&
    branch !== '@' && branch.split('/').every((part) => part.length > 0 && !part.startsWith('.') && !part.endsWith('.lock'));
}
export function repository(node: unknown): GitHubRepository {
  const raw = object(node);
  return checked(GitHubRepository, {
    id: raw.id, owner: raw.owner, name: raw.name, url: raw.url, isArchived: raw.isArchived, isPrivate: raw.isPrivate,
    defaultBranch: raw.defaultBranchRef === null ? null : object(raw.defaultBranchRef).name,
  });
}
function project(node: unknown): GitHubProject {
  const raw = object(node);
  const owner = object(raw.owner);
  return checked(GitHubProject, { id: raw.id, number: raw.number, title: raw.title, url: raw.url, closed: raw.closed,
    owner: { id: owner.id, login: owner.login, kind: owner.__typename === 'User' ? 'user' : owner.__typename === 'Organization' ? 'organization' : null } });
}
function child(data: Record<string, unknown>, parent: string, key: string): unknown {
  return data[parent] === null ? null : object(data[parent])[key];
}
function invalid<T>(): GitHubQueryResult<T> { return result('invalid_input', null, ['INPUT_INVALID']); }
function inaccessible<T>(): GitHubQueryResult<T> { return result('inaccessible', null, ['NOT_FOUND_OR_INACCESSIBLE']); }
function mapResponse<T>(response: GitHubQueryResult<Record<string, unknown>>, select: (data: Record<string, unknown>) => unknown, decode: (value: unknown) => T): GitHubQueryResult<T> {
  if (!response.data) return { ...response, data: null };
  try {
    const value = select(response.data);
    if (value === null) return response.state === 'complete' ? inaccessible() : { ...response, data: null };
    return { ...response, data: decode(value) };
  } catch { return result('unavailable', null, ['RESPONSE_INVALID']); }
}
/** A built-in automation of a GitHub Project and whether it is on. */
export interface ProjectWorkflow { name: string; enabled: boolean }
export type ProjectSelection = GitHubProjectSelection;
export type IssueReference = GitHubIssueReference;
export interface RepositoryOpenIssue {
  id: string;
  number: number;
  title: string;
  body: string;
  url: string;
  labels: string[];
  labelsComplete: boolean;
  agentBrief: string | null;
  subIssues: { total: number; completed: number } | null;
}

const QueueIssueContext = Type.Object({ ...Type.Omit(IssueContext, ['comments', 'references']).properties, agentBrief: Type.Optional(Type.String({ maxLength: 1_000_000 })), subIssues: Type.Optional(SubIssuesProgress),
  /** The number of the parent issue, when the issue is a sub-issue (read by the observation). */
  parentNumber: Type.Optional(Type.Integer({ minimum: 1 })),
  /** The title of the parent issue, when the issue is a sub-issue. */
  parentTitle: Type.Optional(Type.String({ maxLength: 1024 })) }, { additionalProperties: false });
export type IssueQueueContext = Static<typeof QueueIssueContext>;
/** Everything the authority check and the scope check of an attempt need, from a single GraphQL read. `project` is null when none was asked for or it is inaccessible. */
export interface IssueObservation { identity: GitHubAccount; issue: IssueQueueContext; project: GitHubProjectDetails | null }
/** GitHub refreshes the budget hourly; below this share of it the controller slows its own reads. */
export const lowQuotaShare = 0.25;
/** The project of a selection rarely changes: it is read once per this long, unless a mutation, a mapping error or a synchronization drops it. */
export const projectCacheTtlMs = 15 * 60_000;
export interface IssueCommentConfirmationContext {
  id: IssueContext['id'];
  repository: Pick<GitHubRepository, 'id'>;
  comments: IssueComment[];
}
export interface IssueStatusConfirmationContext {
  id: IssueContext['id'];
  repository: Pick<GitHubRepository, 'id'>;
  memberships: IssueMembership[];
}

function issueNodeById(response: GitHubQueryResult<Record<string, unknown>>, id: string): GitHubQueryResult<Record<string, unknown>> {
  if (!response.data) return { ...response, data: null };
  try {
    const raw = response.data.node === null ? null : object(response.data.node);
    if (raw === null) return response.state === 'complete' ? inaccessible() : { ...response, data: null };
    if (raw.__typename !== 'Issue' || raw.id !== id) return result('unavailable', null, ['RESPONSE_INVALID'], response.retryAtMs);
    checked(IssueContext.properties.id, raw.id);
    return { ...response, data: raw };
  } catch { return result('unavailable', null, ['RESPONSE_INVALID'], response.retryAtMs); }
}

function projectionResult<T>(data: T, parts: GitHubQueryResult<unknown>[]): GitHubQueryResult<T> {
  const codes = parts.flatMap((part) => part.diagnostics.map((entry) => entry.code));
  const retryAtMs = Math.max(0, ...parts.map((part) => part.retryAtMs ?? 0)) || null;
  const failureStates: GitHubQueryResult<unknown>['state'][] = ['authentication_invalid', 'context_unavailable', 'rate_limited', 'unavailable'];
  const failureCodes: Record<string, GitHubQueryResult<unknown>['state']> = {
    AUTHENTICATION_INVALID: 'authentication_invalid', CONTEXT_UNAVAILABLE: 'context_unavailable', RATE_LIMITED: 'rate_limited',
    CLI_UNAVAILABLE: 'unavailable', QUERY_FAILED: 'unavailable', QUERY_LIMIT: 'unavailable',
  };
  const state = failureStates.find((candidate) => parts.some((part) => part.state === candidate ||
    part.diagnostics.some(({ code }) => failureCodes[code] === candidate))) ??
    (parts.every((part) => part.state === 'complete') ? 'complete' : 'partial');
  return result(state, data, codes, retryAtMs);
}

function hasGlobalFailure(part: GitHubQueryResult<unknown>): boolean {
  return ['authentication_invalid', 'context_unavailable', 'rate_limited', 'unavailable'].includes(part.state) ||
    part.diagnostics.some(({ code }) => ['AUTHENTICATION_INVALID', 'CONTEXT_UNAVAILABLE', 'RATE_LIMITED', 'CLI_UNAVAILABLE', 'QUERY_FAILED', 'QUERY_LIMIT'].includes(code));
}

async function readMembershipsWithValues(reader: GraphQLReader, id: string,
  firstPage?: GitHubQueryResult<Record<string, unknown>>): Promise<{ memberships: IssueMembership[]; parts: GitHubQueryResult<unknown>[] }> {
  const memberships = await collect(reader, queries.membershipsQuery, { id }, (data) => child(data, 'node', 'projectItems'), (node) => checked(IssueMembership, {
    itemId: node.id, projectId: object(node.project).id, archived: node.isArchived, statusValues: [],
  }), undefined, firstPage);
  const parts: GitHubQueryResult<unknown>[] = [memberships];
  const populated: IssueMembership[] = [];
  // A first page that already carries `fieldValues` spares one query per membership.
  const valuePages = new Map<string, GitHubQueryResult<Record<string, unknown>>>();
  if (firstPage?.data) {
    for (const raw of connectionNodes(firstPage.data, 'node', 'projectItems')) {
      if (raw.fieldValues !== undefined && typeof raw.id === 'string') valuePages.set(raw.id, { ...firstPage, data: { node: raw } });
    }
  }
  if (hasGlobalFailure(memberships)) {
    return { memberships: (memberships.data ?? []).map((membership) => ({ ...membership, statusValues: [] })), parts };
  }
  for (const membership of memberships.data ?? []) {
    const fields = await collect(reader, queries.valuesQuery, { id: membership.itemId }, (data) => child(data, 'node', 'fieldValues'), (node) => {
      if (node.__typename !== 'ProjectV2ItemFieldSingleSelectValue') return null;
      return { kind: 'select' as const, field: checked(IssueMembership.properties.statusValues.items, {
        fieldId: object(node.field).id, optionId: node.optionId, name: node.name,
      }) };
    }, (node) => ['ProjectV2ItemFieldSingleSelectValue', 'ProjectV2ItemFieldNumberValue'].includes(String(node.__typename)) ? string(node.id) : null, valuePages.get(membership.itemId));
    parts.push(fields);
    populated.push({ ...membership, statusValues: (fields.data ?? []).flatMap((entry) => entry?.kind === 'select' ? [entry.field] : []) });
    if (hasGlobalFailure(fields)) break;
  }
  return { memberships: populated, parts };
}

/** The nodes of a connection already read in `data[parent][key]`; none when it is absent or malformed. */
function connectionNodes(data: Record<string, unknown>, parent: string, key: string): Record<string, unknown>[] {
  try {
    const connection = child(data, parent, key);
    if (connection === null || connection === undefined) return [];
    const nodes = object(connection).nodes;
    return Array.isArray(nodes) ? nodes.filter((node): node is Record<string, unknown> => typeof node === 'object' && node !== null) : [];
  } catch { return []; }
}

/**
 * The account, the issue and, when `projectId` is given, its project in one request. Connections the first page did not exhaust are completed
 * with their own queries, so the common case is one call and a large issue is still read whole.
 */
async function readIssueObservation(reader: GraphQLReader, id: string, projectId: string | null): Promise<GitHubQueryResult<IssueObservation>> {
  const response = await reader.query(queries.issueObservationQuery, { id, projectId: projectId ?? id, withProject: projectId !== null });
  const header = issueNodeById(response, id);
  if (!header.data) return { ...header, data: null };
  let identity: GitHubAccount; let issue: IssueQueueContext; let projectNode: Record<string, unknown> | null = null; let projectHeader: GitHubProject | null = null;
  try {
    identity = checked(GitHubAccount, response.data?.viewer);
    issue = checked(QueueIssueContext, { ...baseIssue(header.data), assignees: [], blockers: [], memberships: [] });
    if (projectId !== null && response.data?.project !== null && response.data?.project !== undefined) {
      projectNode = object(response.data.project);
      if (projectNode.__typename !== 'ProjectV2') throw new Error('RESPONSE_INVALID');
      projectHeader = project(projectNode);
    }
  } catch { return result('unavailable', null, ['RESPONSE_INVALID'], response.retryAtMs); }
  const connectionHeader = { ...header, data: { node: header.data } };
  const parts: GitHubQueryResult<unknown>[] = [header];
  const assignees = await collect(reader, queries.assigneesQuery, { id }, (value) => child(value, 'node', 'assignees'), (node) => checked(GitHubAccount, node), undefined, connectionHeader);
  parts.push(assignees);
  issue.assignees = assignees.data ?? [];
  if (hasGlobalFailure(assignees)) return projectionResult({ identity, issue, project: null }, parts);
  const blockers = await collect(reader, queries.blockersQuery, { id }, (value) => child(value, 'node', 'blockedBy'), (node) => checked(IssueBlocker, node), undefined, connectionHeader);
  parts.push(blockers);
  issue.blockers = blockers.data ?? [];
  if (hasGlobalFailure(blockers)) return projectionResult({ identity, issue, project: null }, parts);
  try {
    const { brief, hasOlder } = inlineBrief(header.data.comments);
    let agentBrief = brief;
    // The newest comments hold no brief: look for an older one in the whole thread.
    if (brief === null && hasOlder) {
      const comments = await collect(reader, queries.commentsQuery, { id }, (value) => child(value, 'node', 'comments'), (node) => checked(IssueComment, node));
      parts.push(comments);
      agentBrief = agentBriefOf(comments.data ?? []);
      if (hasGlobalFailure(comments)) return projectionResult({ identity, issue, project: null }, parts);
    }
    if (agentBrief !== null) issue.agentBrief = agentBrief;
    Object.assign(issue, subIssuesOf(header.data.subIssuesSummary));
    if (header.data.parent) {
      issue.parentNumber = checked(QueueIssueContext.properties.parentNumber, object(header.data.parent).number);
      issue.parentTitle = checked(QueueIssueContext.properties.parentTitle, object(header.data.parent).title);
    }
  } catch { return result('unavailable', null, ['RESPONSE_INVALID'], response.retryAtMs); }
  const memberships = await readMembershipsWithValues(reader, id, connectionHeader);
  parts.push(...memberships.parts);
  issue.memberships = memberships.memberships;
  let details: GitHubProjectDetails | null = null;
  if (projectHeader && projectNode && !memberships.parts.some(hasGlobalFailure)) {
    const fields = await collect(reader, queries.fieldsQuery, { id: projectHeader.id }, (value) => child(value, 'node', 'fields'), projectFieldDecoder, undefined, { ...response, data: { node: projectNode } });
    parts.push(fields);
    details = checked(GitHubProjectDetails, { project: projectHeader, singleSelectFields: (fields.data ?? []).flatMap((entry) => entry?.kind === 'select' ? [entry.field] : []) });
  }
  return projectionResult({ identity, issue, project: details }, parts);
}

async function readIssueCommentConfirmation(reader: GraphQLReader, id: string): Promise<GitHubQueryResult<IssueCommentConfirmationContext>> {
  const response = await reader.query(queries.issueCommentConfirmationQuery, { id });
  const header = issueNodeById(response, id);
  if (!header.data) return { ...header, data: null };
  let data: IssueCommentConfirmationContext;
  try {
    data = {
      id: checked(IssueContext.properties.id, header.data.id),
      repository: { id: checked(GitHubRepository.properties.id, object(header.data.repository).id) },
      comments: [],
    };
  } catch { return result('unavailable', null, ['RESPONSE_INVALID'], response.retryAtMs); }
  const comments = await collect(reader, queries.commentsQuery, { id }, (value) => child(value, 'node', 'comments'), (node) => checked(IssueComment, node), undefined, response);
  data.comments = comments.data ?? [];
  return projectionResult(data, [header, comments]);
}

async function readIssueStatusConfirmation(reader: GraphQLReader, id: string): Promise<GitHubQueryResult<IssueStatusConfirmationContext>> {
  const response = await reader.query(queries.issueStatusConfirmationQuery, { id });
  const header = issueNodeById(response, id);
  if (!header.data) return { ...header, data: null };
  let data: IssueStatusConfirmationContext;
  try {
    data = {
      id: checked(IssueContext.properties.id, header.data.id),
      repository: { id: checked(GitHubRepository.properties.id, object(header.data.repository).id) },
      memberships: [],
    };
  } catch { return result('unavailable', null, ['RESPONSE_INVALID'], response.retryAtMs); }
  if (hasGlobalFailure(header)) return projectionResult(data, [header]);
  const memberships = await readMembershipsWithValues(reader, id, response);
  data.memberships = memberships.memberships;
  return projectionResult(data, [header, ...memberships.parts]);
}

function projectFieldDecoder(node: Record<string, unknown>) {
  if (node.__typename === 'ProjectV2SingleSelectField') return { kind: 'select' as const, field: checked(StatusField, { id: node.id, name: node.name, options: node.options }) };
  if (!['ProjectV2Field', 'ProjectV2IterationField', 'ProjectV2MultiSelectField'].includes(String(node.__typename))) throw new Error('RESPONSE_INVALID');
  return null;
}
/** The shared part of every project item read; `content` is null when the card has none. */
function decodeProjectItem(node: Record<string, unknown>) {
  const content = node.content === null ? null : object(node.content);
  const kind = content?.__typename === 'Issue' ? 'issue' as const : content?.__typename === 'PullRequest' ? 'pull_request' as const : content?.__typename === 'DraftIssue' ? 'draft' as const : 'inaccessible' as const;
  const status = node.status ? object(node.status) : null;
  const item = checked(ProjectItem, { id: node.id, archived: node.isArchived, kind, contentId: content?.id ?? null,
    ...(status?.field ? { status: { fieldId: object(status.field).id, optionId: status.optionId ?? null } } : {}),
    ...(typeof content?.updatedAt === 'string' ? { updatedAt: content.updatedAt } : {}),
    title: content?.title ?? null, url: content?.url ?? null, executable: kind === 'issue' && node.isArchived === false });
  const itemUpdatedAt = typeof node.updatedAt === 'string' ? node.updatedAt : undefined;
  return { item, content, kind, itemUpdatedAt };
}
/** A capped connection of an issue read inline: its nodes and whether GitHub has more. */
export function cappedConnection<T>(connection: unknown, decode: (node: unknown) => T): { nodes: T[]; complete: boolean } {
  const raw = object(connection);
  if (!Array.isArray(raw.nodes)) throw new Error('RESPONSE_INVALID');
  return { nodes: raw.nodes.map(decode), complete: object(raw.pageInfo).hasNextPage === false };
}
/** The Agent Brief among the newest comments read inline, and whether older comments exist that were not read. */
function inlineBrief(connection: unknown): { brief: string | null; hasOlder: boolean } {
  const raw = object(connection);
  if (!Array.isArray(raw.nodes)) throw new Error('RESPONSE_INVALID');
  const comments = raw.nodes.map((value) => { const comment = object(value); return { body: string(comment.body), authorAssociation: typeof comment.authorAssociation === 'string' ? comment.authorAssociation : undefined }; });
  return { brief: agentBriefOf(comments), hasOlder: object(raw.pageInfo).hasPreviousPage === true };
}
/** A sub-issue of a map; its capped connections keep only what the card of the map reads. */
function mapChild(node: Record<string, unknown>): MapChild {
  const assignees = cappedConnection(node.assignees, (value) => checked(GitHubAccount, value));
  const blockers = cappedConnection(node.blockedBy, (value) => { const blocker = object(value); return { number: blocker.number, state: blocker.state }; });
  return checked(MapChild, { id: node.id, number: node.number, title: node.title, url: node.url, state: node.state, labels: labelNames(node.labels).nodes, assignees: assignees.nodes, blockers: blockers.nodes });
}
/** The sub-issue progress of an issue, or nothing when it has no sub-issues. */
function subIssuesOf(summary: unknown): { subIssues?: { total: number; completed: number } } {
  if (summary === null || summary === undefined) return {};
  const { total, completed } = object(summary);
  return typeof total === 'number' && total > 0 ? { subIssues: { total, completed: completed as number } } : {};
}
function decodeBoardIssue(content: Record<string, unknown>, withComments: boolean): BoardIssue {
  const assignees = cappedConnection(content.assignees, (value) => checked(GitHubAccount, value));
  const blockers = cappedConnection(content.blockedBy, (value) => checked(IssueBlocker, value));
  const labels = labelNames(content.labels);
  const briefState = withComments && content.comments !== undefined ? inlineBrief(content.comments) : null;
  return checked(BoardIssue, { number: content.number, body: content.body, state: content.state, repository: repository(content.repository),
    assignees: assignees.nodes, assigneesComplete: assignees.complete, blockers: blockers.nodes, blockersComplete: blockers.complete, labels: labels.nodes, labelsComplete: labels.complete,
    ...(briefState ? (briefState.brief !== null ? { agentBrief: briefState.brief } : briefState.hasOlder ? { agentBriefComplete: false } : {}) : {}),
    ...subIssuesOf(content.subIssuesSummary), ...(content.parent ? { parentNumber: object(content.parent).number, parentTitle: object(content.parent).title } : {}) });
}
function boardItem(node: Record<string, unknown>, withComments = true): BoardItem {
  const { item, content, kind, itemUpdatedAt } = decodeProjectItem(node);
  const withTimestamp = { ...item, ...(itemUpdatedAt !== undefined ? { itemUpdatedAt } : {}) };
  if (kind !== 'issue' || !content) return checked(BoardItem, withTimestamp);
  return checked(BoardItem, { ...withTimestamp, issue: decodeBoardIssue(content, withComments) });
}
function probeBoardItem(node: Record<string, unknown>): BoardItem {
  const { item, itemUpdatedAt } = decodeProjectItem(node);
  return checked(BoardItem, { ...item, ...(itemUpdatedAt !== undefined ? { itemUpdatedAt } : {}) });
}

export interface ClientOptions {
  /** Wall clock for the project cache. */
  now?: () => number;
  projectCacheTtlMs?: number | undefined;
}

export function createClient(rootReader: GraphQLReader, options: ClientOptions = {}) {
  const now = options.now ?? Date.now;
  const cacheTtlMs = options.projectCacheTtlMs ?? projectCacheTtlMs;
  const projectCache = new Map<string, { expiresAtMs: number; response: GitHubQueryResult<GitHubProjectDetails> }>();
  /** Drops the cached project, or every cached project when none is named. */
  function invalidateProject(id?: string): void {
    if (id === undefined) projectCache.clear(); else projectCache.delete(id);
  }
  /** True when the remaining budget is under the share at which the controller reads less often; false while unobserved. */
  function isQuotaLow(): boolean {
    const snapshot = rootReader.getRateLimitSnapshot();
    return snapshot !== null && snapshot.remaining < snapshot.limit * lowQuotaShare;
  }
  async function getProjectOwner(id: string): Promise<GitHubQueryResult<GitHubProject['owner']>> {
    if (!Value.Check(GitHubProject.properties.owner.properties.id, id)) return invalid();
    return mapResponse(await rootReader.scope().query(queries.projectOwnerQuery, { id }), (data) => data.node, (value) => {
      const raw = object(value);
      if (raw.id !== id) throw new Error('RESPONSE_INVALID');
      return checked(GitHubProject.properties.owner, { id: raw.id, login: raw.login, kind: raw.__typename === 'User' ? 'user' : raw.__typename === 'Organization' ? 'organization' : null });
    });
  }
  async function getIdentity(): Promise<GitHubQueryResult<GitHubAccount>> {
    const reader = rootReader.scope();
    return mapResponse(await reader.query(queries.identityQuery, {}), (data) => data.viewer, (value) => checked(GitHubAccount, value));
  }
  /** The numeric id of the account: the noreply address of GitHub is `<id>+<login>@users.noreply.github.com`. */
  async function getCommitIdentity(): Promise<GitHubQueryResult<CommitIdentitySource>> {
    return mapResponse(await rootReader.scope().query(queries.commitIdentityQuery, {}), (data) => data.viewer, (value) => checked(CommitIdentitySource, value));
  }
  async function listRepositories(): Promise<GitHubQueryResult<GitHubRepository[]>> {
    const reader = rootReader.scope();
    return collect(reader, queries.repositoriesQuery, {}, (data) => child(data, 'viewer', 'repositories'), repository);
  }
  async function listBranches(reference: RepositoryReference): Promise<GitHubQueryResult<string[]>> {
    if (!Value.Check(RepositoryReference,reference)) return invalid();
    return collect(rootReader.scope(),queries.branchesQuery,reference,data => child(data,'repository','refs'),node => {
      if (!validBranch(node.name)) throw new Error('RESPONSE_INVALID');
      return node.name;
    },node => string(node.name));
  }
  async function getRepository(reference: RepositoryReference): Promise<GitHubQueryResult<GitHubRepository>> {
    const reader = rootReader.scope();
    if (!Value.Check(RepositoryReference, reference)) return invalid();
    return mapResponse(await reader.query(queries.repositoryQuery, reference), (data) => data.repository, repository);
  }
  async function resolveBranch(reference: RepositoryReference, branch: string): Promise<GitHubQueryResult<GitHubBranch>> {
    const reader = rootReader.scope();
    if (!Value.Check(RepositoryReference, reference) || !validBranch(branch)) return invalid();
    const response = await reader.query(queries.branchQuery, { ...reference, qualifiedName: `refs/heads/${branch}` });
    try {
      if (response.data?.repository && object(response.data.repository).ref === null) return result(response.state === 'complete' ? 'inaccessible' : 'partial', null, [...response.diagnostics.map((entry) => entry.code), 'BRANCH_NOT_FOUND']);
    } catch { return result('unavailable', null, ['RESPONSE_INVALID']); }
    return mapResponse(response, (data) => data.repository, (value) => {
      const repo = object(value);
      if (repo.ref === null) throw new Error('BRANCH_NOT_FOUND');
      const ref = object(repo.ref);
      return checked(GitHubBranch, { repositoryId: repo.id, name: ref.name, sha: object(ref.target).oid });
    });
  }
  async function listProjects(owner: GitHubProjectOwner): Promise<GitHubQueryResult<GitHubProject[]>> {
    const reader = rootReader.scope();
    if (!Value.Check(GitHubProjectOwner, owner)) return invalid();
    return collect(reader, queries.projectsQuery(owner.kind), { login: owner.login }, (data) => child(data, owner.kind, 'projectsV2'), project);
  }
  async function listRepositoryProjects(repositoryId: string): Promise<GitHubQueryResult<GitHubProject[]>> {
    const reader = rootReader.scope();
    if (!Value.Check(GitHubId, repositoryId)) return invalid();
    return collect(reader, queries.repositoryProjectsQuery, { id: repositoryId }, (data) => child(data, 'node', 'projectsV2'), project);
  }
  /** Open issues of a repository, read by Configurar fluxo to find candidates for batch `ready-for-agent`. */
  async function listRepositoryOpenIssues(repositoryId: string): Promise<GitHubQueryResult<RepositoryOpenIssue[]>> {
    if (!Value.Check(GitHubId, repositoryId)) return invalid();
    const reader = rootReader.scope();
    const decoded = await collect(reader, queries.repositoryOpenIssuesQuery, { id: repositoryId }, (data) => child(data, 'node', 'issues'), (node) => {
      const id = checked(GitHubId, node.id);
      const number = Number(node.number);
      if (!Number.isSafeInteger(number) || number < 1 || node.state !== 'OPEN') throw new Error('RESPONSE_INVALID');
      const labels = labelNames(node.labels);
      const brief = node.comments !== undefined ? inlineBrief(node.comments) : { brief: null, hasOlder: false };
      const subIssues = subIssuesOf(node.subIssuesSummary).subIssues ?? null;
      return {
        id, number, title: string(node.title), body: typeof node.body === 'string' ? node.body : '',
        url: string(node.url), labels: labels.nodes, labelsComplete: labels.complete,
        agentBrief: brief.brief, hasOlderComments: brief.hasOlder, subIssues,
      };
    });
    if (decoded.state !== 'complete' || !decoded.data) {
      return { ...decoded, data: null };
    }
    const items: RepositoryOpenIssue[] = [];
    for (const entry of decoded.data) {
      let agentBrief = entry.agentBrief;
      if (agentBrief === null && entry.hasOlderComments) {
        const fullComments = await collect(reader, queries.commentsQuery, { id: entry.id }, (value) => child(value, 'node', 'comments'), (node) => checked(IssueComment, node));
        if (fullComments.state !== 'complete' || !fullComments.data) {
          return result(fullComments.state === 'complete' ? 'partial' : fullComments.state, null, fullComments.diagnostics.map(item => item.code), fullComments.retryAtMs);
        }
        agentBrief = agentBriefOf(fullComments.data);
      }
      items.push({
        id: entry.id, number: entry.number, title: entry.title, body: entry.body, url: entry.url,
        labels: entry.labels, labelsComplete: entry.labelsComplete, agentBrief, subIssues: entry.subIssues,
      });
    }
    return result('complete', items, decoded.diagnostics.map(item => item.code), decoded.retryAtMs);
  }
  async function fetchProject(id: string): Promise<GitHubQueryResult<GitHubProjectDetails>> {
    const reader = rootReader.scope();
    const header = mapResponse(await reader.query(queries.projectQuery, { id }), (data) => data.node, project);
    if (!header.data) return { ...header, data: null };
    const fields = await collect(reader, queries.fieldsQuery, { id }, (data) => child(data, 'node', 'fields'), projectFieldDecoder);
    const notes = [...header.diagnostics, ...fields.diagnostics].map((entry) => entry.code);
    const response = result(header.state === 'complete' && fields.state === 'complete' ? 'complete' : 'partial',
      checked(GitHubProjectDetails, { project: header.data,
        singleSelectFields: (fields.data ?? []).flatMap((entry) => entry?.kind === 'select' ? [entry.field] : []) }), notes, fields.retryAtMs);
    if (response.state === 'complete') projectCache.set(id, { expiresAtMs: now() + cacheTtlMs, response: structuredClone(response) });
    else projectCache.delete(id);
    return response;
  }
  /** Served from memory for the TTL; only a complete read is kept. */
  async function getProject(id: string): Promise<GitHubQueryResult<GitHubProjectDetails>> {
    if (!Value.Check(GitHubProject.properties.id, id)) return invalid();
    const cached = projectCache.get(id);
    if (cached && cached.expiresAtMs > now()) return structuredClone(cached.response);
    return fetchProject(id);
  }
  async function validateProjectSelection(selection: ProjectSelection): Promise<GitHubQueryResult<GitHubProjectDetails>> {
    if (!Value.Check(GitHubProjectSelection, selection)) return invalid();
    // A configuration change always reads fresh, and the answer replaces the cached project.
    const response = await fetchProject(selection.id);
    if (!response.data) return response;
    const field = response.data.singleSelectFields.find((candidate) => candidate.id === selection.statusFieldId);
    const missingOption = field && selection.statusOptionIds.some((id) => !field.options.some((option) => option.id === id));
    const compatible = field?.name === 'Status' && response.data.singleSelectFields.filter((candidate) => candidate.name === 'Status').length === 1 &&
      field.options.length === V3StatusMapping.length && V3StatusMapping.every(({ name }, index) =>
        field.options[index]?.id === selection.statusOptionIds[index] && field.options[index]?.name === name);
    const code = !field ? 'STATUS_FIELD_INACCESSIBLE' : missingOption ? 'STATUS_OPTION_INACCESSIBLE' : !compatible ? 'STATUS_MAPPING_INCOMPATIBLE' : null;
    if (code) invalidateProject(selection.id);
    return code ? result('partial', response.data, [...response.diagnostics.map((entry) => entry.code), code], response.retryAtMs) : response;
  }
  async function listProjectItems(id: string): Promise<GitHubQueryResult<ProjectItem[]>> {
    const reader = rootReader.scope();
    if (!Value.Check(GitHubProject.properties.id, id)) return invalid();
    const response = await collect(reader, queries.itemsQuery, { id }, (data) => child(data, 'node', 'items'), (node) => decodeProjectItem(node).item);
    if (response.data?.some((item) => item.kind === 'inaccessible')) return result('partial', response.data, [...response.diagnostics.map((entry) => entry.code), 'REFERENCE_INACCESSIBLE'], response.retryAtMs);
    // The query explicitly requests POSITION ASC; pagination preserves that documented order.
    return { ...response, data: response.data?.map((item, index) => ({ ...item, position: index + 1 })) ?? null };
  }
  /**
   * The cards of the board: everything but `Done` with 4 points per page of 100 (or 3 without comments, 1 when probing), or, with `done`,
   * only the 20 most recent `Done` cards for 1 point. Assignees, blockers and body come with each issue card, so the board needs no per-issue read.
   */
  async function listBoardItems(id: string, options: { done?: boolean; probe?: boolean; comments?: boolean } = {}): Promise<GitHubQueryResult<BoardItem[]>> {
    if (!Value.Check(GitHubProject.properties.id, id)) return invalid();
    const reader = rootReader.scope();
    let response: GitHubQueryResult<BoardItem[]>;
    if (options.probe) {
      response = await collect(reader, queries.boardItemsProbeQuery, { id }, (data) => child(data, 'node', 'items'), (node) => probeBoardItem(node));
    } else if (options.done) {
      // One page by design: `Done` is loaded on demand and never walked to its end.
      const page = await reader.query(queries.boardDoneItemsQuery, { id });
      if (!page.data) return { ...page, data: null };
      try {
        const connection = child(page.data, 'node', 'items');
        if (connection === null) return page.state === 'complete' ? inaccessible() : { ...page, data: null };
        const nodes = object(connection).nodes;
        if (!Array.isArray(nodes)) throw new Error('RESPONSE_INVALID');
        response = { ...page, data: nodes.filter((node) => node !== null).map((node) => boardItem(object(node), false)) };
      } catch { return result('unavailable', null, ['RESPONSE_INVALID'], page.retryAtMs); }
    } else if (options.comments === false) {
      response = await collect(reader, queries.boardItemsSummaryQuery, { id }, (data) => child(data, 'node', 'items'), (node) => boardItem(node, false));
    } else {
      response = await collect(reader, queries.boardItemsQuery, { id }, (data) => child(data, 'node', 'items'), (node) => boardItem(node, true));
    }
    if (response.data?.some((item) => item.kind === 'inaccessible')) return result('partial', response.data, [...response.diagnostics.map((entry) => entry.code), 'REFERENCE_INACCESSIBLE'], response.retryAtMs);
    return { ...response, data: response.data?.map((item, index) => ({ ...item, position: index + 1 })) ?? null };
  }
  /** Single issue read (without comments) for incremental Board sync, 1 point. */
  async function getBoardIssue(id: string): Promise<GitHubQueryResult<{ id: string; title: string | null; url: string | null; updatedAt?: string; issue: BoardIssue }>> {
    if (!Value.Check(GitHubId, id)) return invalid();
    const header = issueNodeById(await rootReader.scope().query(queries.boardIssueQuery, { id }), id);
    if (!header.data) return { ...header, data: null };
    try {
      const raw = header.data;
      return {
        ...header,
        data: {
          id: string(raw.id),
          title: typeof raw.title === 'string' ? raw.title : null,
          url: typeof raw.url === 'string' ? raw.url : null,
          ...(typeof raw.updatedAt === 'string' ? { updatedAt: raw.updatedAt } : {}),
          issue: decodeBoardIssue(raw, false),
        },
      };
    } catch { return result('unavailable', null, ['RESPONSE_INVALID'], header.retryAtMs); }
  }
  /** Reads only the newest comments of an issue to resolve its Agent Brief, 1 point. */
  async function getIssueAgentBrief(id: string): Promise<GitHubQueryResult<{ agentBrief?: string; agentBriefComplete?: boolean }>> {
    if (!Value.Check(GitHubId, id)) return invalid();
    const header = issueNodeById(await rootReader.scope().query(queries.issueBriefCommentsQuery, { id }), id);
    if (!header.data) return { ...header, data: null };
    try {
      const { brief, hasOlder } = inlineBrief(header.data.comments);
      return { ...header, data: brief !== null ? { agentBrief: brief } : hasOlder ? { agentBriefComplete: false } : {} };
    } catch { return result('unavailable', null, ['RESPONSE_INVALID'], header.retryAtMs); }
  }
  /** The sub-issues of the map or Spec issue `id` in one page of 50, for 2 points: the Board reads it with its own sync, once per open map or Spec. */
  async function listMapChildren(id: string): Promise<GitHubQueryResult<MapChildren>> {
    if (!Value.Check(GitHubId, id)) return invalid();
    const page = await rootReader.scope().query(queries.mapChildrenQuery, { id });
    if (!page.data) return { ...page, data: null };
    try {
      const connection = child(page.data, 'node', 'subIssues');
      if (connection === null) return page.state === 'complete' ? inaccessible() : { ...page, data: null };
      const read = cappedConnection(connection, (node) => mapChild(object(node)));
      return { ...page, data: { children: read.nodes, complete: read.complete } };
    } catch { return result('unavailable', null, ['RESPONSE_INVALID'], page.retryAtMs); }
  }
  /** How many issues (open or closed, in any Status) the Project `id` has, for 1 point: whether the project has issues at all, read with the sync of the Board. */
  async function countProjectIssues(id: string): Promise<GitHubQueryResult<number>> {
    if (!Value.Check(GitHubProject.properties.id, id)) return invalid();
    const page = await rootReader.scope().query(queries.projectIssueCountQuery, { id });
    if (!page.data) return { ...page, data: null };
    try {
      const connection = child(page.data, 'node', 'items');
      if (connection === null) return page.state === 'complete' ? inaccessible() : { ...page, data: null };
      const total = object(connection).totalCount;
      if (typeof total !== 'number' || !Number.isInteger(total) || total < 0) throw new Error('RESPONSE_INVALID');
      return { ...page, data: total };
    } catch { return result('unavailable', null, ['RESPONSE_INVALID'], page.retryAtMs); }
  }
  /** The workflows of the Project `id` (the built-in automations) for 1 point. Never part of the periodic reads: only Configurar fluxo and the Sincronizar the operator asks for. A list GitHub did not return whole is `partial`. */
  async function getProjectWorkflows(id: string): Promise<GitHubQueryResult<ProjectWorkflow[]>> {
    if (!Value.Check(GitHubProject.properties.id, id)) return invalid();
    const page = await rootReader.scope().query(queries.projectWorkflowsQuery, { id });
    if (!page.data) return { ...page, data: null };
    try {
      const connection = child(page.data, 'node', 'workflows');
      if (connection === null) return page.state === 'complete' ? inaccessible() : { ...page, data: null };
      const read = cappedConnection(connection, (node) => { const raw = object(node); return { name: string(raw.name), enabled: checked(Type.Boolean(), raw.enabled) }; });
      return { ...page, state: page.state === 'complete' && !read.complete ? 'partial' : page.state, data: read.nodes };
    } catch { return result('unavailable', null, ['RESPONSE_INVALID'], page.retryAtMs); }
  }
  /** One request for the authority and the scope of the issue `id`, with the project `projectId` when given. */
  async function getIssueObservation(id: string, projectId: string | null): Promise<GitHubQueryResult<IssueObservation>> {
    if (!Value.Check(GitHubId, id) || (projectId !== null && !Value.Check(GitHubProject.properties.id, projectId))) return invalid();
    return readIssueObservation(rootReader.scope(), id, projectId);
  }
  async function getIssueContext(reference: IssueReference): Promise<GitHubQueryResult<IssueContext | ProjectItem>> {
    return readIssueContext(reference, rootReader.scope());
  }
  function readIssueContext(reference: IssueReference, reader: GraphQLReader): Promise<GitHubQueryResult<IssueContext | ProjectItem>>;
  function readIssueContext(reference: IssueReference, reader: GraphQLReader, queueHeader: GitHubQueryResult<Record<string, unknown>>): Promise<GitHubQueryResult<IssueQueueContext | ProjectItem>>;
  async function readIssueContext(reference: IssueReference, reader: GraphQLReader, queueHeader?: GitHubQueryResult<Record<string, unknown>>): Promise<GitHubQueryResult<IssueContext | IssueQueueContext | ProjectItem>> {
    if (!Value.Check(GitHubIssueReference, reference)) return invalid();
    const header = queueHeader ?? await reader.query(queries.issueQuery, { owner: reference.owner, name: reference.name, number: reference.number });
    if (!header.data) return { ...header, data: null };
    let issue: Record<string, unknown>;
    try {
      const raw = child(header.data, 'repository', 'issueOrPullRequest');
      if (raw === null) return inaccessible();
      issue = object(raw);
      if (issue.__typename === 'PullRequest') return { ...header, data: checked(ProjectItem, { id: issue.id, contentId: issue.id, title: issue.title, url: issue.url, kind: 'pull_request', archived: false, executable: false }) };
      if (issue.__typename !== 'Issue') return result('unavailable', null, ['RESPONSE_INVALID']);
      checked(IssueContext, { ...baseIssue(issue), assignees: [], comments: [], blockers: [], memberships: [], references: [] });
    } catch { return result('unavailable', null, ['RESPONSE_INVALID']); }
    const id = string(issue.id);
    const connectionHeader = queueHeader ? { ...queueHeader, data: { node: issue } } : undefined;
    // Each nested connection has its own cursor. Never rely on a top-level --paginate to cover nested pages.
    const assignees = await collect(reader, queries.assigneesQuery, { id }, (data) => child(data, 'node', 'assignees'), (node) => checked(GitHubAccount, node), undefined, connectionHeader);
    const comments = queueHeader ? result<IssueComment[]>('complete', []) : await collect(reader, queries.commentsQuery, { id }, (data) => child(data, 'node', 'comments'), (node) => checked(IssueComment, node));
    const blockers = await collect(reader, queries.blockersQuery, { id }, (data) => child(data, 'node', 'blockedBy'), (node) => checked(IssueBlocker, node), undefined, connectionHeader);
    const memberships = await collect(reader, queries.membershipsQuery, { id }, (data) => child(data, 'node', 'projectItems'), (node) => checked(IssueMembership, {
      itemId: node.id, projectId: object(node.project).id, archived: node.isArchived, statusValues: [],
    }), undefined, connectionHeader);
    const parts: GitHubQueryResult<unknown>[] = [header, assignees, comments, blockers, memberships];
    const populated: IssueMembership[] = [];
    const firstPages = new Map<string, GitHubQueryResult<Record<string, unknown>>>();
    for (const membership of memberships.data ?? []) {
      if (queueHeader && !firstPages.has(membership.itemId)) {
        const offset = (memberships.data ?? []).indexOf(membership);
        const group = (memberships.data ?? []).slice(offset, offset + 3);
        if (group.length > 1) {
          const response = await reader.query(queries.groupedValuesQuery, { ids: group.map(item => item.itemId) }, undefined, group.length === 3 ? 3 : 2);
          for (const item of group) {
            let first: GitHubQueryResult<Record<string, unknown>> = { ...response, data: null };
            if (response.data) {
              try {
                const nodes = response.data.nodes;
                if (!Array.isArray(nodes) || nodes.length !== group.length) throw new Error('RESPONSE_INVALID');
                const matches = nodes.filter(node => node !== null && object(node).id === item.itemId);
                if (matches.length !== 1 || object(matches[0]).__typename !== 'ProjectV2Item') throw new Error('RESPONSE_INVALID');
                first = { ...response, data: { node: matches[0] } };
              } catch { first = result('unavailable', null, [...response.diagnostics.map(entry => entry.code), 'RESPONSE_INVALID'], response.retryAtMs); }
            }
            firstPages.set(item.itemId, first);
          }
        }
      }
      const fields = await collect(reader, queries.valuesQuery, { id: membership.itemId }, (data) => child(data, 'node', 'fieldValues'), (node) => {
        if (node.__typename !== 'ProjectV2ItemFieldSingleSelectValue') return null;
        return { kind: 'select' as const, field: checked(IssueMembership.properties.statusValues.items, { fieldId: object(node.field).id, optionId: node.optionId, name: node.name }) };
      }, (node) => ['ProjectV2ItemFieldSingleSelectValue', 'ProjectV2ItemFieldNumberValue'].includes(String(node.__typename)) ? string(node.id) : null, firstPages.get(membership.itemId));
      parts.push(fields);
      populated.push({ ...membership, statusValues: (fields.data ?? []).flatMap((entry) => entry?.kind === 'select' ? [entry.field] : []) });
    }
    const bodies = queueHeader ? [] : [String(issue.body), ...(comments.data ?? []).map((comment) => comment.body)];
    const references = [...new Set(bodies.flatMap((body) => body.match(/https?:\/\/[^\s<>\)\]]+|(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#[1-9][0-9]*/g) ?? []))].filter((ref) => ref.length <= 4096);
    const queueData = { ...baseIssue(issue), assignees: assignees.data ?? [], blockers: blockers.data ?? [], memberships: populated };
    const data = queueHeader ? checked(QueueIssueContext, queueData) : checked(IssueContext, { ...queueData, comments: comments.data ?? [], references });
    return result(parts.every((part) => part.state === 'complete') ? 'complete' : 'partial', data,
      parts.flatMap((part) => part.diagnostics.map((entry) => entry.code)), Math.max(0, ...parts.map((part) => part.retryAtMs ?? 0)) || null);
  }
  function getIssueContextById(id: string, options: { purpose: 'comment_confirmation' }): Promise<GitHubQueryResult<IssueCommentConfirmationContext>>;
  function getIssueContextById(id: string, options: { purpose: 'status_confirmation' }): Promise<GitHubQueryResult<IssueStatusConfirmationContext>>;
  function getIssueContextById(id: string, options: { purpose: 'queue' }): Promise<GitHubQueryResult<IssueQueueContext | ProjectItem>>;
  function getIssueContextById(id: string, options?: { purpose?: undefined }): Promise<GitHubQueryResult<IssueContext | ProjectItem>>;
  async function getIssueContextById(id: string, options?: { purpose?: 'queue' | 'comment_confirmation' | 'status_confirmation' | undefined }): Promise<GitHubQueryResult<unknown>> {
    if (!Value.Check(GitHubId, id)) return invalid();
    const reader = rootReader.scope();
    if (options?.purpose === 'comment_confirmation') return readIssueCommentConfirmation(reader, id);
    if (options?.purpose === 'status_confirmation') return readIssueStatusConfirmation(reader, id);
    const header = await reader.query(options?.purpose === 'queue' ? queries.queueIssueQuery : queries.issueReferenceQuery, { id });
    if (header.state !== 'complete' || !header.data) return { ...header, data: null };
    let reference: IssueReference;
    try {
      if (header.data.node === null) return inaccessible();
      const raw = object(header.data.node);
      if (raw.__typename !== 'Issue' || raw.id !== id) return result('unavailable', null, ['RESPONSE_INVALID'], header.retryAtMs);
      const repo = object(raw.repository);
      reference = checked(GitHubIssueReference, { owner: object(repo.owner).login, name: repo.name, number: raw.number });
    } catch { return result('unavailable', null, ['RESPONSE_INVALID']); }
    const queueHeader = options?.purpose === 'queue' ? { ...header, data: { repository: { issueOrPullRequest: header.data.node } } } : undefined;
    const context = queueHeader ? await readIssueContext(reference, reader, queueHeader) : await readIssueContext(reference, reader);
    if (context.data && context.data.id !== id) return result('unavailable', null, ['RESPONSE_INVALID']);
    return context;
  }
  return { getRateLimitSnapshot: () => rootReader.getRateLimitSnapshot(), isQuotaLow, invalidateProject, getIdentity, getCommitIdentity, getProjectOwner, listRepositories, listBranches, getRepository, resolveBranch, listProjects, listRepositoryProjects, listRepositoryOpenIssues, getProject, validateProjectSelection, listProjectItems, listBoardItems, getBoardIssue, getIssueAgentBrief, listMapChildren, countProjectIssues, getProjectWorkflows, getIssueObservation, getIssueContext, getIssueContextById };
}
function baseIssue(issue: Record<string, unknown>) {
  return { id: issue.id, number: issue.number, url: issue.url, title: issue.title, body: issue.body, state: issue.state, repository: repository(issue.repository), labels: labelNames(issue.labels).nodes };
}
/** The names of the labels of an issue read inline, and whether GitHub has more than were read. */
function labelNames(connection: unknown) { return cappedConnection(connection, (value) => string(object(value).name)); }

export type ReadinessReason = 'READ_INCOMPLETE' | 'ACCOUNT_CHANGED' | 'NOT_AN_ISSUE' | 'ISSUE_CLOSED' | 'REPOSITORY_MISMATCH' | 'ASSIGNEE_MISMATCH' | 'PROJECT_MEMBERSHIP_MISSING' | 'STATUS_MISMATCH' | 'OPEN_BLOCKERS';
/** A current observation for preparation, never a durable grant to dispatch or publish. */
export function assessIssueReadiness(input: {
  identity: GitHubQueryResult<GitHubAccount>; issue: GitHubQueryResult<IssueQueueContext | ProjectItem>;
  project: GitHubQueryResult<GitHubProjectDetails>; expectedAccountId: string; repositoryId: string;
  projectId: string; statusFieldId: string; readyOptionId: string;
  /** The operator starts it: Backlog also counts, and the account counts as the only assignee (it may not be assigned yet). */
  manualStart?: { backlogOptionId: string };
}): { eligible: boolean; reasons: ReadinessReason[] } {
  const reasons: ReadinessReason[] = [];
  if (input.identity.state !== 'complete' || input.issue.state !== 'complete' || input.project.state !== 'complete' || !input.identity.data || !input.issue.data || !input.project.data) return { eligible: false, reasons: ['READ_INCOMPLETE'] };
  if (input.identity.data.id !== input.expectedAccountId) reasons.push('ACCOUNT_CHANGED');
  const issue = input.issue.data;
  if (!('repository' in issue)) return { eligible: false, reasons: [...reasons, 'NOT_AN_ISSUE'] };
  if (issue.state !== 'OPEN') reasons.push('ISSUE_CLOSED');
  if (issue.repository.id !== input.repositoryId) reasons.push('REPOSITORY_MISMATCH');
  if (input.manualStart ? issue.assignees.some(assignee => assignee.id !== input.identity.data?.id) : issue.assignees.length !== 1 || issue.assignees[0]?.id !== input.identity.data.id) reasons.push('ASSIGNEE_MISMATCH');
  const memberships = issue.memberships.filter((item) => item.projectId === input.projectId && !item.archived);
  if (memberships.length !== 1 || input.project.data.project.id !== input.projectId || input.project.data.project.closed) reasons.push('PROJECT_MEMBERSHIP_MISSING');
  const field = input.project.data.singleSelectFields.find((candidate) => candidate.id === input.statusFieldId);
  const statusOptionIds = [input.readyOptionId, ...(input.manualStart ? [input.manualStart.backlogOptionId] : [])];
  const current = memberships[0]?.statusValues.filter((value) => value.fieldId === input.statusFieldId) ?? [];
  const statusOk = input.manualStart && current.length === 0 ? memberships.length === 1 : current.some((value) => value.optionId !== null && statusOptionIds.includes(value.optionId));
  if (!field?.options.some((option) => option.id === input.readyOptionId) || !statusOk) reasons.push('STATUS_MISMATCH');
  if (issue.blockers.some((blocker) => blocker.state === 'OPEN')) reasons.push('OPEN_BLOCKERS');
  return { eligible: reasons.length === 0, reasons };
}
