import type Database from 'better-sqlite3';
import { Value } from '@sinclair/typebox/value';
import { DeliveryBranchOverride, GitHubId, IssueSettingsInput, OperationId, type IssueSettingsRecord } from '#contracts';
import { serializeOperationReceipt } from './common-json.js';
import { digest, guarded, readProject } from './configuration-reads.js';
import { OperationError, readOperation, type StoredOperation } from './operations.js';
import { assertProjectAvailable } from './project-deletion-barrier.js';
import { assertIssueSettingsProfileRoles } from './profile-integrity.js';
import { readSettings } from './settings.js';
import { StorageError } from './errors.js';
import { nextEventSeq } from './event-sequence.js';

interface Row {
  delivery_mode: 'icr' | 'commit' | 'pr' | null;
  implementer_profile_id: string | null;
  reviewer_profile_id: string | null;
  delivery_branch_json: string | null;
  guidance: string;
  revision: number;
  created_at_ms: number;
  updated_at_ms: number;
}
export interface StoredIssueSettings { saved: IssueSettingsRecord | null; etag: string }
export type IssueSettingsCommand = { operationId: string; expectedRevision: string | undefined; projectId: string; issueId: string; issueNumber?: number } & (
  { kind: 'issue_settings.save'; body: IssueSettingsInput } | { kind: 'issue_settings.delete' });

const columns = 'delivery_mode,implementer_profile_id,reviewer_profile_id,delivery_branch_json,guidance,revision,created_at_ms,updated_at_ms';
const rowOf = (db: Database.Database, projectId: string, issueId: string): Row | undefined =>
  db.prepare<[string, string], Row>(`SELECT ${columns} FROM issue_settings WHERE project_id=? AND issue_id=?`).get(projectId, issueId);

/** The ETag changes with every revision and with a delete-and-recreate; an issue without settings has a stable one. */
function etagOf(db: Database.Database, projectId: string, issueId: string, row: Row | undefined): string {
  const settings = readSettings(db);
  return `"${digest([settings.installation_id, projectId, issueId, row?.revision ?? 0, row?.created_at_ms ?? 0])}"`;
}
function recordOf(row: Row): IssueSettingsRecord {
  let deliveryBranch: unknown = null;
  if (row.delivery_branch_json !== null) {
    try { deliveryBranch = JSON.parse(row.delivery_branch_json); } catch (error) { throw new StorageError('PROJECT_DATA_INVALID', { cause: error }); }
    if (!Value.Check(DeliveryBranchOverride, deliveryBranch)) throw new StorageError('PROJECT_DATA_INVALID');
  }
  return { delivery_mode: row.delivery_mode, implementer_profile_id: row.implementer_profile_id, reviewer_profile_id: row.reviewer_profile_id,
    delivery_branch: deliveryBranch as IssueSettingsRecord['delivery_branch'], guidance: row.guidance, revision: row.revision, updated_at_ms: row.updated_at_ms };
}

export function readIssueSettings(db: Database.Database, projectId: string, issueId: string): StoredIssueSettings {
  return guarded(() => db.transaction(() => {
    readProject(db, projectId);
    const row = rowOf(db, projectId, issueId);
    return { saved: row ? recordOf(row) : null, etag: etagOf(db, projectId, issueId, row) };
  })());
}

/** Issues of the project with saved settings: the `⚙ ajustada` seal. */
export function listAdjustedIssues(db: Database.Database, projectId: string): Set<string> {
  return new Set(db.prepare<[string], { issue_id: string }>('SELECT issue_id FROM issue_settings WHERE project_id=?').all(projectId).map(row => row.issue_id));
}

export interface ProfileState { id: string; name: string; deleted: boolean }
export function readProfileStates(db: Database.Database, ids: readonly string[]): ProfileState[] {
  return ids.flatMap(id => {
    const row = db.prepare<[string], { name: string; deleted_at_ms: number | null }>('SELECT name,deleted_at_ms FROM execution_profiles WHERE id=?').get(id);
    return row ? [{ id, name: row.name, deleted: row.deleted_at_ms !== null }] : [];
  });
}

