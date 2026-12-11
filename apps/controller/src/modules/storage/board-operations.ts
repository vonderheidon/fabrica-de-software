import type Database from 'better-sqlite3';
import { Value } from '@sinclair/typebox/value';
import { CreationBoardOperation, OperationId, type CreationBoardOperation as BoardOperation, type CreationBoardOperationKind } from '#contracts';
import { OperationError } from './operations.js';
import { StorageError } from './errors.js';
import { digest } from './configuration-reads.js';
import { readSettings } from './settings.js';
import { serializeOperationReceipt } from './common-json.js';

/**
 * The persisted GitHub Project effects of one setup (the import by URL, Configurar fluxo): one row per effect, with the intent recorded before anything is sent,
 * so a restart or a lost response reconciles what was sent instead of repeating it. The two setups keep their rows in their own table, owned by their own entity.
 */
export interface BoardOperationStore {
  readonly table: 'project_import_board_operations' | 'project_flow_board_operations';
  /** The column that names the owner of the rows: the import or the project. */
  readonly owner: 'import_id' | 'project_id';
  /** The entity the events of these operations belong to, and the prefix of their event types. */
  readonly entityType: 'project_import' | 'project';
  readonly eventPrefix: 'project_import.board' | 'project.flow_board';
  readonly operationKind: 'project_import.board.effect' | 'project.flow_board.effect';
  /** Prefix of the error codes (`IMPORT_BOARD_COMMAND_INVALID`…). */
  readonly errorPrefix: 'IMPORT_BOARD' | 'FLOW_BOARD';
}

export interface BoardOperationIntent {
  readonly ownerId: string;
  readonly operationId: string;
  readonly kind: CreationBoardOperationKind;
  readonly scopeKey: string;
  readonly authorization: BoardOperation['authorization'];
  readonly expectedIdentity: BoardOperation['expected_identity'];
}

interface Row {
  operation_id: string; owner_id: string; kind: CreationBoardOperationKind; scope_key: string; state: BoardOperation['state'];
  revision: number; request_hash: string; authorization_json: string; expected_identity_json: string; receipt_json: string | null;
  reason: string | null; created_at_ms: number; sent_at_ms: number | null; confirmed_at_ms: number | null;
}

export function boardIntentHash(store: BoardOperationStore, input: BoardOperationIntent): string {
  if (!Value.Check(OperationId, input.ownerId) || !Value.Check(OperationId, input.operationId) ||
      !Value.Check(CreationBoardOperation.properties.kind, input.kind) || !Value.Check(CreationBoardOperation.properties.scope_key, input.scopeKey) ||
      !Value.Check(CreationBoardOperation.properties.authorization, input.authorization) ||
      !Value.Check(CreationBoardOperation.properties.expected_identity, input.expectedIdentity)) {
    throw new OperationError(400, `${store.errorPrefix}_COMMAND_INVALID`, 'The board operation is invalid.');
  }
  return digest({ formatVersion: 1, kind: input.kind, scopeKey: input.scopeKey, authorization: input.authorization, expectedIdentity: input.expectedIdentity });
}

function view(row: Row): BoardOperation {
  const result: BoardOperation = {
    operation_id: row.operation_id, creation_id: row.owner_id, kind: row.kind, scope_key: row.scope_key,
    state: row.state, revision: row.revision, request_hash: row.request_hash,
    authorization: JSON.parse(row.authorization_json) as BoardOperation['authorization'],
    expected_identity: JSON.parse(row.expected_identity_json) as BoardOperation['expected_identity'],
    receipt: row.receipt_json === null ? null : JSON.parse(row.receipt_json) as NonNullable<BoardOperation['receipt']>,
    reason: row.reason, created_at_ms: row.created_at_ms, sent_at_ms: row.sent_at_ms, confirmed_at_ms: row.confirmed_at_ms,
  };
  if (!Value.Check(CreationBoardOperation, result)) throw new StorageError('OPERATION_DATA_INVALID');
  return result;
}

function event(db: Database.Database, store: BoardOperationStore, ownerId: string, operationId: string, type: string, revision: number): number | bigint {
  return db.prepare(`INSERT INTO events(entity_type,entity_id,project_id,operation_id,event_type,entity_revision,facts_json,occurred_at_ms)
    VALUES (?,?,?,?,?,?,'{}',?)`).run(store.entityType, ownerId, store.entityType === 'project' ? ownerId : null, operationId, type, revision, Date.now()).lastInsertRowid;
}

