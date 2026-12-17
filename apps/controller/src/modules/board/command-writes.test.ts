import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { BoardItem } from '#contracts';
import { createClient } from '../github/client.js';
import { createOperatorCommandWriter } from '../github/effects.js';
import { GraphQLReader, type GhRunner } from '../github/transport.js';
import type { Storage } from '../storage/index.js';
import type { BoardGitHub, BoardContext, Mapping, Snapshot } from './context.js';
import { createCommands } from './commands.js';
import { createLocalUpdates } from './local-updates.js';
import { versionOfItem } from './issue-version.js';

const mapping = { id: 'PVT_1', status_field_id: 'STATUS', status_option_ids: { backlog: 'BACKLOG', ready: 'READY' } } as unknown as Mapping;
const me = { id: 'ACCOUNT_me', login: 'me' };
const colleague = { id: 'ACCOUNT_colleague', login: 'colleague' };
const repository = { id: 'R_1', name: 'repo', url: 'https://github.com/o/repo', isArchived: false, isPrivate: true, owner: { id: 'O_1', login: 'o' }, defaultBranchRef: { name: 'main' } };
const brief = '## Agent Brief\n\n**Summary:** Fazer.\n\n**Acceptance criteria:**\n- [ ] Resultado observável';
const optionNames: Record<string, string> = { BACKLOG: 'Backlog', READY: 'Ready' };

/** A fake GitHub that answers the observation read and the operator mutations from one in-memory issue, and counts what it was asked. */
function fakeGitHub(initial: { status: 'BACKLOG' | 'READY'; assignees: { id: string; login: string }[] }) {
  const issue = { status: initial.status as string, assignees: [...initial.assignees] };
  const log: string[] = [];
  const knobs = { colleagueAssignsFirst: false, statusIgnored: false, otherAssigneeOnUnassign: false };
  let inFlight = 0; let maxInFlight = 0;
  const page = { hasNextPage: false, endCursor: null };
  const issueFields = () => ({ id: 'I_1', number: 1, title: 'Tarefa', url: 'https://github.com/o/repo/issues/1', body: 'Sem critérios no corpo.', state: 'OPEN', repository,
    assignees: { nodes: issue.assignees, pageInfo: page }, labels: { nodes: [{ name: 'ready-for-agent' }], pageInfo: page }, blockedBy: { nodes: [], pageInfo: page } });
  const statusValue = () => ({ __typename: 'ProjectV2ItemFieldSingleSelectValue', id: 'V_1', name: optionNames[issue.status], optionId: issue.status, field: { id: 'STATUS' } });
  const respond = (payload: unknown) => `HTTP/2.0 200 OK\r\ncontent-type: application/json\r\n\r\n${JSON.stringify({ data: payload })}`;
  const run = vi.fn<GhRunner>(async (input, onSend) => {
    const { query, variables } = JSON.parse(input) as { query: string; variables: { input?: Record<string, unknown> } };
    const name = /(?:query|mutation) (\w+)/.exec(query)![1]!;
    onSend?.();
    inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight);
    for (let tick = 0; tick < 5; tick++) await Promise.resolve();
    inFlight -= 1;
    log.push(name);
    const mutationId = variables.input?.clientMutationId;
    if (name === 'FactoryIssueObservation') {
      return { exitCode: 0, stdout: respond({ viewer: me, node: { __typename: 'Issue', ...issueFields(), comments: { nodes: [{ body: brief, authorAssociation: 'OWNER' }], pageInfo: { hasPreviousPage: false } },
        subIssuesSummary: null, parent: null,
        projectItems: { nodes: [{ id: 'ITEM_1', isArchived: false, project: { id: 'PVT_1' }, fieldValues: { nodes: [statusValue()], pageInfo: page } }], pageInfo: page } } }) };
    }
    if (name === 'FactoryOperatorAssign') {
      issue.assignees.push(me);
      if (knobs.colleagueAssignsFirst) issue.assignees.unshift(colleague);
      return { exitCode: 0, stdout: respond({ addAssigneesToAssignable: { clientMutationId: mutationId, assignable: { __typename: 'Issue', ...issueFields(),
        projectItems: { nodes: [{ id: 'ITEM_1', isArchived: false, project: { id: 'PVT_1' }, fieldValues: { nodes: [statusValue()], pageInfo: page } }], pageInfo: page } } } }) };
    }
    if (name === 'FactoryOperatorUnassign') {
      issue.assignees = issue.assignees.filter(assignee => assignee.id !== me.id);
      return { exitCode: 0, stdout: respond({ removeAssigneesFromAssignable: { clientMutationId: mutationId, assignable: { __typename: 'Issue', ...issueFields(),
        projectItems: { nodes: [{ id: 'ITEM_1', isArchived: false, project: { id: 'PVT_1' }, fieldValues: { nodes: [statusValue()], pageInfo: page } }], pageInfo: page } } } }) };
    }
    if (name === 'FactoryOperatorStatus') {
      if (!knobs.statusIgnored) issue.status = (variables.input!.value as { singleSelectOptionId: string }).singleSelectOptionId;
      return { exitCode: 0, stdout: respond({ updateProjectV2ItemFieldValue: { clientMutationId: mutationId, projectV2Item: { id: 'ITEM_1', isArchived: false, project: { id: 'PVT_1' },
        status: { name: optionNames[issue.status], optionId: issue.status, field: { id: 'STATUS' } }, content: { __typename: 'Issue', ...issueFields() } } } }) };
    }
    throw new Error(`unexpected request ${name}`);
  });
  const reader = new GraphQLReader(run, Date.now, { retryAtMs: 0 }, undefined, new Set(), () => performance.now());
  const grant = { kind: 'operator_command' as const, registry: { accountId: () => me.id, isRegistered: () => true,
    statusTarget: (projectId: string) => projectId === 'PVT_1' ? { fieldId: 'STATUS', backlog: 'BACKLOG', ready: 'READY', done: 'DONE' } : null } };
  const github = { getIssueObservation: createClient(reader).getIssueObservation, mutateOperatorCommand: createOperatorCommandWriter(reader, grant) } as unknown as BoardGitHub;
  return { github, issue, knobs, log, maxInFlight: () => maxInFlight,
    reads: () => log.filter(name => !name.startsWith('FactoryOperator')).length, mutations: () => log.filter(name => name.startsWith('FactoryOperator')) };
}

