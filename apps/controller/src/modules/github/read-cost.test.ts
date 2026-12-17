import { describe, expect, it, vi } from 'vitest';
import { createClient, lowQuotaShare, projectCacheTtlMs } from './client.js';
import { boardDoneItemsQuery, boardIssueQuery, boardItemsProbeQuery, boardItemsQuery, boardItemsSummaryQuery, issueBriefCommentsQuery, issueObservationQuery, mapChildrenQuery } from './queries.js';
import { createGitHub, createObservationCycle } from './index.js';
import { GraphQLReader, type CommandResponse, type GhRunner } from './transport.js';
import { asGitHubReturns } from '../../../../../tests/fixtures/graphql-selection.js';

const account = { id: 'U_1', login: 'operator' };
const repository = { id: 'R_1', name: 'repo', owner: account, url: 'https://github.com/operator/repo', defaultBranchRef: { name: 'main' }, isPrivate: true, isArchived: false };
const project = { id: 'PVT_1', number: 1, title: 'Work', url: 'https://github.com/users/operator/projects/1', closed: false, owner: { ...account, __typename: 'User' } };
const page = (nodes: unknown[], cursor: string | null = null) => ({ nodes, pageInfo: { hasNextPage: cursor !== null, endCursor: cursor } });
const http = (body: unknown, status = 200, headers: Record<string, string> = {}): CommandResponse => ({
  exitCode: 0, stdout: `HTTP/2.0 ${status} Response\r\ncontent-type: application/json\r\n${Object.entries(headers).map(([key, value]) => `${key}: ${value}\r\n`).join('')}\r\n${JSON.stringify(body)}` });
function counted(responses: CommandResponse[], options?: Parameters<typeof createClient>[1], headers?: () => Record<string, string>) {
  const calls: { query: string; variables: Record<string, unknown> }[] = [];
  const run: GhRunner = async (input) => {
    calls.push(JSON.parse(input) as { query: string; variables: Record<string, unknown> });
    const response = responses.shift();
    if (!response) throw new Error('Unexpected query');
    return headers ? { ...response, stdout: response.stdout.replace('\r\n\r\n', `\r\n${Object.entries(headers()).map(([key, value]) => `${key}: ${value}`).join('\r\n')}\r\n\r\n`) } : response;
  };
  return { client: createClient(new GraphQLReader(run), options), calls };
}

/**
 * GitHub's documented GraphQL cost: every connection costs one request plus, for each node it may return, the requests of its own connections;
 * the total over the root connections is divided by 100 and rounded, with a minimum of 1.
 */
function graphqlCost(query: string): number {
  const stack: { first: number | null; requests: number }[] = [{ first: null, requests: 0 }];
  let index = 0; let pending: number | null = null;
  const identifier = /^[A-Za-z_][A-Za-z0-9_]*/;
  while (index < query.length) {
    const char = query[index]!;
    if (char === '(') {
      let depth = 0; let end = index;
      for (; end < query.length; end++) { if (query[end] === '(') depth++; if (query[end] === ')' && --depth === 0) break; }
      const first = /\b(?:first|last):\s*(\d+)/.exec(query.slice(index, end + 1));
      pending = first ? Number(first[1]) : null; index = end + 1; continue;
    }
    if (char === '{') { stack.push({ first: pending, requests: 0 }); pending = null; index++; continue; }
    if (char === '}') {
      const frame = stack.pop()!;
      const own = frame.first === null ? frame.requests : 1 + frame.first * frame.requests;
      stack[stack.length - 1]!.requests += frame.first === null ? frame.requests : own;
      index++; continue;
    }
    const word = identifier.exec(query.slice(index));
    if (word) { pending = null; index += word[0].length; continue; }
    index++;
  }
  return Math.max(1, Math.round(stack[0]!.requests / 100));
}

