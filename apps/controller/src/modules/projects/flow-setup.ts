import { Value } from '@sinclair/typebox/value';
import {
  FlowSetupRequest, type CreationBoardOperation, type FlowSetupBoardMode,
  type FlowSetupIssueCandidate, type FlowSetupPreview, type FlowSetupResult, type ProjectImportSetupCandidate,
} from '#contracts';
import type { GitHub, GitHubBeforeSendContext, RepositoryOpenIssue } from '../github/index.js';
import { interpretIssue } from '../pipeline/index.js';
import { OperationError, type Storage } from '../storage/index.js';
import { resolvePluginsDirectory } from '../tools/index.js';
import { githubReference, type Workspaces } from '../workspaces/index.js';
import { executeBoardSetup, inspectRepositoryBoardChoice, type BoardSetupInput } from './board-setup.js';
import { loadSetupTemplates, planBaseSetupFiles, setupInstructionAndDocPaths, setupLabels } from './matt-setup.js';
import type { ProjectsFolder } from './projects-folder.js';

const STATE_LABELS = new Set(['needs-triage', 'needs-info', 'ready-for-agent', 'ready-for-human', 'wontfix']);
const READY_FOR_AGENT = 'ready-for-agent';
const RECENT_RESULTS = 100;

export interface FlowSetupDependencies {
  storage: Pick<
    Storage,
    | 'getSettings' | 'getProject' | 'getConfiguration' | 'registerFlowSetupCommand' | 'assertFlowSetupCommandRegistered'
    | 'finishFlowSetupCommand' | 'setProjectGitHubMapping'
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

interface ResolvedFlowContext {
  projectId: string;
  root: string;
  baseBranch: string;
  projectName: string;
  repositoryId: string;
  accountId: string;
  repoOwnerId: string;
  repoName: string;
  visibility: 'private' | 'public';
  githubProject: ReturnType<Storage['getConfiguration']>['view']['configuration']['github_project'];
}

export function isReadyForAgentCandidate(issue: Pick<RepositoryOpenIssue, 'title' | 'body' | 'labels' | 'labelsComplete' | 'agentBrief' | 'subIssues'>): boolean {
  if (!issue.labelsComplete || issue.subIssues !== null) return false;
  if (issue.labels.some(label => label.toLowerCase().startsWith('wayfinder:') || STATE_LABELS.has(label.toLowerCase()))) return false;
  return interpretIssue({ title: issue.title, body: issue.body, agentBrief: issue.agentBrief }).executable;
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
    const [repoResult, identity] = await Promise.all([github.getRepository(reference), github.getIdentity()]);
    const repoData = repoResult.state === 'complete' ? repoResult.data : null;
    const accountId = storage.getSettings().account_id ?? (identity.state === 'complete' ? identity.data?.id ?? null : null);
    if (!repoData || repoData.id !== repositoryId || !accountId || (identity.state === 'complete' && identity.data && identity.data.id !== accountId)) {
      throw new OperationError(409, 'REMOTE_UNCONFIRMED', 'Não foi possível confirmar o repositório e a conta ativa no GitHub.');
    }
    return {
      projectId,
      root: config.source.location,
      baseBranch: config.base_branch,
      projectName: storage.getProject(projectId).view.project.name,
      repositoryId,
      accountId,
      repoOwnerId: repoData.owner.id,
      repoName: repoData.name,
      visibility: repoData.isPrivate ? 'private' : 'public',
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
      let commitSha: string | null = null;
      const filesWritten = filePlan.changed.map(file => file.path);
      if (filePlan.changed.length > 0) {
        const committed = await adapters.commitBaseSetupFiles({
          root: ctx.root,
          baseBranch: ctx.baseBranch,
          files: filePlan.changed,
          message: 'chore: configura engenharia inicial do projeto',
        });
        commitSha = committed.commitSha;
      }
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
      const labelsResult = await adapters.ensureRepositoryLabels(
        { operationId, repositoryId: ctx.repositoryId, remote: { ownerId: ctx.repoOwnerId, name: ctx.repoName, visibility: ctx.visibility } },
        ctx.accountId,
        setupLabels,
        authorizeGitHub,
      );
      if (labelsResult.state !== 'confirmed') {
        throw new OperationError(503, labelsResult.reason ?? 'IMPORT_LABELS_UNCONFIRMED', 'Não foi possível confirmar a criação dos rótulos no GitHub.');
      }
      const afterLabelsResult = await adapters.listRepositoryLabels(ctx.repositoryId, ctx.accountId);
      if (afterLabelsResult.state !== 'complete' || !afterLabelsResult.data) {
        throw new OperationError(503, 'FLOW_SETUP_LABELS_UNAVAILABLE', 'Não foi possível reler os rótulos do repositório no GitHub.');
      }
      const labelsCreated = setupLabels
        .filter(label => !beforeSet.has(label.name.toLowerCase()))
        .map(label => label.name);
      const readyForAgentLabelId = afterLabelsResult.data.find(label => label.name.toLowerCase() === READY_FOR_AGENT)?.id ?? null;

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
        const boardOps = new Map<string, CreationBoardOperation>();
        const boardOutcome = await executeBoardSetup({
          github: {
            listRepositoryProjects: adapters.listRepositoryProjects,
            createBoardOperation: adapters.createBoardOperation,
            reconcileBoardOperation: adapters.reconcileBoardOperation,
          },
          scopeId: operationId,
          sourceOperationId: operationId,
          repositoryId: ctx.repositoryId,
          accountId: ctx.accountId,
          repoOwnerId: ctx.repoOwnerId,
          repoName: ctx.repoName,
          visibility: ctx.visibility,
          defaultBoardName: ctx.projectName,
          markerPrefix: 'Factory-FlowSetupBoard',
          initialSelection,
          recordSelection: () => undefined,
          operations: {
            list: () => [...boardOps.values()],
            recordIntent: input => {
              const op: CreationBoardOperation = {
                operation_id: input.operationId, creation_id: operationId, kind: input.kind, scope_key: input.scopeKey,
                state: 'not_started', revision: 1, request_hash: '0'.repeat(64), authorization: input.authorization,
                expected_identity: input.expectedIdentity, receipt: null, reason: null,
                created_at_ms: Date.now(), sent_at_ms: null, confirmed_at_ms: null,
              };
              boardOps.set(op.operation_id, op);
              return op;
            },
            claim: (id, revision) => {
              const current = boardOps.get(id);
              if (!current || current.revision !== revision || current.state !== 'not_started') return null;
              const next: CreationBoardOperation = { ...current, state: 'running', revision: current.revision + 1 };
              boardOps.set(id, next);
              return next;
            },
            markSent: (id, revision) => {
              const current = boardOps.get(id)!;
              if (current.revision !== revision) throw new OperationError(409, 'IMPORT_REVISION_CONFLICT', 'A operação de quadro mudou.');
              const next: CreationBoardOperation = { ...current, revision: current.revision + 1, sent_at_ms: current.sent_at_ms ?? Date.now() };
              boardOps.set(id, next);
              return next;
            },
            finish: (id, revision, state, receipt, reason) => {
              const current = boardOps.get(id)!;
              if (current.revision !== revision) throw new OperationError(409, 'IMPORT_REVISION_CONFLICT', 'A operação de quadro mudou.');
              const next: CreationBoardOperation = {
                ...current, state, receipt, reason, revision: current.revision + 1,
                ...(state === 'confirmed' ? { confirmed_at_ms: Date.now() } : {}),
              };
              boardOps.set(id, next);
              return next;
            },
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
          if (confirmed.state !== 'complete' || !confirmed.data?.issue.labels.some(label => label.toLowerCase() === READY_FOR_AGENT)) {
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

  return { inspect, configure };
}

export type FlowSetup = ReturnType<typeof createFlowSetup>;
