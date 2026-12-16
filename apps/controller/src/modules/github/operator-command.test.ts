import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createOperatorCommandWriter, type OperatorCommand, type OperatorCommandAuthorization } from './effects.js';
import { GraphQLReader, type GhRunner } from './transport.js';

function fixture() {
  const run = vi.fn<GhRunner>(async (input, onSend) => {
    const request = JSON.parse(input) as { variables: { input: { clientMutationId: string } } };
    onSend?.();
    return { exitCode: 0, stdout: `HTTP/2.0 200 OK\r\ncontent-type: application/json\r\n\r\n${JSON.stringify({ data: { updateProjectV2ItemFieldValue: { clientMutationId: request.variables.input.clientMutationId } } })}` };
  });
  const reader = new GraphQLReader(run, Date.now, { retryAtMs: 0 }, undefined, new Set(), () => performance.now());
  return { run, reader, operationId: randomUUID() };
}
/** The trusted state: the configured account, the registered operations and the one configured project. */
const registry = (overrides: Partial<OperatorCommandAuthorization['registry']> = {}): OperatorCommandAuthorization['registry'] => ({
  accountId: () => 'ACCOUNT_me', isRegistered: () => true,
  statusTarget: projectId => projectId === 'PVT' ? { fieldId: 'FIELD', backlog: 'BACKLOG', ready: 'READY', done: 'DONE' } : null, ...overrides });
const grant = (overrides: Partial<OperatorCommandAuthorization['registry']> = {}): OperatorCommandAuthorization => ({ kind: 'operator_command', registry: registry(overrides) });
const assign: OperatorCommand = { kind: 'add_assignee', issueId: 'I_issue', assigneeId: 'ACCOUNT_me' };
const allow = async (): Promise<void> => undefined;

it('refuses every write unless the host granted operator_command and the command carries its authorize', async () => {
  const f = fixture();
  const request = { command: assign, operationId: f.operationId, accountId: 'ACCOUNT_me', authorize: allow };
  expect(await createOperatorCommandWriter(f.reader)(request)).toMatchObject({ sent: false, reason: 'MUTATION_NOT_AUTHORIZED' });
  const granted = createOperatorCommandWriter(f.reader, grant());
  expect(await granted({ ...request, authorize: undefined as never })).toMatchObject({ sent: false, reason: 'COMMAND_INPUT_INVALID' });
  expect(f.run).not.toHaveBeenCalled();
});

it('stops the write when beforeSend refuses, which is what an unregistered operation or a changed issue does', async () => {
  const f = fixture();
  const granted = createOperatorCommandWriter(f.reader, grant());
  const authorize = vi.fn(async () => { throw new Error('OPERATION_NOT_REGISTERED'); });
  expect(await granted({ command: assign, operationId: f.operationId, accountId: 'ACCOUNT_me', authorize })).toMatchObject({ sent: false, reason: 'COMMAND_REFUSED' });
  expect(authorize).toHaveBeenCalledOnce();
  expect(f.run).not.toHaveBeenCalled();
});

it('only ever assigns or unassigns the own account', async () => {
  const f = fixture();
  const granted = createOperatorCommandWriter(f.reader, grant());
  for (const kind of ['add_assignee', 'remove_assignee'] as const) {
    const result = await granted({ command: { kind, issueId: 'I_issue', assigneeId: 'ACCOUNT_colleague' }, operationId: f.operationId, accountId: 'ACCOUNT_me', authorize: allow });
    expect(result).toMatchObject({ sent: false, reason: 'COMMAND_INPUT_INVALID' });
  }
  expect(f.run).not.toHaveBeenCalled();
  expect(await granted({ command: { kind: 'remove_assignee', issueId: 'I_issue', assigneeId: 'ACCOUNT_me' }, operationId: f.operationId, accountId: 'ACCOUNT_me', authorize: allow })).toMatchObject({ sent: true });
  const sent = JSON.parse(f.run.mock.calls[0]![0]) as { query: string; variables: { input: Record<string, unknown> } };
  expect(sent.query).toContain('removeAssigneesFromAssignable');
  expect(sent.variables.input).toEqual({ assignableId: 'I_issue', assigneeIds: ['ACCOUNT_me'], clientMutationId: f.operationId });
});