function commandHash(command: IssueSettingsCommand): string {
  const save = command.kind === 'issue_settings.save';
  if (!Value.Check(OperationId, command.operationId) || !Value.Check(OperationId, command.projectId) || !Value.Check(GitHubId, command.issueId) ||
      (save && !Value.Check(IssueSettingsInput, command.body)) ||
      (command.expectedRevision !== undefined && (typeof command.expectedRevision !== 'string' || command.expectedRevision.length > 256))) {
    throw new OperationError(400, 'COMMAND_INVALID', 'Os ajustes da issue são inválidos.');
  }
  return digest({ method: save ? 'PUT' : 'DELETE', route: `/api/v1/projects/${command.projectId}/issues/${command.issueId}/settings`,
    body: save ? command.body : null, expectedRevision: command.expectedRevision ?? null });
}

/**
 * `PUT`/`DELETE …/issues/:i/settings`. Idempotent by Idempotency-Key; `If-Match` is the ETag of the settings (an issue without
 * settings has one too, so two first saves cannot both win). Deleting settings that do not exist is a successful no-op.
 */
export function changeIssueSettings(db: Database.Database, command: IssueSettingsCommand): StoredOperation {
  return guarded(() => db.transaction(() => {
    const hash = commandHash(command);
    const settings = readSettings(db);
    const existing = db.prepare<[string], { request_hash: string; installation_id: string; account_id: string | null; operation_kind: string; resource_id: string }>(
      'SELECT request_hash,installation_id,account_id,operation_kind,resource_id FROM operation_requests WHERE operation_id=?').get(command.operationId);
    if (existing) {
      if (existing.request_hash !== hash || existing.installation_id !== settings.installation_id || existing.account_id !== settings.account_id ||
          existing.operation_kind !== command.kind || existing.resource_id !== command.projectId) {
        throw new OperationError(409, 'IDEMPOTENCY_CONFLICT', 'The operation conflicts with an accepted command.');
      }
      const recovered = readOperation(db, command.operationId);
      if (!recovered?.receipt) throw new StorageError('OPERATION_DATA_INVALID');
      return recovered;
    }
    readProject(db, command.projectId);
    assertProjectAvailable(db, command.projectId);
    if (command.expectedRevision === undefined) throw new OperationError(428, 'PRECONDITION_REQUIRED', 'If-Match is required.');
    const previous = rowOf(db, command.projectId, command.issueId);
    if (command.expectedRevision !== etagOf(db, command.projectId, command.issueId, previous)) {
      throw new OperationError(409, 'REVISION_CONFLICT', 'Os ajustes desta issue mudaram. Reabra a issue para ver os ajustes atuais.', {
        recovery: 'Reabra o modal da issue e salve de novo a partir dos ajustes atuais.' });
    }
    const now = Date.now();
    let revision = previous?.revision ?? 1;
    if (command.kind === 'issue_settings.save') {
      assertIssueSettingsProfileRoles(db, command.body);
      const body = command.body;
      const branch = body.delivery_branch === null ? null : JSON.stringify(body.delivery_branch);
      if (previous) {
        revision = previous.revision + 1;
        const changed = db.prepare(`UPDATE issue_settings SET delivery_mode=?,implementer_profile_id=?,reviewer_profile_id=?,delivery_branch_json=?,guidance=?,revision=?,updated_at_ms=?
          WHERE project_id=? AND issue_id=? AND revision=?`).run(body.delivery_mode, body.implementer_profile_id, body.reviewer_profile_id, branch, body.guidance, revision, Math.max(now, previous.created_at_ms),
          command.projectId, command.issueId, previous.revision);
        if (changed.changes !== 1) throw new OperationError(409, 'REVISION_CONFLICT', 'Os ajustes desta issue mudaram.');
      } else {
        revision = 1;
        db.prepare(`INSERT INTO issue_settings(project_id,issue_id,delivery_mode,implementer_profile_id,reviewer_profile_id,delivery_branch_json,guidance,revision,created_at_ms,updated_at_ms)
          VALUES (?,?,?,?,?,?,?,1,?,?)`).run(command.projectId, command.issueId, body.delivery_mode, body.implementer_profile_id, body.reviewer_profile_id, branch, body.guidance, now, now);
      }
    } else if (previous) {
      db.prepare('DELETE FROM issue_settings WHERE project_id=? AND issue_id=?').run(command.projectId, command.issueId);
    }
    const seq = nextEventSeq(db);
    const receipt = { revision, event_cursor: String(seq) };
    db.prepare(`INSERT INTO operation_requests(operation_id,installation_id,account_id,operation_kind,resource_type,resource_id,request_hash,expected_revision_json,receipt_json,command_target_json)
      VALUES (?,?,?,?,'project',?,?,?,?,?)`).run(command.operationId, settings.installation_id, settings.account_id, command.kind, command.projectId, hash,
      JSON.stringify({ etag: command.expectedRevision }), serializeOperationReceipt(receipt),
      command.issueNumber === undefined ? null : JSON.stringify({ issue_id: command.issueId, issue_number: command.issueNumber }));
    db.prepare(`INSERT INTO events(seq,entity_type,entity_id,project_id,operation_id,event_type,entity_revision,facts_json,occurred_at_ms)
      VALUES (?,'project',?,?,?,'issue.settings-updated',?,'{}',?)`).run(seq, command.projectId, command.projectId, command.operationId, revision, now);
    const operation = readOperation(db, command.operationId);
    if (!operation?.receipt) throw new StorageError('OPERATION_DATA_INVALID');
    return operation;
  }).immediate());
}

