import type Database from 'better-sqlite3';
import { Value } from '@sinclair/typebox/value';
import { OperationId, type CreationBoardOperation as BoardOperation, type CreationBoardOperationKind } from '#contracts';
import { OperationError } from './operations.js';
import { readSettings } from './settings.js';
import {
  boardIntentHash, claimBoardOperation, finishBoardOperation, interruptBoardOperations, listBoardOperations, markBoardOperationSent, recordBoardIntent,
  type BoardOperationStore,
} from './board-operations.js';

const store: BoardOperationStore = {
  table: 'project_import_board_operations', owner: 'import_id', entityType: 'project_import', eventPrefix: 'project_import.board',
  operationKind: 'project_import.board.effect', errorPrefix: 'IMPORT_BOARD',
};

export interface ImportBoardOperationIntent {
  readonly importId: string;
  readonly operationId: string;
  readonly kind: CreationBoardOperationKind;
  readonly scopeKey: string;
  readonly authorization: BoardOperation['authorization'];
  readonly expectedIdentity: BoardOperation['expected_identity'];
}

export function listImportBoardOperations(db: Database.Database, importId: string): BoardOperation[] {
  if (!Value.Check(OperationId, importId)) throw new OperationError(400, 'IMPORT_ID_INVALID', 'Import ID must be a UUID.');
  const settings = readSettings(db);
  const found = db.prepare<[string, string, string | null], { id: string }>(
    'SELECT id FROM project_imports WHERE id=? AND installation_id=? AND account_id IS ?',
  ).get(importId, settings.installation_id, settings.account_id);
  if (!found) throw new OperationError(404, 'PROJECT_IMPORT_NOT_FOUND', 'Cadastro por URL não encontrado no contexto atual.');
  return listBoardOperations(db, store, importId);
}

export function recordImportBoardIntent(db: Database.Database, input: ImportBoardOperationIntent): BoardOperation {
  const intent = { ownerId: input.importId, operationId: input.operationId, kind: input.kind, scopeKey: input.scopeKey, authorization: input.authorization, expectedIdentity: input.expectedIdentity };
  return db.transaction(() => {
    boardIntentHash(store, intent);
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
    return recordBoardIntent(db, store, intent);
  }).immediate();
}

export const claimImportBoardOperation = (db: Database.Database, operationId: string, revision: number): BoardOperation | null => claimBoardOperation(db, store, operationId, revision);
export const markImportBoardOperationSent = (db: Database.Database, operationId: string, revision: number): BoardOperation => markBoardOperationSent(db, store, operationId, revision);
export function finishImportBoardOperation(
  db: Database.Database,
  operationId: string,
  revision: number,
  state: 'confirmed' | 'failed_known' | 'unknown',
  receipt: NonNullable<BoardOperation['receipt']> | null,
  reason: string | null,
): BoardOperation {
  return finishBoardOperation(db, store, operationId, revision, state, receipt, reason);
}
export const interruptImportBoardOperations = (db: Database.Database): void => interruptBoardOperations(db, store);
