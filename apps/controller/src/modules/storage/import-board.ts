import type Database from 'better-sqlite3';
import { Value } from '@sinclair/typebox/value';
import { CreationBoardOperation, OperationId, type CreationBoardOperation as BoardOperation, type CreationBoardOperationKind } from '#contracts';
import { OperationError } from './operations.js';
import { StorageError } from './errors.js';
import { digest } from './configuration-reads.js';
import { readSettings } from './settings.js';
import { serializeOperationReceipt } from './common-json.js';

export interface ImportBoardOperationIntent {
  readonly importId: string;
  readonly operationId: string;
  readonly kind: CreationBoardOperationKind;
  readonly scopeKey: string;
  readonly authorization: BoardOperation['authorization'];
  readonly expectedIdentity: BoardOperation['expected_identity'];
}

interface Row {
  operation_id: string; import_id: string; kind: CreationBoardOperationKind; scope_key: string; state: BoardOperation['state'];
  revision: number; request_hash: string; authorization_json: string; expected_identity_json: string; receipt_json: string | null;
  reason: string | null; created_at_ms: number; sent_at_ms: number | null; confirmed_at_ms: number | null;
}

function hash(input: ImportBoardOperationIntent): string {
  if (!Value.Check(OperationId, input.importId) || !Value.Check(OperationId, input.operationId) ||
      !Value.Check(CreationBoardOperation.properties.kind, input.kind) || !Value.Check(CreationBoardOperation.properties.scope_key, input.scopeKey) ||
      !Value.Check(CreationBoardOperation.properties.authorization, input.authorization) ||
      !Value.Check(CreationBoardOperation.properties.expected_identity, input.expectedIdentity)) {
    throw new OperationError(400, 'IMPORT_BOARD_COMMAND_INVALID', 'The board operation is invalid.');
  }
  return digest({ formatVersion: 1, kind: input.kind, scopeKey: input.scopeKey, authorization: input.authorization, expectedIdentity: input.expectedIdentity });
}

function view(row: Row): BoardOperation {
  const result: BoardOperation = {
    operation_id: row.operation_id, creation_id: row.import_id, kind: row.kind, scope_key: row.scope_key,
    state: row.state, revision: row.revision, request_hash: row.request_hash,
    authorization: JSON.parse(row.authorization_json) as BoardOperation['authorization'],
    expected_identity: JSON.parse(row.expected_identity_json) as BoardOperation['expected_identity'],
    receipt: row.receipt_json === null ? null : JSON.parse(row.receipt_json) as NonNullable<BoardOperation['receipt']>,
    reason: row.reason, created_at_ms: row.created_at_ms, sent_at_ms: row.sent_at_ms, confirmed_at_ms: row.confirmed_at_ms,
  };
  if (!Value.Check(CreationBoardOperation, result)) throw new StorageError('OPERATION_DATA_INVALID');
  return result;
}

function event(db: Database.Database, importId: string, operationId: string, type: string, revision: number): number | bigint {
  return db.prepare(`INSERT INTO events(entity_type,entity_id,operation_id,event_type,entity_revision,facts_json,occurred_at_ms)
    VALUES ('project_import',?,?,?,?,'{}',?)`).run(importId, operationId, type, revision, Date.now()).lastInsertRowid;
}

function operationRow(db: Database.Database, operationId: string): Row {
  const settings = readSettings(db);
  const row = db.prepare<[string, string, string | null], Row>(`SELECT b.* FROM project_import_board_operations b JOIN project_imports i ON i.id=b.import_id
    WHERE b.operation_id=? AND i.installation_id=? AND i.account_id IS ?`).get(operationId, settings.installation_id, settings.account_id);
  if (!row) throw new OperationError(404, 'IMPORT_BOARD_OPERATION_NOT_FOUND', 'Board operation not found in the current scope.');
  return row;
}