export interface IssueHistory {
  id: string; active: boolean; result: 'delivered' | 'rejected' | 'failed' | 'cancelled' | 'interrupted' | null;
  number: number | null; title: string | null; url: string | null; updatedAtMs: number;
}
/** The latest attempt of the issue in the project for the current account: the modal's "última tentativa", and the only thing known about an issue that left the Board. */
export function readIssueHistory(db: Database.Database, projectId: string, issueId: string): IssueHistory | null {
  const row = db.prepare<[string | null, string, string], { id: string; result: IssueHistory['result']; issue_number: number | null; issue_title: string | null; url: string | null; updated_at_ms: number }>(
    `SELECT id,result,issue_number,issue_title,json_extract(capture_json,'$.issue.url') AS url,updated_at_ms FROM attempts
     WHERE account_id IS ? AND project_id=? AND issue_id=? ORDER BY rowid DESC LIMIT 1`).get(readSettings(db).account_id, projectId, issueId);
  return row ? { id: row.id, active: row.result === null, result: row.result, number: row.issue_number, title: row.issue_title, url: typeof row.url === 'string' ? row.url : null, updatedAtMs: row.updated_at_ms } : null;
}

/** "Trocar perfil" of a human decision: the chosen profile becomes the issue's setting for that role (the rest of the settings is kept). */
export function chooseIssueProfile(db: Database.Database, projectId: string, issueId: string, role: 'implementer' | 'reviewer', profileId: string): void {
  const column = role === 'implementer' ? 'implementer_profile_id' : 'reviewer_profile_id';
  const now = Date.now();
  const previous = rowOf(db, projectId, issueId);
  if (previous) {
    db.prepare(`UPDATE issue_settings SET ${column}=?,revision=revision+1,updated_at_ms=? WHERE project_id=? AND issue_id=?`).run(profileId, Math.max(now, previous.created_at_ms), projectId, issueId);
  } else {
    db.prepare(`INSERT INTO issue_settings(project_id,issue_id,${column},guidance,revision,created_at_ms,updated_at_ms) VALUES (?,?,?,'',1,?,?)`).run(projectId, issueId, profileId, now, now);
  }
}