describe('GraphQL point cost of the reads', () => {
  it('measures the documented examples of GitHub', () => {
    expect(graphqlCost('query { viewer { login } }')).toBe(1);
    expect(graphqlCost('query { viewer { repositories(first:50) { edges { node { issues(first:10) { edges { node { id } } } } } } } }')).toBe(1);
    expect(graphqlCost('query { users(first:50) { nodes { repositories(first:10) { nodes { issues(first:20) { nodes { id } } } } } } }')).toBe(6);
  });

  it('costs 4 points for a page of the board without Done and 1 point for the Done column', () => {
    expect(graphqlCost(boardItemsQuery)).toBe(4);
    expect(graphqlCost(boardDoneItemsQuery)).toBe(1);
  });

  it('AC-5: the sub-issues of a map cost 2 points, and the board page stays at 4', () => {
    expect(graphqlCost(mapChildrenQuery)).toBe(2);
    expect(graphqlCost(boardItemsQuery)).toBe(4);
  });

  it('AC-1: the board probe costs 1 point, summary without comments costs 3, single issue costs 1 and brief comments cost 1', () => {
    expect(graphqlCost(boardItemsProbeQuery)).toBe(1);
    expect(graphqlCost(boardItemsSummaryQuery)).toBe(3);
    expect(graphqlCost(boardIssueQuery)).toBe(1);
    expect(graphqlCost(issueBriefCommentsQuery)).toBe(1);
    expect(graphqlCost(boardDoneItemsQuery)).toBe(1);
    expect(boardItemsProbeQuery).not.toContain('comments(');
    expect(boardItemsSummaryQuery).not.toContain('comments(');
    expect(boardDoneItemsQuery).not.toContain('comments(');
    expect(boardIssueQuery).not.toContain('comments(');
  });

  it('keeps the whole observation of an active attempt at 1 point', () => {
    expect(graphqlCost(issueObservationQuery)).toBe(1);
  });
});