const columns = (store: BoardOperationStore) => `b.*, b.${store.owner} AS owner_id`;

function operationRow(db: Database.Database, store: BoardOperationStore, operationId: string): Row {
  const settings = readSettings(db);
  const row = db.prepare<[string, string, string | null], Row>(`SELECT ${columns(store)} FROM ${store.table} b JOIN operation_requests r ON r.operation_id=b.operation_id
    WHERE b.operation_id=? AND r.installation_id=? AND r.account_id IS ?`).get(operationId, settings.installation_id, settings.account_id);
  if (!row) throw new OperationError(404, `${store.errorPrefix}_OPERATION_NOT_FOUND`, 'Board operation not found in the current scope.');
  return row;
}

/** Every operation of an owner, oldest first. The caller has already checked that the owner is in the current scope. */
export function listBoardOperations(db: Database.Database, store: BoardOperationStore, ownerId: string): BoardOperation[] {
  return db.prepare<[string], Row>(`SELECT ${columns(store)} FROM ${store.table} b WHERE b.${store.owner}=? ORDER BY b.created_at_ms,b.rowid`).all(ownerId).map(view);
}

export function boardOperationOfScope(db: Database.Database, store: BoardOperationStore, ownerId: string, kind: CreationBoardOperationKind, scopeKey: string): BoardOperation | null {
  const row = db.prepare<[string, CreationBoardOperationKind, string], Row>(
    `SELECT ${columns(store)} FROM ${store.table} b WHERE b.${store.owner}=? AND b.kind=? AND b.scope_key=?`).get(ownerId, kind, scopeKey);
  return row ? view(row) : null;
}

/** Records the intent (operation request, row and `accepted` event), or returns the one already recorded for the same scope or operation ID. Runs inside the caller's transaction. */
export function recordBoardIntent(db: Database.Database, store: BoardOperationStore, input: BoardOperationIntent): BoardOperation {
  const requestHash = boardIntentHash(store, input);
  const settings = readSettings(db);
  const existingScope = boardOperationOfScope(db, store, input.ownerId, input.kind, input.scopeKey);
  if (existingScope) {
    if (existingScope.request_hash !== requestHash) throw new OperationError(409, `${store.errorPrefix}_SCOPE_CONFLICT`, 'This board effect has a different confirmed identity.');
    return existingScope;
  }
  const existingOperation = db.prepare<[string], { request_hash: string; installation_id: string; account_id: string | null }>(
    'SELECT request_hash,installation_id,account_id FROM operation_requests WHERE operation_id=?',
  ).get(input.operationId);
  if (existingOperation) {
    if (existingOperation.request_hash !== requestHash || existingOperation.installation_id !== settings.installation_id || existingOperation.account_id !== settings.account_id) {
      throw new OperationError(409, 'IDEMPOTENCY_CONFLICT', 'The board operation ID belongs to a different command.');
    }
    const prior = db.prepare<[string], Row>(`SELECT ${columns(store)} FROM ${store.table} b WHERE b.operation_id=?`).get(input.operationId);
    if (!prior) throw new StorageError('OPERATION_DATA_INVALID');
    return view(prior);
  }
  const now = Date.now();
  db.prepare(`INSERT INTO operation_requests(operation_id,installation_id,account_id,operation_kind,resource_type,resource_id,request_hash,expected_revision_json,receipt_json)
    VALUES (?,?,?,?,?,?,?,'{}',NULL)`)
    .run(input.operationId, settings.installation_id, settings.account_id, store.operationKind, store.entityType, input.ownerId, requestHash);
  db.prepare(`INSERT INTO ${store.table}(operation_id,${store.owner},kind,scope_key,state,revision,request_hash,authorization_json,
    expected_identity_json,receipt_json,reason,created_at_ms,sent_at_ms,confirmed_at_ms) VALUES (?,?,?,?, 'not_started',1,?,?,?,NULL,NULL,?,NULL,NULL)`)
    .run(input.operationId, input.ownerId, input.kind, input.scopeKey, requestHash, JSON.stringify(input.authorization), JSON.stringify(input.expectedIdentity), now);
  const seq = event(db, store, input.ownerId, input.operationId, `${store.eventPrefix}.${input.kind}.accepted`, 1);
  db.prepare('UPDATE operation_requests SET receipt_json=? WHERE operation_id=?')
    .run(serializeOperationReceipt({ revision: 1, event_cursor: String(seq) }), input.operationId);
  return view(operationRow(db, store, input.operationId));
}

