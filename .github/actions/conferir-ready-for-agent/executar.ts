import { conferir, ROTULO, type ClienteGitHub, type IssueConferida } from './conferir.ts';

const { GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_API_URL = 'https://api.github.com', ISSUE_NUMBER } = process.env;
if (!GITHUB_TOKEN || !GITHUB_REPOSITORY || !ISSUE_NUMBER) throw new Error('GITHUB_TOKEN, GITHUB_REPOSITORY e ISSUE_NUMBER são obrigatórios.');

async function api(method: string, path: string, body?: unknown): Promise<unknown> {
  const resposta = await fetch(`${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}${path}`, {
    method,
    headers: { authorization: `Bearer ${GITHUB_TOKEN}`, accept: 'application/vnd.github+json', 'content-type': 'application/json', 'x-github-api-version': '2022-11-28' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  // Label already gone (concurrent run) is fine.
  if (!resposta.ok && !(method === 'DELETE' && resposta.status === 404)) throw new Error(`${method} ${path}: ${resposta.status} ${await resposta.text()}`);
  return resposta.status === 204 ? undefined : resposta.json().catch(() => undefined);
}

const cliente: ClienteGitHub = {
  comentar: async (issue, texto) => { await api('POST', `/issues/${issue}/comments`, { body: texto }); },
  removerRotulo: async (issue, rotulo) => { await api('DELETE', `/issues/${issue}/labels/${encodeURIComponent(rotulo)}`); },
};

// The event payload can be stale by the time the job runs; check the issue as it is now.
const atual = await api('GET', `/issues/${ISSUE_NUMBER}`) as { number: number; title: string; body: string | null; labels: (string | { name?: string })[]; pull_request?: unknown; sub_issues_summary?: { total: number } };
if (atual.pull_request) { console.log('Pull request ignorada.'); process.exit(0); }
const issue: IssueConferida = {
  number: atual.number, title: atual.title, body: atual.body ?? '',
  labels: atual.labels.map(l => typeof l === 'string' ? l : l.name ?? ''), subIssues: atual.sub_issues_summary?.total ?? 0,
};
const r = await conferir(issue, cliente);
console.log(`#${issue.number} (${ROTULO}): ${r.resultado}`);
if (r.resultado === 'reprovada') for (const problema of r.problemas) console.log(`- ${problema}`);
