import { check, LABEL, type GitHubClient, type CheckedIssue } from './check.ts';

const { GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_API_URL = 'https://api.github.com', ISSUE_NUMBER } = process.env;
if (!GITHUB_TOKEN || !GITHUB_REPOSITORY || !ISSUE_NUMBER) throw new Error('GITHUB_TOKEN, GITHUB_REPOSITORY e ISSUE_NUMBER são obrigatórios.');

async function api(method: string, path: string, body?: unknown): Promise<unknown> {
  const response = await fetch(`${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}${path}`, {
    method,
    headers: { authorization: `Bearer ${GITHUB_TOKEN}`, accept: 'application/vnd.github+json', 'content-type': 'application/json', 'x-github-api-version': '2022-11-28' },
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

// The event payload can be stale by the time the job runs; check the issue as it is now.
const current = await api('GET', `/issues/${ISSUE_NUMBER}`) as { number: number; title: string; body: string | null; labels: (string | { name?: string })[]; pull_request?: unknown; sub_issues_summary?: { total: number } };
if (current.pull_request) { console.log('Pull request ignorada.'); process.exit(0); }
const issue: CheckedIssue = {
  number: current.number, title: current.title, body: current.body ?? '',
  labels: current.labels.map(l => typeof l === 'string' ? l : l.name ?? ''), subIssues: current.sub_issues_summary?.total ?? 0,
};
const r = await check(issue, client);
console.log(`#${issue.number} (${LABEL}): ${r.outcome}`);
if (r.outcome === 'failed') for (const problem of r.problems) console.log(`- ${problem}`);