it('moves a card between Backlog and Ready, with the field and option of the configured project', async () => {
  const f = fixture();
  const granted = createOperatorCommandWriter(f.reader, grant());
  const move = { kind: 'set_status', projectId: 'PVT', itemId: 'ITEM', to: 'ready' } as const;
  const send = (command: OperatorCommand) => granted({ command, operationId: f.operationId, accountId: 'ACCOUNT_me', authorize: allow });
  expect(await send({ ...move, to: 'in_progress' as never })).toMatchObject({ sent: false, reason: 'COMMAND_INPUT_INVALID' });
  // A caller cannot pick the option or the field: extra properties are ignored and the mapping decides (In Progress... is unreachable; Done only for a closed issue).
  expect(await send({ ...move, optionId: 'DONE', fieldId: 'OTHER_FIELD' } as never)).toMatchObject({ sent: true });
  expect(JSON.parse(f.run.mock.calls[0]![0])).toMatchObject({ variables: { input: { projectId: 'PVT', itemId: 'ITEM', fieldId: 'FIELD', value: { singleSelectOptionId: 'READY' } } } });
  expect(await send({ ...move, to: 'backlog' })).toMatchObject({ sent: true });
  expect(JSON.parse(f.run.mock.calls[1]![0])).toMatchObject({ variables: { input: { value: { singleSelectOptionId: 'BACKLOG' } } } });
  // A project the Fábrica does not manage, or a mapping whose two columns coincide, is refused.
  expect(await send({ ...move, projectId: 'PVT_other' })).toMatchObject({ sent: false, reason: 'TARGET_NOT_AUTHORIZED' });
  const same = createOperatorCommandWriter(f.reader, grant({ statusTarget: () => ({ fieldId: 'FIELD', backlog: 'READY', ready: 'READY', done: 'DONE' }) }));
  expect(await same({ command: move, operationId: f.operationId, accountId: 'ACCOUNT_me', authorize: allow })).toMatchObject({ sent: false, reason: 'TARGET_NOT_AUTHORIZED' });
  expect(f.run).toHaveBeenCalledTimes(2);
});

it('enforces the registered operation and the configured account inside the authorization, whatever authorize does', async () => {
  const f = fixture();
  const authorize = vi.fn(allow);
  const unregistered = createOperatorCommandWriter(f.reader, grant({ isRegistered: () => false }));
  const move = { kind: 'set_status', projectId: 'PVT', itemId: 'ITEM', to: 'ready' } as const;
  for (const command of [assign, move]) expect(await unregistered({ command, operationId: f.operationId, accountId: 'ACCOUNT_me', authorize })).toMatchObject({ sent: false, reason: 'OPERATION_NOT_REGISTERED' });
  // An Executar or a drag registers the operation: the own assignment (and its removal) and the Status move accept either.
  const kinds: (readonly string[])[] = [];
  const spy = createOperatorCommandWriter(f.reader, grant({ isRegistered: (_id, wanted) => { kinds.push(wanted); return true; } }));
  await spy({ command: assign, operationId: f.operationId, accountId: 'ACCOUNT_me', authorize });
  await spy({ command: { ...assign, kind: 'remove_assignee' }, operationId: f.operationId, accountId: 'ACCOUNT_me', authorize });
  await spy({ command: move, operationId: f.operationId, accountId: 'ACCOUNT_me', authorize });
  expect(kinds).toEqual([['execute', 'status'], ['execute', 'status'], ['execute', 'status']]);
  // Another account than the configured one, even when it is the assignee of the command itself.
  const other = { kind: 'add_assignee', issueId: 'I_issue', assigneeId: 'ACCOUNT_other' } as const;
  expect(await createOperatorCommandWriter(f.reader, grant())({ command: other, operationId: f.operationId, accountId: 'ACCOUNT_other', authorize })).toMatchObject({ sent: false, reason: 'ACCOUNT_NOT_AUTHORIZED' });
  expect(f.run).toHaveBeenCalledTimes(3);
});

