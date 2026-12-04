import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ConfigurationError, loadConfiguration, PortInUseError } from './config.js';
import { createApp } from './http/app.js';
import { acquireControllerLock, openStorage, StorageError, OperationError } from './modules/storage/index.js';
import { httpLimits } from './http/security/index.js';
import { createCommitIdentity, createGitHub, createGitHubLogin, type GitHubContext, type GitHubHostAccess, type GitHubMutationAuthorization, type GitHubLogin, type ScaffoldAuthorization } from './modules/github/index.js';
import { createWorkspaces, type GitContext } from './modules/workspaces/index.js';
import { createPreparations, createQueue, validateScaffoldResources, createDeletionCoordinator } from './modules/projects/index.js';
import { containerInterfaceAddress, createAiLogin, createExecution, createFileAiConnection, createPanelPortal, ExecutionError, PortalError, withTerminalProcessGroups, type AiLogin, type ExecutionHost, type PanelPortal } from './modules/execution/index.js';
import { createPipeline, issueContentPrerequisite, type Pipeline } from './modules/pipeline/index.js';
import { createToolObserver, observeToolsForCapture, resolveToolPaths, type ToolObserver, type ToolPaths } from './modules/tools/index.js';
import { createUpdates, fetchLatestReleaseTag, readInstalledVersion, type Updates } from './modules/updates/index.js';

/** Trusted host composition only. These declarations do not elevate or prove GitHub access: only `gh_config` grants it, a path never does. */
export interface ControllerHostContext { github?: GitHubContext; githubAccess?: GitHubHostAccess; githubMutationAuthorization?: GitHubMutationAuthorization; scaffoldAuthorization?: ScaffoldAuthorization; git?: GitContext; toolPaths?: ToolPaths; execution?: ExecutionHost }

/** Composition of the image: gh authenticates through GH_CONFIG_DIR on the volume and Git through the gh credential helper.
 * The agents run through the Maestri CLI and OMP at their fixed paths, with the environment the anchor terminal inherited. */
export function imageHostContext(): ControllerHostContext {
  const installationRoot = fileURLToPath(new URL('../../../../', import.meta.url));
  const toolPaths = resolveToolPaths();
  return { githubAccess: { kind: 'gh_config', cwd: installationRoot }, scaffoldAuthorization: { kind: 'confirmed_plan' }, toolPaths,
    execution: { maestriExecutable: toolPaths.maestri, ompExecutable: toolPaths.omp, inheritedEnvironment: process.env } };
}

/** Explicit composition seam for local contract tests; the CLI always uses the native factory. */
export interface ControllerDependencies { executionFactory?: typeof createExecution; dataDirectory?: string; toolObserver?: ToolObserver }

