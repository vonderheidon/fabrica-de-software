import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { Value } from '@sinclair/typebox/value';
import {
  OperationId, ProjectImportProjectSelectionRequest, ProjectImportRequest, ProjectImportView, ProjectMapping,
  type ProjectConfiguration, type ProjectImportSetupCandidate, type ProjectImportStep, type ProjectImportStepName,
} from '#contracts';
import { serializeOperationReceipt } from './common-json.js';
import { digest, guarded, readConfiguration } from './configuration-reads.js';
import { insertRevision, registerProject } from './configuration-writes.js';
import { StorageError } from './errors.js';
import { OperationError, readOperation, type StoredOperation } from './operations.js';
import { assertDeletionPathsAvailable } from './project-deletion-barrier.js';
import { readSettings } from './settings.js';

export interface ProjectImportCommand { operationId: string; body: ProjectImportRequest }
/** Server-derived facts of an accepted import; storage never resolves paths or parses URLs. */
export interface ProjectImportPlan { projectsRoot: string; destination: string; repositoryUrl: string }
export interface ProjectImportAdvance {
  step: Exclude<ProjectImportStepName, 'setup'>;
  repositoryId?: string;
  baseBranch?: string;
  adopted?: boolean;
  createdDirectoryIdentity?: string;
}
export type ProjectImportCleanup = ProjectImportView['cleanup'];
export type ProjectImportBoardMode = 'create' | 'associate' | 'awaiting_choice';
export interface ProjectImportBoardUpdate {
  mode: ProjectImportBoardMode;
  boardId: string | null;
  boardOwnerId: string | null;
  boardName: string | null;
  candidates?: readonly ProjectImportSetupCandidate[];
}
export interface ProjectImportBoardSelectionCommand {
  importId: string;
  operationId: string;
  githubProjectId: string;
}
/** Internal worker view: everything the coordinator needs to continue from the durable step. */
export interface ProjectImportWork {
  id: string; operationId: string; name: string; repositoryUrl: string; repositoryId: string | null; baseBranch: string | null;
  projectsRoot: string; destination: string; step: ProjectImportStepName; state: ProjectImportView['state'];
  adopted: boolean; createdDirectoryIdentity: string | null; projectId: string | null; revision: number;
  setup: {
    filesDone: boolean;
    commitSha: string | null;
    labelsDone: boolean;
    boardMode: ProjectImportBoardMode | null;
    boardId: string | null;
    boardOwnerId: string | null;
    boardName: string | null;
    boardCandidates: ProjectImportSetupCandidate[];
  };
}

interface Row {
  id: string; operation_id: string; installation_id: string; account_id: string | null; project_id: string | null; name: string; repository_url: string;
  repository_id: string | null; base_branch: string | null; projects_root: string; destination: string; step: ProjectImportStepName;
  state: ProjectImportView['state']; adopted: number; created_directory_identity: string | null; cleanup: ProjectImportCleanup;
  diagnostic: string | null; revision: number; created_at_ms: number; updated_at_ms: number;
  setup_files_done: number; setup_commit_sha: string | null; setup_labels_done: number;
  setup_board_mode: ProjectImportBoardMode | null; setup_board_id: string | null;
  setup_board_owner_id: string | null; setup_board_name: string | null; setup_board_candidates_json: string;
}
const stepOrder = ['repository', 'reservation', 'clone', 'verification', 'registration', 'setup'] as const satisfies readonly ProjectImportStepName[];
const route = '/api/v1/projects/imports';

