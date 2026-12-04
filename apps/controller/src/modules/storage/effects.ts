import { serializeOperationReceipt } from './common-json.js';
import { assertAttemptProjectAvailable } from './project-deletion-barrier.js';
import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { Value } from '@sinclair/typebox/value';
import { canFinishLocalCommit, EffectIdentity, EffectReceipt, EffectView, LocalCommitBlock, OperationId, type DeliveryMode, type CreationMode, type ScaffoldPlan } from '#contracts';
import { configurationETag, readSettingsView, digest, guarded } from './configuration-reads.js';
import { readSettings } from './settings.js';
import { readAttempt, readCapture } from './attempts.js';
import { assertPublicationEligible } from './publication.js';
import { OperationError } from './operations.js';
import { StorageError } from './errors.js';
import { authorizedMode } from './publication-modes.js';
import { readDeliveryTarget } from './delivery-targets.js';

export type EffectOrigin = { attemptId: string; creationId?: never; deliveryId?: string } | { creationId: string; attemptId?: never; deliveryId?: never };
export interface EffectIntent {
  origin: EffectOrigin; kind: EffectView['kind']; scopeKey: string; expectedIdentity: EffectIdentity;
  authorization: { accountId: string; mode: DeliveryMode | CreationMode; sourceOperationId: string };
}
function validateCreationEffect(db: Database.Database, creationId: string, kind: EffectView['kind'], identity: EffectIdentity, scope: string, authorization: EffectIntent['authorization']): void {
  const s = readSettings(db);
  const c = db.prepare<[string,string,string | null],{ operation_id: string; plan_hash: string; plan_json: string; state: string; baseline_sha: string | null; baseline_ref: string | null }>(
    'SELECT * FROM project_creations WHERE id=? AND installation_id=? AND account_id IS ?').get(creationId,s.installation_id,s.account_id);
  if (!c) throw new OperationError(404,'CREATION_NOT_FOUND','Creation not found in this account.');
  const p = JSON.parse(c.plan_json) as ScaffoldPlan; const r = p.input.remote;
  if (!r || !c.baseline_sha || c.baseline_ref !== `refs/heads/${p.input.baseBranch}` || !db.prepare("SELECT creation_id FROM creation_steps WHERE creation_id=? AND step='baseline' AND state='confirmed'").get(creationId) || !['pending','running','partial'].includes(c.state) || p.settingsETag !== configurationETag(readSettingsView(db)) ||
    p.account.id !== s.account_id || authorization.accountId !== p.account.id || authorization.sourceOperationId !== c.operation_id ||
    authorization.mode !== p.input.creationMode || identity.planHash !== c.plan_hash || scope !== creationId || identity.issueId !== undefined ||
    identity.ownerId !== r.ownerId || identity.repositoryOwner !== p.ownerLogin || identity.repositoryName !== r.name || identity.visibility !== r.visibility ||
    !['create_repository','associate_origin','baseline_push'].includes(kind)) throw new OperationError(409,'CREATION_AUTHORITY_CHANGED','The effect differs from the authorized creation plan.');
  if (kind === 'create_repository') {
    if (identity.repositoryId !== undefined || identity.marker !== `Factory-Creation:${p.installationId}:${creationId}:${c.plan_hash}`) throw new OperationError(409,'EFFECT_IDENTITY_CONFLICT','The repository intent differs from the plan.');
  } else {
    const remote = db.prepare<[string],{ receipt_json: string }>("SELECT receipt_json FROM effects WHERE creation_id=? AND kind='create_repository' AND state='confirmed'").get(creationId);
    const receipt = remote ? JSON.parse(remote.receipt_json) as EffectReceipt : null;
    if (!receipt || identity.repositoryId !== receipt.id || identity.commitSha !== c.baseline_sha || identity.branchRef !== c.baseline_ref) throw new OperationError(409,'REMOTE_IDENTITY_REQUIRED','Confirm the new repository and exact baseline first.');
    if (kind === 'baseline_push' && !db.prepare("SELECT operation_id FROM effects WHERE creation_id=? AND kind='associate_origin' AND state='confirmed'").get(creationId)) throw new OperationError(409,'PUSH_NOT_AUTHORIZED','Baseline publication requires a confirmed origin.');
  }
}
function explicitGrant(db: Database.Database, attemptId: string, deliveryId: string | null, operationId?: string): boolean {
  return Boolean(operationId && db.prepare("SELECT operation_id FROM publication_requests WHERE operation_id=? AND attempt_id=? AND delivery_id=? AND kind IN ('publication.complete','publication.authorize-upgrade') AND authorized_mode IN ('icr','commit','pr') AND state IN ('accepted','running')")
    .get(operationId,attemptId,deliveryId));
}
function validateAttemptEffect(db: Database.Database, attemptId: string, deliveryId: string | null, kind: EffectView['kind'], identity: EffectIdentity, sourceOperationId: string): void {
  assertAttemptProjectAvailable(db, attemptId);
  const a = readAttempt(db,attemptId); const capture = readCapture(db,attemptId);
  if (!['issue_comment','issue_body','project_status','local_commit','push','pull_request'].includes(kind)) throw new OperationError(409,'EFFECT_NOT_AUTHORIZED','Creation effects cannot originate in an attempt.');
  const explicit = explicitGrant(db,attemptId,deliveryId,sourceOperationId);
  if (identity.issueId !== capture.issue.id || identity.repositoryId !== capture.issue.repository.id ||
    (a.result && a.result !== 'delivered' && !(a.result === 'interrupted' && explicit)) || a.suspension || a.pendingQuestionId ||
    db.prepare('SELECT operation_id FROM cancellation_requests WHERE attempt_id=?').get(attemptId)) {
    throw new OperationError(409,'PUBLICATION_REVOKED','The effect is outside the current attempt authority.');
  }
  const mode = authorizedMode(db,attemptId);
  if (kind !== 'project_status') {
    if (!deliveryId) throw new OperationError(409,'EFFECT_IDENTITY_CONFLICT','The result comment requires an approved delivery.');
    assertPublicationEligible(db,attemptId,deliveryId,explicit);
    const d = db.prepare<[string],{ content_identity: string; base_sha: string }>('SELECT content_identity,base_sha FROM deliveries WHERE id=?').get(deliveryId);
    if (!d || identity.contentIdentity !== d.content_identity) throw new OperationError(409,'EFFECT_IDENTITY_CONFLICT','The effect must identify the approved tree.');
    if (kind === 'local_commit') {
      const target = identity.targetOperationId ? readDeliveryTarget(db,identity.targetOperationId) : null;
      if (mode === 'icr' || identity.parentSha !== (target?.local_identity.base_sha ?? d.base_sha) || identity.issueNumber !== capture.issue.number || !identity.commitTime ||
          (target ? target.attempt_id !== attemptId || target.delivery_id !== deliveryId || target.repository_id !== capture.issue.repository.id ||
            target.branch_ref !== identity.branchRef || target.local_identity.branch_kind !== identity.branchKind || target.task_type !== identity.taskType || target.task_description !== identity.taskDescription ||
            target.content_identity !== identity.contentIdentity || target.local_identity.base_sha !== identity.parentSha
            : identity.branchRef !== `refs/heads/factory/${capture.issue.number}/${attemptId}`)) {
        throw new OperationError(409,'EFFECT_IDENTITY_CONFLICT','O commit deve corresponder à versão, base e branch seladas do destino.');
      }
    }
    if (kind === 'issue_body' && (!identity.criterionIds?.length || new Set(identity.criterionIds).size !== identity.criterionIds.length ||
      !identity.criterionIds.every(criterionId => capture.criteria.some(c => c.id === criterionId)))) {
      throw new OperationError(409,'EFFECT_IDENTITY_CONFLICT','Only captured criteria can be checked in the issue body.');
    }
    if (kind === 'issue_comment' && mode === 'pr') throw new OperationError(409,'EFFECT_NOT_AUTHORIZED','PR mode records results in its pull request.');
    if (kind === 'issue_comment' && mode === 'commit' && !db.prepare("SELECT operation_id FROM effects WHERE attempt_id=? AND delivery_id=? AND kind='local_commit' AND state IN ('confirmed','not_applicable')").get(attemptId,deliveryId)) {
      throw new OperationError(409,'COMMIT_PENDING','The approved local commit must be resolved before the result comment.');
    }
    if (kind === 'push' || kind === 'pull_request') {
      const commit = db.prepare<[string,string],{ state: string; receipt_json: string | null }>("SELECT state,receipt_json FROM effects WHERE attempt_id=? AND delivery_id=? AND kind='local_commit'").get(attemptId,deliveryId);
      const sha = commit?.receipt_json ? (JSON.parse(commit.receipt_json) as { id: string }).id : undefined;
      const commitIdentity = commit ? db.prepare<[string,string],{ expected_identity_json: string }>('SELECT expected_identity_json FROM effects WHERE attempt_id=? AND delivery_id=? AND kind=\'local_commit\'').get(attemptId,deliveryId) : null;
      const priorIdentity = commitIdentity ? JSON.parse(commitIdentity.expected_identity_json) as EffectIdentity : null;
      const target = identity.targetOperationId ? readDeliveryTarget(db,identity.targetOperationId) : null;
      if (mode !== 'pr' || !explicit || !commit || !['confirmed','not_applicable'].includes(commit.state) ||
        identity.commitSha !== sha || identity.targetOperationId !== priorIdentity?.targetOperationId || identity.branchKind !== priorIdentity?.branchKind ||
        identity.branchRef !== (target?.branch_ref ?? `refs/heads/factory/${capture.issue.number}/${attemptId}`) ||
        (target && (target.attempt_id !== attemptId || target.delivery_id !== deliveryId || target.task_type !== identity.taskType || target.task_description !== identity.taskDescription)) ||
        identity.repositoryOwner !== capture.issue.repository.owner.login || identity.repositoryName !== capture.issue.repository.name ||
        identity.baseBranch !== capture.configuration.configuration.base_branch || identity.parentSha !== (target?.local_identity.base_sha ?? d.base_sha) || identity.parentSha !== priorIdentity?.parentSha) {
        throw new OperationError(409,'EFFECT_IDENTITY_CONFLICT','Remote publication requires the authorized repository, branch, base and confirmed commit.');
      }
      if (kind === 'pull_request' && !db.prepare("SELECT operation_id FROM effects WHERE attempt_id=? AND delivery_id=? AND kind='push' AND state IN ('confirmed','not_applicable')").get(attemptId,deliveryId)) throw new OperationError(409,'PUSH_PENDING','Confirm the exact remote ref and SHA before creating a pull request.');
    }
  } else {
    const mapping = capture.configuration.configuration.github_project;
    const stage = a.result === 'delivered' ? 'delivered' : ['reviewing','publishing'].includes(a.phase) ? 'in_review' : 'in_progress';
    if (!mapping || identity.projectId !== mapping.id || identity.fieldId !== mapping.status_field_id || identity.optionId !== mapping.status_option_ids[stage] ||
      identity.itemId !== capture.issue.memberships.find(m => m.projectId === mapping.id)?.itemId || a.result === 'interrupted') {
      throw new OperationError(409,'EFFECT_IDENTITY_CONFLICT','The Status effect does not represent the current factory stage.');
    }
  }
}
interface Row {
  operation_id: string; creation_id: string | null; attempt_id: string | null; delivery_id: string | null;
  kind: EffectView['kind']; scope_key: string; state: EffectView['state']; expected_identity_json: string;
  receipt_json: string | null; reason: string | null; revision: number; sent_at_ms: number | null; confirmed_at_ms: number | null;
  authorization_json: string;
}
/**
 * A blocked local commit keeps its bounded file list beside the reason code ("CODE\n{json}") in the existing text column;
 * every reader goes through this split so the code itself stays a plain identifier.
 */
