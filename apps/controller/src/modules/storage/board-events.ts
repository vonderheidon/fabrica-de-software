import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { readSettings } from './settings.js';
import { deletionOperation } from './project-deletion-barrier.js';
import { nextEventSeq } from './event-sequence.js';
import { derivedOperationId } from './issue-commands.js';

/**
 * Records `board.updated` (project, no card data) in `events`, which is what the SSE stream delivers.
 * An event needs an operation row; the Board is in memory only, so the project has one bare system operation, created by its first event and
 * shared by all the others: the storage grows by one event per change, never by an operation. The revision of the event counts the updates of the
 * project (the revision of the snapshot starts over with every restart).
 * Returns the event cursor, or null when the project is gone or being deleted.
 */
export function recordBoardUpdate(db: Database.Database, projectId: string): string | null {
  return db.transaction(() => {
    if (!db.prepare('SELECT 1 FROM projects WHERE id=?').get(projectId) || deletionOperation(db, projectId)) return null;
    const settings = readSettings(db);
    const operationId = derivedOperationId(projectId, 'board.update');
    db.prepare(`INSERT OR IGNORE INTO operation_requests(operation_id,installation_id,account_id,operation_kind,resource_type,resource_id,request_hash,expected_revision_json,receipt_json)
      VALUES (?,?,?,'board.update','project',?,?,NULL,NULL)`).run(operationId, settings.installation_id, settings.account_id, projectId,
      createHash('sha256').update(`board.update:${projectId}`).digest('hex'));
    const { next } = db.prepare<[string], { next: number }>('SELECT COALESCE(MAX(entity_revision),0)+1 AS next FROM events WHERE operation_id=?').get(operationId)!;
    const seq = nextEventSeq(db);
    db.prepare(`INSERT INTO events(seq,entity_type,entity_id,project_id,operation_id,event_type,entity_revision,facts_json,occurred_at_ms)
      VALUES (?,'project',?,?,?,'board.updated',?,'{}',?)`).run(seq, projectId, projectId, operationId, next, Date.now());
    return String(seq);
  }).immediate();
}
