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
  statusTarget: projectId => projectId === 'PVT' ? { fieldId: 'FIELD', backlog: 'BACKLOG', ready: 'READY' } : null, ...overrides });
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

it('moves a card between Backlog and Ready only, with the field and option of the configured project', async () => {
  const f = fixture();
  const granted = createOperatorCommandWriter(f.reader, grant());
  const move = { kind: 'set_status', projectId: 'PVT', itemId: 'ITEM', to: 'ready' } as const;
  const send = (command: OperatorCommand) => granted({ command, operationId: f.operationId, accountId: 'ACCOUNT_me', authorize: allow });
  expect(await send({ ...move, to: 'done' as never })).toMatchObject({ sent: false, reason: 'COMMAND_INPUT_INVALID' });
  // A caller cannot pick the option or the field: extra properties are ignored and the mapping decides (Done, In Progress... are unreachable).
  expect(await send({ ...move, optionId: 'DONE', fieldId: 'OTHER_FIELD' } as never)).toMatchObject({ sent: true });
  expect(JSON.parse(f.run.mock.calls[0]![0])).toMatchObject({ variables: { input: { projectId: 'PVT', itemId: 'ITEM', fieldId: 'FIELD', value: { singleSelectOptionId: 'READY' } } } });
  expect(await send({ ...move, to: 'backlog' })).toMatchObject({ sent: true });
  expect(JSON.parse(f.run.mock.calls[1]![0])).toMatchObject({ variables: { input: { value: { singleSelectOptionId: 'BACKLOG' } } } });
  // A project the Fábrica does not manage, or a mapping whose two columns coincide, is refused.
  expect(await send({ ...move, projectId: 'PVT_other' })).toMatchObject({ sent: false, reason: 'TARGET_NOT_AUTHORIZED' });
  const same = createOperatorCommandWriter(f.reader, grant({ statusTarget: () => ({ fieldId: 'FIELD', backlog: 'READY', ready: 'READY' }) }));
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
