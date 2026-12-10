import { fileURLToPath, pathToFileURL } from 'node:url';
import { ConfigurationError, loadConfiguration, PortInUseError } from './config.js';
import { createApp } from './http/app.js';
import { composeController, type Composition, type ControllerDependencies, type ControllerHostContext, type FailureScope } from './composition.js';
export type { ControllerDependencies, ControllerHostContext } from './composition.js';
import { acquireControllerLock, openStorage, StorageError, OperationError } from './modules/storage/index.js';
import { httpLimits } from './http/security/index.js';
import { ExecutionError, PortalError } from './modules/execution/index.js';
import { issueContentPrerequisite } from './modules/pipeline/index.js';
import { resolveToolPaths } from './modules/tools/index.js';

/** Composition of the image: gh authenticates through GH_CONFIG_DIR on the volume and Git through the gh credential helper.
 * The agents run through the Maestri CLI and OMP at their fixed paths, with the environment the anchor terminal inherited. */
export function imageHostContext(): ControllerHostContext {
  const installationRoot = fileURLToPath(new URL('../../../../', import.meta.url));
  const toolPaths = resolveToolPaths();
  return { githubAccess: { kind: 'gh_config', cwd: installationRoot }, scaffoldAuthorization: { kind: 'confirmed_plan' }, operatorCommandAuthorization: { kind: 'operator_command' }, toolPaths,
    execution: { maestriExecutable: toolPaths.maestri, ompExecutable: toolPaths.omp, inheritedEnvironment: process.env } };
}

/** Stable, neutral text per scope: only `pipeline` speaks of the pipeline. Never carries provider text, paths or tokens. */
const failureMessages: Readonly<Record<FailureScope, string>> = {
  'pipeline': 'Pipeline operation failed.',
  'board': 'Board synchronization failed.',
  'project-deletion': 'Project deletion stopped.',
  'scaffold': 'Project creation stopped.',
  'project-import': 'Project import stopped.',
  'diagnostics': 'Contextual diagnostic failed.',
  'github-login': 'GitHub login failed.',
  'ai-login': 'AI provider login failed.',
  'update-check': 'Update check failed.',
  'guide': 'Guide session follow-up failed.',
};

/** The pipeline ticks every second, so a persistent failure would repeat the same line continuously.
 * Each `scope:code` is printed once per window; the next print reports how many repeats were suppressed. */
export const failureRepeatWindowMs = 5 * 60_000;
const failureKeyLimit = 256;

/** Process-level log of the controller, injected into `composeController`. Each call builds its own suppression state. */
export function createProcessLog(): { logFailure: (code: string, scope: FailureScope) => void; logNotice: (code: string, scope: 'update-check') => void } {
  const recentFailures = new Map<string, { printedAtMs: number; suppressed: number }>();
  const logFailure = (code: string, scope: FailureScope): void => {
    const now = Date.now();
    const key = `${scope}:${code}`;
    const previous = recentFailures.get(key);
    if (previous && now - previous.printedAtMs < failureRepeatWindowMs) { previous.suppressed++; return; }
    if (!previous && recentFailures.size >= failureKeyLimit) recentFailures.delete(recentFailures.keys().next().value!);
    recentFailures.set(key, { printedAtMs: now, suppressed: 0 });
    const diagnostic = issueContentPrerequisite(code);
    console.error(JSON.stringify({ level: 'error', code, scope, message: diagnostic?.message ?? failureMessages[scope],
      ...(diagnostic ? { recovery: diagnostic.recovery } : {}), ...(previous?.suppressed ? { suppressedRepeats: previous.suppressed } : {}) }));
  };
  // Informational, not a failure: no suppression (`createUpdates` already caches the lookup by TTL).
  const logNotice = (code: string, scope: 'update-check'): void => {
    console.log(JSON.stringify({ level: 'info', code, scope,
      message: 'Nenhuma versão da Fábrica foi publicada ainda; o aviso de atualização volta a consultar mais tarde.' }));
  };
  return { logFailure, logNotice };
}

export async function startController(hostContext: ControllerHostContext = {}, dependencies: ControllerDependencies = {}) {
  const configuration = Object.freeze({
    ...loadConfiguration(process.env, fileURLToPath(new URL('../../../../', import.meta.url))),
    ...(dependencies.dataDirectory ? { dataDirectory: dependencies.dataDirectory } : {}),
  });
  const lock = acquireControllerLock(configuration.dataDirectory);
  let storage: ReturnType<typeof openStorage>;
  try { storage = openStorage({ dataDirectory: configuration.dataDirectory }); }
  catch (error) { lock.close(); throw error; }
  // Until `composeController` is entered storage and lock are still ours: close them here and rethrow the original error.
  try { storage.captureLocalHost(); }
  catch (error) {
    try { storage.close(); } finally { lock.close(); }
    throw error;
  }
  const { logFailure, logNotice } = createProcessLog();
  // From here on storage and lock belong to the composition, which also closes them if it fails.
  const composition: Composition = await composeController({ configuration, storage, lock, environment: process.env, logFailure, logNotice,
    ports: { host: hostContext,
      ...(dependencies.toolObserver ? { toolObserver: dependencies.toolObserver } : {}),
      ...(dependencies.executionFactory ? { executionFactory: dependencies.executionFactory } : {}) } });
  let app: ReturnType<typeof createApp>;
  try { app = createApp(composition); }
  catch (error) {
    await composition.close().catch(() => undefined);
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
  // Storage and lock are closed by `composition.close()` (onClose of the app); this hook only releases the signal listeners.
  app.addHook('onClose', async () => {
    process.off('SIGINT', shutdown);
    process.off('SIGTERM', shutdown);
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
  void composition.modules.panelPortal?.openPanel().then(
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