describe('board query', () => {
  const comments = (nodes: unknown[] = [], hasPreviousPage = false) => ({ nodes, pageInfo: { hasPreviousPage } });
  const issueCard = (id: string, number: number, extra: Record<string, unknown> = {}) => ({ id: `ITEM_${id}`, isArchived: false,
    status: { optionId: 'READY', field: { id: 'STATUS' } },
    content: { __typename: 'Issue', id, number, title: `Issue ${number}`, body: `Body ${number}`, state: 'OPEN', labels: { nodes: [{ name: 'ready-for-agent' }], pageInfo: { hasNextPage: false, endCursor: null } }, url: `https://github.com/operator/repo/issues/${number}`, updatedAt: '2026-12-08T00:00:00Z',
      repository, assignees: page([account]), blockedBy: page([]), comments: comments(), ...extra } });

  it('asks the server to drop Done and reads assignees, blockers and body with each card, one request per page', async () => {
    const { client, calls } = counted([
      http({ data: { node: { items: page([issueCard('I_1', 1, { assignees: page([account], 'more') }), { id: 'ITEM_PR', isArchived: false, content: { __typename: 'PullRequest', id: 'PR_1', title: 'Pull', url: 'https://github.com/operator/repo/pull/3' } },
        { id: 'ITEM_DRAFT', isArchived: false, content: { __typename: 'DraftIssue', id: 'D_1', title: 'Draft' } }], 'next') } } }),
      http({ data: { node: { items: page([issueCard('I_2', 2, { blockedBy: page([{ id: 'I_9', number: 9, title: 'Blocker', url: 'https://github.com/operator/repo/issues/9', state: 'OPEN' }]) })]) } } }),
    ]);

    const response = await client.listBoardItems('PVT_1');

    expect(response.state).toBe('complete');
    expect(calls).toHaveLength(2);
    expect(calls[0]?.query).toContain('query:"-status:Done"');
    expect(calls[0]?.query).toContain('first:100');
    expect(calls[1]?.variables).toEqual({ id: 'PVT_1', cursor: 'next' });
    const [first, pull, draft, second] = response.data!;
    expect(first).toMatchObject({ kind: 'issue', position: 1, status: { fieldId: 'STATUS', optionId: 'READY' },
      issue: { number: 1, body: 'Body 1', state: 'OPEN', assignees: [account], assigneesComplete: false, blockers: [], blockersComplete: true, labels: ['ready-for-agent'], labelsComplete: true } });
    expect(pull).toMatchObject({ kind: 'pull_request', executable: false });
    expect(draft).toMatchObject({ kind: 'draft', executable: false });
    expect(pull).not.toHaveProperty('issue');
    expect(second).toMatchObject({ position: 4, issue: { number: 2, blockers: [{ number: 9, state: 'OPEN' }] } });
  });

  it('AC-1: carries the latest brief of a writer with the card, ignoring a newer one from anyone else (AC-2, AC-3)', async () => {
    const { client } = counted([http({ data: { node: { items: page([issueCard('I_1', 1, { comments: comments([
      { body: '## Agent Brief\nantigo', authorAssociation: 'OWNER' }, { body: '## Agent Brief\nnovo', authorAssociation: 'MEMBER' }, { body: '## Agent Brief\nintruso', authorAssociation: 'NONE' }]) }), issueCard('I_2', 2)]) } } })]);
    const [first, second] = (await client.listBoardItems('PVT_1')).data!;
    expect(first?.issue).toMatchObject({ agentBrief: '## Agent Brief\nnovo' });
    expect(second?.issue).not.toHaveProperty('agentBrief');
    expect(second?.issue).not.toHaveProperty('agentBriefComplete');
  });

  it('AC-1: carries the sub-issue progress and the parent of the card without raising the read cost', async () => {
    const { client } = counted([http({ data: { node: { items: page([
      issueCard('I_1', 1, { subIssuesSummary: { total: 7, completed: 3 } }), issueCard('I_2', 2, { parent: { number: 1 } }), issueCard('I_3', 3, { subIssuesSummary: { total: 0, completed: 0 }, parent: null })]) } } })]);
    const [spec, child, plain] = (await client.listBoardItems('PVT_1')).data!;
    expect(spec?.issue).toMatchObject({ subIssues: { total: 7, completed: 3 } });
    expect(spec?.issue).not.toHaveProperty('parentNumber');
    expect(child?.issue).toMatchObject({ parentNumber: 1 });
    expect(child?.issue).not.toHaveProperty('subIssues');
    expect(plain?.issue).not.toHaveProperty('subIssues');
    expect(plain?.issue).not.toHaveProperty('parentNumber');
    expect(boardItemsQuery).toContain('subIssuesSummary { total completed }');
    expect(graphqlCost(boardItemsQuery)).toBe(4);
    expect(graphqlCost(boardDoneItemsQuery)).toBe(1);
  });

  it('marks the card incomplete when older comments were not read and the newest hold no brief', async () => {
    const { client } = counted([http({ data: { node: { items: page([issueCard('I_1', 1, { comments: comments([{ body: 'conversa', authorAssociation: 'OWNER' }], true) })]) } } })]);
    expect((await client.listBoardItems('PVT_1')).data![0]?.issue).toMatchObject({ agentBriefComplete: false });
  });

  it('reads the Done column as a single page of the 20 most recent cards, never following its cursor', async () => {
    const { client, calls } = counted([http({ data: { node: { items: page([issueCard('I_8', 8), issueCard('I_7', 7)], 'older') } } })]);

    const response = await client.listBoardItems('PVT_1', { done: true });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.query).toContain('query:"status:Done"');
    expect(calls[0]?.query).toContain('first:20');
    expect(calls[0]?.query).toContain('orderBy:{field:POSITION,direction:DESC}');
    expect(response).toMatchObject({ state: 'complete' });
    expect(response.data?.map(item => item.issue?.number)).toEqual([8, 7]);
  });

  it('reports an inaccessible card as partial and keeps the rest', async () => {
    const { client } = counted([http({ data: { node: { items: page([issueCard('I_1', 1), { id: 'ITEM_X', isArchived: false, content: null }]) } } })]);
    expect(await client.listBoardItems('PVT_1')).toMatchObject({ state: 'partial', diagnostics: [{ code: 'REFERENCE_INACCESSIBLE' }] });
  });

  it('refuses an invalid project id without querying', async () => {
    const { client, calls } = counted([]);
    expect(await client.listBoardItems('')).toMatchObject({ state: 'invalid_input', data: null });
    expect(calls).toHaveLength(0);
  });

  it('probes the board items minimally with item and content updatedAt, and reads a single issue and brief separately', async () => {
    const { client, calls } = counted([
      http({ data: { node: { items: page([{ id: 'ITEM_1', isArchived: false, updatedAt: '2026-12-09T00:00:00Z',
        status: { optionId: 'READY', field: { id: 'STATUS' } },
        content: { __typename: 'Issue', id: 'I_1', updatedAt: '2026-12-08T12:00:00Z' } }]) } } }),
      http({ data: { node: { items: page([issueCard('I_1', 1)]) } } }),
      http({ data: { node: issueCard('I_1', 1).content } }),
      http({ data: { node: { __typename: 'Issue', id: 'I_1', comments: comments([{ body: '## Agent Brief\nok', authorAssociation: 'OWNER' }]) } } }),
    ]);

    const probe = await client.listBoardItems('PVT_1', { probe: true });
    expect(probe).toMatchObject({ state: 'complete', data: [{ id: 'ITEM_1', kind: 'issue', contentId: 'I_1', itemUpdatedAt: '2026-12-09T00:00:00Z', updatedAt: '2026-12-08T12:00:00Z', status: { fieldId: 'STATUS', optionId: 'READY' }, position: 1 }] });
    expect(probe.data![0]).not.toHaveProperty('issue');
    expect(calls[0]?.query).toContain('FactoryBoardItemsProbe');

    const summary = await client.listBoardItems('PVT_1', { comments: false });
    expect(summary.state).toBe('complete');
    expect(summary.data![0]?.issue).toMatchObject({ number: 1, labels: ['ready-for-agent'] });
    expect(summary.data![0]?.issue).not.toHaveProperty('agentBrief');
    expect(calls[1]?.query).toContain('FactoryBoardItemsSummary');

    const single = await client.getBoardIssue('I_1');
    expect(single.state).toBe('complete');
    expect(single.data).toMatchObject({ id: 'I_1', title: 'Issue 1', updatedAt: '2026-12-08T00:00:00Z', issue: { number: 1, body: 'Body 1', labels: ['ready-for-agent'] } });
    expect(calls[2]?.query).toContain('FactoryBoardIssue');

    const brief = await client.getIssueAgentBrief('I_1');
    expect(brief).toMatchObject({ state: 'complete', data: { agentBrief: '## Agent Brief\nok' } });
    expect(calls[3]?.query).toContain('FactoryIssueBriefComments');
  });

  it('reads the brief from what GitHub returns for the brief query, which carries only the selected fields', async () => {
    const node = { __typename: 'Issue', id: 'I_1', number: 1, comments: comments([{ body: '## Agent Brief\nok', authorAssociation: 'OWNER' }]) };
    const { client } = counted([http({ data: asGitHubReturns(issueBriefCommentsQuery, { node }) })]);
    expect(await client.getIssueAgentBrief('I_1')).toMatchObject({ state: 'complete', data: { agentBrief: '## Agent Brief\nok' } });
  });
});

