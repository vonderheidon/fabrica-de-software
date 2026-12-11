import { join } from 'node:path';
import { hasCodeChanges } from '#contracts';
import type { ControllerConfiguration } from './config.js';
import { OperationError, type Storage } from './modules/storage/index.js';
import { createCommitIdentity, createGitHub, createGitHubLogin, type GitHubClient, type GitHubContext, type GitHubHostAccess, type GitHubLogin, type GitHubMutationAuthorization, type OperatorCommandGrant, type ScaffoldAuthorization } from './modules/github/index.js';
import { CaptureError, createWorkspaces, type GitContext, type Workspaces } from './modules/workspaces/index.js';
import { createDeletionCoordinator, createPreparations, createProjectDeletions, createProjectImports, createProjects, createProjectsFolder, createScaffold, validateScaffoldResources,
  type DeletionCoordinator, type Preparations, type ProjectDeletions, type ProjectImports, type Projects, type ProjectsFolder, type Scaffold } from './modules/projects/index.js';
import { containerInterfaceAddress, createAiLogin, createExecution, createFileAiConnection, createPanelPortal, ExecutionError, ResultValidationError, withTerminalProcessGroups, type AiLogin, type Execution, type ExecutionHost, type PanelPortal } from './modules/execution/index.js';
import * as pipelines from './modules/pipeline/index.js';
import { createGuide, type Guide } from './modules/guide/index.js';
import { createBoard, createOperatorCommandRegistry, type Board } from './modules/board/index.js';
import type { Pipeline } from './modules/pipeline/index.js';
import { createDiagnostics, type Diagnostics } from './modules/diagnostics/index.js';
import { createRequiredSkills, createToolObserver, observeToolsForCapture, requiredSkillsMissingError, resolvePluginsDirectory, resolveToolPaths, type RequiredSkills, type ToolObserver, type ToolPaths } from './modules/tools/index.js';
import { createUpdates, fetchLatestReleaseTag, readInstalledVersion, type Updates } from './modules/updates/index.js';

/** Trusted host composition only. These declarations do not elevate or prove GitHub access: only `gh_config` grants it, a path never does. */
export interface ControllerHostContext { github?: GitHubContext; githubAccess?: GitHubHostAccess; githubMutationAuthorization?: GitHubMutationAuthorization; operatorCommandAuthorization?: OperatorCommandGrant; scaffoldAuthorization?: ScaffoldAuthorization; git?: GitContext; toolPaths?: ToolPaths; execution?: ExecutionHost }

/** Explicit composition seam for local contract tests; the CLI always uses the native factory. */
export interface ControllerDependencies { executionFactory?: typeof createExecution; dataDirectory?: string; toolObserver?: ToolObserver }

/** External ports: replaceable in tests. */
export interface CompositionPorts {
  host?: ControllerHostContext;
  /** Ready instance; without it the composition calls `createGitHub` with the context of the host. */
  github?: GitHubClient;
  /** Ready instance (fixtures). Exclusive with `executionFactory`. */
  execution?: Execution;
  executionFactory?: typeof createExecution;
  toolObserver?: ToolObserver;
  /** Check of the skills the roles call by name. Without it, the composition reads the plugins directory of the OMP user scope. */
  skills?: RequiredSkills;
  panelPortal?: PanelPortal;
  githubLogin?: GitHubLogin;
  aiLogin?: AiLogin;
  updates?: Updates;
  /** Forwarded to the pipeline; each module keeps its own default. */
  hostName?: string;
}

/** Overrides of internal modules: the real module type, never `Partial`. Tests only. */
export interface CompositionOverrides {
  workspaces?: Workspaces;
  board?: Board;
  preparations?: Preparations;
  pipeline?: Pipeline;
  projectsFolder?: ProjectsFolder;
  deletionCoordinator?: DeletionCoordinator;
}

export type FailureScope = 'pipeline' | 'board' | 'project-deletion' | 'scaffold' | 'project-import' | 'diagnostics' | 'github-login' | 'ai-login' | 'update-check' | 'guide';

