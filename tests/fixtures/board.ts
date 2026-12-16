import { vi } from 'vitest';
import type { BoardIssue, BoardItem, GitHubProjectDetails, GitHubQueryResult, IssueContext, MapChild, ProjectItem } from '#contracts';
import { createBoard, type Board, type BoardGitHub } from '../../apps/controller/src/modules/board/index.js';
import { agentBriefOf } from '../../apps/controller/src/modules/github/index.js';
import type { Storage } from '../../apps/controller/src/modules/storage/index.js';

type ItemSource = {
  getProject(id: string): Promise<GitHubQueryResult<GitHubProjectDetails>>;
  listProjectItems(id: string): Promise<GitHubQueryResult<ProjectItem[]>>;
  getIssueContextById(id: string): Promise<GitHubQueryResult<IssueContext | ProjectItem | unknown>>;
};
const never = 2_147_483_647;

/** What a seeded issue says about its place in a Spec: its own sub-issues, or the number of its parent. Not part of `IssueContext`, which the fixtures share. */
export interface IssueRelations { subIssues?: { total: number; completed: number }; parentNumber?: number; parentTitle?: string; updatedAt?: string }
const relationsOf = (issue: IssueContext): Pick<IssueRelations, 'subIssues' | 'parentNumber' | 'parentTitle'> => {
  const { subIssues, parentNumber, parentTitle } = issue as IssueContext & IssueRelations;
  return { ...(subIssues ? { subIssues } : {}), ...(parentNumber ? { parentNumber } : {}), ...(parentTitle ? { parentTitle } : {}) };
};
const updatedAtOf = (value: unknown): string | undefined => typeof (value as { updatedAt?: unknown } | null)?.updatedAt === 'string' ? (value as { updatedAt: string }).updatedAt : undefined;
const itemUpdatedAtOf = (value: unknown): string | undefined => typeof (value as { itemUpdatedAt?: unknown } | null)?.itemUpdatedAt === 'string' ? (value as { itemUpdatedAt: string }).itemUpdatedAt : undefined;

/**
 * The `GitHub` double of an attempt fixture seen as the Board reads it: the items of `listProjectItems`, each issue joined with
 * `getIssueContextById` (live, so a test that edits `f.issue` or replaces an answer still steers the Board) and its Status taken from
 * the membership when the item carries none. `done: true` returns the Done items, `probe: true` returns minimal headers, `comments: false`
 * omits comments, and the default read returns the full non-Done items with Agent Brief.
 */