function fixture(initial: Parameters<typeof fakeGitHub>[0], checkStart: () => Promise<{ code: string; message: string; recovery: string }[]> = async () => []) {
  const fake = fakeGitHub(initial);
  const item: BoardItem = { id: 'ITEM_1', archived: false, kind: 'issue', contentId: 'I_1', title: 'Tarefa', url: 'https://github.com/o/repo/issues/1', executable: true,
    status: { fieldId: 'STATUS', optionId: initial.status },
    issue: { number: 1, body: 'Sem critérios no corpo.', state: 'OPEN', repository: { ...repository, defaultBranch: 'main' }, assignees: initial.assignees, assigneesComplete: true, blockers: [], blockersComplete: true,
      labels: ['ready-for-agent'], labelsComplete: true, agentBrief: brief } };
  const snapshot: Snapshot = { revision: 0, fingerprint: '', items: [item], done: null, maps: new Map(), specs: new Map(), hasIssues: true, syncedAtMs: 1, state: 'synced', retryAtMs: null, mappingValid: true, stale: false };
  const storage = {
    getConfiguration: () => ({ view: { configuration: { github_project: mapping, source: { repository_id: 'R_1' } } } }),
    getSettings: () => ({ account_id: me.id, automation_enabled: true }),
    getOperation: () => null, registerIssueCommand: vi.fn(() => ({ replayed: false, state: { finished: false } })), finishIssueCommand: vi.fn(), assertIssueCommandRegistered: vi.fn(),
    getIssueHistory: () => null, getLatestProjectIssueAttempt: () => null, openQueueCycle: vi.fn(() => ({ opened: true, cycleNumber: 1 })), closeQueueCycle: vi.fn(), recordBoardUpdate: vi.fn(),
  } as unknown as Storage;
  const ctx: BoardContext = { storage, github: fake.github, now: () => 1000, logFailure: () => undefined, snapshots: new Map([['P', snapshot]]), run: { blockedUntilMs: 0, closed: false } };
  const sync = { syncQuietly: vi.fn(async () => undefined), scopeOf: vi.fn(() => ({ queue: true, done: false })), resetCadence: vi.fn() };
  const preparations = { checkStart: vi.fn(checkStart) };
  const commands = createCommands(ctx, { cards: { lockFor: () => null } as never, sync: sync as never, updates: createLocalUpdates(ctx), preparations });
  const target = () => ({ operationId: randomUUID(), projectId: 'P', issueId: 'I_1', issueVersion: versionOfItem(snapshot.items[0]!, mapping)! });
  return { ...fake, commands, storage, sync, preparations, snapshot, target };
}