function hashCommand(command: ProjectImportCommand): string {
  if (!Value.Check(OperationId, command.operationId) || !Value.Check(ProjectImportRequest, command.body)) {
    throw new OperationError(400, 'IMPORT_COMMAND_INVALID', 'O cadastro por URL é inválido.');
  }
  return digest({ method: 'POST', route, body: command.body });
}
function event(db: Database.Database, id: string, type: string, explicitOperationId?: string): number | bigint {
  const row = db.prepare<[string], { operation_id: string; revision: number }>('SELECT operation_id,revision FROM project_imports WHERE id=?').get(id)!;
  return db.prepare("INSERT INTO events(entity_type,entity_id,operation_id,event_type,entity_revision,facts_json,occurred_at_ms) VALUES ('project_import',?,?,?,?,'{}',?)")
    .run(id, explicitOperationId ?? row.operation_id, type, row.revision, Date.now()).lastInsertRowid;
}
function readRow(db: Database.Database, id: string): Row | undefined {
  const s = readSettings(db);
  return db.prepare<[string, string, string | null], Row>('SELECT * FROM project_imports WHERE id=? AND installation_id=? AND account_id IS ?').get(id, s.installation_id, s.account_id);
}
function requireRow(db: Database.Database, id: string): Row {
  if (!Value.Check(OperationId, id)) throw new OperationError(400, 'IMPORT_ID_INVALID', 'O identificador do cadastro deve ser um UUID.');
  const row = readRow(db, id);
  if (!row) throw new OperationError(404, 'PROJECT_IMPORT_NOT_FOUND', 'Cadastro por URL não encontrado no contexto atual.');
  return row;
}
function steps(row: Row): ProjectImportStep[] {
  const current = stepOrder.indexOf(row.step);
  return stepOrder.map((step, index): ProjectImportStep => {
    const skipped = step === 'clone' && row.adopted === 1 && (index < current || row.state === 'completed');
    if (skipped) return { step, state: 'skipped' };
    if (row.state === 'completed' || index < current) return { step, state: 'confirmed' };
    if (index > current) return { step, state: 'not_started' };
    return { step, state: row.state === 'accepted' ? 'not_started' : row.state === 'failed' ? 'failed' : 'running' };
  });
}
function view(row: Row): ProjectImportView {
  const candidates = JSON.parse(row.setup_board_candidates_json) as ProjectImportSetupCandidate[];
  const value: ProjectImportView = {
    id: row.id, operation_id: row.operation_id, state: row.state, name: row.name, repository_url: row.repository_url,
    repository_id: row.repository_id, base_branch: row.base_branch, destination: row.destination, adopted: row.adopted === 1,
    steps: steps(row),
    setup: {
      files_done: row.setup_files_done === 1,
      commit_sha: row.setup_commit_sha,
      pending_push: row.setup_commit_sha !== null,
      labels_done: row.setup_labels_done === 1,
      board_mode: row.setup_board_mode,
      board_id: row.setup_board_id,
      board_candidates: candidates,
    },
    project_id: row.project_id, diagnostic: row.diagnostic, cleanup: row.cleanup, revision: row.revision,
    created_at_ms: row.created_at_ms, updated_at_ms: row.updated_at_ms,
  };
  if (!Value.Check(ProjectImportView, value)) throw new StorageError('OPERATION_DATA_INVALID');
  return value;
}
function sameFolder(column: string): string { return `rtrim(${column},'/')`; }

export function recoverProjectImport(db: Database.Database, command: ProjectImportCommand): StoredOperation | null {
  const hash = hashCommand(command); const settings = readSettings(db);
  const prior = db.prepare<[string], { request_hash: string; installation_id: string; account_id: string | null }>(
    'SELECT request_hash,installation_id,account_id FROM operation_requests WHERE operation_id=?').get(command.operationId);
  if (!prior) return null;
  if (prior.request_hash !== hash || prior.installation_id !== settings.installation_id || prior.account_id !== settings.account_id) {
    throw new OperationError(409, 'IDEMPOTENCY_CONFLICT', 'A operação conflita com um comando já aceito.');
  }
  const operation = readOperation(db, command.operationId);
  if (!operation) throw new StorageError('OPERATION_DATA_INVALID');
  return operation;
}