export function claimBoardOperation(db: Database.Database, store: BoardOperationStore, operationId: string, revision: number): BoardOperation | null {
  return db.transaction(() => {
    const current = view(operationRow(db, store, operationId));
    if (current.revision !== revision || current.state !== 'not_started') return null;
    const result = db.prepare(`UPDATE ${store.table} SET state='running',revision=revision+1,reason=NULL WHERE operation_id=? AND revision=? AND state='not_started'`)
      .run(operationId, revision);
    if (result.changes !== 1) return null;
    const row = operationRow(db, store, operationId);
    event(db, store, row.owner_id, operationId, `${store.eventPrefix}.${current.kind}.running`, row.revision);
    return view(row);
  }).immediate();
}

export function markBoardOperationSent(db: Database.Database, store: BoardOperationStore, operationId: string, revision: number): BoardOperation {
  return db.transaction(() => {
    const current = view(operationRow(db, store, operationId));
    if (current.revision !== revision || current.state !== 'running' || current.sent_at_ms !== null) {
      throw new OperationError(409, `${store.errorPrefix}_OPERATION_CHANGED`, 'The board operation changed before sending.');
    }
    db.prepare(`UPDATE ${store.table} SET sent_at_ms=?,revision=revision+1 WHERE operation_id=? AND revision=?`).run(Date.now(), operationId, revision);
    const row = operationRow(db, store, operationId);
    event(db, store, row.owner_id, operationId, `${store.eventPrefix}.${row.kind}.sent`, row.revision);
    return view(row);
  }).immediate();
}

export function finishBoardOperation(
  db: Database.Database,
  store: BoardOperationStore,
  operationId: string,
  revision: number,
  state: 'confirmed' | 'failed_known' | 'unknown',
  receipt: NonNullable<BoardOperation['receipt']> | null,
  reason: string | null,
): BoardOperation {
  return db.transaction(() => {
    const current = view(operationRow(db, store, operationId));
    const reconciling = current.state === 'unknown' && state === 'confirmed';
    if (current.revision !== revision || (current.state !== 'running' && !reconciling) || (state === 'confirmed') !== (receipt !== null) ||
        (reason !== null && !/^[A-Z0-9_]{1,128}$/.test(reason)) || (receipt !== null && !Value.Check(CreationBoardOperation.properties.receipt, receipt))) {
      throw new OperationError(409, `${store.errorPrefix}_OPERATION_CHANGED`, 'The board operation result does not match its current intent.');
    }
    const now = Date.now();
    db.prepare(`UPDATE ${store.table} SET state=?,revision=revision+1,receipt_json=?,reason=?,confirmed_at_ms=? WHERE operation_id=? AND revision=?`)
      .run(state, receipt === null ? null : JSON.stringify(receipt), reason, state === 'confirmed' ? now : null, operationId, revision);
    const row = operationRow(db, store, operationId);
    event(db, store, row.owner_id, operationId, `${store.eventPrefix}.${row.kind}.${state}`, row.revision);
    return view(row);
  }).immediate();
}

/** After a restart nothing is running: what was in flight is `unknown` and gets reconciled with GitHub before anything is sent again. */
export function interruptBoardOperations(db: Database.Database, store: BoardOperationStore): void {
  const rows = db.prepare<[], { operation_id: string; owner_id: string; kind: CreationBoardOperationKind; revision: number }>(
    `SELECT operation_id,${store.owner} AS owner_id,kind,revision FROM ${store.table} WHERE state='running'`,
  ).all();
  for (const row of rows) {
    db.prepare(`UPDATE ${store.table} SET state='unknown',reason='IMPORT_INTERRUPTED',revision=revision+1 WHERE operation_id=? AND revision=? AND state='running'`)
      .run(row.operation_id, row.revision);
    event(db, store, row.owner_id, row.operation_id, `${store.eventPrefix}.${row.kind}.unknown`, row.revision + 1);
  }
}
