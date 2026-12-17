import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { Value } from '@sinclair/typebox/value';
import { CommandDestination, CommandTarget, FlowSetupRequest, GitHubId, IssueVersion, OperationId, type IssueExecuteResult, type OperationReceipt } from '#contracts';
import { serializeOperationReceipt } from './common-json.js';
import { digest, guarded } from './configuration-reads.js';
import { OperationError } from './operations.js';
import { StorageError } from './errors.js';
import { readSettings } from './settings.js';
import { assertProjectAvailable } from './project-deletion-barrier.js';
import { nextEventSeq } from './event-sequence.js';

export type IssueCommandKind = 'execute' | 'status' | 'reorder';
export type OperatorCommandKind = IssueCommandKind | 'flow_setup';
export type FlowSetupOutcome = 'completed' | 'awaiting_choice' | 'failed';
/**
 * The issue and the version of it the operator saw: what every command on an issue names. `issueNumber` is what the Histórico shows ("#12"): the
 * card's own number, known once the command is admitted, and required to register a command for the first time (a replay only reads).
 */
export interface IssueCommandTarget { operationId: string; projectId: string; issueId: string; issueVersion: string; issueNumber?: number }
/** An operator command on one issue: Executar, the move of the card to a column (`position`: where in it the card was dropped) or the reorder inside its own column (`to` is that column). */
export type IssueCommand = (IssueCommandTarget & { kind: 'execute' }) | (IssueCommandTarget & { kind: 'status'; to: CommandDestination; position?: number })
  | (IssueCommandTarget & { kind: 'reorder'; to: CommandDestination; position: number });
/** `moved` and `failed` are the results of a move or a reorder. */
export type IssueCommandResult = IssueExecuteResult | 'moved';
export type IssueCommandState = { finished: false } | { finished: true; result: IssueCommandResult; attemptId: string | null };