export interface ProjectImportAcceptance { created: boolean; operation: StoredOperation }
export function acceptProjectImport(db: Database.Database, command: ProjectImportCommand, plan: ProjectImportPlan): ProjectImportAcceptance {
  return guarded(() => db.transaction(() => {
    const prior = recoverProjectImport(db, command); if (prior) return { created: false, operation: prior };
    const settings = readSettings(db);
    if (!settings.projects_root || settings.projects_root !== plan.projectsRoot) {
      throw new OperationError(409, 'PROJECTS_ROOT_REQUIRED', 'Defina a Pasta dos projetos nas configurações antes de cadastrar por URL.',
        { recovery: 'Escolha a Pasta dos projetos e tente novamente.' });
    }
    assertDeletionPathsAvailable(db, [plan.destination]);
    const reserved = db.prepare<[string, string, string, string], { reason: string }>(
      `SELECT 'import' AS reason FROM project_imports WHERE destination=? COLLATE BINARY AND state IN ('accepted','running','awaiting_choice')
       UNION ALL SELECT 'creation' FROM project_creations WHERE destination=? COLLATE BINARY AND state<>'failed'
       UNION ALL SELECT 'project' FROM projects p JOIN project_revisions r ON r.id=p.current_revision_id AND r.project_id=p.id
         WHERE r.source_kind='local' AND ${sameFolder('r.source_location')}=${sameFolder('?')}
       UNION ALL SELECT 'project' FROM project_imports WHERE state='completed' AND ${sameFolder('destination')}=${sameFolder('?')} LIMIT 1`,
    ).get(plan.destination, plan.destination, plan.destination, plan.destination);
    if (reserved) throw new OperationError(409, 'IMPORT_DESTINATION_RESERVED', 'Esta pasta já está reservada por outro cadastro ou projeto.',
      { recovery: 'Escolha outro nome de pasta.' });
    const id = randomUUID(); const now = Date.now();
    db.prepare("INSERT INTO operation_requests(operation_id,installation_id,account_id,operation_kind,resource_type,resource_id,request_hash,expected_revision_json,receipt_json) VALUES (?,?,?,'project.import','project_import',?,?,'{}',NULL)")
      .run(command.operationId, settings.installation_id, settings.account_id, id, hashCommand(command));
    db.prepare(`INSERT INTO project_imports(id,operation_id,installation_id,account_id,name,repository_url,base_branch,projects_root,destination,step,state,created_at_ms,updated_at_ms)
      VALUES (?,?,?,?,?,?,?,?,?,'repository','accepted',?,?)`)
      .run(id, command.operationId, settings.installation_id, settings.account_id, command.body.name, plan.repositoryUrl, command.body.base_branch ?? null,
        plan.projectsRoot, plan.destination, now, now);
    const seq = event(db, id, 'project_import.accepted');
    db.prepare('UPDATE operation_requests SET receipt_json=? WHERE operation_id=?')
      .run(serializeOperationReceipt({ revision: 1, event_cursor: String(seq) }), command.operationId);
    return { created: true, operation: readOperation(db, command.operationId)! };
  }).immediate());
}

export function readProjectImport(db: Database.Database, id: string): ProjectImportView {
  return guarded(() => db.transaction(() => view(requireRow(db, id)))());
}
export function readProjectImportWork(db: Database.Database, id: string): ProjectImportWork {
  return guarded(() => db.transaction(() => {
    const r = requireRow(db, id);
    return {
      id: r.id, operationId: r.operation_id, name: r.name, repositoryUrl: r.repository_url, repositoryId: r.repository_id, baseBranch: r.base_branch,
      projectsRoot: r.projects_root, destination: r.destination, step: r.step, state: r.state, adopted: r.adopted === 1,
      createdDirectoryIdentity: r.created_directory_identity, projectId: r.project_id, revision: r.revision,
      setup: {
        filesDone: r.setup_files_done === 1,
        commitSha: r.setup_commit_sha,
        labelsDone: r.setup_labels_done === 1,
        boardMode: r.setup_board_mode,
        boardId: r.setup_board_id,
        boardOwnerId: r.setup_board_owner_id,
        boardName: r.setup_board_name,
        boardCandidates: JSON.parse(r.setup_board_candidates_json) as ProjectImportSetupCandidate[],
      },
    };
  })());
}
/** Accepted or running imports of the current installation and account, oldest first. */
export function resumableProjectImports(db: Database.Database): string[] {
  const s = readSettings(db);
  return db.prepare<[string, string | null], { id: string }>(
    "SELECT id FROM project_imports WHERE state IN ('accepted','running') AND installation_id=? AND account_id IS ? ORDER BY created_at_ms,id").all(s.installation_id, s.account_id)
    .map(row => row.id);
}