export async function startController(hostContext: ControllerHostContext = {}, dependencies: ControllerDependencies = {}) {
  const configuration = Object.freeze({
    ...loadConfiguration(process.env, fileURLToPath(new URL('../../../../', import.meta.url))),
    ...(dependencies.dataDirectory ? { dataDirectory: dependencies.dataDirectory } : {}),
  });
  const lock = acquireControllerLock(configuration.dataDirectory);
  let storage: ReturnType<typeof openStorage>;
  try { storage = openStorage({ dataDirectory: configuration.dataDirectory }); }
  catch (error) { lock.close(); throw error; }
  let app: ReturnType<typeof createApp>;
  let execution: ReturnType<typeof createExecution> | undefined;
  let pipeline: Pipeline | undefined;
  let panelPortal: PanelPortal | undefined;
  let githubLogin: GitHubLogin | undefined;
  let aiLogin: AiLogin | undefined;
  let deletions: ReturnType<typeof createDeletionCoordinator> | undefined;
  try {
    storage.captureLocalHost();
    const toolPaths = hostContext.toolPaths ?? resolveToolPaths();
    const toolObserver = dependencies.toolObserver ?? createToolObserver({ paths: toolPaths, ompUpdateFailed: process.env.FABRICA_OMP_UPDATE === 'failed' });
    const githubAccess = hostContext.githubAccess ?? (hostContext.github ? { kind: hostContext.github.kind, cwd: hostContext.github.cwd }
      : undefined);
    // The gh path and the Git path are fixed by the image: the capability comes only from the trusted composition, never from a binary on disk.
    const githubContext = hostContext.github ?? (githubAccess ? { ...githubAccess, executable: toolPaths.gh } : undefined);
    const gitContext = hostContext.git ?? (githubAccess ? { kind: githubAccess.kind, executable: toolPaths.git } : undefined);
    const github = createGitHub({ ...(githubContext ? { context: githubContext } : {}),
      // Operator diagnosis of rejected mutations: reason code, sanitized GitHub text and the effect operationId.
      observeProviderError: ({ reason, message, operationId }) => {
        console.error(JSON.stringify({ level: 'error', event: 'github_mutation_rejected', code: reason, operationId, providerMessage: message }));
      },
      ...(hostContext.githubAccess || hostContext.github ? { attemptEffectAuthorization: { kind: 'confirmed_attempt' as const } } : {}),
      ...(hostContext.githubMutationAuthorization ? { mutationAuthorization: hostContext.githubMutationAuthorization } : {}),
      ...(hostContext.scaffoldAuthorization ? { scaffoldAuthorization: hostContext.scaffoldAuthorization } : {}) });
    // Commits of the factory and of the agents carry the linked account: its login and the noreply address with its id.
    const commitIdentity = createCommitIdentity({ linkedAccount: () => storage.getLinkedGitHubAccount(), getCommitIdentity: () => github.getCommitIdentity() });
    const workspaces = createWorkspaces({ github, dataDirectory: configuration.dataDirectory,
      projectStorage: storage, historyMigration: storage, commitIdentity,
      ...(gitContext ? { context: gitContext } : {}), ...(hostContext.githubMutationAuthorization ? { pushAuthorization: hostContext.githubMutationAuthorization } : {}), ...(hostContext.scaffoldAuthorization ? { scaffoldAuthorization: hostContext.scaffoldAuthorization } : {}), containerName: configuration.containerName,
      // Project folders, managed workspaces and bootstrap residues: the only places where deletion may remove anything.
      deletionRoots: [configuration.projectsDirectory, join(configuration.dataDirectory, 'projects'), join(configuration.dataDirectory, 'runtime', 'bootstrap')] });
    execution = (dependencies.executionFactory ?? createExecution)({ dataDirectory: configuration.dataDirectory, persistence: storage.executionPersistence(),
      projectStorageRootForAttempt: workspaces.resolveAttemptRoot,
      projectStorageAreaForAttempt: workspaces.resolveAttemptArea,
      validatePassageScope: async binding => { if (!pipeline) throw new ExecutionError('CANCELLED'); await pipeline.validatePassageScope(binding); },
      validateReviewerResult: async binding => {
        const review = storage.getReview(binding.deliveryVersion);
        if (!review || review.passageId !== binding.passageId) throw new ExecutionError('RESOURCE_INVALID');
        const valid = await workspaces.validateReview(storage.getDelivery(binding.deliveryVersion).delivery, review.id);
        storage.recordReviewIntegrity(binding, valid);
      }, ...(hostContext.execution ? { host: withTerminalProcessGroups({ commitIdentity, ...hostContext.execution }) } : {}) });
    // Missing local tools and Maestri connectivity never hide configuration access.
    await validateScaffoldResources();
    const activeExecution = execution;
    const preparations = createPreparations({ storage, github, workspaces });
    // The pipeline ticks every second, so a persistent failure would repeat the same line continuously.
    // Each code is printed once per window; the next print reports how many repeats were suppressed.
    const failureRepeatWindowMs = 5 * 60_000;
    const recentFailures = new Map<string, { printedAtMs: number; suppressed: number }>();
    const logFailure = (code: string) => {
      const now = Date.now();
      const previous = recentFailures.get(code);
      if (previous && now - previous.printedAtMs < failureRepeatWindowMs) { previous.suppressed++; return; }
      if (!previous && recentFailures.size >= 256) recentFailures.delete(recentFailures.keys().next().value!);
      recentFailures.set(code, { printedAtMs: now, suppressed: 0 });
      const diagnostic = issueContentPrerequisite(code);
      console.error(JSON.stringify({ level: 'error', code, message: diagnostic?.message ?? 'Pipeline operation failed.',
        ...(diagnostic ? { recovery: diagnostic.recovery } : {}), ...(previous?.suppressed ? { suppressedRepeats: previous.suppressed } : {}) }));
    };
    deletions = createDeletionCoordinator({ storage, workspaces, logFailure,
      prepareAttempts: async (ids, operationId) => {
        if (!pipeline) throw new Error('PIPELINE_UNAVAILABLE');
        await pipeline.prepareProjectDeletion(ids, operationId);
      } });
    const queue = createQueue({ storage, github, workspaces });
    pipeline = createPipeline({ storage, execution, preparations, workspaces, github, queue, publication: { github, workspaces },
      observeTools: async () => {
        const [tools, preflight] = await Promise.all([observeToolsForCapture(toolObserver), activeExecution.preflight()]);
        if (!preflight.ready) throw new OperationError(503, preflight.code ?? 'MAESTRI_CONNECTION_UNAVAILABLE',
          'Não foi possível confirmar a conexão nativa com o Maestri/OMP.', {
            recovery: 'Confira a tela Ferramentas em Configuração. Se o contexto continuar ausente, confira o terminal âncora no Maestri antes de tentar novamente.',
          });
        return tools;
      }, logFailure });
    // The panel opens as the portal "Fábrica" of the canvas, so it needs the same Maestri context as the agents.
    if (hostContext.execution) panelPortal = createPanelPortal({ host: hostContext.execution, panelUrl: `${configuration.browserOrigin}/` });
    // The login writes the token to hosts.yml in GH_CONFIG_DIR (the volume) and moves the portal to the device page and back.
    const ghConfigDirectory = process.env.GH_CONFIG_DIR;
    if (githubContext && ghConfigDirectory) githubLogin = createGitHubLogin({ executable: githubContext.executable, configDirectory: ghConfigDirectory,
      cwd: githubContext.cwd, ...(panelPortal ? { portal: panelPortal } : {}),
      logFailure: code => console.error(JSON.stringify({ level: 'error', code, scope: 'github-login' })) });
    // `omp login` writes the provider credentials to the OMP directory of the volume. The callback relay listens on the container
    // interface only on the bridge network; on the host network (loopback) the callback reaches OMP directly and there is no relay.
    if (hostContext.execution) aiLogin = createAiLogin({ executable: hostContext.execution.ompExecutable, cwd: configuration.dataDirectory,
      connection: createFileAiConnection(join(configuration.dataDirectory, 'ai-connection.json')), environment: hostContext.execution.inheritedEnvironment, relayAddress: configuration.host === '0.0.0.0' ? containerInterfaceAddress() : configuration.host, panelUrl: `${configuration.browserOrigin}/`,
      ...(panelPortal ? { portal: panelPortal } : {}), logFailure: code => console.error(JSON.stringify({ level: 'error', code, scope: 'ai-login' })) });
    // The panel tells when a newer release exists. A failed lookup only reaches the log (code), never the student.
    let updates: Updates | undefined;
    try {
      updates = createUpdates({ currentVersion: readInstalledVersion(new URL('../../../../package.json', import.meta.url)), latestReleaseTag: () => fetchLatestReleaseTag(),
        logFailure: code => console.error(JSON.stringify({ level: 'error', code, scope: 'update-check' })),
        logNotice: code => console.log(JSON.stringify({ level: 'info', code, scope: 'update-check',
          message: 'Nenhuma versão da Fábrica foi publicada ainda; o aviso de atualização volta a consultar mais tarde.' })) });
    } catch { console.error(JSON.stringify({ level: 'error', code: 'UPDATE_CURRENT_VERSION_INVALID', scope: 'update-check' })); }
    app = createApp(configuration, storage, undefined, { github, githubSetup: github, githubRuntime: github, workspaces, execution,
      toolObserver },
      { github, workspaces }, pipeline, { github, workspaces }, { execution }, { workspaces, coordinator: deletions }, panelPortal, githubLogin, aiLogin, updates);
    app.addHook('preClose', async () => { await deletions?.close(); });
    deletions.recover();
  } catch (error) {
    try {
      await deletions?.close();
      if (pipeline) await pipeline.close();
      else if (execution) await execution.close();
    } finally { try { storage.close(); } finally { lock.close(); } }
    throw error;
  }
  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    void app.close().catch(() => {
      app.log.error({ code: 'SHUTDOWN_FAILED' }, 'Controller shutdown failed');
      process.exitCode = 1;
    });
  };
  app.addHook('onClose', async () => {
    try { lock.close(); }
    finally {
      process.off('SIGINT', shutdown);
      process.off('SIGTERM', shutdown);
    }
  });
  // Install before listen: a signal during bind must also revoke coordination.
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  try {
    await app.listen({ host: configuration.host, port: configuration.port });
  } catch (error) {
    await app.close();
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'EADDRINUSE') throw new PortInUseError(configuration.port);
    throw error;
  }
  if (closing) { await app.close(); return app; }
  app.log.info({ storage: storage.getDiagnostics(), httpLimits, scope: 'http' }, 'Controller ready');
  // Typing `fabrica` shows the panel in the canvas portal; without a Maestri context the panel is still served.
  void panelPortal?.openPanel().then(
    ({ state }) => app.log.info({ state, scope: 'portal' }, 'Panel portal ready'),
    (error: unknown) => app.log.warn({ code: error instanceof PortalError ? error.code : 'PORTAL_FAILED', scope: 'portal' }, 'Panel portal not opened'));
  return app;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void startController(imageHostContext()).catch((error: unknown) => {
    if (error instanceof PortInUseError) {
      console.error(`Erro: a porta ${error.port} já está em uso. Defina outra porta em FACTORY_PORT ou encerre o processo que a ocupa.`);
    } else {
      const code = error instanceof StorageError || error instanceof ConfigurationError || error instanceof ExecutionError || error instanceof OperationError ? error.code : 'STARTUP_FAILED';
      console.error(JSON.stringify({ level: 'error', code, message: 'Controller startup failed.' }));
    }
    process.exitCode = 1;
  });
}