describe('map children', () => {
  const subIssue = (number: number, extra: Record<string, unknown> = {}) => ({ id: `I_${number}`, number, title: `Ticket ${number}`, url: `https://github.com/operator/repo/issues/${number}`, state: 'OPEN',
    labels: { nodes: [{ name: 'wayfinder:grilling' }], pageInfo: { hasNextPage: false, endCursor: null } }, assignees: page([]),
    blockedBy: page([{ number: 9, state: 'CLOSED' }, { number: 10, state: 'OPEN' }]), ...extra });

  it('reads the sub-issues of a map in one request with state, labels, assignees and blockers', async () => {
    const { client, calls } = counted([http({ data: { node: { subIssues: page([subIssue(2, { state: 'CLOSED' }), subIssue(3, { assignees: page([account]) })]) } } })]);
    const response = await client.listMapChildren('I_map');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.variables).toEqual({ id: 'I_map' });
    expect(response.state).toBe('complete');
    expect(response.data).toEqual({ complete: true, children: [
      { id: 'I_2', number: 2, title: 'Ticket 2', url: 'https://github.com/operator/repo/issues/2', state: 'CLOSED', labels: ['wayfinder:grilling'], assignees: [], blockers: [{ number: 9, state: 'CLOSED' }, { number: 10, state: 'OPEN' }] },
      { id: 'I_3', number: 3, title: 'Ticket 3', url: 'https://github.com/operator/repo/issues/3', state: 'OPEN', labels: ['wayfinder:grilling'], assignees: [account], blockers: [{ number: 9, state: 'CLOSED' }, { number: 10, state: 'OPEN' }] }] });
  });

  it('says the read is not complete when GitHub has more sub-issues than the page', async () => {
    const { client } = counted([http({ data: { node: { subIssues: page([subIssue(2)], 'more') } } })]);
    expect((await client.listMapChildren('I_map')).data).toMatchObject({ complete: false });
  });

  it('refuses an invalid issue id without querying', async () => {
    const { client, calls } = counted([]);
    expect(await client.listMapChildren('')).toMatchObject({ state: 'invalid_input', data: null });
    expect(calls).toHaveLength(0);
  });
});