export function splitEffectReason(stored: string | null): { code: string | null; blocked: LocalCommitBlock | null } {
  if (stored === null) return { code: null, blocked: null };
  const cut = stored.indexOf('\n');
  if (cut < 0) return { code: stored, blocked: null };
  const parsed: unknown = JSON.parse(stored.slice(cut + 1));
  if (!Value.Check(LocalCommitBlock, parsed)) throw new StorageError('OPERATION_DATA_INVALID');
  return { code: stored.slice(0, cut), blocked: parsed };
}
export function effectView(row: Row): EffectView {
  const receipt: unknown = row.receipt_json ? JSON.parse(row.receipt_json) : null;
  const value = { operationId: row.operation_id, attemptId: row.attempt_id, creationId: row.creation_id, deliveryId: row.delivery_id,
    kind: row.kind, scopeKey: row.scope_key, state: row.state, expectedIdentity: JSON.parse(row.expected_identity_json) as unknown,
    confirmedIdentity: receipt, receipt, reason: splitEffectReason(row.reason).code, authorized: true, revision: row.revision,
    sentAtMs: row.sent_at_ms, confirmedAtMs: row.confirmed_at_ms };
  if (!Value.Check(EffectView, value)) throw new StorageError('OPERATION_DATA_INVALID');
  return value;
}
export function readEffect(db: Database.Database, id: string): EffectView {
  const s = readSettings(db);
  const row = db.prepare<[string, string, string | null], Row>(`SELECT e.* FROM effects e JOIN operation_requests o ON o.operation_id=e.operation_id
    WHERE e.operation_id=? AND o.installation_id=? AND o.account_id IS ?`).get(id, s.installation_id, s.account_id);
  if (!row) throw new OperationError(404, 'EFFECT_NOT_FOUND', 'Effect not found in the current scope.');
  if (row.attempt_id) readAttempt(db, row.attempt_id);
  return effectView(row);
}
export function effectEvent(db: Database.Database, id: string, type: string, revision: number): void {
  const e = db.prepare<[string], Row>('SELECT * FROM effects WHERE operation_id=?').get(id);
  if (!e) throw new StorageError('OPERATION_DATA_INVALID');
  db.prepare(`INSERT INTO events(entity_type,entity_id,attempt_id,operation_id,event_type,entity_revision,facts_json,occurred_at_ms)
    VALUES ('effect',?,?,?,?,?,'{}',?)`).run(id, e.attempt_id, id, type, revision, Date.now());
  if (e.attempt_id) db.prepare('UPDATE attempts SET revision=revision+1,updated_at_ms=? WHERE id=?').run(Date.now(),e.attempt_id);
  if (e.creation_id) db.prepare('UPDATE project_creations SET revision=revision+1 WHERE id=?').run(e.creation_id);
}
export function recordEffectIntent(db: Database.Database, input: EffectIntent): EffectView {
  return guarded(() => db.transaction(() => {
    const s = readSettings(db); const { origin, authorization } = input;
    if (!Value.Check(EffectIdentity, input.expectedIdentity) || !Value.Check(OperationId, origin.attemptId ?? origin.creationId) ||
      !Value.Check(OperationId, authorization.sourceOperationId) || authorization.accountId !== s.account_id || !['icr','commit','pr','remote_push'].includes(authorization.mode) ||
      !['issue_comment','issue_body','project_status','local_commit','push','pull_request','create_repository','associate_origin','baseline_push'].includes(input.kind) || input.scopeKey.length < 1 || input.scopeKey.length > 4096 ||
      (['local_commit','push','pull_request'].includes(input.kind) && (input.scopeKey !== origin.deliveryId || !origin.attemptId)) ||
      (origin.attemptId !== undefined) === (origin.creationId !== undefined)) {
      throw new OperationError(400, 'EFFECT_INTENT_INVALID', 'The effect identity or authorization is invalid.');
    }
    if (origin.attemptId) {
      const a = readAttempt(db, origin.attemptId);
      const source = db.prepare(`SELECT operation_id FROM operation_requests WHERE operation_id=? AND account_id IS ? AND resource_id=?`).get(authorization.sourceOperationId, s.account_id, a.id);
      if (!source) throw new OperationError(409, 'EFFECT_AUTHORIZATION_INVALID', 'The effect requires a durable authorization for this attempt.');
      if (authorization.mode !== authorizedMode(db,a.id)) throw new OperationError(409,'EFFECT_AUTHORIZATION_INVALID','The effect mode differs from the durable authorization.');
      validateAttemptEffect(db,a.id,origin.deliveryId ?? null,input.kind,input.expectedIdentity,authorization.sourceOperationId);
      if (a.suspension) throw new OperationError(409, 'PUBLICATION_BLOCKED', 'The attempt is suspended.');
    } else {
      validateCreationEffect(db,origin.creationId!,input.kind,input.expectedIdentity,input.scopeKey,authorization);
    }
    const prior = db.prepare<[string | null, string | null, string, string], Row>('SELECT * FROM effects WHERE attempt_id IS ? AND creation_id IS ? AND kind=? AND scope_key=?')
      .get(origin.attemptId ?? null, origin.creationId ?? null, input.kind, input.scopeKey);
    if (prior) {
      if (digest(JSON.parse(prior.expected_identity_json) as unknown) !== digest(input.expectedIdentity) || prior.delivery_id !== (origin.deliveryId ?? null)) {
        throw new OperationError(409, 'EFFECT_IDENTITY_CONFLICT', 'The effect scope already has a different identity.');
      }
      return readEffect(db, prior.operation_id);
    }
    const id = randomUUID(); const next = db.prepare<[],{ seq: number }>(`SELECT max(coalesce((SELECT max(seq) FROM events),0),coalesce((SELECT seq FROM sqlite_sequence WHERE name='events'),0))+1 AS seq`).get()!.seq;
    const receipt = { revision: 1, event_cursor: String(next) };
    db.prepare(`INSERT INTO operation_requests(operation_id,installation_id,account_id,operation_kind,resource_type,resource_id,request_hash,expected_revision_json,receipt_json)
      VALUES (?,?,?,'effect.execute','effect',?,?,'{}',?)`).run(id, s.installation_id, s.account_id, id, digest(input), serializeOperationReceipt(receipt));
    db.prepare(`INSERT INTO effects(operation_id,creation_id,attempt_id,delivery_id,kind,scope_key,authorization_json,expected_identity_json,state,created_at_ms)
      VALUES (?,?,?,?,?,?,?,?,'not_started',?)`).run(id, origin.creationId ?? null, origin.attemptId ?? null, origin.deliveryId ?? null, input.kind, input.scopeKey,
      JSON.stringify(authorization), JSON.stringify(input.expectedIdentity), Date.now());
    effectEvent(db, id, 'effect.intended', 1); return readEffect(db, id);
  }).immediate());
}
export function assertEffectAuthorized(db: Database.Database,id: string,sourceOperationId: string): void {
  const e = readEffect(db,id);
  if (e.state !== 'running') throw new OperationError(409,'EFFECT_AUTHORIZATION_INVALID','The effect is no longer authorized for sending.');
  if (e.creationId) {
    const row = db.prepare<[string],{ authorization_json: string }>('SELECT authorization_json FROM effects WHERE operation_id=?').get(id)!;
    const authorization = JSON.parse(row.authorization_json) as EffectIntent['authorization'];
    if (sourceOperationId !== authorization.sourceOperationId) throw new OperationError(409,'EFFECT_AUTHORIZATION_INVALID','Creation authorization changed.');
    validateCreationEffect(db,e.creationId,e.kind,e.expectedIdentity,e.scopeKey,authorization); return;
  }
  if (!e.attemptId) throw new OperationError(409,'EFFECT_AUTHORIZATION_INVALID','The effect origin is missing.');
  validateAttemptEffect(db,e.attemptId,e.deliveryId,e.kind,e.expectedIdentity,sourceOperationId);
  if (db.prepare("SELECT operation_id FROM effects WHERE attempt_id=? AND operation_id<>? AND state IN ('running','unknown')").get(e.attemptId,id)) throw new OperationError(409,'EFFECT_UNRESOLVED','Another effect requires reconciliation.');
}
export function claimEffect(db: Database.Database, id: string, revision: number, sourceOperationId?: string): boolean {
  return guarded(() => db.transaction(() => {
    const e = readEffect(db, id);
    if (e.revision !== revision || !['not_started','failed_known'].includes(e.state)) return false;
    if (e.attemptId) {
      const source = db.prepare<[string],{ authorization_json: string }>('SELECT authorization_json FROM effects WHERE operation_id=?').get(id)!;
      const authorization = JSON.parse(source.authorization_json) as EffectIntent['authorization'];
      validateAttemptEffect(db,e.attemptId,e.deliveryId,e.kind,e.expectedIdentity,sourceOperationId ?? authorization.sourceOperationId);
      if (db.prepare("SELECT operation_id FROM effects WHERE attempt_id=? AND operation_id<>? AND state IN ('running','unknown')").get(e.attemptId, id)) {
        throw new OperationError(409, 'EFFECT_UNRESOLVED', 'Reconcile the previous unknown effect before sending another.');
      }
    } else if (e.creationId) {
      const row = db.prepare<[string],{ authorization_json: string }>('SELECT authorization_json FROM effects WHERE operation_id=?').get(id)!;
      validateCreationEffect(db,e.creationId,e.kind,e.expectedIdentity,e.scopeKey,JSON.parse(row.authorization_json) as EffectIntent['authorization']);
      if (db.prepare("SELECT operation_id FROM effects WHERE creation_id=? AND operation_id<>? AND state IN ('running','unknown')").get(e.creationId,id)) throw new OperationError(409,'EFFECT_UNRESOLVED','Reconcile the previous creation effect first.');
    }
    db.prepare("UPDATE effects SET state='running',sent_at_ms=?,reason=NULL,revision=revision+1 WHERE operation_id=? AND revision=?").run(Date.now(), id, revision);
    effectEvent(db, id, 'effect.sent', revision + 1); return true;
  }).immediate());
}
export function finishEffect(db: Database.Database, id: string, revision: number, state: 'confirmed' | 'failed_known' | 'unknown' | 'not_applicable', receipt: EffectReceipt | null, reason: string | null, blocked?: LocalCommitBlock): void {
  guarded(() => db.transaction(() => {
    const e = readEffect(db, id);
    if (e.state === 'confirmed' || e.state === 'not_applicable') return;
    const observedLocalCommit = e.state === 'unknown' && e.kind === 'local_commit' && canFinishLocalCommit(e.state, state, reason);
    // A complete readback that still shows the previous option proves an unconfirmed Status write was not applied.
    const observedUnchangedStatus = e.state === 'unknown' && e.kind === 'project_status' && state === 'failed_known' && reason === 'STATUS_NOT_OBSERVED';
    if (e.revision !== revision || !['running','unknown'].includes(e.state) ||
        (e.state === 'unknown' && !['confirmed','not_applicable'].includes(state) && !observedLocalCommit && !observedUnchangedStatus)) {
      throw new OperationError(409, 'EFFECT_REVISION_CONFLICT', 'The effect changed during observation.');
    }
    if ((state === 'confirmed') !== (receipt !== null) || (receipt && !Value.Check(EffectReceipt, receipt)) || (reason !== null && !/^[A-Z0-9_]{1,128}$/.test(reason)) ||
      (blocked !== undefined && (e.kind !== 'local_commit' || !['failed_known','unknown'].includes(state) || reason === null || !Value.Check(LocalCommitBlock, blocked)))) {
      throw new OperationError(400, 'EFFECT_RECEIPT_INVALID', 'The effect receipt is invalid.');
    }
    if (receipt && e.kind === 'project_status' && (receipt.id !== e.expectedIdentity.itemId || receipt.optionId !== e.expectedIdentity.optionId)) {
      throw new OperationError(409, 'EFFECT_RECEIPT_INVALID', 'The Status receipt does not match the intended item and option.');
    }
    if (receipt && e.creationId) {
      const i = e.expectedIdentity;
      if (receipt.ownerId !== i.ownerId || receipt.repositoryName !== i.repositoryName || receipt.visibility !== i.visibility ||
        receipt.operationId !== e.operationId || (e.kind !== 'create_repository' && (receipt.repositoryId !== i.repositoryId || receipt.commitSha !== i.commitSha || receipt.branchRef !== i.branchRef || receipt.id !== (e.kind === 'baseline_push' ? i.commitSha : i.repositoryId))) ||
        (e.kind === 'create_repository' && (receipt.repositoryId !== receipt.id || receipt.url !== `https://github.com/${i.repositoryOwner}/${i.repositoryName}`))) throw new OperationError(409,'EFFECT_RECEIPT_INVALID','The creation receipt differs from its durable identity.');
    }
    if (e.kind === 'local_commit' && receipt && (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(receipt.id) ||
      receipt.contentIdentity !== e.expectedIdentity.contentIdentity || receipt.parentSha !== e.expectedIdentity.parentSha ||
      receipt.branchRef !== e.expectedIdentity.branchRef || receipt.operationId !== e.operationId || receipt.targetOperationId !== e.expectedIdentity.targetOperationId ||
      receipt.taskType !== e.expectedIdentity.taskType || receipt.taskDescription !== e.expectedIdentity.taskDescription)) {
      throw new OperationError(409,'EFFECT_RECEIPT_INVALID','The commit receipt differs from its durable identity.');
    }
    if (receipt && (e.kind === 'push' || e.kind === 'pull_request') && (receipt.commitSha !== e.expectedIdentity.commitSha || receipt.branchRef !== e.expectedIdentity.branchRef || receipt.repositoryId !== e.expectedIdentity.repositoryId ||
      receipt.targetOperationId !== e.expectedIdentity.targetOperationId || (e.kind === 'push' && receipt.id !== e.expectedIdentity.commitSha) ||
      (e.kind === 'pull_request' && receipt.baseBranch !== e.expectedIdentity.baseBranch))) {
      throw new OperationError(409,'EFFECT_RECEIPT_INVALID','The remote receipt differs from its durable repository, ref, SHA or base.');
    }
    if (receipt && e.kind === 'issue_body' && receipt.id !== e.expectedIdentity.issueId) {
      throw new OperationError(409,'EFFECT_RECEIPT_INVALID','The issue body receipt does not match the intended issue.');
    }
    // An unconfirmed comment or Status of an ended attempt may be closed without a receipt; it is never sent again.
    const released = e.state === 'unknown' && (e.kind === 'issue_comment' && reason === 'COMMENT_NOT_OBSERVED' ||
      e.kind === 'project_status' && reason === 'STATUS_SUPERSEDED') && e.attemptId !== null && readAttempt(db,e.attemptId).result !== null;
    // An unobserved check mark is terminal and non-blocking: the body is never edited again for this delivery.
    if (state === 'not_applicable' && !released && !(e.kind === 'issue_body' && reason === 'CRITERIA_NOT_MARKED') && (!['local_commit','push','pull_request'].includes(e.kind) || reason !== 'APPROVED_NO_DELTA' ||
      db.prepare<[string],{ has_delta: number }>('SELECT has_delta FROM deliveries WHERE id=?').get(e.deliveryId!)?.has_delta !== 0)) {
      throw new OperationError(409,'EFFECT_RECEIPT_INVALID','Only a verified approved delivery without changes skips its local commit.');
    }
    // A late confirmation records a remote fact even after cancellation. It never restores attempt authority.
    const storedReason = blocked && reason ? `${reason}\n${JSON.stringify(blocked)}` : reason;
    const receiptJson = receipt ? JSON.stringify(receipt) : null;
    const confirmedAt = state === 'confirmed' ? Date.now() : null;
    // Keeping `state` out of SET when staying `unknown` updates the observed block diagnostic without violating the state-change trigger.
    if (e.state === 'unknown' && state === 'unknown') {
      db.prepare('UPDATE effects SET receipt_json=?,reason=?,confirmed_at_ms=?,revision=revision+1 WHERE operation_id=? AND revision=?')
        .run(receiptJson, storedReason, confirmedAt, id, revision);
    } else {
      db.prepare('UPDATE effects SET state=?,receipt_json=?,reason=?,confirmed_at_ms=?,revision=revision+1 WHERE operation_id=? AND revision=?')
        .run(state, receiptJson, storedReason, confirmedAt, id, revision);
    }
    effectEvent(db, id, `effect.${state}`, revision + 1);
    if (state === 'confirmed' && e.kind === 'project_status' && e.attemptId) {
      const superseded = db.prepare<[string,string],{ operation_id: string; revision: number }>(`SELECT operation_id,revision FROM effects WHERE attempt_id=? AND kind='project_status'
        AND state IN ('not_started','failed_known') AND rowid<(SELECT rowid FROM effects WHERE operation_id=?)`).all(e.attemptId,id);
      for (const prior of superseded) {
        // A later confirmed stage makes an earlier failed projection inapplicable; its diagnostic and history remain.
        db.prepare("UPDATE effects SET state='not_applicable',revision=revision+1 WHERE operation_id=?").run(prior.operation_id);
        effectEvent(db,prior.operation_id,'effect.stage-superseded',prior.revision+1);
      }
    }
  }).immediate());
}
