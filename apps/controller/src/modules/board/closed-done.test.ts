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

const mapping = { id: 'PVT_1', status_field_id: 'STATUS', status_option_ids: { backlog: 'BACKLOG', ready: 'READY', delivered: 'DONE' } } as unknown as Mapping;
const me = { id: 'ACCOUNT_me', login: 'me' };
const repository = { id: 'R_1', name: 'repo', url: 'https://github.com/o/repo', isArchived: false, isPrivate: true, owner: { id: 'O_1', login: 'o' }, defaultBranchRef: { name: 'main' } };
const optionNames: Record<string, string> = { BACKLOG: 'Backlog', READY: 'Ready', DONE: 'Done' };

/** A fake GitHub holding one issue closed (or not) outside Done: it answers the observation read, the writer's own read of the item and the Status mutation, and logs what it was asked. */
function fakeGitHub(initial: { state: 'OPEN' | 'CLOSED'; status: 'BACKLOG' | 'READY' | 'DONE' }) {
  const issue = { state: initial.state as string, status: initial.status as string };
  const log: string[] = [];
  const knobs = { statusIgnored: false, observedState: null as string | null };
  const page = { hasNextPage: false, endCursor: null };
  const issueFields = (state = issue.state) => ({ id: 'I_1', number: 12, title: 'Tarefa', url: 'https://github.com/o/repo/issues/12', body: 'Corpo.', state, repository,
    assignees: { nodes: [], pageInfo: page }, labels: { nodes: [{ name: 'ready-for-agent' }], pageInfo: page }, blockedBy: { nodes: [], pageInfo: page } });
  const statusValue = () => ({ __typename: 'ProjectV2ItemFieldSingleSelectValue', id: 'V_1', name: optionNames[issue.status], optionId: issue.status, field: { id: 'STATUS' } });
  const respond = (payload: unknown) => `HTTP/2.0 200 OK\r\ncontent-type: application/json\r\n\r\n${JSON.stringify({ data: payload })}`;
  const run = vi.fn<GhRunner>(async (input, onSend) => {
    const { query, variables } = JSON.parse(input) as { query: string; variables: { input?: Record<string, unknown> } };
    const name = /(?:query|mutation) (\w+)/.exec(query)![1]!;
    onSend?.();
    log.push(name);
    if (name === 'FactoryIssueObservation') {
      return { exitCode: 0, stdout: respond({ viewer: me, node: { __typename: 'Issue', ...issueFields(knobs.observedState ?? issue.state), comments: { nodes: [], pageInfo: { hasPreviousPage: false } }, subIssuesSummary: null, parent: null,
        projectItems: { nodes: [{ id: 'ITEM_1', isArchived: false, project: { id: 'PVT_1' }, fieldValues: { nodes: [statusValue()], pageInfo: page } }], pageInfo: page } } }) };
    }
    if (name === 'FactoryOperatorItemState') return { exitCode: 0, stdout: respond({ node: { __typename: 'ProjectV2Item', content: { __typename: 'Issue', id: 'I_1', state: issue.state } } }) };
    if (name === 'FactoryOperatorStatus') {
      if (!knobs.statusIgnored) issue.status = (variables.input!.value as { singleSelectOptionId: string }).singleSelectOptionId;
      return { exitCode: 0, stdout: respond({ updateProjectV2ItemFieldValue: { clientMutationId: variables.input!.clientMutationId, projectV2Item: { id: 'ITEM_1', isArchived: false, project: { id: 'PVT_1' },
        status: { name: optionNames[issue.status], optionId: issue.status, field: { id: 'STATUS' } }, content: { __typename: 'Issue', ...issueFields() } } } }) };
    }
    throw new Error(`unexpected request ${name}`);
  });
  const reader = new GraphQLReader(run, Date.now, { retryAtMs: 0 }, undefined, new Set(), () => performance.now());
  const grant = { kind: 'operator_command' as const, registry: { accountId: () => me.id, isRegistered: () => true,
    statusTarget: (projectId: string) => projectId === 'PVT_1' ? { fieldId: 'STATUS', backlog: 'BACKLOG', ready: 'READY', done: 'DONE' } : null } };
  const github = { getIssueObservation: createClient(reader).getIssueObservation, mutateOperatorCommand: createOperatorCommandWriter(reader, grant) } as unknown as BoardGitHub;
  return { github, issue, knobs, log, mutations: () => log.filter(name => name === 'FactoryOperatorStatus') };
}

