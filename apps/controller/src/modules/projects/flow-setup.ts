import { Value } from '@sinclair/typebox/value';
import {
  FlowSetupRequest, READY_FOR_AGENT_LABEL, WAYFINDER_LABEL_PREFIX, isTriageStateLabel, type FlowSetupBoardMode,
  type FlowSetupIssueCandidate, type FlowSetupPreview, type FlowSetupResult, type ProjectImportSetupCandidate, type ProjectSummary,
} from '#contracts';
import type { GitHub, GitHubBeforeSendContext, RepositoryOpenIssue } from '../github/index.js';
import { interpretIssue } from '../pipeline/index.js';
import { OperationError, type Storage } from '../storage/index.js';
import { resolvePluginsDirectory } from '../tools/index.js';
import { ProjectFolderError, githubReference, type Workspaces } from '../workspaces/index.js';
import { executeBoardSetup, inspectRepositoryBoardChoice, type BoardSetupInput } from './board-setup.js';
import { loadSetupTemplates, planBaseSetupFiles, setupInstructionAndDocPaths, setupLabels, type SetupTemplates } from './matt-setup.js';
import { commitSetupFiles, confirmSetupRemote, ensureSetupLabels, type SetupRemote } from './setup-common.js';
import type { ProjectsFolder } from './projects-folder.js';

const RECENT_RESULTS = 100;

export interface FlowSetupDependencies {
  storage: Pick<
    Storage,
    | 'getSettings' | 'getProject' | 'getConfiguration' | 'registerFlowSetupCommand' | 'assertFlowSetupCommandRegistered'
    | 'finishFlowSetupCommand' | 'setProjectGitHubMapping'
    | 'listFlowBoardOperations' | 'recordFlowBoardIntent' | 'claimFlowBoardOperation' | 'markFlowBoardOperationSent' | 'finishFlowBoardOperation'
  >;
  github: Pick<GitHub, 'getIdentity'>
    & Partial<Pick<
      GitHub,
      | 'getRepository' | 'listRepositoryProjects'
      | 'ensureRepositoryLabels' | 'listRepositoryLabels' | 'listRepositoryOpenIssues'
      | 'createBoardOperation' | 'reconcileBoardOperation' | 'getIssueObservation' | 'mutateOperatorCommand'
    >>;
  workspaces: Pick<Workspaces, 'inspectOrigin'>
    & Partial<Pick<Workspaces, 'readBaseSetupFiles' | 'commitBaseSetupFiles' | 'hasPendingBasePush'>>;
  projectsFolder: Pick<ProjectsFolder, 'isProjectCheckout'>;
  pluginsDirectory?: string;
  onFlowConfigured?: (projectId: string) => Promise<void>;
}

interface ResolvedFlowContext extends SetupRemote {
  projectId: string;
  root: string;
  baseBranch: string;
  projectName: string;
  repositoryId: string;
  githubProject: ReturnType<Storage['getConfiguration']>['view']['configuration']['github_project'];
}

export function isReadyForAgentCandidate(issue: Pick<RepositoryOpenIssue, 'title' | 'body' | 'labels' | 'labelsComplete' | 'agentBrief' | 'subIssues'>): boolean {
  if (!issue.labelsComplete || issue.subIssues !== null) return false;
  if (issue.labels.some(label => label.toLowerCase().startsWith(WAYFINDER_LABEL_PREFIX) || isTriageStateLabel(label.toLowerCase()))) return false;
  return interpretIssue({ title: issue.title, body: issue.body, agentBrief: issue.agentBrief }).executable;
}

/** The refusal for a setup that would write over uncommitted changes of the Pasta do projeto: the operator has to commit or discard them first. */
function worktreeConflict(error: unknown): OperationError | null {
  if (!(error instanceof ProjectFolderError) || error.code !== 'IMPORT_SETUP_WORKTREE_DIRTY') return null;
  return new OperationError(409, 'FLOW_SETUP_WORKTREE_DIRTY', `A Pasta do projeto tem alterações não commitadas em arquivos que o setup grava: ${error.paths.join(', ')}.`, {
    recovery: 'Faça commit ou descarte essas alterações na Pasta do projeto e configure o fluxo de novo.',
  });
}