function activeRow(db: Database.Database, id: string, revision: number): Row {
  const row = requireRow(db, id);
  if (row.revision !== revision || (row.state !== 'accepted' && row.state !== 'running')) {
    throw new OperationError(409, 'IMPORT_REVISION_CONFLICT', 'O cadastro por URL mudou durante a execução.');
  }
  return row;
}
/** Records the step now running; earlier steps are implied confirmed (or skipped when adopted). One event per revision: `events(operation_id, entity_revision)` is unique. */
export function advanceProjectImport(db: Database.Database, id: string, revision: number, patch: ProjectImportAdvance): ProjectImportView {
  return guarded(() => db.transaction(() => {
    const row = activeRow(db, id, revision);
    const adopted = patch.adopted === undefined ? row.adopted : Number(patch.adopted);
    if (stepOrder.indexOf(patch.step) < stepOrder.indexOf(row.step) || (patch.createdDirectoryIdentity !== undefined && adopted === 1)) {
      throw new StorageError('OPERATION_DATA_INVALID');
    }
    const changed = db.prepare(`UPDATE project_imports SET step=?,state='running',repository_id=coalesce(?,repository_id),base_branch=coalesce(?,base_branch),
      adopted=?,created_directory_identity=coalesce(?,created_directory_identity),revision=revision+1,updated_at_ms=? WHERE id=? AND revision=?`)
      .run(patch.step, patch.repositoryId ?? null, patch.baseBranch ?? null, adopted, patch.createdDirectoryIdentity ?? null, Date.now(), id, revision);
    if (changed.changes !== 1) throw new OperationError(409, 'IMPORT_REVISION_CONFLICT', 'O cadastro por URL mudou durante a execução.');
    if (row.state !== 'running' || patch.step !== row.step) event(db, id, `project_import.${patch.step}.running`);
    return view(readRow(db, id)!);
  }).immediate());
}

export interface ProjectImportCompletion { source: ProjectConfiguration['source']; originNotes: readonly string[] }
/** Registers the project and moves the import into the durable setup step in one transaction. */
export function registerProjectImport(db: Database.Database, id: string, revision: number, completion: ProjectImportCompletion): ProjectImportView {
  return guarded(() => db.transaction(() => {
    const row = activeRow(db, id, revision);
    if (row.step !== 'registration' || row.state !== 'running' || !row.base_branch || !row.repository_id ||
        completion.source.kind !== 'local' || completion.source.repository_id !== row.repository_id) throw new StorageError('OPERATION_DATA_INVALID');
    const registration = registerProject(db, {
      operationId: randomUUID(), expectedRevision: undefined,
      body: { name: row.name, base_branch: row.base_branch, source: { kind: 'local', location: row.destination } },
      source: completion.source, originNotes: completion.originNotes,
    });
    const changed = db.prepare("UPDATE project_imports SET project_id=?,step='setup',state='running',diagnostic=NULL,revision=revision+1,updated_at_ms=? WHERE id=? AND revision=?")
      .run(registration.resource.id, Date.now(), id, revision);
    if (changed.changes !== 1) throw new OperationError(409, 'IMPORT_REVISION_CONFLICT', 'O cadastro por URL mudou durante a execução.');
    event(db, id, 'project_import.setup.running');
    return view(readRow(db, id)!);
  }).immediate());
}