function fixture(initial: Parameters<typeof fakeGitHub>[0], snapshotState: 'OPEN' | 'CLOSED' = initial.state) {
  const fake = fakeGitHub(initial);
  const item: BoardItem = { id: 'ITEM_1', archived: false, kind: 'issue', contentId: 'I_1', title: 'Tarefa', url: 'https://github.com/o/repo/issues/12', executable: true,
    status: { fieldId: 'STATUS', optionId: initial.status },
    issue: { number: 12, body: 'Corpo.', state: snapshotState, repository: { ...repository, defaultBranch: 'main' }, assignees: [], assigneesComplete: true, blockers: [], blockersComplete: true, labels: ['ready-for-agent'], labelsComplete: true } };
  const snapshot: Snapshot = { revision: 0, fingerprint: '', items: [item], done: null, maps: new Map(), specs: new Map(), hasIssues: true, syncedAtMs: 1, state: 'synced', retryAtMs: null, mappingValid: true, stale: false };
  const registered: unknown[] = [];
  const storage = {
    getConfiguration: () => ({ view: { configuration: { github_project: mapping, source: { repository_id: 'R_1' } } } }),
    getSettings: () => ({ account_id: me.id, automation_enabled: true }),
    getOperation: () => null, registerIssueCommand: vi.fn((command: unknown) => { registered.push(command); return { replayed: false, state: { finished: false } }; }), finishIssueCommand: vi.fn(), assertIssueCommandRegistered: vi.fn(),
    getIssueHistory: () => null, getLatestProjectIssueAttempt: () => null, openQueueCycle: vi.fn(), closeQueueCycle: vi.fn(), recordBoardUpdate: vi.fn(),
  } as unknown as Storage;
  const ctx: BoardContext = { storage, github: fake.github, now: () => 1000, logFailure: () => undefined, snapshots: new Map([['P', snapshot]]), run: { blockedUntilMs: 0, closed: false } };
  const sync = { syncQuietly: vi.fn(async () => undefined), scopeOf: vi.fn(() => ({ queue: true, done: false })), resetCadence: vi.fn() };
  // The seal is the work of the situation (proved through the Quadro in the integration test): here the card is the one the Quadro shows as closed outside Done.
  const cards = { lockFor: () => 'not_executable', cardFor: () => ({ situation: { code: snapshotState === 'CLOSED' ? 'closed_outside_done' : 'available' } }) };
  const commands = createCommands(ctx, { cards: cards as never, sync: sync as never, updates: createLocalUpdates(ctx) });
  const target = () => ({ operationId: randomUUID(), projectId: 'P', issueId: 'I_1', issueVersion: versionOfItem(snapshot.items[0]!, mapping)! });
  return { ...fake, commands, storage, sync, snapshot, target, registered };
}

describe('levar para Done uma issue fechada', () => {
  it('AC-2: registra o comando, confere no beforeSend que a issue está fechada e conclui com o Status Done devolvido pela escrita', async () => {
    const f = fixture({ state: 'CLOSED', status: 'BACKLOG' });
    const target = f.target();
    expect(await f.commands.move(target, 'Done')).toEqual({ result: 'moved', operationId: target.operationId });
    expect(f.registered).toMatchObject([{ kind: 'status', to: 'Done', issueId: 'I_1', issueNumber: 12 }]);
    expect(f.storage.assertIssueCommandRegistered).toHaveBeenCalledWith(target.operationId, 'P', 'status');
    // One read for the writer's own read of the item, one for the beforeSend, and the one Status write that confirms by what it returns: no read afterwards.
    expect(f.log).toEqual(['FactoryOperatorItemState', 'FactoryIssueObservation', 'FactoryOperatorStatus']);
    expect(f.issue.status).toBe('DONE');
    expect(f.snapshot.items[0]).toMatchObject({ status: { optionId: 'DONE' }, issue: { state: 'CLOSED' } });
    expect(f.sync.syncQuietly).not.toHaveBeenCalled();
  });

  it('AC-2: só conclui com o Status Done devolvido pela escrita; senão falha sem presumir', async () => {
    const f = fixture({ state: 'CLOSED', status: 'READY' });
    f.knobs.statusIgnored = true;
    expect(await f.commands.move(f.target(), 'Done')).toMatchObject({ result: 'failed', code: 'STATUS_NOT_CONFIRMED' });
    expect(f.snapshot.items[0]).toMatchObject({ status: { optionId: 'READY' } });
  });

  it('AC-2: o beforeSend recusa quando a leitura da issue no GitHub não a mostra fechada, sem escrever o Status', async () => {
    const f = fixture({ state: 'CLOSED', status: 'BACKLOG' });
    f.knobs.observedState = 'OPEN';
    expect(await f.commands.move(f.target(), 'Done')).toMatchObject({ result: 'failed', code: 'ISSUE_CHANGED' });
    expect(f.mutations()).toEqual([]);
    expect(f.issue.status).toBe('BACKLOG');
  });

  it('AC-3: o escritor recusa Done para uma issue reaberta que o Quadro ainda mostra fechada, sem escrever o Status', async () => {
    const f = fixture({ state: 'OPEN', status: 'BACKLOG' }, 'CLOSED');
    expect(await f.commands.move(f.target(), 'Done')).toMatchObject({ result: 'failed', code: 'ISSUE_NOT_CLOSED' });
    expect(f.mutations()).toEqual([]);
    expect(f.issue.status).toBe('BACKLOG');
  });

  it('AC-3: um card aberto não vai para Done: o comando é recusado antes de qualquer escrita ou registro', async () => {
    const f = fixture({ state: 'OPEN', status: 'BACKLOG' });
    await expect(f.commands.move(f.target(), 'Done')).rejects.toMatchObject({ code: 'ISSUE_NOT_CLOSED', statusCode: 409 });
    expect(f.log).toEqual([]);
    expect(f.registered).toEqual([]);
  });
});
