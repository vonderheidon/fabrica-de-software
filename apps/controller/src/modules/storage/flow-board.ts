import type Database from 'better-sqlite3';
import { Value } from '@sinclair/typebox/value';
import { OperationId, type CreationBoardOperation as BoardOperation, type CreationBoardOperationKind } from '#contracts';
import { OperationError } from './operations.js';
import { readSettings } from './settings.js';
import { assertProjectAvailable } from './project-deletion-barrier.js';
import {
  boardIntentHash, claimBoardOperation, finishBoardOperation, interruptBoardOperations, listBoardOperations, markBoardOperationSent, recordBoardIntent,
  type BoardOperationStore,
} from './board-operations.js';

const store: BoardOperationStore = {
  table: 'project_flow_board_operations', owner: 'project_id', entityType: 'project', eventPrefix: 'project.flow_board',
  operationKind: 'project.flow_board.effect', errorPrefix: 'FLOW_BOARD',
};

export interface FlowBoardOperationIntent {
  readonly projectId: string;
  readonly operationId: string;
  readonly kind: CreationBoardOperationKind;
  readonly scopeKey: string;
  readonly authorization: BoardOperation['authorization'];
  readonly expectedIdentity: BoardOperation['expected_identity'];
}

function assertProject(db: Database.Database, projectId: string): void {
  if (!Value.Check(OperationId, projectId)) throw new OperationError(400, 'FLOW_BOARD_COMMAND_INVALID', 'The project ID must be a UUID.');
  if (!db.prepare('SELECT 1 FROM projects WHERE id=?').get(projectId)) throw new OperationError(404, 'PROJECT_NOT_FOUND', 'Projeto não encontrado.');
}

/**
 * The board effects of a project that are still in play: the latest of each kind. An effect that failed with a known result was not applied and cannot be
 * resumed, so it stays on record but is not listed; the next attempt records a new intent for that kind, while the confirmed and the unknown ones carry over
 * (the unknown ones are reconciled with GitHub, never sent again). That is what keeps a retry, a restart or a lost response from creating a second Project.
 */
export function listFlowBoardOperations(db: Database.Database, projectId: string): BoardOperation[] {
  assertProject(db, projectId);
  const latest = new Map<CreationBoardOperationKind, BoardOperation>();
  for (const operation of listBoardOperations(db, store, projectId)) if (operation.state !== 'failed_known') latest.set(operation.kind, operation);
  return [...latest.values()];
}

export function recordFlowBoardIntent(db: Database.Database, input: FlowBoardOperationIntent): BoardOperation {
  const intent = { ownerId: input.projectId, operationId: input.operationId, kind: input.kind, scopeKey: input.scopeKey, authorization: input.authorization, expectedIdentity: input.expectedIdentity };
  return db.transaction(() => {
    boardIntentHash(store, intent);
    assertProject(db, input.projectId);
    assertProjectAvailable(db, input.projectId);
    const settings = readSettings(db);
    const source = db.prepare<[string], { installation_id: string; account_id: string | null; operation_kind: string; resource_id: string }>(
      'SELECT installation_id,account_id,operation_kind,resource_id FROM operation_requests WHERE operation_id=?').get(input.authorization.source_operation_id);
    const expected = input.expectedIdentity;
    if (!source || source.operation_kind !== 'project.flow_setup' || source.resource_id !== input.projectId ||
        source.installation_id !== settings.installation_id || source.account_id !== settings.account_id ||
        input.authorization.creation_id !== input.projectId || expected.repository_id === null || expected.view_name !== 'Kanban' ||
        expected.expected_status_names.join('|') !== 'Backlog|Ready|In progress|In review|Done' || expected.view_layout !== 'BOARD_LAYOUT') {
      throw new OperationError(409, 'FLOW_BOARD_AUTHORITY_INVALID', 'Board authorization no longer matches the accepted Configurar fluxo command.');
    }
    const inPlay = listFlowBoardOperations(db, input.projectId).find(operation => operation.kind === input.kind);
    if (inPlay) return inPlay;
    // A new intent for a kind whose earlier effect failed: the (project, kind, scope) key is unique, so the scope carries the attempt number.
    const earlier = listBoardOperations(db, store, input.projectId).filter(operation => operation.kind === input.kind).length;
    return recordBoardIntent(db, store, { ...intent, scopeKey: earlier === 0 ? input.scopeKey : `${input.scopeKey}#${earlier + 1}` });
  }).immediate();
}

export const claimFlowBoardOperation = (db: Database.Database, operationId: string, revision: number): BoardOperation | null => claimBoardOperation(db, store, operationId, revision);
export const markFlowBoardOperationSent = (db: Database.Database, operationId: string, revision: number): BoardOperation => markBoardOperationSent(db, store, operationId, revision);
export function finishFlowBoardOperation(
  db: Database.Database,
  operationId: string,
  revision: number,
  state: 'confirmed' | 'failed_known' | 'unknown',
  receipt: NonNullable<BoardOperation['receipt']> | null,
  reason: string | null,
): BoardOperation {
  return finishBoardOperation(db, store, operationId, revision, state, receipt, reason);
}
export const interruptFlowBoardOperations = (db: Database.Database): void => interruptBoardOperations(db, store);
