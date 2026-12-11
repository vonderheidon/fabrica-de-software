import { createHash, randomUUID } from 'node:crypto';
import type {
  CreationBoardOperation, CreationBoardOperationKind, ProjectConfiguration, ProjectImportSetupCandidate,
} from '#contracts';
import type { GitHub, GitHubBeforeSendContext } from '../github/index.js';

export type SetupBoardMode = 'create' | 'associate' | 'awaiting_choice';

export interface BoardSetupSelection {
  mode: SetupBoardMode;
  boardId: string | null;
  boardOwnerId: string | null;
  boardName: string | null;
  candidates: readonly ProjectImportSetupCandidate[];
}

export interface BoardSetupOperationsStore {
  list(): CreationBoardOperation[];
  recordIntent(input: {
    operationId: string;
    kind: CreationBoardOperationKind;
    scopeKey: string;
    authorization: CreationBoardOperation['authorization'];
    expectedIdentity: CreationBoardOperation['expected_identity'];
  }): CreationBoardOperation;
  claim(operationId: string, revision: number): CreationBoardOperation | null;
  markSent(operationId: string, revision: number): CreationBoardOperation;
  finish(
    operationId: string,
    revision: number,
    state: 'confirmed' | 'failed_known' | 'unknown',
    receipt: NonNullable<CreationBoardOperation['receipt']> | null,
    reason: string | null,
  ): CreationBoardOperation;
}

export interface BoardSetupInput {
  github: Pick<GitHub, 'listRepositoryProjects' | 'createBoardOperation' | 'reconcileBoardOperation'>;
  scopeId: string;
  sourceOperationId: string;
  repositoryId: string;
  accountId: string;
  repoOwnerId: string;
  repoName: string;
  visibility: 'private' | 'public';
  defaultBoardName: string;
  markerPrefix: string;
  initialSelection: {
    mode: SetupBoardMode | null;
    boardId: string | null;
    boardOwnerId: string | null;
    boardName: string | null;
    candidates: readonly ProjectImportSetupCandidate[];
  };
  recordSelection: (selection: BoardSetupSelection) => void;
  operations: BoardSetupOperationsStore;
  authorize: (context?: GitHubBeforeSendContext) => Promise<void>;
  isClosing: () => boolean;
  fail: (code: string) => never;
}

export type BoardSetupOutcome =
  | { status: 'awaiting_choice'; candidates: ProjectImportSetupCandidate[] }
  | { status: 'interrupted' }
  | {
    status: 'configured';
    mode: 'create' | 'associate';
    boardId: string;
    githubProject: NonNullable<ProjectConfiguration['github_project']>;
  };

/** Maps open repository projects to candidates, letting 0 create, 1 associate, and >1 await choice. */
export async function inspectRepositoryBoardChoice(
  github: Pick<GitHub, 'listRepositoryProjects'>,
  repositoryId: string,
): Promise<{ ok: true; mode: SetupBoardMode; candidates: ProjectImportSetupCandidate[] } | { ok: false }> {
  const listed = await github.listRepositoryProjects(repositoryId);
  if (listed.state !== 'complete' || !listed.data) return { ok: false };
  const openProjects = listed.data.filter(project => !project.closed);
  const candidates: ProjectImportSetupCandidate[] = openProjects.map(project => ({
    id: project.id, number: project.number, title: project.title, url: project.url,
    owner_id: project.owner.id, owner_login: project.owner.login,
  }));
  const mode: SetupBoardMode = openProjects.length === 0 ? 'create' : openProjects.length === 1 ? 'associate' : 'awaiting_choice';
  return { ok: true, mode, candidates };
}