describe('project cache', () => {
  const projectResponses = () => [http({ data: { node: { ...project, __typename: 'ProjectV2' } } }), http({ data: { node: { fields: page([]) } } })];
  const fieldsWith = (...names: string[]) => http({ data: { node: { fields: page([{ __typename: 'ProjectV2SingleSelectField', id: 'STATUS', name: 'Status',
    options: names.map((name, index) => ({ id: `OPT_${index}`, name })) }]) } } });

  it('serves getProject from memory for 15 minutes, then reads again', async () => {
    let now = 1_000_000;
    const { client, calls } = counted([...projectResponses(), ...projectResponses()], { now: () => now });
    expect(projectCacheTtlMs).toBe(15 * 60_000);

    const first = await client.getProject('PVT_1');
    now += projectCacheTtlMs - 1;
    const second = await client.getProject('PVT_1');
    expect(second).toEqual(first);
    expect(calls).toHaveLength(2);

    now += 1;
    await client.getProject('PVT_1');
    expect(calls).toHaveLength(4);
  });

  it('hands out copies, so a caller cannot corrupt the cached project', async () => {
    const { client } = counted(projectResponses());
    const first = await client.getProject('PVT_1');
    first.data!.project.title = 'Changed';
    expect((await client.getProject('PVT_1')).data?.project.title).toBe('Work');
  });

  it('does not cache an incomplete read', async () => {
    const { client, calls } = counted([http({ data: { node: { ...project, __typename: 'ProjectV2' } } }), http({}, 503), ...projectResponses()]);
    expect((await client.getProject('PVT_1')).state).not.toBe('complete');
    expect((await client.getProject('PVT_1')).state).toBe('complete');
    expect(calls).toHaveLength(4);
  });

  it('drops the cached project on demand, for one project or for all', async () => {
    const { client, calls } = counted([...projectResponses(), ...projectResponses(), ...projectResponses()]);
    await client.getProject('PVT_1');
    client.invalidateProject('PVT_OTHER');
    await client.getProject('PVT_1');
    expect(calls).toHaveLength(2);
    client.invalidateProject('PVT_1');
    await client.getProject('PVT_1');
    expect(calls).toHaveLength(4);
    client.invalidateProject();
    await client.getProject('PVT_1');
    expect(calls).toHaveLength(6);
  });

  it('reads fresh when a configuration is validated, and drops the project on a mapping error', async () => {
    const selection = { id: 'PVT_1', statusFieldId: 'STATUS', statusOptionIds: ['OPT_0', 'OPT_1', 'OPT_2', 'OPT_3', 'OPT_4'] };
    const compatible = () => [http({ data: { node: { ...project, __typename: 'ProjectV2' } } }), fieldsWith('Backlog', 'Ready', 'In progress', 'In review', 'Done')];
    const renamed = () => [http({ data: { node: { ...project, __typename: 'ProjectV2' } } }), fieldsWith('Backlog', 'Pronto', 'In progress', 'In review', 'Done')];
    const { client, calls } = counted([...compatible(), ...compatible(), ...renamed(), ...compatible()]);

    await client.getProject('PVT_1');
    expect(calls).toHaveLength(2);
    expect((await client.validateProjectSelection(selection)).diagnostics).toEqual([]);
    expect(calls).toHaveLength(4);
    await client.getProject('PVT_1');
    expect(calls).toHaveLength(4);

    // A selection that no longer maps is a mapping error: the cached project is dropped.
    expect((await client.validateProjectSelection(selection)).diagnostics.map(entry => entry.code)).toEqual(['STATUS_MAPPING_INCOMPATIBLE']);
    expect(calls).toHaveLength(6);
    await client.getProject('PVT_1');
    expect(calls).toHaveLength(8);
  });

  it('drops the cached project after a Status mutation, whatever its outcome', async () => {
    const queries: string[] = [];
    const github = createGitHub({
      context: { kind: 'gh_config', cwd: '/gh', executable: 'gh' },
      runnerFactory: () => async (input, onSend) => {
        const { query } = JSON.parse(input) as { query: string };
        queries.push(query);
        onSend?.();
        if (query.startsWith('mutation')) return http({}, 503);
        return query.startsWith('query FactoryProjectFields') ? http({ data: { node: { fields: page([]) } } }) : http({ data: { node: { ...project, __typename: 'ProjectV2' } } });
      },
      mutationAuthorization: { accountId: 'A', repositoryIds: ['R'], projectIds: ['PVT_1'] },
    });
    const projectReads = () => queries.filter(query => query.startsWith('query FactoryProject')).length;
    await github.getProject('PVT_1');
    await github.getProject('PVT_1');
    expect(projectReads()).toBe(2);

    const effect = { operationId: '11111111-1111-4111-8111-111111111111', attemptId: '22222222-2222-4222-8222-222222222222', creationId: null, deliveryId: null, kind: 'project_status' as const,
      scopeKey: 'status', state: 'running' as const, expectedIdentity: { repositoryId: 'R', projectId: 'PVT_1', itemId: 'ITEM', fieldId: 'STATUS', optionId: 'OPT' }, confirmedIdentity: null,
      receipt: null, reason: null, authorized: true, revision: 1, sentAtMs: 1, confirmedAtMs: null };
    await github.mutateEffect({ effect, accountId: 'A' });
    await github.getProject('PVT_1');
    expect(projectReads()).toBe(4);
  });
});

