import type Database from 'better-sqlite3';
import { Value } from '@sinclair/typebox/value';
import { OperationId } from '#contracts';
import { serializeOperationReceipt } from './common-json.js';
import { digest, guarded } from './configuration-reads.js';
import { readSettings } from './settings.js';
import { OperationError, readOperation, type StoredOperation } from './operations.js';
import { StorageError } from './errors.js';

export interface PipelineChange { enabled: boolean; operationId: string }

function commandHash(command: PipelineChange): string {
  if (!Value.Check(OperationId, command.operationId) || typeof command.enabled !== 'boolean') throw new OperationError(400, 'PIPELINE_COMMAND_INVALID', 'O comando da esteira é inválido.');
  return digest({ method: 'PUT', route: '/api/v1/esteira', enabled: command.enabled });
}

/** `PUT /api/v1/esteira`: ligar ou pausar novos inícios da conta. A repetição da mesma Idempotency-Key devolve o recibo original. */
export function savePipelineChange(db: Database.Database, command: PipelineChange): StoredOperation {
  return guarded(() => db.transaction(() => {
    const hash = commandHash(command);
    const settings = readSettings(db);
    const existing = db.prepare<[string], { request_hash: string; installation_id: string; account_id: string | null; operation_kind: string }>(
      'SELECT request_hash,installation_id,account_id,operation_kind FROM operation_requests WHERE operation_id=?').get(command.operationId);
    if (existing) {
      if (existing.request_hash !== hash || existing.installation_id !== settings.installation_id || existing.account_id !== settings.account_id || existing.operation_kind !== 'queue.update') {
        throw new OperationError(409, 'IDEMPOTENCY_CONFLICT', 'The operation conflicts with an accepted command.');
      }
      const recovered = readOperation(db, command.operationId);
      if (!recovered?.receipt) throw new StorageError('OPERATION_DATA_INVALID');
      return recovered;
    }
    if (command.enabled && (!settings.account_id || !settings.projects_root || db.prepare("SELECT id FROM controller_authority WHERE id='local' AND dispatch_paused=1").get())) {
      throw new OperationError(409, 'QUEUE_AUTHORITY_REQUIRED', 'Configure and revalidate the account and project root before enabling.');
    }
    const changed = db.prepare("UPDATE factory_settings SET automation_enabled=?,revision=revision+1,updated_at_ms=? WHERE id='local' AND revision=?")
      .run(Number(command.enabled), Date.now(), settings.revision);
    if (changed.changes !== 1) throw new OperationError(412, 'REVISION_CONFLICT', 'Queue settings changed.');
    const seq = db.prepare<[], { seq: number }>(`SELECT max(coalesce((SELECT max(seq) FROM events),0),coalesce((SELECT seq FROM sqlite_sequence WHERE name='events'),0))+1 AS seq`).get()!.seq;
    const receipt = { revision: readSettings(db).revision, event_cursor: String(seq) };
    db.prepare(`INSERT INTO operation_requests(operation_id,installation_id,account_id,operation_kind,resource_type,resource_id,request_hash,expected_revision_json,receipt_json)
      VALUES (?,?,?,'queue.update','queue','local',?,NULL,?)`).run(command.operationId, settings.installation_id, settings.account_id, hash, serializeOperationReceipt(receipt));
    db.prepare(`INSERT INTO events(seq,entity_type,entity_id,operation_id,event_type,entity_revision,facts_json,occurred_at_ms)
      VALUES (?,'queue','local',?,'queue.updated',?,'{}',?)`).run(seq, command.operationId, receipt.revision, Date.now());
    const operation = readOperation(db, command.operationId);
    if (!operation?.receipt) throw new StorageError('OPERATION_DATA_INVALID');
    return operation;
  }).immediate());
}
