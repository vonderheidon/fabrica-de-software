import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createOperatorCommandWriter, type OperatorCommand } from './effects.js';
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
const assign: OperatorCommand = { kind: 'add_assignee', issueId: 'I_issue', assigneeId: 'ACCOUNT_me' };
const allow = async (): Promise<void> => undefined;

it('refuses every write unless the host granted operator_command and the command carries its authorize', async () => {
  const f = fixture();
  const request = { command: assign, operationId: f.operationId, accountId: 'ACCOUNT_me', authorize: allow };
  expect(await createOperatorCommandWriter(f.reader)(request)).toMatchObject({ sent: false, reason: 'MUTATION_NOT_AUTHORIZED' });
  const granted = createOperatorCommandWriter(f.reader, { kind: 'operator_command' });
  expect(await granted({ ...request, authorize: undefined as never })).toMatchObject({ sent: false, reason: 'COMMAND_INPUT_INVALID' });
  expect(f.run).not.toHaveBeenCalled();
});

it('stops the write when beforeSend refuses, which is what an unregistered operation or a changed issue does', async () => {
  const f = fixture();
  const granted = createOperatorCommandWriter(f.reader, { kind: 'operator_command' });
  const authorize = vi.fn(async () => { throw new Error('OPERATION_NOT_REGISTERED'); });
  expect(await granted({ command: assign, operationId: f.operationId, accountId: 'ACCOUNT_me', authorize })).toMatchObject({ sent: false, reason: 'COMMAND_REFUSED' });
  expect(authorize).toHaveBeenCalledOnce();
  expect(f.run).not.toHaveBeenCalled();
});

it('only ever assigns or unassigns the own account', async () => {
  const f = fixture();
  const granted = createOperatorCommandWriter(f.reader, { kind: 'operator_command' });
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

it('moves a card between Backlog and Ready only', async () => {
  const f = fixture();
  const granted = createOperatorCommandWriter(f.reader, { kind: 'operator_command' });
  const move = { kind: 'set_status', projectId: 'PVT', itemId: 'ITEM', fieldId: 'FIELD', optionId: 'READY', to: 'ready', statusOptions: { backlog: 'BACKLOG', ready: 'READY' } } as const;
  expect(await granted({ command: { ...move, to: 'done' as never }, operationId: f.operationId, accountId: 'ACCOUNT_me', authorize: allow })).toMatchObject({ sent: false, reason: 'COMMAND_INPUT_INVALID' });
  // An option that is not the one of the target column (Done, In Progress, the other column) never reaches GitHub.
  for (const optionId of ['DONE', 'BACKLOG']) expect(await granted({ command: { ...move, optionId }, operationId: f.operationId, accountId: 'ACCOUNT_me', authorize: allow })).toMatchObject({ sent: false, reason: 'COMMAND_INPUT_INVALID' });
  expect(await granted({ command: { ...move, statusOptions: { backlog: 'READY', ready: 'READY' } }, operationId: f.operationId, accountId: 'ACCOUNT_me', authorize: allow })).toMatchObject({ sent: false, reason: 'COMMAND_INPUT_INVALID' });
  expect(f.run).not.toHaveBeenCalled();
  expect(await granted({ command: move, operationId: f.operationId, accountId: 'ACCOUNT_me', authorize: allow })).toMatchObject({ sent: true });
  expect(JSON.parse(f.run.mock.calls[0]![0])).toMatchObject({ variables: { input: { projectId: 'PVT', itemId: 'ITEM', fieldId: 'FIELD', value: { singleSelectOptionId: 'READY' } } } });
});