/** Shared Project discovery and Kanban board setup routine used by clone setup and Configurar fluxo. */
export async function executeBoardSetup(input: BoardSetupInput): Promise<BoardSetupOutcome> {
  const { github, scopeId, sourceOperationId, repositoryId, accountId, repoOwnerId, repoName, visibility, defaultBoardName, markerPrefix, authorize, isClosing, fail, operations } = input;
  let selection: BoardSetupInput['initialSelection'] = input.initialSelection;

  if (!selection.mode) {
    const inspected = await inspectRepositoryBoardChoice(github, repositoryId);
    if (!inspected.ok) return fail('IMPORT_BOARD_UNAVAILABLE');
    if (isClosing()) return { status: 'interrupted' };
    if (inspected.mode === 'create') {
      const next: BoardSetupSelection = { mode: 'create', boardId: null, boardOwnerId: repoOwnerId, boardName: defaultBoardName, candidates: [] };
      selection = next;
      input.recordSelection(next);
    } else if (inspected.mode === 'associate') {
      const single = inspected.candidates[0]!;
      const next: BoardSetupSelection = { mode: 'associate', boardId: single.id, boardOwnerId: single.owner_id, boardName: single.title, candidates: inspected.candidates };
      selection = next;
      input.recordSelection(next);
    } else {
      const next: BoardSetupSelection = { mode: 'awaiting_choice', boardId: null, boardOwnerId: null, boardName: null, candidates: inspected.candidates };
      selection = next;
      input.recordSelection(next);
      return { status: 'awaiting_choice', candidates: [...inspected.candidates] };
    }
  }

  if (selection.mode !== 'create' && selection.mode !== 'associate') {
    return { status: 'awaiting_choice', candidates: [...selection.candidates] };
  }

  const mode = selection.mode;
  const boardOwnerId = selection.boardOwnerId ?? repoOwnerId;
  const boardName = selection.boardName ?? defaultBoardName;
  const boardRemote = { ownerId: boardOwnerId, name: repoName, visibility };
  const boardActions: readonly CreationBoardOperationKind[] = mode === 'create'
    ? ['create_board', 'configure_status', 'link_repository', 'configure_view', 'verify_board']
    : ['configure_status', 'link_repository', 'configure_view', 'verify_board'];
  const planHash = createHash('sha256')
    .update(JSON.stringify({ importId: scopeId, repositoryId, boardMode: mode, boardOwnerId, boardName }))
    .digest('hex');
  const authorization = {
    format_version: 1 as const, source_operation_id: sourceOperationId, plan_hash: planHash,
    account_id: accountId, creation_id: scopeId,
    actions: ['create_board', 'configure_status', 'link_repository', 'configure_view', 'verify_board'] satisfies CreationBoardOperationKind[],
  };
  const initialOps = operations.list();
  let boardProjectId = mode === 'associate'
    ? selection.boardId
    : (initialOps.find(item => item.kind === 'create_board')?.receipt?.project_id ?? null);
  let statusFieldId = initialOps.find(item => item.kind === 'configure_status')?.receipt?.status_field_id ?? null;
  let viewId = initialOps.find(item => item.kind === 'configure_view')?.receipt?.view_id ?? null;

  for (const kind of boardActions) {
    if (isClosing()) return { status: 'interrupted' };
    const known = operations.list().find(item => item.kind === kind);
    const expectedIdentity: CreationBoardOperation['expected_identity'] = {
      format_version: 1, owner_id: boardOwnerId, board_name: boardName,
      marker: `${markerPrefix}:${scopeId}:${planHash}`, repository_id: repositoryId,
      project_id: boardProjectId, status_field_id: statusFieldId,
      expected_status_names: ['Backlog', 'Ready', 'In progress', 'In review', 'Done'],
      view_id: viewId, view_name: 'Kanban', view_layout: 'BOARD_LAYOUT',
    };
    let operation = known ?? operations.recordIntent({
      operationId: randomUUID(), kind, scopeKey: 'board', authorization, expectedIdentity,
    });
    if (operation.state === 'confirmed') {
      boardProjectId = operation.receipt?.project_id ?? boardProjectId;
      statusFieldId = operation.receipt?.status_field_id ?? statusFieldId;
      viewId = operation.receipt?.view_id ?? viewId;
      continue;
    }
    if (operation.state === 'unknown') {
      const reconciled = await github.reconcileBoardOperation(operation, boardRemote, repositoryId, accountId);
      if (reconciled.state !== 'confirmed' || !reconciled.receipt) {
        return fail(reconciled.reason ?? 'IMPORT_BOARD_UNRESOLVED');
      }
      operation = operations.finish(operation.operation_id, operation.revision, 'confirmed', reconciled.receipt, null);
      boardProjectId = operation.receipt?.project_id ?? boardProjectId;
      statusFieldId = operation.receipt?.status_field_id ?? statusFieldId;
      viewId = operation.receipt?.view_id ?? viewId;
      continue;
    }
    if (operation.state === 'failed_known') return fail(operation.reason ?? 'IMPORT_BOARD_FAILED');
    const claimed = operations.claim(operation.operation_id, operation.revision);
    if (!claimed) return fail('IMPORT_BOARD_UNRESOLVED');
    operation = claimed;
    let sent = false;
    const markSent = () => {
      if (!sent) {
        operation = operations.markSent(operation.operation_id, operation.revision);
        sent = true;
      }
    };
    const result = await github.createBoardOperation(operation, boardRemote, repositoryId, accountId, authorize, markSent);
    operation = operations.finish(operation.operation_id, operation.revision, result.state, result.receipt, result.reason);
    if (operation.state !== 'confirmed') return fail(operation.reason ?? 'IMPORT_BOARD_UNRESOLVED');
    boardProjectId = operation.receipt?.project_id ?? boardProjectId;
    statusFieldId = operation.receipt?.status_field_id ?? statusFieldId;
    viewId = operation.receipt?.view_id ?? viewId;
  }

  const verified = operations.list().find(item => item.kind === 'verify_board' && item.state === 'confirmed')?.receipt;
  if (!verified?.project_id || !verified.owner_id || !verified.status_field_id || !verified.status_options || verified.status_options.length !== 5) {
    return fail('IMPORT_BOARD_UNRESOLVED');
  }

  return {
    status: 'configured',
    mode,
    boardId: verified.project_id,
    githubProject: {
      id: verified.project_id,
      owner_id: verified.owner_id,
      status_field_id: verified.status_field_id,
      status_option_ids: {
        backlog: verified.status_options[0]!.id,
        ready: verified.status_options[1]!.id,
        in_progress: verified.status_options[2]!.id,
        in_review: verified.status_options[3]!.id,
        delivered: verified.status_options[4]!.id,
      },
    },
  };
}
