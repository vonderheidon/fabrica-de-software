import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { BoardItem } from '#contracts';
import { createClient } from '../github/client.js';
import { createOperatorCommandWriter } from '../github/effects.js';
import { GraphQLReader, type GhRunner } from '../github/transport.js';
import type { Storage } from '../storage/index.js';
import type { BoardGitHub, BoardContext, Mapping, Snapshot } from './context.js';
import { createCards } from './cards.js';
import { createCommands } from './commands.js';
import { createLocalUpdates } from './local-updates.js';
import { createRotation } from './rotation.js';
import { versionOfItem } from './issue-version.js';

const mapping = { id: 'PVT_1', status_field_id: 'STATUS', status_option_ids: { backlog: 'BACKLOG', ready: 'READY', in_progress: 'PROGRESS', in_review: 'REVIEW', delivered: 'DONE' } } as unknown as Mapping;
const me = { id: 'ACCOUNT_me', login: 'me' };
const colleague = { id: 'ACCOUNT_colleague', login: 'colleague' };
const repository = { id: 'R_1', name: 'repo', url: 'https://github.com/o/repo', isArchived: false, isPrivate: true, owner: { id: 'O_1', login: 'o' }, defaultBranchRef: { name: 'main' } };
const brief = '## Agent Brief\n\n**Summary:** Fazer.\n\n**Acceptance criteria:**\n- [ ] Resultado observável';
const optionNames: Record<string, string> = { BACKLOG: 'Backlog', READY: 'Ready', PROGRESS: 'In progress', DONE: 'Done' };

interface Card { n: number; status: string; assignees: { id: string; login: string }[]; blockedBy?: number }
/**
 * A project of cards in Backlog, Ready and In progress, in this order, and a Done one at the end. A fake GitHub answers the operator mutations
 * from it (the position write returns the order of the Project) and counts every request.
 */