export function recordProjectImportSetupFiles(db: Database.Database, id: string, revision: number, commitSha: string | null): ProjectImportView {
  return guarded(() => db.transaction(() => {
    if (commitSha !== null && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commitSha)) throw new StorageError('OPERATION_DATA_INVALID');
    const row = activeRow(db, id, revision);
    if (row.step !== 'setup' || row.state !== 'running' || !row.project_id) throw new StorageError('OPERATION_DATA_INVALID');
    const changed = db.prepare('UPDATE project_imports SET setup_files_done=1,setup_commit_sha=coalesce(setup_commit_sha,?),revision=revision+1,updated_at_ms=? WHERE id=? AND revision=?')
      .run(commitSha, Date.now(), id, revision);
    if (changed.changes !== 1) throw new OperationError(409, 'IMPORT_REVISION_CONFLICT', 'O cadastro por URL mudou durante a execução.');
    event(db, id, commitSha ? 'project_import.setup.committed' : 'project_import.setup.files_preserved');
    return view(readRow(db, id)!);
  }).immediate());
}

export function recordProjectImportSetupLabels(db: Database.Database, id: string, revision: number): ProjectImportView {
  return guarded(() => db.transaction(() => {
    const row = activeRow(db, id, revision);
    if (row.step !== 'setup' || row.state !== 'running' || !row.project_id) throw new StorageError('OPERATION_DATA_INVALID');
    const changed = db.prepare('UPDATE project_imports SET setup_labels_done=1,revision=revision+1,updated_at_ms=? WHERE id=? AND revision=?')
      .run(Date.now(), id, revision);
    if (changed.changes !== 1) throw new OperationError(409, 'IMPORT_REVISION_CONFLICT', 'O cadastro por URL mudou durante a execução.');
    event(db, id, 'project_import.setup.labels_done');
    return view(readRow(db, id)!);
  }).immediate());
}

export function recordProjectImportSetupBoard(db: Database.Database, id: string, revision: number, update: ProjectImportBoardUpdate): ProjectImportView {
  return guarded(() => db.transaction(() => {
    const row = activeRow(db, id, revision);
    if (row.step !== 'setup' || row.state !== 'running' || !row.project_id) throw new StorageError('OPERATION_DATA_INVALID');
    const nextState = update.mode === 'awaiting_choice' ? 'awaiting_choice' : 'running';
    const candidatesJson = update.candidates === undefined ? row.setup_board_candidates_json : JSON.stringify(update.candidates);
    const changed = db.prepare(`UPDATE project_imports SET state=?,setup_board_mode=?,setup_board_id=?,setup_board_owner_id=?,setup_board_name=?,
      setup_board_candidates_json=?,revision=revision+1,updated_at_ms=? WHERE id=? AND revision=?`)
      .run(nextState, update.mode, update.boardId, update.boardOwnerId, update.boardName, candidatesJson, Date.now(), id, revision);
    if (changed.changes !== 1) throw new OperationError(409, 'IMPORT_REVISION_CONFLICT', 'O cadastro por URL mudou durante a execução.');
    event(db, id, update.mode === 'awaiting_choice' ? 'project_import.setup.awaiting_choice' : 'project_import.setup.board_selected');
    return view(readRow(db, id)!);
  }).immediate());
}

