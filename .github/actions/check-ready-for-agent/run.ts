import { agentBriefOf } from '../../../apps/controller/src/modules/github/agent-brief.ts';
import { READY_FOR_AGENT_LABEL, isSpecTitle } from '../../../packages/contracts/src/flow-labels.ts';
import { check, isSpec, type CheckedIssue, type GitHubClient, type Outcome } from './check.ts';

export interface RunEnvironment { token: string; repository: string; apiUrl: string; issueNumber: string }
type IssueLabel = string | { name?: string };
interface IssueResponse { number: number; title: string; body: string | null; labels: IssueLabel[]; pull_request?: unknown; sub_issues_summary?: { total: number }; parent_issue_url?: string | null }
interface CommentResponse { body?: string | null; author_association?: string | null }

const PAGE_SIZE = 100;
/** A single issue with more comments than this is not read further: the Agent Brief is the latest by a writer, and a thread that long is not a ticket. */
const MAX_COMMENT_PAGES = 10;

export type RunResult = { outcome: 'ignored' } | { outcome: Outcome['outcome']; issue: number; problems: string[] };

/** Reads the issue as it is now (the event payload can be stale), with its Agent Brief, and runs the check. */
export async function run(env: RunEnvironment, fetchImpl: typeof fetch = fetch): Promise<RunResult> {
  /** `path` is relative to the repository, or an absolute API URL the API itself returned (the parent issue). */
  async function api(method: string, path: string, body?: unknown): Promise<unknown> {
    const response = await fetchImpl(path.startsWith('https://') ? path : `${env.apiUrl}/repos/${env.repository}${path}`, {
      method,
      headers: { authorization: `Bearer ${env.token}`, accept: 'application/vnd.github+json', 'content-type': 'application/json', 'x-github-api-version': '2022-11-28' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    // Label already gone (concurrent run) is fine.
    if (!response.ok && !(method === 'DELETE' && response.status === 404)) throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
    return response.status === 204 ? undefined : response.json().catch(() => undefined);
  }

  const client: GitHubClient = {
    comment: async (issue, text) => { await api('POST', `/issues/${issue}/comments`, { body: text }); },
    removeLabel: async (issue, label) => { await api('DELETE', `/issues/${issue}/labels/${encodeURIComponent(label)}`); },
  };

  const current = await api('GET', `/issues/${env.issueNumber}`) as IssueResponse;
  if (current.pull_request) return { outcome: 'ignored' };
  const labels = current.labels.map(label => typeof label === 'string' ? label : label.name ?? '');
  const subIssues = current.sub_issues_summary?.total ?? 0;
  // The parent is read only when it can matter: a `Spec:` issue is a ticket when its parent is a Spec.
  const parentTitle = current.parent_issue_url && labels.includes(READY_FOR_AGENT_LABEL) && subIssues === 0 && isSpecTitle(current.title)
    ? (await api('GET', current.parent_issue_url) as { title: string }).title : null;

  // Comments are only read when they can matter: a spec is skipped and an issue without the label is not checked. They come oldest first, which is the order `agentBriefOf` wants.
  let agentBrief: string | null = null;
  if (labels.includes(READY_FOR_AGENT_LABEL) && !isSpec({ title: current.title, subIssues, parentTitle })) {
    const comments: { body: string; authorAssociation: string | null }[] = [];
    for (let page = 1; page <= MAX_COMMENT_PAGES; page++) {
      const batch = await api('GET', `/issues/${current.number}/comments?per_page=${PAGE_SIZE}&page=${page}`) as CommentResponse[];
      comments.push(...batch.map(comment => ({ body: comment.body ?? '', authorAssociation: comment.author_association ?? null })));
      if (batch.length < PAGE_SIZE) break;
    }
    agentBrief = agentBriefOf(comments);
  }

  const issue: CheckedIssue = { number: current.number, title: current.title, body: current.body ?? '', labels, subIssues, parentTitle, agentBrief };
  const result = await check(issue, client);
  return { outcome: result.outcome, issue: issue.number, problems: result.outcome === 'failed' ? result.problems : [] };
}