function fixture(cards: Card[], checkStart: () => Promise<{ code: string; message: string; recovery: string }[]> = async () => []) {
  const state = new Map(cards.map(card => [card.n, { ...card, assignees: [...card.assignees] }]));
  const order = [...cards.map(card => `ITEM_${card.n}`), 'ITEM_done'];
  const log: string[] = [];
  const positionInputs: Record<string, unknown>[] = [];
  const knobs = { positionPayload: 'order' as 'order' | 'malformed', keepAssignee: false };
  const page = { hasNextPage: false, endCursor: null };
  const fields = (n: number) => {
    const card = state.get(n)!;
    return { id: `I_${n}`, number: n, title: `Tarefa ${n}`, url: `https://github.com/o/repo/issues/${n}`, body: 'Sem critérios no corpo.', state: 'OPEN', repository,
      assignees: { nodes: card.assignees, pageInfo: page }, labels: { nodes: [{ name: 'ready-for-agent' }], pageInfo: page },
      blockedBy: { nodes: card.blockedBy ? [{ id: `I_${card.blockedBy}`, number: card.blockedBy, title: 'Bloqueio', url: 'https://github.com/o/repo/issues/99', state: 'OPEN' }] : [], pageInfo: page } };
  };
  const statusValue = (n: number) => ({ __typename: 'ProjectV2ItemFieldSingleSelectValue', id: `V_${n}`, name: optionNames[state.get(n)!.status], optionId: state.get(n)!.status, field: { id: 'STATUS' } });
  const items = (n: number) => ({ nodes: [{ id: `ITEM_${n}`, isArchived: false, project: { id: 'PVT_1' }, fieldValues: { nodes: [statusValue(n)], pageInfo: page } }], pageInfo: page });
  const numberOf = (id: unknown): number => Number(String(id).replace(/^\D+/, ''));
  const respond = (payload: unknown) => `HTTP/2.0 200 OK\r\ncontent-type: application/json\r\n\r\n${JSON.stringify({ data: payload })}`;
  const run = vi.fn<GhRunner>(async (input, onSend) => {
    const { query, variables } = JSON.parse(input) as { query: string; variables: { id?: string; input?: Record<string, unknown> } };
    const name = /(?:query|mutation) (\w+)/.exec(query)![1]!;
    onSend?.();
    await Promise.resolve();
    log.push(name);
    const mutationId = variables.input?.clientMutationId;
    if (name === 'FactoryIssueObservation') {
      const n = numberOf(variables.id);
      return { exitCode: 0, stdout: respond({ viewer: me, node: { __typename: 'Issue', ...fields(n), comments: { nodes: [{ body: brief, authorAssociation: 'OWNER' }], pageInfo: { hasPreviousPage: false } },
        subIssuesSummary: null, parent: null, projectItems: items(n) } }) };
    }
    if (name === 'FactoryOperatorAssign') {
      const n = numberOf(variables.input!.assignableId);
      state.get(n)!.assignees.push(me);
      return { exitCode: 0, stdout: respond({ addAssigneesToAssignable: { clientMutationId: mutationId, assignable: { __typename: 'Issue', ...fields(n), projectItems: items(n) } } }) };
    }
    if (name === 'FactoryOperatorUnassign') {
      const n = numberOf(variables.input!.assignableId);
      if (!knobs.keepAssignee) state.get(n)!.assignees = state.get(n)!.assignees.filter(assignee => assignee.id !== me.id);
      return { exitCode: 0, stdout: respond({ removeAssigneesFromAssignable: { clientMutationId: mutationId, assignable: { __typename: 'Issue', ...fields(n), projectItems: items(n) } } }) };
    }
    if (name === 'FactoryOperatorStatus') {
      const n = numberOf(variables.input!.itemId);
      state.get(n)!.status = (variables.input!.value as { singleSelectOptionId: string }).singleSelectOptionId;
      return { exitCode: 0, stdout: respond({ updateProjectV2ItemFieldValue: { clientMutationId: mutationId, projectV2Item: { id: `ITEM_${n}`, isArchived: false, project: { id: 'PVT_1' },
        status: { name: optionNames[state.get(n)!.status], optionId: state.get(n)!.status, field: { id: 'STATUS' } }, content: { __typename: 'Issue', ...fields(n) } } } }) };
    }
    if (name === 'FactoryOperatorPosition') {
      positionInputs.push(variables.input!);
      const { itemId, afterId } = variables.input as { itemId: string; afterId?: string };
      order.splice(order.indexOf(itemId), 1);
      order.splice(afterId === undefined ? 0 : order.indexOf(afterId) + 1, 0, itemId);
      return { exitCode: 0, stdout: respond({ updateProjectV2ItemPosition: { clientMutationId: mutationId,
        items: knobs.positionPayload === 'order' ? { nodes: order.map(id => ({ id })), pageInfo: page } : { nodes: [{ nope: true }], pageInfo: page } } }) };
    }
    throw new Error(`unexpected request ${name}`);
  });
  const reader = new GraphQLReader(run, Date.now, { retryAtMs: 0 }, undefined, new Set(), () => performance.now());
  const grant = { kind: 'operator_command' as const, registry: { accountId: () => me.id, isRegistered: () => true,
    statusTarget: (projectId: string) => projectId === 'PVT_1' ? { fieldId: 'STATUS', backlog: 'BACKLOG', ready: 'READY', done: 'DONE' } : null } };
  const github = { getIssueObservation: createClient(reader).getIssueObservation, mutateOperatorCommand: createOperatorCommandWriter(reader, grant) } as unknown as BoardGitHub;

  const boardItems: BoardItem[] = cards.map((card, index) => ({ id: `ITEM_${card.n}`, archived: false, kind: 'issue', contentId: `I_${card.n}`, title: `Tarefa ${card.n}`, url: `https://github.com/o/repo/issues/${card.n}`,
    executable: true, position: index + 1, status: { fieldId: 'STATUS', optionId: card.status },
    issue: { number: card.n, body: 'Sem critérios no corpo.', state: 'OPEN', repository: { ...repository, defaultBranch: 'main' }, assignees: card.assignees, assigneesComplete: true,
      blockers: card.blockedBy ? [{ id: `I_${card.blockedBy}`, number: card.blockedBy, title: 'Bloqueio', url: 'https://github.com/o/repo/issues/99', state: 'OPEN' }] : [], blockersComplete: true,
      labels: ['ready-for-agent'], labelsComplete: true, agentBrief: brief } }));
  const snapshot: Snapshot = { revision: 0, fingerprint: '', items: boardItems, done: null, maps: new Map(), specs: new Map(), hasIssues: true, syncedAtMs: 1, state: 'synced', retryAtMs: null, mappingValid: true, stale: false };
  const configuration = { github_project: mapping, source: { kind: 'local', repository_id: 'R_1' }, default_delivery_mode: 'icr', automation_enabled: true };
  const storage = {
    getConfiguration: () => ({ view: { configuration, prerequisites: [] } }), listAdjustedIssues: () => new Set<string>(),
    getSettings: () => ({ account_id: me.id, automation_enabled: true }),
    listProjects: () => ({ items: [{ id: 'P', name: 'Projeto' }], next_cursor: null }),
    getQueueCycle: () => ({ ready: true, consumedAttemptId: null, cycleNumber: 1 }),
    getOperation: vi.fn(() => null), registerIssueCommand: vi.fn(() => ({ replayed: false, state: { finished: false } })), finishIssueCommand: vi.fn(), assertIssueCommandRegistered: vi.fn(),
    getIssueHistory: () => null, getLatestProjectIssueAttempt: () => null, openQueueCycle: vi.fn(() => ({ opened: true, cycleNumber: 1 })), closeQueueCycle: vi.fn(), recordBoardUpdate: vi.fn(),
  } as unknown as Storage;
  const ctx: BoardContext = { storage, github, now: () => 1000, logFailure: () => undefined, snapshots: new Map([['P', snapshot]]), run: { blockedUntilMs: 0, closed: false } };
  const rotation = createRotation(ctx);
  const cardsOf = createCards(ctx, rotation);
  const sync = { syncQuietly: vi.fn(async () => undefined), scopeOf: vi.fn(() => ({ queue: true, done: false })), resetCadence: vi.fn() };
  const preparations = { checkStart: vi.fn(checkStart) };
  const commands = createCommands(ctx, { cards: cardsOf, sync: sync as never, updates: createLocalUpdates(ctx), preparations });
  const target = (n: number) => ({ operationId: randomUUID(), projectId: 'P', issueId: `I_${n}`, issueVersion: versionOfItem(snapshot.items.find(item => item.contentId === `I_${n}`)!, mapping)! });
  /** The numbers of the issues of a column of the Quadro, in the order it shows them. */
  const column = (name: 'backlog' | 'ready'): number[] => cardsOf.columnItemIds('P', name).map(id => Number(id.replace('ITEM_', '')));
  /** The numbers of the Fila Ready, in the order the automatic start consumes them. */
  const queue = (): number[] => rotation.order().map(candidate => candidate.number!);
  return { commands, storage, sync, snapshot, target, column, queue, rotation, log, positionInputs, knobs, order, state,
    reads: () => log.filter(name => !name.startsWith('FactoryOperator')).length };
}