export interface ProjectImportBoardSelectionAcceptance {
  created: boolean;
  operation: StoredOperation;
  importView: ProjectImportView;
}
export function selectProjectImportBoard(db: Database.Database, input: ProjectImportBoardSelectionCommand): ProjectImportBoardSelectionAcceptance {
  return guarded(() => db.transaction(() => {
    if (!Value.Check(OperationId, input.importId) || !Value.Check(OperationId, input.operationId) ||
        !Value.Check(ProjectImportProjectSelectionRequest, { github_project_id: input.githubProjectId })) {
      throw new OperationError(400, 'IMPORT_BOARD_CHOICE_INVALID', 'A seleção de Project é inválida.');
    }
    const selectionRoute = `/api/v1/projects/imports/${input.importId}/project`;
    const hash = digest({ method: 'POST', route: selectionRoute, body: { github_project_id: input.githubProjectId } });
    const settings = readSettings(db);
    const prior = db.prepare<[string], { request_hash: string; installation_id: string; account_id: string | null }>(
      'SELECT request_hash,installation_id,account_id FROM operation_requests WHERE operation_id=?').get(input.operationId);
    if (prior) {
      if (prior.request_hash !== hash || prior.installation_id !== settings.installation_id || prior.account_id !== settings.account_id) {
        throw new OperationError(409, 'IDEMPOTENCY_CONFLICT', 'A operação conflita com um comando já aceito.');
      }
      const operation = readOperation(db, input.operationId);
      if (!operation) throw new StorageError('OPERATION_DATA_INVALID');
      return { created: false, operation, importView: view(requireRow(db, input.importId)) };
    }
    const row = requireRow(db, input.importId);
    if (row.step !== 'setup' || row.state !== 'awaiting_choice' || row.setup_board_mode !== 'awaiting_choice') {
      throw new OperationError(409, 'IMPORT_BOARD_CHOICE_NOT_PENDING', 'Este cadastro não está aguardando a escolha de um Project.');
    }
    const candidates = JSON.parse(row.setup_board_candidates_json) as ProjectImportSetupCandidate[];
    const chosen = candidates.find(candidate => candidate.id === input.githubProjectId);
    if (!chosen) {
      throw new OperationError(400, 'IMPORT_BOARD_CHOICE_INVALID', 'O Project selecionado não está ligado ao repositório.');
    }
    const nextRevision = row.revision + 1;
    db.prepare("INSERT INTO operation_requests(operation_id,installation_id,account_id,operation_kind,resource_type,resource_id,request_hash,expected_revision_json,receipt_json) VALUES (?,?,?,'project.import.select_project','project_import',?,?,?,NULL)")
      .run(input.operationId, settings.installation_id, settings.account_id, input.importId, hash, JSON.stringify({ revision: row.revision }));
    const changed = db.prepare("UPDATE project_imports SET state='running',setup_board_mode='associate',setup_board_id=?,setup_board_owner_id=?,setup_board_name=?,revision=revision+1,updated_at_ms=? WHERE id=? AND revision=?")
      .run(chosen.id, chosen.owner_id, chosen.title, Date.now(), input.importId, row.revision);
    if (changed.changes !== 1) throw new OperationError(409, 'IMPORT_REVISION_CONFLICT', 'O cadastro por URL mudou durante a execução.');
    const seq = event(db, input.importId, 'project_import.setup.board_selected', input.operationId);
    db.prepare('UPDATE operation_requests SET receipt_json=? WHERE operation_id=?')
      .run(serializeOperationReceipt({ revision: nextRevision, event_cursor: String(seq) }), input.operationId);
    return { created: true, operation: readOperation(db, input.operationId)!, importView: view(readRow(db, input.importId)!) };
  }).immediate());
}

export function applyProjectGitHubMapping(db: Database.Database, projectId: string, githubProject: NonNullable<ProjectConfiguration['github_project']>): void {
  if (!Value.Check(ProjectMapping, githubProject) || new Set(Object.values(githubProject.status_option_ids)).size !== 5) {
    throw new OperationError(400, 'PROJECT_MAPPING_INVALID', 'O mapeamento do Project deve conter cinco opções distintas de Status.');
  }
  const current = readConfiguration(db, projectId);
  const { id: oldRevId, project_id: _projectId, revision: oldRevNum, created_at_ms: _created, ...rest } = current.configuration;
  const notes = JSON.parse(db.prepare<[string], { origin_notes_json: string }>('SELECT origin_notes_json FROM project_revisions WHERE id=?').get(oldRevId)?.origin_notes_json ?? '[]') as string[];
  const nextRevId = randomUUID();
  const nextRev = oldRevNum + 1;
  insertRevision(db, projectId, nextRevId, nextRev, { ...rest, github_project: githubProject }, notes);
  const updated = db.prepare('UPDATE projects SET current_revision_id=?,revision=revision+1,updated_at_ms=? WHERE id=? AND revision=?')
    .run(nextRevId, Date.now(), projectId, oldRevNum);
  if (updated.changes !== 1) throw new OperationError(412, 'REVISION_CONFLICT', 'Project changed.');
}

