import { createHash, randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { Value } from '@sinclair/typebox/value';
import {
  ProjectImportProjectSelectionRequest, ProjectImportRequest, type CreationBoardOperation, type CreationBoardOperationKind,
  type ProjectConfiguration, type ProjectFolderInspection, type ProjectFolderInspectionRequest,
  type ProjectImportSetupCandidate, type ProjectImportStepName, type ProjectImportView,
} from '#contracts';
import type { GitHub, GitHubBeforeSendContext } from '../github/index.js';
import { OperationError, type ProjectImportAdvance, type ProjectImportCleanup, type ProjectImportWork, type Storage, type StoredOperation } from '../storage/index.js';
import { resolvePluginsDirectory } from '../tools/index.js';
import { applyMattSetup, loadSetupTemplates, setupDocPaths, setupLabels } from './matt-setup.js';
import type { ProjectsFolder } from './projects-folder.js';
import { ProjectFolderError, githubReference, validBranch, type Workspaces } from '../workspaces/index.js';

export interface ProjectImportDependencies {
  storage: Pick<Storage, 'getSettings' | 'getConfiguration' | 'recoverProjectImport' | 'acceptProjectImport' | 'getProjectImport' | 'getProjectImportWork'
    | 'advanceProjectImport' | 'registerProjectImport' | 'recordProjectImportSetupFiles' | 'recordProjectImportSetupLabels'
    | 'recordProjectImportSetupBoard' | 'selectProjectImportBoard' | 'completeProjectImportSetup' | 'failProjectImport' | 'resumableProjectImports'
    | 'listImportBoardOperations' | 'recordImportBoardIntent' | 'claimImportBoardOperation' | 'markImportBoardOperationSent' | 'finishImportBoardOperation'>;
  github: Pick<GitHub, 'getRepository' | 'resolveBranch' | 'getIdentity' | 'listRepositoryProjects' | 'ensureRepositoryLabels' | 'createBoardOperation' | 'reconcileBoardOperation'>;
  workspaces: ProjectImportWorkspaces;
  projectsFolder: Pick<ProjectsFolder, 'path' | 'status' | 'isDirectChild'>;
  logFailure: (code: string) => void;
  pluginsDirectory?: string;
}
export type ProjectImportWorkspaces = Pick<Workspaces, 'inspectOrigin' | 'reserveProjectFolder' | 'resetCreatedProjectFolder' | 'cloneProjectFolder'
  | 'verifyProjectFolder' | 'removeCreatedProjectFolder' | 'inspectProjectFolder'
  | 'hasBaseSetupDirectory' | 'readBaseSetupFiles' | 'commitBaseSetupFiles'>;

const windowsReserved = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
/** A single, portable path segment: the factory never lets the operator name anything but one folder directly under the projects root. */
function validFolderName(name: string): boolean {
  return name.length > 0 && name.length <= 255 && name === name.trim() && !/[\\/:*?"<>|\x00-\x1f\x7f]/.test(name) && name !== '.' && name !== '..'
    && !name.endsWith('.') && !windowsReserved.test(name);
}

const stepDefaults: Record<ProjectImportStepName, string> = {
  repository: 'IMPORT_REPOSITORY_UNAVAILABLE', reservation: 'IMPORT_RESERVATION_FAILED', clone: 'IMPORT_CLONE_FAILED',
  verification: 'IMPORT_VERIFICATION_FAILED', registration: 'IMPORT_REGISTRATION_FAILED', setup: 'IMPORT_SETUP_FAILED',
};
class ImportFailure extends Error { constructor(readonly code: string) { super(code); } }
const stop = (code: string): never => { throw new ImportFailure(code); };

/** Installation-scoped coordinator: accepts URL registrations and drives each one from its durable step, also after a restart. */
export function createProjectImports({ storage, github, workspaces, projectsFolder, logFailure, pluginsDirectory = resolvePluginsDirectory() }: ProjectImportDependencies) {
  const active = new Map<string, Promise<void>>();
  let closing = false;

  function diagnosticFor(error: unknown, step: ProjectImportStepName): string {
    if (error instanceof ImportFailure) return error.code;
    if (error instanceof OperationError && /^[A-Z0-9_]{1,128}$/.test(error.code)) return error.code;
    if (error instanceof ProjectFolderError && error.code !== 'CONTEXT_UNAVAILABLE' && /^[A-Z0-9_]{1,128}$/.test(error.code)) return error.code;
    return stepDefaults[step];
  }

  async function perform(id: string): Promise<void> {
    let work = storage.getProjectImportWork(id);
    const resumedAtClone = work.step === 'clone' && work.state === 'running';
    const advance = (patch: ProjectImportAdvance) => {
      storage.advanceProjectImport(id, work.revision, patch);
      work = storage.getProjectImportWork(id);
    };
    const reference = githubReference(work.repositoryUrl) ?? stop('IMPORT_REPOSITORY_UNAVAILABLE');
    if (work.step === 'repository') {
      advance({ step: 'repository' });
      const repository = await github.getRepository(reference);
      const data = repository.state === 'complete' ? repository.data : null;
      if (!data) return stop('IMPORT_REPOSITORY_UNAVAILABLE');
      if (data.isArchived) stop('REPOSITORY_ARCHIVED');
      const base = work.baseBranch ?? data.defaultBranch;
      if (!base || !validBranch(base)) return stop('IMPORT_BASE_BRANCH_NOT_FOUND');
      const branch = await github.resolveBranch(reference, base);
      if (branch.state !== 'complete' || !branch.data || branch.data.repositoryId !== data.id) {
        // Only a confirmed absence is reported as a missing branch; a failed read stays retryable.
        stop(branch.diagnostics.some(item => item.code === 'BRANCH_NOT_FOUND') || branch.state === 'complete' ? 'IMPORT_BASE_BRANCH_NOT_FOUND' : 'IMPORT_REPOSITORY_UNAVAILABLE');
      }
      if (closing) return;
      advance({ step: 'reservation', repositoryId: data.id, baseBranch: base });
    }
    const repositoryId = work.repositoryId ?? stop('IMPORT_REPOSITORY_UNAVAILABLE');
    const baseBranch = work.baseBranch ?? stop('IMPORT_BASE_BRANCH_NOT_FOUND');
    if (work.step === 'reservation') {
      const reservation = await workspaces.reserveProjectFolder({ projectsRoot: work.projectsRoot, destination: work.destination, repositoryId });
      if (closing) return;
      if (reservation.adopted) advance({ step: 'verification', adopted: true });
      else advance({ step: 'clone', ...(reservation.created && reservation.identity ? { createdDirectoryIdentity: reservation.identity } : {}) });
    }
    if (work.step === 'clone') {
      if (resumedAtClone) {
        // An interrupted clone left partial content. Only a folder this import created may be emptied; anything else is never touched.
        if (work.createdDirectoryIdentity === null) stop('IMPORT_INTERRUPTED');
        else await workspaces.resetCreatedProjectFolder(work.projectsRoot, work.destination, work.createdDirectoryIdentity);
      }
      await workspaces.cloneProjectFolder({ root: work.destination, repositoryUrl: work.repositoryUrl, baseBranch });
      if (closing) return;
      advance({ step: 'verification' });
    }
    if (work.step === 'verification') {
      await workspaces.verifyProjectFolder({ root: work.destination, repositoryId, baseBranch, adopted: work.adopted, identity: work.createdDirectoryIdentity });
      if (closing) return;
      advance({ step: 'registration' });
    }
    if (work.step === 'registration') {
      const origin = await workspaces.inspectOrigin({ source: { kind: 'local', location: work.destination }, baseBranch });
      const { source, remote } = origin;
      const repository = remote?.confirmed ? remote.repository : null;
      if (origin.state !== 'identified' || !source || !repository || repository.id !== repositoryId) return stop('IMPORT_REGISTRATION_FAILED');
      if (closing) return;
      storage.registerProjectImport(id, work.revision, {
        source: { ...source, repository_id: repository.id, repository_url: repository.url },
        originNotes: origin.diagnostics.map(d => d.code).filter(code => code !== 'PROJECT_REQUIRED'),
      });
      work = storage.getProjectImportWork(id);
    }
    if (work.step === 'setup') {
      if (!work.setup.filesDone) {
        const hasExistingDocs = await workspaces.hasBaseSetupDirectory(work.destination, baseBranch, 'docs/agents');
        if (closing) return;
        let commitSha: string | null = null;
        if (!hasExistingDocs) {
          const templates = await loadSetupTemplates(pluginsDirectory);
          const existing = await workspaces.readBaseSetupFiles(work.destination, baseBranch, ['CLAUDE.md', 'AGENTS.md', ...Object.values(setupDocPaths)]);
          if (closing) return;
          const before = new Map(existing.map(file => [file.path, file.content]));
          const applied = applyMattSetup(existing, templates);
          const changed = applied.files.filter(file => before.get(file.path) !== file.content);
          if (changed.length > 0) {
            const committed = await workspaces.commitBaseSetupFiles({
              root: work.destination,
              baseBranch,
              files: changed,
              message: 'chore: configura engenharia inicial do projeto',
            });
            commitSha = committed.commitSha;
          }
        }
        if (closing) return;
        storage.recordProjectImportSetupFiles(id, work.revision, commitSha);
        work = storage.getProjectImportWork(id);
      }
      const needsRemoteSetup = !work.setup.labelsDone || !work.setup.boardMode || work.setup.boardMode === 'create' || work.setup.boardMode === 'associate';
      let githubProject: NonNullable<ProjectConfiguration['github_project']> | null = null;
      if (needsRemoteSetup) {
        const [repoResult, identity] = await Promise.all([github.getRepository(reference), github.getIdentity()]);
        const repoData = repoResult.state === 'complete' ? repoResult.data : null;
        const accountId = storage.getSettings().account_id ?? (identity.state === 'complete' ? identity.data?.id ?? null : null);
        if (!repoData || repoData.id !== repositoryId || !accountId || (identity.state === 'complete' && identity.data && identity.data.id !== accountId)) {
          return stop('IMPORT_REMOTE_CONTEXT_UNCONFIRMED');
        }
        const visibility = repoData.isPrivate ? 'private' as const : 'public' as const;
        const authorizeRequest = (revision: number) => async (context?: GitHubBeforeSendContext) => {
          context?.assertActive();
          if (closing) throw new ImportFailure('IMPORT_INTERRUPTED');
          const current = storage.getProjectImportWork(id);
          if (current.revision !== revision || current.state !== 'running') throw new ImportFailure('IMPORT_REVISION_CONFLICT');
        };
        if (!work.setup.labelsDone) {
          const labelsResult = await github.ensureRepositoryLabels(
            { operationId: work.operationId, repositoryId, remote: { ownerId: repoData.owner.id, name: repoData.name, visibility } },
            accountId,
            setupLabels,
            authorizeRequest(work.revision),
          );
          if (labelsResult.state !== 'confirmed') return stop(labelsResult.reason ?? 'IMPORT_LABELS_UNCONFIRMED');
          if (closing) return;
          storage.recordProjectImportSetupLabels(id, work.revision);
          work = storage.getProjectImportWork(id);
        }
        if (!work.setup.boardMode) {
          const listed = await github.listRepositoryProjects(repositoryId);
          if (listed.state !== 'complete' || !listed.data) return stop('IMPORT_BOARD_UNAVAILABLE');
          const openProjects = listed.data.filter(project => !project.closed);
          const candidates: ProjectImportSetupCandidate[] = openProjects.map(project => ({
            id: project.id, number: project.number, title: project.title, url: project.url,
            owner_id: project.owner.id, owner_login: project.owner.login,
          }));
          if (closing) return;
          if (openProjects.length === 0) {
            storage.recordProjectImportSetupBoard(id, work.revision, {
              mode: 'create', boardId: null, boardOwnerId: repoData.owner.id, boardName: work.name, candidates: [],
            });
          } else if (openProjects.length === 1) {
            const single = openProjects[0]!;
            storage.recordProjectImportSetupBoard(id, work.revision, {
              mode: 'associate', boardId: single.id, boardOwnerId: single.owner.id, boardName: single.title, candidates,
            });
          } else {
            storage.recordProjectImportSetupBoard(id, work.revision, {
              mode: 'awaiting_choice', boardId: null, boardOwnerId: null, boardName: null, candidates,
            });
            return;
          }
          work = storage.getProjectImportWork(id);
        }
        if (work.setup.boardMode === 'awaiting_choice' || work.state === 'awaiting_choice') return;
        const mode = work.setup.boardMode;
        const boardOwnerId = work.setup.boardOwnerId ?? repoData.owner.id;
        const boardName = work.setup.boardName ?? work.name;
        const boardRemote = { ownerId: boardOwnerId, name: repoData.name, visibility };
        const boardActions: readonly CreationBoardOperationKind[] = mode === 'create'
          ? ['create_board', 'configure_status', 'link_repository', 'configure_view', 'verify_board']
          : ['configure_status', 'link_repository', 'configure_view', 'verify_board'];
        const planHash = createHash('sha256')
          .update(JSON.stringify({ importId: id, repositoryId, boardMode: mode, boardOwnerId, boardName }))
          .digest('hex');
        const authorization = {
          format_version: 1 as const, source_operation_id: work.operationId, plan_hash: planHash,
          account_id: accountId, creation_id: id,
          actions: ['create_board', 'configure_status', 'link_repository', 'configure_view', 'verify_board'] satisfies CreationBoardOperationKind[],
        };
        const initialOps = storage.listImportBoardOperations(id);
        let boardProjectId = mode === 'associate'
          ? work.setup.boardId
          : (initialOps.find(item => item.kind === 'create_board')?.receipt?.project_id ?? null);
        let statusFieldId = initialOps.find(item => item.kind === 'configure_status')?.receipt?.status_field_id ?? null;
        let viewId = initialOps.find(item => item.kind === 'configure_view')?.receipt?.view_id ?? null;
        for (const kind of boardActions) {
          if (closing) return;
          const known = storage.listImportBoardOperations(id).find(item => item.kind === kind);
          const expectedIdentity: CreationBoardOperation['expected_identity'] = {
            format_version: 1, owner_id: boardOwnerId, board_name: boardName,
            marker: `Factory-ImportBoard:${id}:${planHash}`, repository_id: repositoryId,
            project_id: boardProjectId, status_field_id: statusFieldId,
            expected_status_names: ['Backlog', 'Ready', 'In progress', 'In review', 'Done'],
            view_id: viewId, view_name: 'Kanban', view_layout: 'BOARD_LAYOUT',
          };
          let operation = known ?? storage.recordImportBoardIntent({
            importId: id, operationId: randomUUID(), kind, scopeKey: 'board', authorization, expectedIdentity,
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
              return stop(reconciled.reason ?? 'IMPORT_BOARD_UNRESOLVED');
            }
            operation = storage.finishImportBoardOperation(operation.operation_id, operation.revision, 'confirmed', reconciled.receipt, null);
            boardProjectId = operation.receipt?.project_id ?? boardProjectId;
            statusFieldId = operation.receipt?.status_field_id ?? statusFieldId;
            viewId = operation.receipt?.view_id ?? viewId;
            continue;
          }
          if (operation.state === 'failed_known') return stop(operation.reason ?? 'IMPORT_BOARD_FAILED');
          const claimed = storage.claimImportBoardOperation(operation.operation_id, operation.revision);
          if (!claimed) return stop('IMPORT_BOARD_UNRESOLVED');
          operation = claimed;
          let sent = false;
          const markSent = () => {
            if (!sent) {
              operation = storage.markImportBoardOperationSent(operation.operation_id, operation.revision);
              sent = true;
            }
          };
          const result = await github.createBoardOperation(operation, boardRemote, repositoryId, accountId, authorizeRequest(work.revision), markSent);
          operation = storage.finishImportBoardOperation(operation.operation_id, operation.revision, result.state, result.receipt, result.reason);
          if (operation.state !== 'confirmed') return stop(operation.reason ?? 'IMPORT_BOARD_UNRESOLVED');
          boardProjectId = operation.receipt?.project_id ?? boardProjectId;
          statusFieldId = operation.receipt?.status_field_id ?? statusFieldId;
          viewId = operation.receipt?.view_id ?? viewId;
        }
        const verified = storage.listImportBoardOperations(id).find(item => item.kind === 'verify_board' && item.state === 'confirmed')?.receipt;
        if (!verified?.project_id || !verified.owner_id || !verified.status_field_id || !verified.status_options || verified.status_options.length !== 5) {
          return stop('IMPORT_BOARD_UNRESOLVED');
        }
        githubProject = {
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
        };
      }
      if (closing) return;
      storage.completeProjectImportSetup(id, work.revision, githubProject);
    }
  }

  async function fail(id: string, error: unknown): Promise<void> {
    let work: ProjectImportWork;
    try { work = storage.getProjectImportWork(id); } catch { return; }
    if (work.state !== 'accepted' && work.state !== 'running') return;
    let diagnostic = diagnosticFor(error, work.step);
    let cleanup: ProjectImportCleanup = 'not_needed';
    if (work.projectId === null && work.createdDirectoryIdentity !== null && !work.adopted) {
      try { await workspaces.removeCreatedProjectFolder(work.projectsRoot, work.destination, work.createdDirectoryIdentity); cleanup = 'removed'; }
      catch { cleanup = 'failed'; diagnostic = 'IMPORT_CLEANUP_FAILED'; }
    }
    storage.failProjectImport(id, work.revision, diagnostic, cleanup);
  }

  async function execute(id: string): Promise<void> {
    const work = storage.getProjectImportWork(id);
    if (work.state !== 'accepted' && work.state !== 'running') return;
    try { await perform(id); }
    catch (error) {
      // An interrupted import is resumed on the next boot, never failed by shutdown.
      if (closing) return;
      await fail(id, error);
    }
  }

  function schedule(id: string): Promise<void> {
    const existing = active.get(id);
    if (existing) return existing;
    if (closing) return Promise.resolve();
    const task = Promise.resolve().then(() => execute(id)).catch(() => logFailure('PROJECT_IMPORT_UNCONFIRMED')).finally(() => { active.delete(id); });
    active.set(id, task);
    return task;
  }

  return {
    /** Accepts (or replays) a URL registration and starts its worker; the operator follows it through `get`. */
    async start(body: ProjectImportRequest, operationId: string): Promise<StoredOperation> {
      if (!Value.Check(ProjectImportRequest, body)) throw new OperationError(400, 'IMPORT_COMMAND_INVALID', 'O cadastro por URL é inválido.');
      const command = { operationId, body };
      const prior = storage.recoverProjectImport(command);
      if (prior) { void schedule(prior.resource.id); return prior; }
      const reference = githubReference(body.repository_url.trim());
      if (!reference || body.repository_url !== body.repository_url.trim()) {
        throw new OperationError(400, 'IMPORT_URL_INVALID', 'Informe uma URL de repositório do GitHub (https://github.com/<dono>/<repositório>).');
      }
      if (!validFolderName(body.folder_name)) throw new OperationError(400, 'IMPORT_FOLDER_INVALID', 'Informe um nome de pasta simples, sem separadores nem caracteres reservados.');
      if (body.base_branch !== undefined && !validBranch(body.base_branch)) throw new OperationError(400, 'BASE_BRANCH_INVALID', 'Informe um nome de branch válido.');
      const folder = await projectsFolder.status();
      if (folder.state !== 'ready') {
        throw new OperationError(409, folder.diagnostic?.code ?? 'PROJECTS_FOLDER_UNAVAILABLE', folder.diagnostic?.message ?? 'A Pasta dos projetos não está acessível.',
          { recovery: folder.diagnostic?.recovery ?? 'Monte a pasta projetos e tente novamente.' });
      }
      const root = projectsFolder.path;
      const plan = { projectsRoot: root, destination: posix.join(root, body.folder_name), repositoryUrl: `https://github.com/${reference.owner}/${reference.name}` };
      const accepted = storage.acceptProjectImport(command, plan);
      void schedule(accepted.operation.resource.id);
      return accepted.operation;
    },
    get: (id: string): ProjectImportView => storage.getProjectImport(id),
    async selectProject(importId: string, body: ProjectImportProjectSelectionRequest, operationId: string): Promise<StoredOperation> {
      if (!Value.Check(ProjectImportProjectSelectionRequest, body)) {
        throw new OperationError(400, 'IMPORT_BOARD_CHOICE_INVALID', 'A seleção de Project é inválida.');
      }
      const accepted = storage.selectProjectImportBoard({ importId, operationId, githubProjectId: body.github_project_id });
      void schedule(importId);
      return accepted.operation;
    },
    /** Read-only: relates a candidate Pasta do projeto to the repository the project was registered from. */
    async inspectFolder(projectId: string, body: ProjectFolderInspectionRequest): Promise<ProjectFolderInspection> {
      const source = storage.getConfiguration(projectId).view.configuration.source;
      if (!source.repository_id || !source.repository_url) {
        return { location: body.location, clone: 'unavailable', repository: null, checkout: null, diagnostic: 'REPOSITORY_UNKNOWN', observed_at_ms: Date.now() };
      }
      if (!projectsFolder.isDirectChild(body.location)) {
        return { location: body.location, clone: 'unavailable', repository: null, checkout: null, diagnostic: 'PROJECT_FOLDER_INVALID', observed_at_ms: Date.now() };
      }
      return workspaces.inspectProjectFolder(body.location, source.repository_id, source.repository_url);
    },
    /** Resumes every accepted or running import from its durable step (boot, and replay after a restart). */
    recover(): void { for (const id of storage.resumableProjectImports()) void schedule(id); },
    drain: async () => { while (active.size) await Promise.all(active.values()); },
    close: async () => { closing = true; await Promise.all(active.values()); },
  };
}
export type ProjectImports = ReturnType<typeof createProjectImports>;
