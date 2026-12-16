import { describe, expect, it } from 'vitest';
import { run } from '../../.github/actions/check-ready-for-agent/run.ts';

interface Comment { body: string; author_association: string }
interface Scenario { issue?: Record<string, unknown>; comments?: Comment[]; parent?: Record<string, unknown> }

/** A fetch that answers the three REST calls of the Action and records every call. */
function github({ issue = {}, comments = [], parent = {} }: Scenario) {
  const calls: string[] = [];
  const posted: string[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input)); const method = init?.method ?? 'GET';
    calls.push(`${method} ${url.pathname}${url.search}`);
    const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
    if (method === 'GET' && url.pathname === '/repos/acme/widgets/issues/7') {
      return json({ number: 7, title: 'Ticket', body: 'Descrição solta, sem seções.', labels: [{ name: 'ready-for-agent' }], ...issue });
    }
    if (method === 'GET' && url.pathname === '/repos/acme/widgets/issues/1') return json({ number: 1, title: 'Pai', ...parent });
    if (method === 'GET' && url.pathname === '/repos/acme/widgets/issues/7/comments') {
      const page = Number(url.searchParams.get('page') ?? '1'); const size = Number(url.searchParams.get('per_page') ?? '30');
      return json(comments.slice((page - 1) * size, page * size));
    }
    if (method === 'POST' && url.pathname === '/repos/acme/widgets/issues/7/comments') { posted.push((JSON.parse(String(init?.body)) as { body: string }).body); return json({}, 201); }
    if (method === 'DELETE' && url.pathname === '/repos/acme/widgets/issues/7/labels/ready-for-agent') return new Response(null, { status: 204 });
    return json({ message: 'not simulated' }, 500);
  }) as typeof fetch;
  return { fetchImpl, calls, posted };
}
const env = { token: 't', repository: 'acme/widgets', apiUrl: 'https://api.test', issueNumber: '7' };
const brief = '## Agent Brief\n\n**Objective:** Entregar o recurso.\n\n**Acceptance criteria:**\n- Primeiro\n- Segundo\n';

describe('Action check-ready-for-agent: leitura da issue pela API REST', () => {
  it('issue triada pelo /triage (corpo cru, brief de quem escreve no repositório, ready-for-agent) mantém o rótulo', async () => {
    const g = github({ comments: [{ body: 'olá', author_association: 'NONE' }, { body: brief, author_association: 'OWNER' }] });
    const result = await run(env, g.fetchImpl);
    expect(result).toMatchObject({ outcome: 'passed' });
    expect(g.calls.some(call => call.startsWith('DELETE'))).toBe(false);
    expect(g.posted).toEqual([]);
  });

  it('um brief de quem não escreve no repositório não vale: o corpo cru reprova e o rótulo sai', async () => {
    const g = github({ comments: [{ body: brief, author_association: 'NONE' }] });
    const result = await run(env, g.fetchImpl);
    expect(result.outcome).toBe('failed');
    expect(g.calls).toContain('DELETE /repos/acme/widgets/issues/7/labels/ready-for-agent');
    expect(g.posted).toHaveLength(1);
  });

  it('acha o brief nas páginas seguintes dos comentários', async () => {
    const filler = Array.from({ length: 100 }, () => ({ body: 'ok', author_association: 'MEMBER' }));
    const g = github({ comments: [{ body: brief, author_association: 'COLLABORATOR' }, ...filler] });
    const result = await run(env, g.fetchImpl);
    expect(result.outcome).toBe('passed');
    expect(g.calls.filter(call => call.includes('/comments?'))).toHaveLength(2);
  });

  it('issue sem o rótulo na releitura (outro run já o removeu) não comenta nem remove nada', async () => {
    const g = github({ issue: { labels: [{ name: 'bug' }] } });
    expect((await run(env, g.fetchImpl)).outcome).toBe('skipped');
    expect(g.posted).toEqual([]);
    expect(g.calls.some(call => call.startsWith('DELETE') || call.startsWith('POST'))).toBe(false);
  });

  it('pull request é ignorada e spec ou issue sem o rótulo não leem comentários', async () => {
    expect(await run(env, github({ issue: { pull_request: {} } }).fetchImpl)).toEqual({ outcome: 'ignored' });
    for (const issue of [{ sub_issues_summary: { total: 2 } }, { title: 'Spec: recém-publicada', parent_issue_url: null }, { labels: [{ name: 'bug' }] }]) {
      const g = github({ issue });
      expect((await run(env, g.fetchImpl)).outcome).toBe('skipped');
      expect(g.calls.some(call => call.includes('/comments'))).toBe(false);
    }
  });

  it('título "Spec:" lê o pai: filho de um mapa é Spec e mantém o rótulo; filho de uma Spec é ticket e perde o rótulo', async () => {
    const parent_issue_url = 'https://api.test/repos/acme/widgets/issues/1';
    const map = github({ issue: { title: 'Spec: correções', parent_issue_url }, parent: { title: 'Mapa: correções' } });
    expect((await run(env, map.fetchImpl)).outcome).toBe('skipped');
    expect(map.calls).toContain('GET /repos/acme/widgets/issues/1');
    expect(map.calls.some(call => call.startsWith('DELETE'))).toBe(false);
    const spec = github({ issue: { title: 'Spec: detalhe', parent_issue_url }, parent: { title: 'Spec: a principal' } });
    expect((await run(env, spec.fetchImpl)).outcome).toBe('failed');
    expect(spec.calls).toContain('DELETE /repos/acme/widgets/issues/7/labels/ready-for-agent');
  });

  it('issue comum com pai não lê o pai', async () => {
    const g = github({ issue: { parent_issue_url: 'https://api.test/repos/acme/widgets/issues/1' } });
    await run(env, g.fetchImpl);
    expect(g.calls).not.toContain('GET /repos/acme/widgets/issues/1');
  });
});

describe('workflows da Action: serialização por issue', () => {
  it.each(['.github/workflows/check-ready-for-agent.yaml', 'resources/templates/check-ready-for-agent.yaml'])('%s enfileira os runs da mesma issue sem cancelar o em andamento', async (path) => {
    const { readFileSync } = await import('node:fs');
    const text = readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
    expect(text).toMatch(/^concurrency:\r?\n {2}group: check-ready-for-agent-\$\{\{ github\.event\.issue\.number \}\}\r?\n {2}cancel-in-progress: false/m);
  });
});