describe('arraste com escrita autoconfirmada', () => {
  it('AC-1: Backlog para Ready de um card livre faz 1 leitura e 2 mutações', async () => {
    const f = fixture({ status: 'BACKLOG', assignees: [] });
    expect(await f.commands.move(f.target(), 'Ready')).toMatchObject({ result: 'moved' });
    expect(f.reads()).toBe(1);
    expect(f.mutations()).toEqual(['FactoryOperatorAssign', 'FactoryOperatorStatus']);
    expect(f.storage.openQueueCycle).toHaveBeenCalledOnce();
  });

  it('AC-2: Ready para Backlog de um card atribuído à conta faz no máximo 1 leitura além das mutações', async () => {
    const f = fixture({ status: 'READY', assignees: [me] });
    expect(await f.commands.move(f.target(), 'Backlog')).toMatchObject({ result: 'moved' });
    expect(f.reads()).toBeLessThanOrEqual(1);
    expect(f.mutations()).toEqual(['FactoryOperatorStatus', 'FactoryOperatorUnassign']);
    expect(f.issue).toMatchObject({ status: 'BACKLOG', assignees: [] });
    expect(f.storage.closeQueueCycle).toHaveBeenCalledOnce();
  });

  it('AC-3: com outro responsável devolvido pela atribuição, a própria atribuição é desfeita e o resultado é lost_race', async () => {
    const f = fixture({ status: 'BACKLOG', assignees: [] });
    f.knobs.colleagueAssignsFirst = true;
    expect(await f.commands.move(f.target(), 'Ready')).toEqual({ result: 'lost_race', operationId: expect.any(String), teammate: 'colleague' });
    expect(f.mutations()).toEqual(['FactoryOperatorAssign', 'FactoryOperatorUnassign']);
    expect(f.issue).toMatchObject({ status: 'BACKLOG', assignees: [colleague] });
    expect(f.reads()).toBe(1);
    expect(f.storage.openQueueCycle).not.toHaveBeenCalled();
  });

  it('AC-4: "movido" só sai com o Status devolvido pela escrita igual ao de destino; senão falha e desfaz a atribuição feita', async () => {
    const f = fixture({ status: 'BACKLOG', assignees: [] });
    f.knobs.statusIgnored = true;
    expect(await f.commands.move(f.target(), 'Ready')).toMatchObject({ result: 'failed', code: 'STATUS_NOT_CONFIRMED' });
    expect(f.mutations()).toEqual(['FactoryOperatorAssign', 'FactoryOperatorStatus', 'FactoryOperatorUnassign']);
    expect(f.issue.assignees).toEqual([]);
    expect(f.storage.openQueueCycle).not.toHaveBeenCalled();
  });

  it('AC-5: o arraste para Ready não consulta a origem no GitHub e um problema local recusa antes de qualquer escrita', async () => {
    const f = fixture({ status: 'BACKLOG', assignees: [] });
    await f.commands.move(f.target(), 'Ready');
    expect(f.preparations.checkStart).toHaveBeenCalledWith('P', 'I_1', { origin: false });
    const blocked = fixture({ status: 'BACKLOG', assignees: [] }, async () => [{ code: 'PROFILES_REQUIRED', message: 'Sem perfis.', recovery: 'Configure.' }]);
    await expect(blocked.commands.move(blocked.target(), 'Ready')).rejects.toMatchObject({ code: 'PROFILES_REQUIRED' });
    expect(blocked.log).toEqual([]);
  });

  it('AC-6: depois de um comando o Quadro não é relido e o card do snapshot reflete o estado devolvido pela escrita', async () => {
    const ready = fixture({ status: 'BACKLOG', assignees: [] });
    const before = ready.snapshot.revision;
    await ready.commands.move(ready.target(), 'Ready');
    expect(ready.sync.syncQuietly).not.toHaveBeenCalled();
    expect(ready.log.filter(name => name !== 'FactoryIssueObservation' && !name.startsWith('FactoryOperator'))).toEqual([]);
    expect(ready.snapshot.items[0]).toMatchObject({ status: { optionId: 'READY' }, issue: { assignees: [me] } });
    expect(ready.snapshot.revision).toBeGreaterThan(before);
    const back = fixture({ status: 'READY', assignees: [me] });
    await back.commands.move(back.target(), 'Backlog');
    expect(back.sync.syncQuietly).not.toHaveBeenCalled();
    expect(back.snapshot.items[0]).toMatchObject({ status: { optionId: 'BACKLOG' }, issue: { assignees: [] } });
  });

  it('AC-7: dois arrastes seguidos não enviam escritas em paralelo', async () => {
    const f = fixture({ status: 'BACKLOG', assignees: [] });
    const first = f.commands.move(f.target(), 'Ready');
    // The second drag reads the version of the card when it runs, after the first concluded (a getter: it is evaluated inside the serialized task).
    const second = f.commands.move({ ...f.target(), get issueVersion() { return versionOfItem(f.snapshot.items[0]!, mapping)!; } }, 'Backlog');
    expect([await first, await second]).toMatchObject([{ result: 'moved' }, { result: 'moved' }]);
    expect(f.maxInFlight()).toBe(1);
    expect(f.mutations()).toEqual(['FactoryOperatorAssign', 'FactoryOperatorStatus', 'FactoryOperatorStatus', 'FactoryOperatorUnassign']);
    // The first drag finishes (read, assign, status) before the second begins (read, status, unassign): no interleaving.
    expect(f.log).toEqual(['FactoryIssueObservation', 'FactoryOperatorAssign', 'FactoryOperatorStatus', 'FactoryIssueObservation', 'FactoryOperatorStatus', 'FactoryOperatorUnassign']);
  });
});