export function listImportBoardOperations(db: Database.Database, importId: string): BoardOperation[] {
  if (!Value.Check(OperationId, importId)) throw new OperationError(400, 'IMPORT_ID_INVALID', 'Import ID must be a UUID.');
  const settings = readSettings(db);
  const found = db.prepare<[string, string, string | null], { id: string }>(
    'SELECT id FROM project_imports WHERE id=? AND installation_id=? AND account_id IS ?',
  ).get(importId, settings.installation_id, settings.account_id);
  if (!found) throw new OperationError(404, 'PROJECT_IMPORT_NOT_FOUND', 'Cadastro por URL não encontrado no contexto atual.');
  return db.prepare<[string], Row>('SELECT * FROM project_import_board_operations WHERE import_id=? ORDER BY created_at_ms,operation_id')
    .all(importId).map(view);
}

export function recordImportBoardIntent(db: Database.Database, input: ImportBoardOperationIntent): BoardOperation {
  return db.transaction(() => {
    const requestHash = hash(input);
    const settings = readSettings(db);
    const row = db.prepare<[string, string, string | null], {
      operation_id: string; step: string; state: string; project_id: string | null; repository_id: string | null;
      setup_board_mode: string | null; setup_board_id: string | null; setup_board_owner_id: string | null; setup_board_name: string | null;
    }>('SELECT operation_id,step,state,project_id,repository_id,setup_board_mode,setup_board_id,setup_board_owner_id,setup_board_name FROM project_imports WHERE id=? AND installation_id=? AND account_id IS ?')
      .get(input.importId, settings.installation_id, settings.account_id);
    if (!row) throw new OperationError(404, 'PROJECT_IMPORT_NOT_FOUND', 'Cadastro por URL não encontrado no contexto atual.');
    const auth = input.authorization;
    const expected = input.expectedIdentity;
    if (row.step !== 'setup' || row.state !== 'running' || !row.project_id || !row.repository_id ||
        (row.setup_board_mode !== 'create' && row.setup_board_mode !== 'associate') ||
        auth.creation_id !== input.importId || auth.source_operation_id !== row.operation_id ||
        expected.repository_id !== row.repository_id || expected.view_name !== 'Kanban' ||
        expected.expected_status_names.join('|') !== 'Backlog|Ready|In progress|In review|Done' ||
        expected.view_layout !== 'BOARD_LAYOUT') {
      throw new OperationError(409, 'IMPORT_BOARD_AUTHORITY_INVALID', 'Board authorization no longer matches the accepted import.');
    }
    const existingScope = db.prepare<[string, CreationBoardOperationKind, string], Row>(
      'SELECT * FROM project_import_board_operations WHERE import_id=? AND kind=? AND scope_key=?',
    ).get(input.importId, input.kind, input.scopeKey);
    if (existingScope) {
      const prior = view(existingScope);
      if (prior.request_hash !== requestHash) throw new OperationError(409, 'IMPORT_BOARD_SCOPE_CONFLICT', 'This board effect has a different confirmed identity.');
      return prior;
    }
    const existingOperation = db.prepare<[string], { request_hash: string; installation_id: string; account_id: string | null }>(
      'SELECT request_hash,installation_id,account_id FROM operation_requests WHERE operation_id=?',
    ).get(input.operationId);
    if (existingOperation) {
      if (existingOperation.request_hash !== requestHash || existingOperation.installation_id !== settings.installation_id || existingOperation.account_id !== settings.account_id) {
        throw new OperationError(409, 'IDEMPOTENCY_CONFLICT', 'The board operation ID belongs to a different command.');
      }
      const prior = db.prepare<[string], Row>('SELECT * FROM project_import_board_operations WHERE operation_id=?').get(input.operationId);
      if (!prior) throw new StorageError('OPERATION_DATA_INVALID');
      return view(prior);
    }
    const now = Date.now();
    db.prepare(`INSERT INTO operation_requests(operation_id,installation_id,account_id,operation_kind,resource_type,resource_id,request_hash,expected_revision_json,receipt_json)
      VALUES (?,?,?,'project_import.board.effect','project_import',?,?,'{}',NULL)`)
      .run(input.operationId, settings.installation_id, settings.account_id, input.importId, requestHash);
    db.prepare(`INSERT INTO project_import_board_operations(operation_id,import_id,kind,scope_key,state,revision,request_hash,authorization_json,
      expected_identity_json,receipt_json,reason,created_at_ms,sent_at_ms,confirmed_at_ms) VALUES (?,?,?,?, 'not_started',1,?,?,?,NULL,NULL,?,NULL,NULL)`)
      .run(input.operationId, input.importId, input.kind, input.scopeKey, requestHash, JSON.stringify(input.authorization), JSON.stringify(input.expectedIdentity), now);
    const seq = event(db, input.importId, input.operationId, `project_import.board.${input.kind}.accepted`, 1);
    db.prepare('UPDATE operation_requests SET receipt_json=? WHERE operation_id=?')
      .run(serializeOperationReceipt({ revision: 1, event_cursor: String(seq) }), input.operationId);
    return view(operationRow(db, input.operationId));
  }).immediate();
}