const standard = (): Card[] => [
  { n: 1, status: 'BACKLOG', assignees: [] },
  { n: 2, status: 'BACKLOG', assignees: [colleague] },
  { n: 3, status: 'BACKLOG', assignees: [], blockedBy: 99 },
  { n: 4, status: 'BACKLOG', assignees: [] },
  { n: 5, status: 'READY', assignees: [me] },
  { n: 6, status: 'READY', assignees: [me] },
  { n: 7, status: 'READY', assignees: [me] },
  { n: 8, status: 'PROGRESS', assignees: [me] },
];

describe('reordenar cards em Backlog e Ready', () => {
  it('AC-1: reordenar faz exatamente 1 chamada ao GitHub, com afterId do card logo acima e sem leitura antes', async () => {
    const f = fixture(standard());
    expect(await f.commands.reorder(f.target(4), 'Backlog', 2)).toMatchObject({ result: 'moved' });
    expect(f.log).toEqual(['FactoryOperatorPosition']);
    expect(f.positionInputs).toEqual([expect.objectContaining({ itemId: 'ITEM_4', afterId: 'ITEM_1' })]);
    expect(f.column('backlog')).toEqual([1, 4, 2, 3]);
  });

  it('AC-1: no topo da coluna o afterId é nulo (ausente) e a posição além do fim vai para depois do último card', async () => {
    const f = fixture(standard());
    await f.commands.reorder(f.target(6), 'Ready', 1);
    expect(f.log).toEqual(['FactoryOperatorPosition']);
    expect(f.positionInputs[0]).not.toHaveProperty('afterId');
    expect(f.column('ready')).toEqual([6, 5, 7]);
    await f.commands.reorder(f.target(6), 'Ready', 9);
    expect(f.positionInputs[1]).toMatchObject({ itemId: 'ITEM_6', afterId: 'ITEM_7' });
    expect(f.column('ready')).toEqual([5, 7, 6]);
  });

  it('AC-2: a nova ordem devolvida pela escrita atualiza o snapshot, os números da Fila Ready e o próximo início, sem ler o Quadro', async () => {
    const f = fixture(standard());
    expect(f.queue()).toEqual([5, 6, 7]);
    expect(f.rotation.next(new Set())?.number).toBe(5);
    await f.commands.reorder(f.target(7), 'Ready', 1);
    expect(f.queue()).toEqual([7, 5, 6]);
    expect(f.rotation.next(new Set())?.number).toBe(7);
    expect(f.snapshot.items.map(item => item.position)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    // No card above: GitHub puts it first in the Project, which keeps it first in its column.
    expect(f.snapshot.items.map(item => item.issue?.number)).toEqual([7, 1, 2, 3, 4, 5, 6, 8]);
    expect(f.sync.syncQuietly).not.toHaveBeenCalled();
    expect(f.reads()).toBe(0);
  });

  it('AC-2: a ordem do snapshot é a devolvida pelo GitHub, inclusive quando outra pessoa mexeu no Project antes', async () => {
    const f = fixture(standard());
    // Someone put the Done item and #8 first while the drag was in flight: the answer says so.
    f.order.splice(0, f.order.length, 'ITEM_8', 'ITEM_done', 'ITEM_1', 'ITEM_2', 'ITEM_3', 'ITEM_4', 'ITEM_5', 'ITEM_6', 'ITEM_7');
    await f.commands.reorder(f.target(7), 'Ready', 1);
    // The card goes to the top as asked, and the rest follows GitHub's order (a local move would have left #8 last).
    expect(f.snapshot.items.map(item => item.issue?.number)).toEqual([7, 8, 1, 2, 3, 4, 5, 6]);
  });

  it('AC-3: cards bloqueados e de colegas se reordenam, sem mudar a atribuição', async () => {
    const f = fixture(standard());
    expect(await f.commands.reorder(f.target(3), 'Backlog', 1)).toMatchObject({ result: 'moved' });
    expect(await f.commands.reorder(f.target(2), 'Backlog', 4)).toMatchObject({ result: 'moved' });
    expect(f.column('backlog')).toEqual([3, 1, 4, 2]);
    expect(f.log).toEqual(['FactoryOperatorPosition', 'FactoryOperatorPosition']);
    expect(f.state.get(2)!.assignees).toEqual([colleague]);
    expect(f.state.get(3)!.assignees).toEqual([]);
  });

  it('AC-4: In progress, um card que não está na coluna e uma issue fora do Quadro aberto não aceitam reordenação, sem escrita nem operação', async () => {
    const f = fixture(standard());
    await expect(f.commands.reorder(f.target(8), 'Ready', 1)).rejects.toMatchObject({ code: 'ISSUE_NOT_REORDERABLE' });
    await expect(f.commands.reorder(f.target(8), 'Backlog', 1)).rejects.toMatchObject({ code: 'ISSUE_NOT_REORDERABLE' });
    await expect(f.commands.reorder(f.target(1), 'Ready', 1)).rejects.toMatchObject({ code: 'ISSUE_NOT_REORDERABLE' });
    await expect(f.commands.reorder({ ...f.target(1), issueId: 'I_done' }, 'Backlog', 1)).rejects.toMatchObject({ code: 'ISSUE_NOT_EXECUTABLE' });
    expect(f.log).toEqual([]);
    expect(f.storage.registerIssueCommand).not.toHaveBeenCalled();
  });

  it('AC-4: cards reais de In progress, In review e Done recusam a reordenação com ISSUE_NOT_REORDERABLE, sem chamar o GitHub nem registrar operação', async () => {
    const f = fixture([...standard(), { n: 9, status: 'REVIEW', assignees: [me] }, { n: 10, status: 'DONE', assignees: [me] }]);
    for (const n of [8, 9, 10]) {
      for (const to of ['Backlog', 'Ready'] as const) {
        await expect(f.commands.reorder(f.target(n), to, 1)).rejects.toMatchObject({ code: 'ISSUE_NOT_REORDERABLE', statusCode: 409 });
      }
    }
    expect(f.log).toEqual([]);
    expect(f.storage.registerIssueCommand).not.toHaveBeenCalled();
    expect(f.column('backlog')).toEqual([1, 2, 3, 4]);
    expect(f.column('ready')).toEqual([5, 6, 7]);
  });

  it('AC-4: o beforeSend confere só o estado local: um card que saiu da coluna no snapshot depois do registro não é escrito', async () => {
    const f = fixture(standard());
    const target = f.target(4);
    vi.mocked(f.storage.registerIssueCommand).mockImplementationOnce(() => {
      f.snapshot.items.find(item => item.contentId === 'I_4')!.status = { fieldId: 'STATUS', optionId: 'READY' };
      return { replayed: false, state: { finished: false } };
    });
    expect(await f.commands.reorder(target, 'Backlog', 1)).toMatchObject({ result: 'failed', code: 'ISSUE_CHANGED' });
    expect(f.log).toEqual([]);
  });

  it('AC-4: sem operação registrada a escrita não sai', async () => {
    const f = fixture(standard());
    vi.mocked(f.storage.assertIssueCommandRegistered).mockImplementation(() => { throw Object.assign(new Error('x'), { code: 'OPERATION_NOT_REGISTERED' }); });
    expect(await f.commands.reorder(f.target(4), 'Backlog', 1)).toMatchObject({ result: 'failed' });
    expect(f.log).toEqual([]);
  });

  it('AC-5: no arraste de Backlog para Ready a posição é escrita depois do Status confirmado, no mesmo comando', async () => {
    const f = fixture(standard());
    expect(await f.commands.move(f.target(4), 'Ready', 2)).toMatchObject({ result: 'moved' });
    expect(f.log).toEqual(['FactoryIssueObservation', 'FactoryOperatorAssign', 'FactoryOperatorStatus', 'FactoryOperatorPosition']);
    expect(f.positionInputs).toEqual([expect.objectContaining({ itemId: 'ITEM_4', afterId: 'ITEM_5' })]);
    expect(f.column('ready')).toEqual([5, 4, 6, 7]);
    expect(f.queue()).toEqual([5, 4, 6, 7]);
    expect(f.storage.openQueueCycle).toHaveBeenCalledOnce();
  });

  it('AC-5: de Ready para Backlog a posição vem depois do Status e da remoção da própria atribuição', async () => {
    const f = fixture(standard());
    const outcome = await f.commands.move(f.target(6), 'Backlog', 1);
    expect(outcome, JSON.stringify(outcome)).toMatchObject({ result: 'moved' });
    expect(f.log.at(-1)).toBe('FactoryOperatorPosition');
    expect(f.log.indexOf('FactoryOperatorStatus')).toBeLessThan(f.log.indexOf('FactoryOperatorPosition'));
    expect(f.column('backlog')).toEqual([6, 1, 2, 3, 4]);
    expect(f.state.get(6)!.assignees).toEqual([]);
  });

  it('AC-5: sem posição o arraste continua sem escrever posição', async () => {
    const f = fixture(standard());
    await f.commands.move(f.target(4), 'Ready');
    expect(f.log).toEqual(['FactoryIssueObservation', 'FactoryOperatorAssign', 'FactoryOperatorStatus']);
  });

  it('AC-5: se a posição não for gravada, o card fica no destino e a mensagem diz onde ele está', async () => {
    const f = fixture(standard());
    f.knobs.positionPayload = 'malformed';
    const outcome = await f.commands.move(f.target(4), 'Ready', 1);
    expect(outcome).toMatchObject({ result: 'failed', code: 'POSITION_NOT_CONFIRMED', partial: true });
    expect(outcome.message).toMatch(/^A issue está em Ready, mas a posição/);
    expect(f.state.get(4)).toMatchObject({ status: 'READY', assignees: [me] });
  });

  it('AC-5: se a remoção da atribuição não se confirma depois do Status Backlog, a resposta é parcial: o card já está em Backlog', async () => {
    const f = fixture(standard());
    f.knobs.keepAssignee = true;
    const outcome = await f.commands.move(f.target(6), 'Backlog');
    expect(outcome).toMatchObject({ result: 'failed', code: 'UNASSIGN_NOT_CONFIRMED', partial: true });
    expect(f.state.get(6)!.status).toBe('BACKLOG');
  });

  it('AC-5: uma recusa antes de o Status mudar não é parcial', async () => {
    const f = fixture(standard());
    const target = f.target(4);
    f.state.get(4)!.assignees.push(colleague);
    const outcome = await f.commands.move(target, 'Ready');
    expect(outcome.result).not.toBe('moved');
    expect(outcome.partial).toBeUndefined();
  });

  it('AC-4: uma issue fechada, mesmo fora de Done, não se reordena: o Quadro não a oferece e o controlador também recusa, sem escrita nem operação', async () => {
    const f = fixture(standard());
    f.snapshot.items.find(item => item.contentId === 'I_4')!.issue!.state = 'CLOSED';
    await expect(f.commands.reorder(f.target(4), 'Backlog', 1)).rejects.toMatchObject({ code: 'ISSUE_NOT_REORDERABLE', statusCode: 409 });
    expect(f.log).toEqual([]);
    expect(f.storage.registerIssueCommand).not.toHaveBeenCalled();
  });

  it('AC-6: uma resposta sem a nova ordem não vira confirmação, e o snapshot não muda', async () => {
    const f = fixture(standard());
    f.knobs.positionPayload = 'malformed';
    expect(await f.commands.reorder(f.target(4), 'Backlog', 1)).toMatchObject({ result: 'failed', code: 'POSITION_NOT_CONFIRMED' });
    expect(f.column('backlog')).toEqual([1, 2, 3, 4]);
  });

  it('AC-7: o comando fica registrado como operação reorder, com o alvo e a coluna, antes da escrita, e repetir a chave não escreve de novo', async () => {
    const f = fixture(standard());
    const target = f.target(4);
    expect(await f.commands.reorder(target, 'Backlog', 2)).toMatchObject({ result: 'moved' });
    expect(f.storage.registerIssueCommand).toHaveBeenCalledWith(expect.objectContaining({ kind: 'reorder', to: 'Backlog', position: 2, issueNumber: 4, issueId: 'I_4' }));
    expect(f.storage.finishIssueCommand).toHaveBeenCalledWith(target.operationId, 'P', 'reorder', 'moved');
    vi.mocked(f.storage.getOperation).mockReturnValue({} as never);
    vi.mocked(f.storage.registerIssueCommand).mockReturnValue({ replayed: true, state: { finished: true, result: 'moved', attemptId: null } });
    expect(await f.commands.reorder(target, 'Backlog', 2)).toMatchObject({ result: 'moved' });
    expect(f.log).toEqual(['FactoryOperatorPosition']);
  });

  it('AC-1: dois reordenamentos seguidos escrevem um de cada vez, na ordem', async () => {
    const f = fixture(standard());
    const first = f.commands.reorder(f.target(4), 'Backlog', 1);
    const second = f.commands.reorder({ ...f.target(1), get issueVersion() { return versionOfItem(f.snapshot.items.find(item => item.contentId === 'I_1')!, mapping)!; } }, 'Backlog', 1);
    expect([await first, await second]).toMatchObject([{ result: 'moved' }, { result: 'moved' }]);
    expect(f.column('backlog')).toEqual([1, 4, 2, 3]);
  });
});