export function completeProjectImportSetup(db: Database.Database, id: string, revision: number, githubProject: NonNullable<ProjectConfiguration['github_project']> | null): ProjectImportView {
  return guarded(() => db.transaction(() => {
    const row = activeRow(db, id, revision);
    if (row.step !== 'setup' || row.state !== 'running' || !row.project_id) throw new StorageError('OPERATION_DATA_INVALID');
    if (githubProject !== null) applyProjectGitHubMapping(db, row.project_id, githubProject);
    const changed = db.prepare("UPDATE project_imports SET state='completed',diagnostic=NULL,setup_board_id=coalesce(?,setup_board_id),setup_board_owner_id=coalesce(?,setup_board_owner_id),revision=revision+1,updated_at_ms=? WHERE id=? AND revision=?")
      .run(githubProject?.id ?? null, githubProject?.owner_id ?? null, Date.now(), id, revision);
    if (changed.changes !== 1) throw new OperationError(409, 'IMPORT_REVISION_CONFLICT', 'O cadastro por URL mudou durante a execução.');
    event(db, id, 'project_import.completed');
    return view(readRow(db, id)!);
  }).immediate());
}

/** Registers the project and completes the import in one transaction (legacy direct completion helper). */
export function completeProjectImport(db: Database.Database, id: string, revision: number, completion: ProjectImportCompletion): ProjectImportView {
  return guarded(() => db.transaction(() => {
    const row = activeRow(db, id, revision);
    if (row.step !== 'registration' || row.state !== 'running' || !row.base_branch || !row.repository_id ||
        completion.source.kind !== 'local' || completion.source.repository_id !== row.repository_id) throw new StorageError('OPERATION_DATA_INVALID');
    const registration = registerProject(db, { operationId: randomUUID(), expectedRevision: undefined,
      body: { name: row.name, base_branch: row.base_branch, source: { kind: 'local', location: row.destination } },
      source: completion.source, originNotes: completion.originNotes });
    const changed = db.prepare("UPDATE project_imports SET project_id=?,step='setup',state='completed',diagnostic=NULL,revision=revision+1,updated_at_ms=? WHERE id=? AND revision=?")
      .run(registration.resource.id, Date.now(), id, revision);
    if (changed.changes !== 1) throw new OperationError(409, 'IMPORT_REVISION_CONFLICT', 'O cadastro por URL mudou durante a execução.');
    event(db, id, 'project_import.completed');
    return view(readRow(db, id)!);
  }).immediate());
}

/** `cleanup` records what happened to a folder this import created; adopted and pre-existing folders are never removed. */
export function failProjectImport(db: Database.Database, id: string, revision: number, diagnostic: string, cleanup: ProjectImportCleanup): ProjectImportView {
  return guarded(() => db.transaction(() => {
    if (!/^[A-Z0-9_]{1,128}$/.test(diagnostic)) throw new StorageError('OPERATION_DATA_INVALID');
    const row = activeRow(db, id, revision);
    const effectiveCleanup: ProjectImportCleanup = row.project_id !== null ? 'not_needed' : cleanup;
    const changed = db.prepare("UPDATE project_imports SET state='failed',diagnostic=?,cleanup=?,revision=revision+1,updated_at_ms=? WHERE id=? AND revision=?")
      .run(diagnostic, effectiveCleanup, Date.now(), id, revision);
    if (changed.changes !== 1) throw new OperationError(409, 'IMPORT_REVISION_CONFLICT', 'O cadastro por URL mudou durante a execução.');
    event(db, id, 'project_import.failed');
    return view(readRow(db, id)!);
  }).immediate());
}