export interface CompositionInput {
  configuration: ControllerConfiguration;
  /** Already open; ownership passes to the composition. */
  storage: Storage;
  /** Ownership passes to the composition (production). */
  lock?: { close(): void };
  /** Defaults to `process.env`. */
  environment?: Readonly<Record<string, string | undefined>>;
  /** Mandatory: no hidden default. Receives only a code and a scope. */
  logFailure: (code: string, scope: FailureScope) => void;
  /** Informational notice of `createUpdates`; it is not a failure. */
  logNotice: (code: string, scope: 'update-check') => void;
  ports?: CompositionPorts;
  overrides?: CompositionOverrides;
}

export interface Composition {
  readonly configuration: ControllerConfiguration;
  readonly storage: Storage;
  readonly modules: {
    projects: Projects; preparations: Preparations; board: Board; pipeline: Pipeline; scaffold: Scaffold; guide: Guide;
    diagnostics: Diagnostics; projectImports: ProjectImports; projectDeletions: ProjectDeletions;
    deletionCoordinator: DeletionCoordinator; projectsFolder: ProjectsFolder; execution: Execution;
    panelPortal?: PanelPortal; githubLogin?: GitHubLogin; aiLogin?: AiLogin; updates?: Updates;
  };
  /** First phase of the shutdown. Idempotent. `clean` is false when some module rejected. */
  revoke(): Promise<{ clean: boolean }>;
  /** Runs `revoke()` if it has not run, then closes storage and, last, the lock. Idempotent (same promise). */
  close(): Promise<void>;
}

/** A module with a lifecycle: closed by the composition, in creation order, in one synchronous turn. */
interface Closable { close(): Promise<unknown> | unknown }

/**
 * The single module graph of the controller. Order (SPEC §4.3): validation, `interrupt*` bootstrap, external ports,
 * workspaces, execution, projects, board, deletion, pipeline, diagnostics, portal/logins/updates and, last, `recover()`.
 * Atomic: it returns a `Composition` or closes what already exists and rethrows the original error.
 */
