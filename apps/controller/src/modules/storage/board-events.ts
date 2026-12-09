import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { readSettings } from './settings.js';
import { deletionOperation } from './project-deletion-barrier.js';

/**
 * Records `board.updated` (project + revision, no card data) in `events`, which is what the SSE stream delivers.
 * The event needs an operation row; the Board is in memory only, so it is a bare marker owned by the project.
 * Returns the event cursor, or null when the project is gone or being deleted.
 */
export function recordBoardUpdate(db: Database.Database, projectId: string, revision: number): string | null {
  return db.transaction(() => {
    if (!db.prepare('SELECT 1 FROM projects WHERE id=?').get(projectId) || deletionOperation(db, projectId)) return null;
    const settings = readSettings(db);
    const operationId = randomUUID();
    const now = Date.now();
    const seq = db.prepare<[], { n: number }>(`SELECT max(coalesce((SELECT max(seq) FROM events),0),coalesce((SELECT seq FROM sqlite_sequence WHERE name='events'),0))+1 AS n`).get()!.n;
    db.prepare(`INSERT INTO operation_requests(operation_id,installation_id,account_id,operation_kind,resource_type,resource_id,request_hash,expected_revision_json,receipt_json)
      VALUES (?,?,?,'board.update','project',?,?,NULL,NULL)`).run(operationId, settings.installation_id, settings.account_id, projectId,
      createHash('sha256').update(`${operationId}:${revision}`).digest('hex'));
    db.prepare(`INSERT INTO events(seq,entity_type,entity_id,project_id,operation_id,event_type,entity_revision,facts_json,occurred_at_ms)
      VALUES (?,'project',?,?,?,'board.updated',?,'{}',?)`).run(seq, projectId, projectId, operationId, revision, now);
    return String(seq);
  }).immediate();
}