it('refuses to remove a colleague even for a registered drag, sending nothing', async () => {
  const f = fixture();
  const registeredDrag = createOperatorCommandWriter(f.reader, grant({ isRegistered: (_id, wanted) => wanted.includes('status') }));
  const result = await registeredDrag({ command: { kind: 'remove_assignee', issueId: 'I_issue', assigneeId: 'ACCOUNT_colleague' }, operationId: f.operationId, accountId: 'ACCOUNT_me', authorize: allow });
  expect(result).toMatchObject({ sent: false, reason: 'COMMAND_INPUT_INVALID' });
  expect(f.run).not.toHaveBeenCalled();
});

const repository = { id: 'R_1', name: 'repo', url: 'https://github.com/o/repo', isArchived: false, isPrivate: true, owner: { id: 'O_1', login: 'o' }, defaultBranchRef: { name: 'main' } };
const done = { hasNextPage: false, endCursor: null };
/** The writer with a GitHub that answers every mutation with `payload(clientMutationId)`. */
function answering(payload: (operationId: string) => Record<string, unknown>) {
  const run = vi.fn<GhRunner>(async (input, onSend) => {
    const request = JSON.parse(input) as { variables: { input: { clientMutationId: string } } };
    onSend?.();
    return { exitCode: 0, stdout: `HTTP/2.0 200 OK\r\ncontent-type: application/json\r\n\r\n${JSON.stringify({ data: payload(request.variables.input.clientMutationId) })}` };
  });
  const reader = new GraphQLReader(run, Date.now, { retryAtMs: 0 }, undefined, new Set(), () => performance.now());
  return { run, write: createOperatorCommandWriter(reader, grant()), operationId: randomUUID() };
}
const issueNode = (assignees: unknown[], extra: Record<string, unknown> = {}) => ({ __typename: 'Issue', id: 'I_issue', number: 7, title: 'T', url: 'https://github.com/o/repo/issues/7', body: 'B', state: 'OPEN', repository,
  assignees: { nodes: assignees, pageInfo: done }, labels: { nodes: [{ name: 'ready-for-agent' }], pageInfo: done }, blockedBy: { nodes: [], pageInfo: done }, ...extra });

it('AC-1: a mutation asks back the state the command checks and returns it, so no confirmation read is needed', async () => {
  const f = answering(operationId => ({ addAssigneesToAssignable: { clientMutationId: operationId, assignable: issueNode([{ id: 'ACCOUNT_me', login: 'me' }], {
    projectItems: { nodes: [{ id: 'ITEM', isArchived: false, project: { id: 'PVT' }, fieldValues: { nodes: [{ __typename: 'ProjectV2ItemFieldSingleSelectValue', id: 'V', name: 'Ready', optionId: 'READY', field: { id: 'FIELD' } }], pageInfo: done } }], pageInfo: done } }) } }));
  const result = await f.write({ command: assign, operationId: f.operationId, accountId: 'ACCOUNT_me', authorize: allow });
  expect(result).toMatchObject({ sent: true, reason: null, state: { id: 'I_issue', state: 'OPEN', body: 'B', labels: ['ready-for-agent'], blockers: [], assignees: [{ id: 'ACCOUNT_me' }],
    memberships: [{ itemId: 'ITEM', projectId: 'PVT', archived: false, statusValues: [{ fieldId: 'FIELD', optionId: 'READY' }] }] } });
  const sent = JSON.parse(f.run.mock.calls[0]![0]) as { query: string };
  for (const field of ['assignees', 'labels', 'blockedBy', 'body', 'projectItems']) expect(sent.query).toContain(field);
  expect(f.run).toHaveBeenCalledOnce();
});