export async function composeController(input: CompositionInput): Promise<Composition> {
  const { configuration, storage, logFailure, logNotice } = input;
  const ports = input.ports ?? {};
  const overrides = input.overrides ?? {};
  const environment = input.environment ?? process.env;

  // Registry of modules with a lifecycle, in creation order: revoke() closes exactly these, in one synchronous turn.
  const closables: Closable[] = [];
  const register = <T extends Closable>(module: T): T => { closables.push(module); return module; };
  const unregister = (module: Closable): void => {
    const index = closables.indexOf(module);
    if (index >= 0) closables.splice(index, 1);
  };

  let revocation: Promise<{ clean: boolean }> | undefined;
  const revoke = (): Promise<{ clean: boolean }> => revocation ??= (() => {
    // Every close() starts in the same synchronous turn, before any await.
    const outcomes = [...closables].map(module => {
      try { return Promise.resolve(module.close()); } catch (error) { return Promise.reject(error instanceof Error ? error : new Error(String(error))); }
    });
    return Promise.allSettled(outcomes).then(results => ({ clean: results.every(result => result.status === 'fulfilled') }));
  })();
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => closing ??= (async () => {
    await revoke();
    try { storage.close(); }
    finally { input.lock?.close(); }
  })();

  try {
    // 0. Programming error: rejected before any module exists.
    if (ports.execution && ports.executionFactory) throw new Error('COMPOSITION_EXECUTION_AMBIGUOUS');

    // 1. Bootstrap: before any module, so before the pipeline and its timer.
    storage.interruptAttempts();
    storage.interruptCreations();
    storage.interruptDiagnostics();

    // 2. Tools, contexts, GitHub and commit identity.
    const host = ports.host;
    const toolPaths = host?.toolPaths ?? resolveToolPaths();
    const toolObserver = ports.toolObserver ?? createToolObserver({ paths: toolPaths, ompUpdateFailed: environment.FABRICA_OMP_UPDATE === 'failed' });
    const skills = ports.skills ?? createRequiredSkills({ pluginsDirectory: resolvePluginsDirectory(environment) });
    // A role calls skills by name (ADR-0003): without them no agent is launched, whoever asks (Executar, retry, automatic dispatch, Conversar com o Guia).
    const requireSkills = async (): Promise<void> => {
      const required = await skills.check();
      if (required.state === 'missing') throw requiredSkillsMissingError(required.missing, required.recovery);
    };
    const githubAccess = host?.githubAccess ?? (host?.github ? { kind: host.github.kind, cwd: host.github.cwd } : undefined);
    // The gh path and the Git path are fixed by the image: the capability comes only from the trusted composition, never from a binary on disk.
    const githubContext = host?.github ?? (githubAccess ? { ...githubAccess, executable: toolPaths.gh } : undefined);
    const gitContext = host?.git ?? (githubAccess ? { kind: githubAccess.kind, executable: toolPaths.git } : undefined);
    const github: GitHubClient = ports.github ?? createGitHub({ ...(githubContext ? { context: githubContext } : {}),
      // Operator diagnosis of rejected mutations: reason code, sanitized GitHub text and the effect operationId. Never suppressed.
      observeProviderError: ({ reason, message, operationId }) => {
        console.error(JSON.stringify({ level: 'error', event: 'github_mutation_rejected', code: reason, operationId, providerMessage: message }));
      },
      ...(host?.githubAccess || host?.github ? { attemptEffectAuthorization: { kind: 'confirmed_attempt' as const } } : {}),
      ...(host?.githubMutationAuthorization ? { mutationAuthorization: host.githubMutationAuthorization } : {}),
      // The host grants the operator's commands; the writer checks the account, the registered operation and the configured project against persisted state.
      ...(host?.operatorCommandAuthorization ? { operatorCommandAuthorization: { ...host.operatorCommandAuthorization, registry: createOperatorCommandRegistry(storage) } } : {}),
      ...(host?.scaffoldAuthorization ? { scaffoldAuthorization: host.scaffoldAuthorization } : {}) });
    // Commits of the factory and of the agents carry the linked account: its login and the noreply address with its id.
    const commitIdentity = createCommitIdentity({ linkedAccount: () => storage.getLinkedGitHubAccount(), getCommitIdentity: () => github.getCommitIdentity() });

    // 3. The only Workspaces.
    const workspaces: Workspaces = overrides.workspaces ?? createWorkspaces({ github, dataDirectory: configuration.dataDirectory,
      projectStorage: storage, historyMigration: storage, commitIdentity,
      ...(gitContext ? { context: gitContext } : {}),
      ...(host?.githubMutationAuthorization ? { pushAuthorization: host.githubMutationAuthorization } : {}),
      ...(host?.scaffoldAuthorization ? { scaffoldAuthorization: host.scaffoldAuthorization } : {}),
      // Project folders, managed workspaces and bootstrap residues: the only places where deletion may remove anything.
      deletionRoots: [configuration.projectsDirectory, join(configuration.dataDirectory, 'projects'), join(configuration.dataDirectory, 'runtime', 'bootstrap')] });

    // 5. Execution. The pipeline is created later; until then (and with `overrides.pipeline`) the composition owns its close().
    const pipelineRef: { current?: Pipeline } = {};
    const execution: Execution = ports.execution ?? (ports.executionFactory ?? createExecution)({ dataDirectory: configuration.dataDirectory, persistence: storage.executionPersistence(),
      projectStorageRootForAttempt: workspaces.resolveAttemptRoot,
      projectStorageAreaForAttempt: workspaces.resolveAttemptArea,
      validatePassageScope: async binding => {
        const pipeline = pipelineRef.current;
        if (!pipeline) throw new ExecutionError('CANCELLED');
        await pipeline.validatePassageScope(binding);
      },
      validateImplementerResult: async (binding, result) => {
        if (!result.tddProofs?.some(proof => proof.kind === 'non_code')) return;
        const observed = await workspaces.observeAttemptChangedFiles(binding.attemptId, storage.getRoundBaseSha(binding.attemptId, binding.round));
        if (hasCodeChanges(observed ?? result.declaredFiles ?? [])) {
          throw new ResultValidationError([{ path: '/tddProofs', rule: 'tdd_proof_required_for_code_changes' }]);
        }
      },
      validateReviewerResult: async (binding, result) => {
        const review = storage.getReview(binding.deliveryVersion);
        if (!review || review.passageId !== binding.passageId) throw new ExecutionError('RESOURCE_INVALID');
        const delivery = storage.getDelivery(binding.deliveryVersion).delivery;
        const valid = await workspaces.validateReview(delivery, review.id);
        storage.recordReviewIntegrity(binding, valid);
        if (result?.tddProofReview?.verdict === 'not_applicable') {
          let changedPaths: string[] | null = null;
          try {
            const collected: string[] = [];
            let cursor: string | undefined;
            do {
              const page = await workspaces.getDeliveryDiff(delivery, { limit: '100', ...(cursor ? { cursor } : {}) });
              for (const entry of page.entries) {
                collected.push(entry.path);
                if (entry.oldPath) collected.push(entry.oldPath);
              }
              cursor = page.hasMore && page.nextCursor ? page.nextCursor : undefined;
            } while (cursor);
            changedPaths = collected;
          } catch (error) {
            if (!(error instanceof CaptureError) || error.code !== 'CONTEXT_UNAVAILABLE') throw error;
          }
          if (changedPaths === null) {
            changedPaths = storage.getProducerResult(binding.deliveryVersion)?.result?.declaredFiles ?? [];
          }
          if (hasCodeChanges(changedPaths)) {
            throw new ResultValidationError([{ path: '/tddProofReview/verdict', rule: 'tdd_proof_review_not_applicable_forbidden_for_code_changes' }]);
          }
        }
      }, ...(host?.execution ? { host: withTerminalProcessGroups({ commitIdentity, ...host.execution }) } : {}) });
    register(execution);

    // 4. Missing local tools and Maestri connectivity never hide configuration access.
    await validateScaffoldResources();

    // 6-8. One Preparations, one ProjectsFolder.
    const preparations: Preparations = overrides.preparations ?? createPreparations({ storage, github, workspaces });
    const projectsFolder: ProjectsFolder = overrides.projectsFolder ?? createProjectsFolder({ path: configuration.projectsDirectory, hostPath: configuration.projectsHostPath });

    // The Board is the only reader of the GitHub Project for the Quadro and the automatic dispatch: one instance, closed with the composition.
    const board: Board = register(overrides.board ?? createBoard({ storage, github, preparations, logFailure: code => logFailure(code, 'board'),
      // The pipeline is created after the Board and itself depends on it; Executar reaches it through the reference.
      start: request => {
        const pipeline = pipelineRef.current;
        if (!pipeline) throw new OperationError(503, 'PIPELINE_UNAVAILABLE', 'O controlador ainda está iniciando.');
        return pipeline.startIssue(request);
      } }));

    const guide = createGuide({ storage, execution, board, requireSkills, logFailure: code => logFailure(code, 'guide') });

    // 9. Explicit dependencies: nothing is left to a default of the module.
    const projects = createProjects({ storage, github, githubSetup: github, execution, workspaces, projectsFolder, toolObserver, skills,
      pluginsDirectory: resolvePluginsDirectory(environment),
      onFlowConfigured: async projectId => { await board.sync(projectId).catch(() => logFailure('BOARD_TICK_FAILED', 'board')); } });

    // 10. Deletion (the cycle with the pipeline goes through `pipelineRef`), imports and scaffold.
    const deletionCoordinator: DeletionCoordinator = register(overrides.deletionCoordinator ?? createDeletionCoordinator({ storage, workspaces,
      logFailure: code => logFailure(code, 'project-deletion'),
      prepareAttempts: async (ids, operationId) => {
        const pipeline = pipelineRef.current;
        if (!pipeline) throw new Error('PIPELINE_UNAVAILABLE');
        await pipeline.prepareProjectDeletion(ids, operationId);
      } }));
    const projectDeletions = createProjectDeletions({ storage, workspaces, coordinator: deletionCoordinator });
    const projectImports = register(createProjectImports({ storage, github, workspaces, projectsFolder, logFailure: code => logFailure(code, 'project-import'), pluginsDirectory: resolvePluginsDirectory(environment) }));
    const scaffold = register(createScaffold({ storage, github, workspaces, projectsFolder, logFailure: code => logFailure(code, 'scaffold'), pluginsDirectory: resolvePluginsDirectory(environment) }));

    // 11. Pipeline, by the namespace of the module. It closes the execution, so the composition stops owning that close().
    let pipeline: Pipeline;
    if (overrides.pipeline) pipeline = register(overrides.pipeline);
    else {
      pipeline = pipelines.createPipeline({ storage, execution, preparations, workspaces, github, board, skills, publication: { github, workspaces },
        observeTools: async () => {
          await requireSkills();
          const [tools, preflight] = await Promise.all([observeToolsForCapture(toolObserver), execution.preflight()]);
          if (!preflight.ready) throw new OperationError(503, preflight.code ?? 'MAESTRI_CONNECTION_UNAVAILABLE',
            'Não foi possível confirmar a conexão nativa com o Maestri/OMP.', {
              recovery: 'Confira a tela Ferramentas em Configuração. Se o contexto continuar ausente, confira o terminal âncora no Maestri antes de tentar novamente.',
            });
          return tools;
        },
        ...(ports.hostName ? { hostName: ports.hostName } : {}),
        logFailure: code => logFailure(code, 'pipeline') });
      register(pipeline);
      unregister(execution);
    }
    pipelineRef.current = pipeline;

    // 12. Diagnostics always observe the execution of the composition.
    const diagnostics = register(createDiagnostics({ storage, github, projects, execution, logFailure: code => logFailure(code, 'diagnostics') }));

    // 13. Portal, logins and updates, under the same conditions as before.
    // The panel opens as the portal of the canvas (FACTORY_PORTAL_NAME), so it needs the same Maestri context as the agents.
    const panelPortal = ports.panelPortal ?? (host?.execution ? createPanelPortal({ host: host.execution, panelUrl: `${configuration.browserOrigin}/`, portalName: configuration.portalName }) : undefined);
    // The login writes the token to hosts.yml in GH_CONFIG_DIR (the volume) and moves the portal to the device page and back.
    const ghConfigDirectory = environment.GH_CONFIG_DIR;
    const githubLogin = ports.githubLogin ?? (githubContext && ghConfigDirectory ? createGitHubLogin({ executable: githubContext.executable, configDirectory: ghConfigDirectory,
      cwd: githubContext.cwd, ...(panelPortal ? { portal: panelPortal } : {}),
      logFailure: code => logFailure(code, 'github-login') }) : undefined);
    if (githubLogin) register(githubLogin);
    // `omp login` writes the provider credentials to the OMP directory of the volume. The callback relay listens on the container
    // interface only on the bridge network; on the host network (loopback) the callback reaches OMP directly and there is no relay.
    const aiLogin = ports.aiLogin ?? (host?.execution ? createAiLogin({ executable: host.execution.ompExecutable, cwd: configuration.dataDirectory,
      connection: createFileAiConnection(join(configuration.dataDirectory, 'ai-connection.json')), environment: host.execution.inheritedEnvironment,
      relayAddress: configuration.host === '0.0.0.0' ? containerInterfaceAddress() : configuration.host,
      ...(panelPortal ? { portal: panelPortal } : {}), logFailure: code => logFailure(code, 'ai-login') }) : undefined);
    if (aiLogin) register(aiLogin);
    // The profiles of the first setup come with the AI connection: the operator only picks model and effort.
    aiLogin?.onConnected(connection => projects.seedDefaultProfiles(connection));
    // The panel tells when a newer release exists. A failed lookup only reaches the log (code), never the student.
    let updates = ports.updates;
    if (!updates) {
      try {
        updates = createUpdates({ currentVersion: readInstalledVersion(new URL('../../../../package.json', import.meta.url)), latestReleaseTag: () => fetchLatestReleaseTag(),
          logFailure: code => logFailure(code, 'update-check'), logNotice: code => logNotice(code, 'update-check') });
      } catch { logFailure('UPDATE_CURRENT_VERSION_INVALID', 'update-check'); }
    }

    // 14. Last step: resume what a previous run left behind, now that the pipeline exists.
    deletionCoordinator.recover();
    projectImports.recover();

    return {
      configuration, storage,
      modules: { projects, preparations, board, pipeline, scaffold, guide, diagnostics, projectImports, projectDeletions, deletionCoordinator, projectsFolder, execution,
        ...(panelPortal ? { panelPortal } : {}), ...(githubLogin ? { githubLogin } : {}), ...(aiLogin ? { aiLogin } : {}), ...(updates ? { updates } : {}) },
      revoke, close,
    };
  } catch (error) {
    // Errors while closing the partial composition never mask the original one.
    await close().catch(() => undefined);
    throw error;
  }
}