function toIssueCandidate(issue: Pick<RepositoryOpenIssue, 'id' | 'number' | 'title' | 'url'>): FlowSetupIssueCandidate {
  return { id: issue.id, number: issue.number, title: issue.title, url: issue.url };
}

export function createFlowSetup({
  storage,
  github,
  workspaces,
  projectsFolder,
  pluginsDirectory = resolvePluginsDirectory(),
  onFlowConfigured,
}: FlowSetupDependencies) {
  const concluded = new Map<string, FlowSetupResult>();

  async function resolveContext(projectId: string): Promise<ResolvedFlowContext> {
    const configView = storage.getConfiguration(projectId);
    if (configView.view.deletion) {
      throw new OperationError(409, 'PROJECT_DELETION_PENDING', 'Este projeto tem uma exclusão pendente.');
    }
    const config = configView.view.configuration;
    if (config.source.kind !== 'local') {
      throw new OperationError(409, 'PROJECT_FOLDER_MISSING', 'Este projeto não tem uma Pasta do projeto local confirmada.', {
        recovery: 'Associe a pasta local em Configurar projeto antes de configurar o fluxo.',
      });
    }
    if (!await projectsFolder.isProjectCheckout(config.source.location)) {
      throw new OperationError(409, 'PROJECT_FOLDER_UNAVAILABLE', 'A Pasta do projeto não está acessível ou não é um checkout Git válido.', {
        recovery: 'Confira a pasta do projeto antes de continuar.',
      });
    }
    let repositoryUrl = config.source.repository_url ?? null;
    let repositoryId = config.source.repository_id ?? null;
    if (!repositoryUrl || !repositoryId) {
      const origin = await workspaces.inspectOrigin({ source: { kind: 'local', location: config.source.location }, baseBranch: config.base_branch });
      const repo = origin.remote?.confirmed ? origin.remote.repository : null;
      if (origin.state !== 'identified' || !repo) {
        throw new OperationError(409, 'REMOTE_UNCONFIRMED', 'A origem GitHub do projeto não pôde ser confirmada.', {
          recovery: 'Configure um remoto GitHub válido no projeto antes de configurar o fluxo.',
        });
      }
      repositoryUrl = repo.url;
      repositoryId = repo.id;
    }
    if (!github.getRepository) {
      throw new OperationError(503, 'FLOW_SETUP_UNAVAILABLE', 'Os adaptadores necessários para Configurar fluxo não estão disponíveis.');
    }
    const reference = githubReference(repositoryUrl);
    if (!reference) throw new OperationError(409, 'REMOTE_UNCONFIRMED', 'A origem GitHub do projeto é inválida.');
    const remote = await confirmSetupRemote({ getRepository: github.getRepository.bind(github), getIdentity: github.getIdentity.bind(github) }, storage, reference, repositoryId);
    if (!remote) throw new OperationError(409, 'REMOTE_UNCONFIRMED', 'Não foi possível confirmar o repositório e a conta ativa no GitHub.');
    return {
      projectId,
      root: config.source.location,
      baseBranch: config.base_branch,
      projectName: storage.getProject(projectId).view.project.name,
      repositoryId,
      ...remote,
      githubProject: config.github_project,
    };
  }

  function requireAdapters() {
    if (
      !workspaces.readBaseSetupFiles || !workspaces.commitBaseSetupFiles
      || !github.getRepository || !github.listRepositoryProjects
      || !github.ensureRepositoryLabels || !github.listRepositoryLabels || !github.listRepositoryOpenIssues
      || !github.createBoardOperation || !github.reconcileBoardOperation
      || !github.getIssueObservation || !github.mutateOperatorCommand
    ) {
      throw new OperationError(503, 'FLOW_SETUP_UNAVAILABLE', 'Os adaptadores necessários para Configurar fluxo não estão disponíveis.');
    }
    return {
      readBaseSetupFiles: workspaces.readBaseSetupFiles.bind(workspaces),
      commitBaseSetupFiles: workspaces.commitBaseSetupFiles.bind(workspaces),
      listRepositoryProjects: github.listRepositoryProjects.bind(github),
      ensureRepositoryLabels: github.ensureRepositoryLabels.bind(github),
      listRepositoryLabels: github.listRepositoryLabels.bind(github),
      listRepositoryOpenIssues: github.listRepositoryOpenIssues.bind(github),
      createBoardOperation: github.createBoardOperation.bind(github),
      reconcileBoardOperation: github.reconcileBoardOperation.bind(github),
      getIssueObservation: github.getIssueObservation.bind(github),
      mutateOperatorCommand: github.mutateOperatorCommand.bind(github),
    };
  }

  async function inspect(projectId: string): Promise<FlowSetupPreview> {
    const ctx = await resolveContext(projectId);
    const adapters = requireAdapters();
    const templates = await loadSetupTemplates(pluginsDirectory);
    const existingFiles = await adapters.readBaseSetupFiles(ctx.root, ctx.baseBranch, setupInstructionAndDocPaths);
    const filePlan = planBaseSetupFiles(existingFiles, templates, false);

    const labelsResult = await adapters.listRepositoryLabels(ctx.repositoryId, ctx.accountId);
    if (labelsResult.state !== 'complete' || !labelsResult.data) {
      throw new OperationError(503, 'FLOW_SETUP_LABELS_UNAVAILABLE', 'Não foi possível consultar os rótulos do repositório no GitHub.');
    }
    const existingLabels = new Set(labelsResult.data.map(label => label.name.toLowerCase()));
    const missingLabels = setupLabels.filter(label => !existingLabels.has(label.name.toLowerCase())).map(label => label.name);

    let boardMode: FlowSetupBoardMode = 'configured';
    let boardId: string | null = ctx.githubProject?.id ?? null;
    let boardCandidates: ProjectImportSetupCandidate[] = [];
    if (!ctx.githubProject) {
      const inspected = await inspectRepositoryBoardChoice({ listRepositoryProjects: adapters.listRepositoryProjects }, ctx.repositoryId);
      if (!inspected.ok) throw new OperationError(503, 'IMPORT_BOARD_UNAVAILABLE', 'Não foi possível consultar os GitHub Projects vinculados ao repositório.');
      boardMode = inspected.mode;
      boardCandidates = inspected.candidates;
      if (inspected.mode === 'associate') boardId = inspected.candidates[0]?.id ?? null;
    }

    const issuesResult = await adapters.listRepositoryOpenIssues(ctx.repositoryId);
    if (issuesResult.state !== 'complete' || !issuesResult.data) {
      throw new OperationError(503, 'FLOW_SETUP_ISSUES_UNAVAILABLE', 'Não foi possível consultar as issues abertas do repositório no GitHub.');
    }
    const readyCandidates = issuesResult.data.filter(isReadyForAgentCandidate).map(toIssueCandidate);

    return {
      project_id: projectId,
      base_branch: ctx.baseBranch,
      pending_files: filePlan.changed.map(file => file.path),
      legacy_files: filePlan.legacyFiles,
      missing_labels: missingLabels,
      board_mode: boardMode,
      board_id: boardId,
      board_candidates: boardCandidates,
      ready_for_agent_candidates: readyCandidates,
    };
  }

  async function configure(projectId: string, body: FlowSetupRequest, operationId: string): Promise<FlowSetupResult> {
    if (!Value.Check(FlowSetupRequest, body)) {
      throw new OperationError(400, 'FLOW_SETUP_INVALID', 'Os parâmetros de Configurar fluxo são inválidos.');
    }
    const registration = storage.registerFlowSetupCommand({ operationId, projectId, body });
    if (registration.replayed) {
      const cached = concluded.get(operationId);
      if (cached) return cached;
      if (!registration.finished) {
        throw new OperationError(409, 'OPERATION_IN_PROGRESS', 'Configurar fluxo ainda está em andamento para esta operação.');
      }
      // A failed attempt has no result to give back: answering "completed" with empty lists would hide what it did before failing.
      if (registration.outcome === 'failed') {
        throw new OperationError(409, 'FLOW_SETUP_PREVIOUS_ATTEMPT_FAILED', 'A tentativa anterior de Configurar fluxo falhou. Execute Configurar fluxo de novo, com uma nova operação.');
      }
      const receipt = storage.finishFlowSetupCommand(operationId, projectId, registration.outcome ?? 'completed');
      const current = storage.getConfiguration(projectId).view.configuration;
      return {
        operation_id: operationId,
        receipt,
        state: registration.outcome === 'awaiting_choice' ? 'awaiting_choice' : 'completed',
        project_id: projectId,
        files_written: [],
        commit_sha: null,
        pending_push: false,
        labels_created: [],
        board_mode: current.github_project ? 'configured' : 'awaiting_choice',
        board_id: current.github_project?.id ?? null,
        board_candidates: [],
        legacy_files_remaining: [],
        ready_for_agent_applied: [],
        ready_for_agent_remaining: [],
      };
    }

    try {
      const ctx = await resolveContext(projectId);
      const adapters = requireAdapters();
      const templates = await loadSetupTemplates(pluginsDirectory);

      // 1. Local setup files on base_branch (never overwrites edited files; replaces legacy only when confirmed).
      const existingFiles = await adapters.readBaseSetupFiles(ctx.root, ctx.baseBranch, setupInstructionAndDocPaths);
      const filePlan = planBaseSetupFiles(existingFiles, templates, body.replace_legacy_files ?? false);
      const filesWritten = filePlan.changed.map(file => file.path);
      const commitSha = await commitSetupFiles(adapters, { root: ctx.root, baseBranch: ctx.baseBranch, files: filePlan.changed })
        .catch((error: unknown) => { throw worktreeConflict(error) ?? error; });
      const pendingPush = await workspaces.hasPendingBasePush?.(ctx.root, ctx.baseBranch) ?? (commitSha !== null);

      const authorizeGitHub = async (context?: GitHubBeforeSendContext) => {
        context?.assertActive();
        storage.assertFlowSetupCommandRegistered(operationId, projectId);
      };

      // 2. Repository labels (10 setup labels: 5 triage + 5 wayfinder).
      const beforeLabelsResult = await adapters.listRepositoryLabels(ctx.repositoryId, ctx.accountId);
      if (beforeLabelsResult.state !== 'complete' || !beforeLabelsResult.data) {
        throw new OperationError(503, 'FLOW_SETUP_LABELS_UNAVAILABLE', 'Não foi possível consultar os rótulos do repositório no GitHub.');
      }
      const beforeSet = new Set(beforeLabelsResult.data.map(label => label.name.toLowerCase()));
      const labelsResult = await ensureSetupLabels(adapters, { operationId, repositoryId: ctx.repositoryId, remote: ctx, authorize: authorizeGitHub });
      if (!labelsResult.confirmed) {
        throw new OperationError(503, labelsResult.reason ?? 'IMPORT_LABELS_UNCONFIRMED', 'Não foi possível confirmar a criação dos rótulos no GitHub.');
      }
      const afterLabelsResult = await adapters.listRepositoryLabels(ctx.repositoryId, ctx.accountId);
      if (afterLabelsResult.state !== 'complete' || !afterLabelsResult.data) {
        throw new OperationError(503, 'FLOW_SETUP_LABELS_UNAVAILABLE', 'Não foi possível reler os rótulos do repositório no GitHub.');
      }
      const labelsCreated = setupLabels
        .filter(label => !beforeSet.has(label.name.toLowerCase()))
        .map(label => label.name);
      const readyForAgentLabelId = afterLabelsResult.data.find(label => label.name.toLowerCase() === READY_FOR_AGENT_LABEL)?.id ?? null;

      // 3. GitHub Project (skip if already configured; otherwise create/associate/awaiting_choice using shared routine).
      let boardMode: FlowSetupBoardMode = 'configured';
      let boardId: string | null = ctx.githubProject?.id ?? null;
      let boardCandidates: ProjectImportSetupCandidate[] = [];
      let awaitingChoice = false;
      if (!ctx.githubProject) {
        let initialSelection: BoardSetupInput['initialSelection'] = {
          mode: null, boardId: null, boardOwnerId: null, boardName: null, candidates: [],
        };
        if (body.github_project_id) {
          const inspected = await inspectRepositoryBoardChoice({ listRepositoryProjects: adapters.listRepositoryProjects }, ctx.repositoryId);
          if (!inspected.ok) throw new OperationError(503, 'IMPORT_BOARD_UNAVAILABLE', 'Não foi possível consultar os GitHub Projects vinculados ao repositório.');
          const chosen = inspected.candidates.find(candidate => candidate.id === body.github_project_id);
          if (!chosen) throw new OperationError(400, 'IMPORT_BOARD_CHOICE_INVALID', 'O Project selecionado não está ligado ao repositório.');
          initialSelection = {
            mode: 'associate', boardId: chosen.id, boardOwnerId: chosen.owner_id, boardName: chosen.title, candidates: inspected.candidates,
          };
        }
        const boardOutcome = await executeBoardSetup({
          github: {
            listRepositoryProjects: adapters.listRepositoryProjects,
            createBoardOperation: adapters.createBoardOperation,
            reconcileBoardOperation: adapters.reconcileBoardOperation,
          },
          scopeId: projectId,
          sourceOperationId: operationId,
          repositoryId: ctx.repositoryId,
          accountId: ctx.accountId,
          repoOwnerId: ctx.repoOwnerId,
          repoName: ctx.repoName,
          visibility: ctx.visibility,
          defaultBoardName: ctx.projectName,
          markerPrefix: 'Factory-FlowSetupBoard',
          initialSelection,
          // The selection is inspected again at each attempt; what must survive a restart or a lost response are the effects, kept below.
          recordSelection: () => undefined,
          operations: {
            list: () => storage.listFlowBoardOperations(projectId),
            recordIntent: input => storage.recordFlowBoardIntent({ projectId, ...input }),
            claim: (id, revision) => storage.claimFlowBoardOperation(id, revision),
            markSent: (id, revision) => storage.markFlowBoardOperationSent(id, revision),
            finish: (id, revision, state, receipt, reason) => storage.finishFlowBoardOperation(id, revision, state, receipt, reason),
          },
          authorize: authorizeGitHub,
          isClosing: () => false,
          fail: code => { throw new OperationError(503, code, 'Não foi possível concluir a configuração do GitHub Project.'); },
        });
        if (boardOutcome.status === 'awaiting_choice') {
          awaitingChoice = true;
          boardMode = 'awaiting_choice';
          boardId = null;
          boardCandidates = boardOutcome.candidates;
        } else if (boardOutcome.status === 'configured') {
          boardMode = boardOutcome.mode;
          boardId = boardOutcome.boardId;
          storage.setProjectGitHubMapping(projectId, boardOutcome.githubProject);
        }
      }

      // 4. Open issues with valid criteria and without ready-for-agent (only applied when confirmed).
      const issuesResult = await adapters.listRepositoryOpenIssues(ctx.repositoryId);
      if (issuesResult.state !== 'complete' || !issuesResult.data) {
        throw new OperationError(503, 'FLOW_SETUP_ISSUES_UNAVAILABLE', 'Não foi possível consultar as issues abertas do repositório no GitHub.');
      }
      const eligibleIssues = issuesResult.data.filter(isReadyForAgentCandidate);
      const eligibleById = new Map(eligibleIssues.map(issue => [issue.id, issue]));
      const requestedIds = [...new Set(body.ready_for_agent_issue_ids ?? [])];
      const applied: FlowSetupIssueCandidate[] = [];

      if (!awaitingChoice && requestedIds.length > 0) {
        if (!readyForAgentLabelId) {
          throw new OperationError(503, 'FLOW_SETUP_LABEL_UNAVAILABLE', 'Não foi possível confirmar o identificador do rótulo ready-for-agent no GitHub.');
        }
        for (const issueId of requestedIds) {
          const candidate = eligibleById.get(issueId);
          if (!candidate) continue;
          const writeOutcome = await adapters.mutateOperatorCommand({
            command: { kind: 'add_label', issueId, labelId: readyForAgentLabelId },
            operationId,
            accountId: ctx.accountId,
            authorize: async context => {
              context.assertActive();
              storage.assertFlowSetupCommandRegistered(operationId, projectId);
              const fresh = await adapters.getIssueObservation(issueId, null);
              if (fresh.state !== 'complete' || !fresh.data) {
                throw new OperationError(503, 'GITHUB_READ_INCOMPLETE', 'Não foi possível confirmar a issue no GitHub antes de aplicar o rótulo.');
              }
              const { identity, issue } = fresh.data;
              if (identity.id !== ctx.accountId) throw new OperationError(409, 'ACCOUNT_CHANGED', 'A conta ativa no GitHub mudou.');
              if (issue.id !== issueId || issue.repository.id !== ctx.repositoryId || issue.state !== 'OPEN') {
                throw new OperationError(409, 'ISSUE_CHANGED', 'A issue mudou no GitHub antes da aplicação do rótulo.');
              }
              if (!isReadyForAgentCandidate({
                title: issue.title,
                body: issue.body,
                labels: issue.labels,
                labelsComplete: true,
                agentBrief: issue.agentBrief ?? null,
                subIssues: issue.subIssues ?? null,
              })) {
                throw new OperationError(409, 'ISSUE_CHANGED', 'A issue não atende mais aos critérios para receber ready-for-agent.');
              }
            },
          });
          if (!writeOutcome.sent) {
            throw new OperationError(503, writeOutcome.reason ?? 'FLOW_SETUP_LABEL_WRITE_FAILED', 'Não foi possível aplicar o rótulo ready-for-agent no GitHub.');
          }
          const confirmed = await adapters.getIssueObservation(issueId, null);
          if (confirmed.state !== 'complete' || !confirmed.data?.issue.labels.some(label => label.toLowerCase() === READY_FOR_AGENT_LABEL)) {
            throw new OperationError(503, 'FLOW_SETUP_LABEL_NOT_CONFIRMED', 'O GitHub não confirmou a aplicação do rótulo ready-for-agent.');
          }
          applied.push(toIssueCandidate(candidate));
          eligibleById.delete(issueId);
        }
      }

      const remainingIssues = [...eligibleById.values()].map(toIssueCandidate);
      const outcome = awaitingChoice ? 'awaiting_choice' : 'completed';
      const receipt = storage.finishFlowSetupCommand(operationId, projectId, outcome);
      if (!awaitingChoice && boardId) {
        await onFlowConfigured?.(projectId);
      }

      const result: FlowSetupResult = {
        operation_id: operationId,
        receipt,
        state: outcome,
        project_id: projectId,
        files_written: filesWritten,
        commit_sha: commitSha,
        pending_push: pendingPush,
        labels_created: labelsCreated,
        board_mode: boardMode,
        board_id: boardId,
        board_candidates: boardCandidates,
        legacy_files_remaining: filePlan.remainingLegacy,
        ready_for_agent_applied: applied,
        ready_for_agent_remaining: remainingIssues,
      };
      concluded.set(operationId, result);
      if (concluded.size > RECENT_RESULTS) concluded.delete(concluded.keys().next().value!);
      return result;
    } catch (error) {
      storage.finishFlowSetupCommand(operationId, projectId, 'failed');
      throw error;
    }
  }

  /**
   * Whether Configurar fluxo still has local work for each project of the list: no GitHub Project mapped, or a setup file missing from the base branch
   * (the plan that Configurar fluxo itself executes). Labels are left out so the list never reads GitHub; `null` when the project cannot be read.
   */
  async function setupPending(projects: readonly Pick<ProjectSummary, 'id' | 'source' | 'base_branch' | 'deletion'>[]): Promise<Map<string, boolean | null>> {
    let templates: Promise<SetupTemplates | null> | undefined;
    const loadTemplates = () => templates ??= loadSetupTemplates(pluginsDirectory).catch(() => null);
    const pending = new Map<string, boolean | null>();
    await Promise.all(projects.map(async project => {
      pending.set(project.id, await (async () => {
        if (project.deletion || project.source.kind !== 'local') return null;
        try {
          if (!storage.getConfiguration(project.id).view.configuration.github_project) return true;
          const loaded = await loadTemplates();
          if (!loaded || !workspaces.readBaseSetupFiles) return null;
          const existing = await workspaces.readBaseSetupFiles(project.source.location, project.base_branch, setupInstructionAndDocPaths);
          return planBaseSetupFiles(existing, loaded, false).changed.length > 0;
        } catch { return null; }
      })());
    }));
    return pending;
  }

  return { inspect, configure, setupPending };
}

export type FlowSetup = ReturnType<typeof createFlowSetup>;