it('AC-1: a Status write returns the Status of its own item and the issue; an unusable answer returns no state, so the caller reads', async () => {
  const item = (clientMutationId: string, content: unknown) => ({ updateProjectV2ItemFieldValue: { clientMutationId, projectV2Item: { id: 'ITEM', isArchived: false, project: { id: 'PVT' },
    status: { name: 'Ready', optionId: 'READY', field: { id: 'FIELD' } }, content } } });
  const move = { kind: 'set_status', projectId: 'PVT', itemId: 'ITEM', to: 'ready' } as const;
  const good = answering(id => item(id, issueNode([])));
  expect(await good.write({ command: move, operationId: good.operationId, accountId: 'ACCOUNT_me', authorize: allow })).toMatchObject({ sent: true,
    state: { id: 'I_issue', memberships: [{ itemId: 'ITEM', projectId: 'PVT', statusValues: [{ fieldId: 'FIELD', optionId: 'READY' }] }] } });
  // A connection the first page did not exhaust, another operation's answer and a payload without the issue are not a confirmation.
  const capped = answering(id => item(id, { ...issueNode([]), assignees: { nodes: [], pageInfo: { hasNextPage: true, endCursor: 'X' } } }));
  expect(await capped.write({ command: move, operationId: capped.operationId, accountId: 'ACCOUNT_me', authorize: allow })).toMatchObject({ sent: true, state: null });
  const foreign = answering(() => item('another-operation', issueNode([])));
  expect(await foreign.write({ command: move, operationId: foreign.operationId, accountId: 'ACCOUNT_me', authorize: allow })).toMatchObject({ sent: true, state: null });
  const bare = answering(id => ({ updateProjectV2ItemFieldValue: { clientMutationId: id } }));
  expect(await bare.write({ command: move, operationId: bare.operationId, accountId: 'ACCOUNT_me', authorize: allow })).toMatchObject({ sent: true, state: null });
});

it('AC-1: a position write is one call: itemId and afterId (none for the top), asks back the order of the Project and returns it', async () => {
  const order = (id: string) => ({ updateProjectV2ItemPosition: { clientMutationId: id, items: { nodes: [{ id: 'ITEM_b' }, { id: 'ITEM_a' }], pageInfo: done } } });
  const f = answering(order);
  const request = (afterId: string | null) => ({ command: { kind: 'set_position', projectId: 'PVT', itemId: 'ITEM_a', afterId } as const, operationId: f.operationId, accountId: 'ACCOUNT_me', authorize: allow });
  expect(await f.write(request('ITEM_b'))).toMatchObject({ sent: true, reason: null, state: null, order: ['ITEM_b', 'ITEM_a'] });
  expect(await f.write(request(null))).toMatchObject({ sent: true, order: ['ITEM_b', 'ITEM_a'] });
  expect(f.run).toHaveBeenCalledTimes(2);
  const [withAfter, atTop] = f.run.mock.calls.map(([input]) => JSON.parse(input) as { query: string; variables: { input: Record<string, unknown> } });
  expect(withAfter!.query).toContain('updateProjectV2ItemPosition');
  expect(withAfter!.variables.input).toEqual({ projectId: 'PVT', itemId: 'ITEM_a', afterId: 'ITEM_b', clientMutationId: f.operationId });
  expect(atTop!.variables.input).toEqual({ projectId: 'PVT', itemId: 'ITEM_a', clientMutationId: f.operationId });
});

it('AC-1: a position write is only for a registered operation of a project the Fábrica manages, and an answer that is not its own confirms nothing', async () => {
  const f = answering(id => ({ updateProjectV2ItemPosition: { clientMutationId: id, items: { nodes: [], pageInfo: done } } }));
  const request = (projectId: string, overrides: Partial<OperatorCommandAuthorization['registry']> = {}) =>
    createOperatorCommandWriter(new GraphQLReader(f.run, Date.now, { retryAtMs: 0 }, undefined, new Set(), () => performance.now()), grant(overrides))({
      command: { kind: 'set_position', projectId, itemId: 'ITEM_a', afterId: null }, operationId: f.operationId, accountId: 'ACCOUNT_me', authorize: allow });
  expect(await request('PVT_other')).toMatchObject({ sent: false, reason: 'TARGET_NOT_AUTHORIZED' });
  expect(await request('PVT', { isRegistered: () => false })).toMatchObject({ sent: false, reason: 'OPERATION_NOT_REGISTERED' });
  expect(f.run).not.toHaveBeenCalled();
  const foreign = answering(() => ({ updateProjectV2ItemPosition: { clientMutationId: 'another-operation', items: { nodes: [{ id: 'ITEM_a' }], pageInfo: done } } }));
  expect(await foreign.write({ command: { kind: 'set_position', projectId: 'PVT', itemId: 'ITEM_a', afterId: null }, operationId: foreign.operationId, accountId: 'ACCOUNT_me', authorize: allow })).toMatchObject({ sent: true, order: null });
});