export function boardGitHub(source: ItemSource, doneOptionId = 'DELIVERED', mapChildren: ReadonlyMap<string, readonly MapChild[]> = new Map()): BoardGitHub & { listBoardItems: ReturnType<typeof vi.fn>; getBoardIssue: ReturnType<typeof vi.fn>; getIssueAgentBrief: ReturnType<typeof vi.fn>; listMapChildren: ReturnType<typeof vi.fn>; countProjectIssues: ReturnType<typeof vi.fn> } {
  const toBoardIssue = (issue: IssueContext, withComments: boolean): BoardIssue => {
    const brief = withComments ? agentBriefOf(issue.comments) : null;
    return { number: issue.number, body: issue.body, state: issue.state, repository: issue.repository,
      assignees: issue.assignees, assigneesComplete: true, blockers: issue.blockers, blockersComplete: true, labels: issue.labels, labelsComplete: true,
      ...(brief !== null ? { agentBrief: brief } : {}), ...relationsOf(issue) };
  };
  const listBoardItems = vi.fn(async (id: string, options: { done?: boolean; probe?: boolean; comments?: boolean } = {}): Promise<GitHubQueryResult<BoardItem[]>> => {
    const items = await source.listProjectItems(id);
    if (items.state !== 'complete' || !items.data) return { ...items, data: null };
    const out: BoardItem[] = [];
    for (const item of items.data) {
      const itemUpdatedAt = itemUpdatedAtOf(item);
      if (item.kind !== 'issue' || !item.contentId) {
        out.push({ ...item, ...(itemUpdatedAt ? { itemUpdatedAt } : {}) });
        continue;
      }
      const read = await source.getIssueContextById(item.contentId);
      const issue = read.data && typeof read.data === 'object' && 'repository' in read.data ? read.data as IssueContext : null;
      if (!issue) { out.push({ ...item, ...(itemUpdatedAt ? { itemUpdatedAt } : {}) }); continue; }
      const membership = issue.memberships.find(entry => entry.itemId === item.id);
      const value = membership?.statusValues[0];
      const status = item.status ?? (value ? { fieldId: value.fieldId, optionId: value.optionId } : undefined);
      const updatedAt = updatedAtOf(issue) ?? updatedAtOf(item);
      out.push({
        ...item,
        ...(status ? { status } : {}),
        ...(updatedAt ? { updatedAt } : {}),
        ...(itemUpdatedAt ? { itemUpdatedAt } : {}),
        ...(options.probe ? {} : { issue: toBoardIssue(issue, !options.done && options.comments !== false) }),
      });
    }
    return { ...items, data: out.filter(item => (item.status?.optionId === doneOptionId) === Boolean(options.done)) };
  });
  const getBoardIssue = vi.fn(async (id: string): Promise<GitHubQueryResult<{ id: string; title: string | null; url: string | null; updatedAt?: string; issue: BoardIssue }>> => {
    const read = await source.getIssueContextById(id);
    if (read.state !== 'complete' || !read.data || typeof read.data !== 'object' || !('repository' in read.data)) return { ...read, data: null } as GitHubQueryResult<null>;
    const issue = read.data as IssueContext;
    const updatedAt = updatedAtOf(issue);
    return { state: 'complete', data: { id: issue.id, title: issue.title, url: issue.url, ...(updatedAt ? { updatedAt } : {}), issue: toBoardIssue(issue, false) }, diagnostics: [], retryAtMs: null };
  });
  const getIssueAgentBrief = vi.fn(async (id: string): Promise<GitHubQueryResult<{ agentBrief?: string; agentBriefComplete?: boolean }>> => {
    const read = await source.getIssueContextById(id);
    if (read.state !== 'complete' || !read.data || typeof read.data !== 'object' || !('repository' in read.data)) return { ...read, data: null } as GitHubQueryResult<null>;
    const brief = agentBriefOf((read.data as IssueContext).comments);
    return { state: 'complete', data: brief !== null ? { agentBrief: brief } : {}, diagnostics: [], retryAtMs: null };
  });
  /** The extra read of the sync for the map issues: the sub-issues the test registered for the issue id, none otherwise. */
  const listMapChildren = vi.fn(async (id: string): Promise<GitHubQueryResult<{ children: MapChild[]; complete: boolean }>> =>
    ({ state: 'complete', data: { children: structuredClone([...(mapChildren.get(id) ?? [])]), complete: true }, diagnostics: [], retryAtMs: null }));
  /** The count of the sync for a project showing no issue in its open columns: every issue of the Project, in any Status. */
  const countProjectIssues = vi.fn(async (id: string): Promise<GitHubQueryResult<number>> => {
    const items = await source.listProjectItems(id);
    return { ...items, data: items.data ? items.data.filter(item => item.kind === 'issue').length : null } as GitHubQueryResult<number>;
  });
  return { getProject: (id: string) => source.getProject(id), listBoardItems: listBoardItems as never, getBoardIssue: getBoardIssue as never, getIssueAgentBrief: getIssueAgentBrief as never, listMapChildren: listMapChildren as never, countProjectIssues: countProjectIssues as never, invalidateProject: vi.fn(), isQuotaLow: () => false } as never;
}

/**
 * A Board over the fixture double that no timer drives: tests call `board.tick()`. The one the composition made is closed, so a
 * background tick never races the test.
 */
export function dispatchBoard(f: { storage: Storage; github: ItemSource; composition: { modules: { board: Board } } }, options: { now?: () => number; mapChildren?: ReadonlyMap<string, readonly MapChild[]> } = {}) {
  f.composition.modules.board.close();
  const github = boardGitHub(f.github, 'DELIVERED', options.mapChildren);
  return Object.assign(createBoard({ storage: f.storage, github, tickMs: never, ...(options.now ? { now: options.now } : {}) }), { github });
}