/** A deterministic UUID for the operations an Executar derives from its own Idempotency-Key (the Preparação and the attempt start), so a replay recognizes them. */
export function derivedOperationId(operationId: string, purpose: string): string {
  const bytes = createHash('sha256').update(`${operationId}:${purpose}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40; bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
const kinds = { execute: 'issue.execute', status: 'issue.status', reorder: 'issue.reorder', flow_setup: 'project.flow_setup' } as const;

function commandHash(command: IssueCommand): string {
  if (!Value.Check(OperationId, command.operationId) || !Value.Check(OperationId, command.projectId) || !Value.Check(GitHubId, command.issueId) || !Value.Check(IssueVersion, command.issueVersion)) {
    throw new OperationError(400, 'COMMAND_INVALID', 'O comando da issue é inválido.');
  }
  if (command.kind !== 'execute' && !Value.Check(CommandDestination, command.to)) throw new OperationError(400, 'COMMAND_INVALID', 'O destino do movimento é inválido.');
  const route = `/api/v1/projects/${command.projectId}/issues/${command.issueId}/${command.kind}`;
  return digest({ method: 'POST', route, issue_version: command.issueVersion, ...(command.kind === 'execute' ? {} : { to: command.to, ...(command.position === undefined ? {} : { position: command.position }) }) });
}

/** What the Histórico shows of the command: the issue and where it went. */
function targetOf(command: IssueCommand): CommandTarget {
  const target = { issue_id: command.issueId, issue_number: command.issueNumber, ...(command.kind === 'execute' ? {} : { destination: command.to, ...(command.position === undefined ? {} : { position: command.position }) }) };
  if (!Value.Check(CommandTarget, target)) throw new OperationError(400, 'COMMAND_INVALID', 'A issue do comando é inválida.');
  return target;
}

function stateOf(db: Database.Database, operationId: string): IssueCommandState {
  const event = db.prepare<[string], { event_type: string }>('SELECT event_type FROM events WHERE operation_id=? ORDER BY seq LIMIT 1').get(operationId);
  const prefix = event && Object.values(kinds).map(kind => `${kind}.`).find(candidate => event.event_type.startsWith(candidate));
  if (!event || !prefix) return { finished: false };
  const result = event.event_type.slice(prefix.length) as IssueCommandResult;
  if (prefix === `${kinds.status}.` || prefix === `${kinds.reorder}.`) return { finished: true, result, attemptId: null };
  // The attempt of an Executar carries the operation derived from its Idempotency-Key.
  const attempt = db.prepare<[string], { id: string }>('SELECT id FROM attempts WHERE operation_id=?').get(derivedOperationId(operationId, 'attempt'));
  return { finished: true, result, attemptId: attempt?.id ?? null };
}

/**
 * Registers the operator command in `operation_requests` before any GitHub write. A repeated Idempotency-Key returns what the first call concluded
 * (`finished: false` while it has not concluded). The same key with another issue, version or project is a conflict.
 */
export function registerIssueCommand(db: Database.Database, command: IssueCommand): { replayed: boolean; state: IssueCommandState } {
  return guarded(() => db.transaction(() => {
    const hash = commandHash(command);
    const settings = readSettings(db);
    const existing = db.prepare<[string], { request_hash: string; installation_id: string; account_id: string | null; operation_kind: string; resource_id: string }>(
      'SELECT request_hash,installation_id,account_id,operation_kind,resource_id FROM operation_requests WHERE operation_id=?').get(command.operationId);
    if (existing) {
      if (existing.request_hash !== hash || existing.installation_id !== settings.installation_id || existing.account_id !== settings.account_id ||
          existing.operation_kind !== kinds[command.kind] || existing.resource_id !== command.projectId) {
        throw new OperationError(409, 'IDEMPOTENCY_CONFLICT', 'The operation conflicts with an accepted command.');
      }
      return { replayed: true, state: stateOf(db, command.operationId) };
    }
    assertProjectAvailable(db, command.projectId);
    const target = targetOf(command);
    db.prepare(`INSERT INTO operation_requests(operation_id,installation_id,account_id,operation_kind,resource_type,resource_id,request_hash,expected_revision_json,receipt_json,command_target_json)
      VALUES (?,?,?,?,'project',?,?,NULL,NULL,?)`).run(command.operationId, settings.installation_id, settings.account_id, kinds[command.kind], command.projectId, hash, JSON.stringify(target));
    return { replayed: false, state: { finished: false } as IssueCommandState };
  }).immediate());
}

/** The operator command is registered for this account: the `beforeSend` of every GitHub write of the command asserts it. */
export function assertIssueCommandRegistered(db: Database.Database, operationId: string, projectId: string, kind: IssueCommandKind): void {
  const settings = readSettings(db);
  const row = db.prepare<[string], { installation_id: string; account_id: string | null; operation_kind: string; resource_id: string }>(
    'SELECT installation_id,account_id,operation_kind,resource_id FROM operation_requests WHERE operation_id=?').get(operationId);
  if (!row || row.operation_kind !== kinds[kind] || row.resource_id !== projectId || row.installation_id !== settings.installation_id || row.account_id !== settings.account_id) {
    throw new OperationError(409, 'OPERATION_NOT_REGISTERED', 'O comando não está registrado como operação.');
  }
}

/** Concludes the command: the event carries the result (its type) and the receipt closes the operation. Idempotent. */
export function finishIssueCommand(db: Database.Database, operationId: string, projectId: string, kind: IssueCommandKind, result: IssueCommandResult): void {
  guarded(() => db.transaction(() => {
    if (stateOf(db, operationId).finished) return;
    const seq = nextEventSeq(db);
    db.prepare(`INSERT INTO events(seq,entity_type,entity_id,project_id,operation_id,event_type,entity_revision,facts_json,occurred_at_ms)
      VALUES (?,'project',?,?,?,?,1,'{}',?)`).run(seq, projectId, projectId, operationId, `${kinds[kind]}.${result}`, Date.now());
    db.prepare('UPDATE operation_requests SET receipt_json=? WHERE operation_id=?').run(serializeOperationReceipt({ revision: 1, event_cursor: String(seq) }), operationId);
  }).immediate());
}

/** `readOperation` projection of an `issue.execute` or `issue.status` operation. */
export function readIssueCommandOperation(db: Database.Database, operationId: string, kind: string, resourceId: string, receipt: { revision?: number; event_cursor?: string } | undefined) {
  const state = stateOf(db, operationId);
  if (state.finished && !receipt) throw new StorageError('OPERATION_DATA_INVALID');
  return { operation_id: operationId, kind, resource: { type: 'project', id: resourceId }, state: state.finished ? 'succeeded' as const : 'running' as const, ...(receipt ? { receipt } : {}) };
}
/**
 * The writer's own check, from persisted state: the operation exists for this installation and account as one of these command kinds, whatever project it targets.
 */
export function isIssueCommandRegistered(db: Database.Database, operationId: string, wanted: readonly OperatorCommandKind[]): boolean {
  const settings = readSettings(db);
  const row = db.prepare<[string], { installation_id: string; account_id: string | null; operation_kind: string }>(
    'SELECT installation_id,account_id,operation_kind FROM operation_requests WHERE operation_id=?').get(operationId);
  return row !== undefined && row.installation_id === settings.installation_id && row.account_id === settings.account_id && wanted.some(kind => kinds[kind] === row.operation_kind);
}

export function registerFlowSetupCommand(db: Database.Database, input: { operationId: string; projectId: string; body: FlowSetupRequest }): { replayed: boolean; finished: boolean; outcome: FlowSetupOutcome | null } {
  return guarded(() => db.transaction(() => {
    if (!Value.Check(OperationId, input.operationId) || !Value.Check(OperationId, input.projectId) || !Value.Check(FlowSetupRequest, input.body)) {
      throw new OperationError(400, 'FLOW_SETUP_INVALID', 'Os parâmetros de Configurar fluxo são inválidos.');
    }
    const hash = digest({ method: 'POST', route: `/api/v1/projects/${input.projectId}/flow-setup`, body: input.body });
    const settings = readSettings(db);
    const existing = db.prepare<[string], { request_hash: string; installation_id: string; account_id: string | null; operation_kind: string; resource_id: string }>(
      'SELECT request_hash,installation_id,account_id,operation_kind,resource_id FROM operation_requests WHERE operation_id=?').get(input.operationId);
    if (existing) {
      if (existing.request_hash !== hash || existing.installation_id !== settings.installation_id || existing.account_id !== settings.account_id ||
          existing.operation_kind !== kinds.flow_setup || existing.resource_id !== input.projectId) {
        throw new OperationError(409, 'IDEMPOTENCY_CONFLICT', 'A operação conflita com um comando já aceito.');
      }
      const event = db.prepare<[string], { event_type: string }>('SELECT event_type FROM events WHERE operation_id=? ORDER BY seq LIMIT 1').get(input.operationId);
      const prefix = `${kinds.flow_setup}.`;
      const outcome = event?.event_type.startsWith(prefix) ? event.event_type.slice(prefix.length) as FlowSetupOutcome : null;
      return { replayed: true, finished: outcome !== null, outcome };
    }
    assertProjectAvailable(db, input.projectId);
    db.prepare(`INSERT INTO operation_requests(operation_id,installation_id,account_id,operation_kind,resource_type,resource_id,request_hash,expected_revision_json,receipt_json)
      VALUES (?,?,?,'project.flow_setup','project',?,?,NULL,NULL)`).run(input.operationId, settings.installation_id, settings.account_id, input.projectId, hash);
    return { replayed: false, finished: false, outcome: null };
  }).immediate());
}

export function assertFlowSetupCommandRegistered(db: Database.Database, operationId: string, projectId: string): void {
  const settings = readSettings(db);
  const row = db.prepare<[string], { installation_id: string; account_id: string | null; operation_kind: string; resource_id: string }>(
    'SELECT installation_id,account_id,operation_kind,resource_id FROM operation_requests WHERE operation_id=?').get(operationId);
  if (!row || row.operation_kind !== kinds.flow_setup || row.resource_id !== projectId || row.installation_id !== settings.installation_id || row.account_id !== settings.account_id) {
    throw new OperationError(409, 'OPERATION_NOT_REGISTERED', 'O comando não está registrado como operação.');
  }
}

export function finishFlowSetupCommand(db: Database.Database, operationId: string, projectId: string, outcome: FlowSetupOutcome): OperationReceipt {
  return guarded(() => db.transaction(() => {
    const existingEvent = db.prepare<[string], { seq: number }>('SELECT seq FROM events WHERE operation_id=? ORDER BY seq LIMIT 1').get(operationId);
    if (existingEvent) return { revision: 1, event_cursor: String(existingEvent.seq) };
    const seq = nextEventSeq(db);
    const receipt: OperationReceipt = { revision: 1, event_cursor: String(seq) };
    db.prepare(`INSERT INTO events(seq,entity_type,entity_id,project_id,operation_id,event_type,entity_revision,facts_json,occurred_at_ms)
      VALUES (?,'project',?,?,?,?,1,'{}',?)`).run(seq, projectId, projectId, operationId, `${kinds.flow_setup}.${outcome}`, Date.now());
    db.prepare('UPDATE operation_requests SET receipt_json=? WHERE operation_id=?').run(serializeOperationReceipt(receipt), operationId);
    return receipt;
  }).immediate());
}

export function readFlowSetupOperation(db: Database.Database, operationId: string, resourceId: string, receipt: { revision?: number; event_cursor?: string } | undefined) {
  const event = db.prepare<[string], { event_type: string }>('SELECT event_type FROM events WHERE operation_id=? ORDER BY seq LIMIT 1').get(operationId);
  if (!event) return { operation_id: operationId, kind: kinds.flow_setup, resource: { type: 'project', id: resourceId }, state: 'running' as const, ...(receipt ? { receipt } : {}) };
  if (!receipt) throw new StorageError('OPERATION_DATA_INVALID');
  return {
    operation_id: operationId, kind: kinds.flow_setup, resource: { type: 'project', id: resourceId },
    state: event.event_type === `${kinds.flow_setup}.failed` ? 'failed' as const : 'succeeded' as const,
    receipt,
  };
}
export { stateOf as readIssueCommandState };