/** The writer with a GitHub that answers the read of the item's issue (`state`) and then the Status mutation. */
function closingFixture(state: 'OPEN' | 'CLOSED', read: 'ok' | 'null' | 'fail' = 'ok') {
  const calls: string[] = [];
  const run = vi.fn<GhRunner>(async (input, onSend) => {
    const request = JSON.parse(input) as { query: string; variables: { input?: { clientMutationId: string } } };
    onSend?.();
    const name = /(?:query|mutation) (\w+)/.exec(request.query)![1]!;
    calls.push(name);
    const body = (data: unknown) => `HTTP/2.0 200 OK\r\ncontent-type: application/json\r\n\r\n${JSON.stringify({ data })}`;
    if (name === 'FactoryOperatorItemState') {
      if (read === 'fail') return { exitCode: 1, stdout: '' };
      return { exitCode: 0, stdout: body({ node: read === 'null' ? null : { __typename: 'ProjectV2Item', content: { __typename: 'Issue', id: 'I_issue', state } } }) };
    }
    return { exitCode: 0, stdout: body({ updateProjectV2ItemFieldValue: { clientMutationId: request.variables.input!.clientMutationId } }) };
  });
  const reader = new GraphQLReader(run, Date.now, { retryAtMs: 0 }, undefined, new Set(), () => performance.now());
  const target = (projectId: string) => projectId === 'PVT' ? { fieldId: 'FIELD', backlog: 'BACKLOG', ready: 'READY', done: 'DONE' } : null;
  const kinds: (readonly string[])[] = [];
  const write = createOperatorCommandWriter(reader, grant({ statusTarget: target, isRegistered: (_id, wanted) => { kinds.push(wanted); return true; } }));
  return { run, calls, kinds, write, operationId: randomUUID() };
}
const toDone = { kind: 'set_status', projectId: 'PVT', itemId: 'ITEM', to: 'done' } as const;

it('AC-3: the writer takes Done only from a registered status command and only for a closed issue, with the Done option of the configured project', async () => {
  const closed = closingFixture('CLOSED');
  expect(await closed.write({ command: toDone, operationId: closed.operationId, accountId: 'ACCOUNT_me', authorize: allow })).toMatchObject({ sent: true });
  expect(closed.calls).toEqual(['FactoryOperatorItemState', 'FactoryOperatorStatus']);
  expect(JSON.parse(closed.run.mock.calls[1]![0])).toMatchObject({ variables: { input: { projectId: 'PVT', itemId: 'ITEM', fieldId: 'FIELD', value: { singleSelectOptionId: 'DONE' }, clientMutationId: closed.operationId } } });
  // Done belongs to the drag command ("status"), never to Executar or to another command.
  expect(closed.kinds).toEqual([['status']]);
});

it('AC-3: the writer refuses Done for an open issue, or when the state of the issue cannot be read, sending no Status', async () => {
  for (const [state, read, reason] of [['OPEN', 'ok', 'ISSUE_NOT_CLOSED'], ['CLOSED', 'null', 'ISSUE_NOT_CLOSED'], ['CLOSED', 'fail', 'ISSUE_STATE_UNCONFIRMED']] as const) {
    const f = closingFixture(state, read);
    expect(await f.write({ command: toDone, operationId: f.operationId, accountId: 'ACCOUNT_me', authorize: allow })).toMatchObject({ sent: false, reason });
    expect(f.calls).not.toContain('FactoryOperatorStatus');
  }
  const unregistered = closingFixture('CLOSED');
  const refused = createOperatorCommandWriter(new GraphQLReader(unregistered.run, Date.now, { retryAtMs: 0 }, undefined, new Set(), () => performance.now()), grant({ isRegistered: () => false, statusTarget: () => ({ fieldId: 'FIELD', backlog: 'BACKLOG', ready: 'READY', done: 'DONE' }) }));
  expect(await refused({ command: toDone, operationId: unregistered.operationId, accountId: 'ACCOUNT_me', authorize: allow })).toMatchObject({ sent: false, reason: 'OPERATION_NOT_REGISTERED' });
  expect(unregistered.run).not.toHaveBeenCalled();
});