describe('rate limit awareness', () => {
  it('is low only below a quarter of the budget, and unknown before any response', async () => {
    expect(lowQuotaShare).toBe(0.25);
    const { client } = counted([]);
    expect(client.isQuotaLow()).toBe(false);
    for (const [remaining, expected] of [[5000, false], [1250, false], [1249, true], [0, true]] as const) {
      const reset = String(Math.floor(Date.now() / 1000) + 3600);
      const f = counted([http({ data: { viewer: account } })], undefined, () => ({ 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': String(remaining), 'x-ratelimit-reset': reset }));
      await f.client.getIdentity();
      expect(f.client.isQuotaLow()).toBe(expected);
    }
  });

  it('exposes the unblock time of a rate-limited read', async () => {
    const { client } = counted([http({}, 429, { 'retry-after': '120' })]);
    const before = Date.now();
    const response = await client.getIdentity();
    expect(response.state).toBe('rate_limited');
    expect(response.retryAtMs).toBeGreaterThanOrEqual(before + 120_000);
  });
});

describe('observation cycle', () => {
  it('shares one read per issue within a cycle and reads again in the next one', async () => {
    const read = vi.fn(async (id: string, projectId: string | null) => ({ state: 'complete' as const, data: null, diagnostics: [], retryAtMs: null, id, projectId }));
    const cycle = createObservationCycle({ getIssueObservation: read });
    await Promise.all([cycle.read('I_1', 'PVT_1'), cycle.read('I_1', 'PVT_1')]);
    await cycle.read('I_1', 'PVT_1');
    expect(read).toHaveBeenCalledTimes(1);
    await cycle.read('I_2', 'PVT_1');
    expect(read).toHaveBeenCalledTimes(2);
    await createObservationCycle({ getIssueObservation: read }).read('I_1', 'PVT_1');
    expect(read).toHaveBeenCalledTimes(3);
  });
});

describe('workflows of the Project', () => {
  it('AC-6: reads the workflows of the Project with one request and says which are on', async () => {
    const { client, calls } = counted([http({ data: { node: { __typename: 'ProjectV2', workflows: page([{ name: 'Item closed', enabled: false }, { name: 'Item added to project', enabled: true }]) } } })]);
    const response = await client.getProjectWorkflows('PVT_1');
    expect(response).toMatchObject({ state: 'complete', data: [{ name: 'Item closed', enabled: false }, { name: 'Item added to project', enabled: true }] });
    expect(calls).toHaveLength(1);
    expect(graphqlCost(calls[0]!.query)).toBe(1);
  });

  it('AC-6: a list GitHub did not return whole is partial, never read as "Item closed" off', async () => {
    const { client } = counted([http({ data: { node: { __typename: 'ProjectV2', workflows: page([{ name: 'Item added to project', enabled: true }], 'X') } } })]);
    expect(await client.getProjectWorkflows('PVT_1')).toMatchObject({ state: 'partial' });
  });
});