export function claimImportBoardOperation(db: Database.Database, operationId: string, revision: number): BoardOperation | null {
  return db.transaction(() => {
    const current = view(operationRow(db, operationId));
    if (current.revision !== revision || current.state !== 'not_started') return null;
    const result = db.prepare("UPDATE project_import_board_operations SET state='running',revision=revision+1,reason=NULL WHERE operation_id=? AND revision=? AND state='not_started'")
      .run(operationId, revision);
    if (result.changes !== 1) return null;
    const row = operationRow(db, operationId);
    event(db, current.creation_id, operationId, `project_import.board.${current.kind}.running`, row.revision);
    return view(row);
  }).immediate();
}

export function markImportBoardOperationSent(db: Database.Database, operationId: string, revision: number): BoardOperation {
  return db.transaction(() => {
    const current = view(operationRow(db, operationId));
    if (current.revision !== revision || current.state !== 'running' || current.sent_at_ms !== null) {
      throw new OperationError(409, 'IMPORT_BOARD_OPERATION_CHANGED', 'The board operation changed before sending.');
    }
    db.prepare('UPDATE project_import_board_operations SET sent_at_ms=?,revision=revision+1 WHERE operation_id=? AND revision=?')
      .run(Date.now(), operationId, revision);
    const row = operationRow(db, operationId);
    event(db, row.import_id, operationId, `project_import.board.${row.kind}.sent`, row.revision);
    return view(row);
  }).immediate();
}

export function finishImportBoardOperation(
  db: Database.Database,
  operationId: string,
  revision: number,
  state: 'confirmed' | 'failed_known' | 'unknown',
  receipt: NonNullable<BoardOperation['receipt']> | null,
  reason: string | null,
): BoardOperation {
  return db.transaction(() => {
    const current = view(operationRow(db, operationId));
    const reconciling = current.state === 'unknown' && state === 'confirmed';
    if (current.revision !== revision || (current.state !== 'running' && !reconciling) || (state === 'confirmed') !== (receipt !== null) ||
        (reason !== null && !/^[A-Z0-9_]{1,128}$/.test(reason)) || (receipt !== null && !Value.Check(CreationBoardOperation.properties.receipt, receipt))) {
      throw new OperationError(409, 'IMPORT_BOARD_OPERATION_CHANGED', 'The board operation result does not match its current intent.');
    }
    const now = Date.now();
    db.prepare('UPDATE project_import_board_operations SET state=?,revision=revision+1,receipt_json=?,reason=?,confirmed_at_ms=? WHERE operation_id=? AND revision=?')
      .run(state, receipt === null ? null : JSON.stringify(receipt), reason, state === 'confirmed' ? now : null, operationId, revision);
    const row = operationRow(db, operationId);
    event(db, row.import_id, operationId, `project_import.board.${row.kind}.${state}`, row.revision);
    return view(row);
  }).immediate();
}

export function interruptImportBoardOperations(db: Database.Database): void {
  const rows = db.prepare<[], { operation_id: string; import_id: string; kind: CreationBoardOperationKind; revision: number }>(
    "SELECT operation_id,import_id,kind,revision FROM project_import_board_operations WHERE state='running'",
  ).all();
  for (const row of rows) {
    db.prepare("UPDATE project_import_board_operations SET state='unknown',reason='IMPORT_INTERRUPTED',revision=revision+1 WHERE operation_id=? AND revision=? AND state='running'")
      .run(row.operation_id, row.revision);
    event(db, row.import_id, row.operation_id, `project_import.board.${row.kind}.unknown`, row.revision + 1);
  }
}
