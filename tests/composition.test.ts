import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { composeController, type Composition, type CompositionInput, type CompositionPorts, type ControllerHostContext, type FailureScope } from '../apps/controller/src/composition.js';
import * as compositionModule from '../apps/controller/src/composition.js';
import { createProcessLog, failureRepeatWindowMs, startController } from '../apps/controller/src/main.js';
import * as updatesModule from '../apps/controller/src/modules/updates/index.js';
import { randomUUID } from 'node:crypto';
import * as http from '../apps/controller/src/http/app.js';
import * as storageModule from '../apps/controller/src/modules/storage/index.js';
import type { Storage } from '../apps/controller/src/modules/storage/index.js';
import * as pipelines from '../apps/controller/src/modules/pipeline/index.js';
import * as diagnostics from '../apps/controller/src/modules/diagnostics/index.js';
import * as boardModule from '../apps/controller/src/modules/board/index.js';
import * as projects from '../apps/controller/src/modules/projects/index.js';
import * as workspacesModule from '../apps/controller/src/modules/workspaces/index.js';
import * as githubModule from '../apps/controller/src/modules/github/index.js';
import * as executionModule from '../apps/controller/src/modules/execution/index.js';
import { createExecution } from '../apps/controller/src/modules/execution/index.js';
import { appForTest, composeForTest, configurationForTest, defaultToolObserver, inertUpdates, withGitHub } from './fixtures/composition.js';

// SPEC §8: T-B1, T-C1 to T-C5 and T-X1. Boot order, shutdown and partial failure of the composition.

const directories: string[] = [];
const apps: Awaited<ReturnType<typeof startController>>[] = [];
const compositions: Composition[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'composition-test-'));
  directories.push(directory);
  return directory;
}

/** Only the exact moment of the process-wide stop matters here: `listen` never binds a port. */
function localHttp() {
  const createApp = http.createApp;
  return vi.spyOn(http, 'createApp').mockImplementation((...args) => {
    const app = createApp(...args);
    vi.spyOn(app, 'listen').mockImplementation(async () => {
      await app.ready();
      return 'http://127.0.0.1:4310';
    });
    return app;
  });
}

/** Environment of `startController`, over a data directory of the test. */
function startupEnvironment(): string {
  const directory = temporaryDirectory();
  vi.stubEnv('FACTORY_DATA_DIR', 'ignored-override');
  vi.stubEnv('FACTORY_LOG_LEVEL', 'silent');
  vi.stubEnv('FACTORY_PORT', '4310');
  vi.stubEnv('FACTORY_BIND_HOST', '127.0.0.1');
  vi.stubEnv('FACTORY_BROWSER_ORIGIN', 'http://127.0.0.1:4310');
  return directory;
}

/** Every storage opened by `startController`, in order, so a test can ask whether it was closed afterwards. */
function captureOpenedStorages(): Storage[] {
  const opened: Storage[] = [];
  const realOpen = storageModule.openStorage;
  vi.spyOn(storageModule, 'openStorage').mockImplementation(options => {
    const storage = realOpen(options);
    opened.push(storage);
    return storage;
  });
  return opened;
}

function signalListeners(): [number, number] {
  return [process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')];
}

function expectLockReleased(directory: string): void {
  const lock = storageModule.acquireControllerLock(directory);
  lock.close();
}

afterEach(async () => {
  for (const composition of compositions.splice(0)) await composition.close().catch(() => undefined);
  for (const app of apps.splice(0)) await app.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('composeController', () => {
  let directory: string;
  let storage: Storage;
  let realClose: () => void;
  let events: string[];
  let lock: { close: ReturnType<typeof vi.fn<() => void>> };

  beforeEach(() => {
    directory = temporaryDirectory();
    storage = storageModule.openStorage({ dataDirectory: directory, busyTimeoutMs: 10 });
    events = [];
    realClose = storage.close.bind(storage);
    lock = { close: vi.fn<() => void>(() => { events.push('lock.close'); }) };
  });
  afterEach(() => {
    // Closing twice is safe; this covers the tests that stub `storage.close`.
    vi.restoreAllMocks();
    realClose();
  });

  /** Records the order of `storage.close` among the other events and still closes the real storage. */
  function spyStorageClose() {
    return vi.spyOn(storage, 'close').mockImplementation(() => { events.push('storage.close'); realClose(); });
  }

  async function compose(ports: CompositionPorts = {}): Promise<Composition> {
    const input: CompositionInput = { configuration: configurationForTest(directory), storage, lock, environment: {},
      logFailure: vi.fn<CompositionInput['logFailure']>(), logNotice: vi.fn<CompositionInput['logNotice']>(),
      ports: { toolObserver: defaultToolObserver(), updates: inertUpdates(), ...ports } };
    const composition = await composeController(input);
    compositions.push(composition);
    return composition;
  }

  /** Call-through spies on the `close()` of every module the composition registers. */
  function spyModuleCloses(composition: Composition) {
    const { pipeline, scaffold, diagnostics: diagnosticsModule, projectImports, deletionCoordinator } = composition.modules;
    return { pipeline: vi.spyOn(pipeline, 'close'), scaffold: vi.spyOn(scaffold, 'close'), diagnostics: vi.spyOn(diagnosticsModule, 'close'),
      projectImports: vi.spyOn(projectImports, 'close'), deletionCoordinator: vi.spyOn(deletionCoordinator, 'close') };
  }

  describe('boot order (T-B1)', () => {
    it('runs the three interrupt* before createPipeline, and the recover() of deletion and imports after it', async () => {
      const interrupts = [
        vi.spyOn(storage, 'interruptAttempts'),
        vi.spyOn(storage, 'interruptCreations'),
        vi.spyOn(storage, 'interruptDiagnostics'),
      ];
      const recovers: { name: string; spy: { mock: { invocationCallOrder: number[] } } }[] = [];
      const createCoordinator = projects.createDeletionCoordinator;
      vi.spyOn(projects, 'createDeletionCoordinator').mockImplementation(options => {
        const coordinator = createCoordinator(options);
        recovers.push({ name: 'deletion', spy: vi.spyOn(coordinator, 'recover') });
        return coordinator;
      });
      const createImports = projects.createProjectImports;
      vi.spyOn(projects, 'createProjectImports').mockImplementation(options => {
        const imports = createImports(options);
        recovers.push({ name: 'imports', spy: vi.spyOn(imports, 'recover') });
        return imports;
      });
      const createPipeline = vi.spyOn(pipelines, 'createPipeline');

      await compose();

      expect(createPipeline).toHaveBeenCalledOnce();
      const pipelineOrder = createPipeline.mock.invocationCallOrder[0]!;
      for (const interrupt of interrupts) {
        expect(interrupt).toHaveBeenCalled();
        for (const order of interrupt.mock.invocationCallOrder.slice(0, 1)) expect(order).toBeLessThan(pipelineOrder);
      }
      expect(recovers.map(entry => entry.name).sort()).toEqual(['deletion', 'imports']);
      for (const { spy } of recovers) {
        expect(spy.mock.invocationCallOrder).toHaveLength(1);
        expect(spy.mock.invocationCallOrder[0]!).toBeGreaterThan(pipelineOrder);
      }
    });

    it('creates the tick timer only after the last interrupt*', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const timersAtInterrupt: number[] = [];
      const attempts = storage.interruptAttempts.bind(storage);
      const creations = storage.interruptCreations.bind(storage);
      const diagnosticsInterrupt = storage.interruptDiagnostics.bind(storage);
      vi.spyOn(storage, 'interruptAttempts').mockImplementation(() => { timersAtInterrupt.push(vi.getTimerCount()); attempts(); });
      vi.spyOn(storage, 'interruptCreations').mockImplementation(() => { timersAtInterrupt.push(vi.getTimerCount()); creations(); });
      vi.spyOn(storage, 'interruptDiagnostics').mockImplementation(() => { timersAtInterrupt.push(vi.getTimerCount()); diagnosticsInterrupt(); });
      expect(vi.getTimerCount()).toBe(0);

      await compose();

      // The three calls ran with no timer alive; the scheduler of the pipeline exists only once composition is over.
      expect(timersAtInterrupt).toEqual([0, 0, 0]);
      expect(vi.getTimerCount()).toBeGreaterThan(0);
    });
  });

  describe('input validation (T-X1)', () => {
    it('rejects ports.execution together with ports.executionFactory before creating a module, closing storage and lock', async () => {
      const execution = createExecution({ dataDirectory: directory, persistence: storage.executionPersistence() });
      const executionClose = vi.spyOn(execution, 'close');
      const created = [
        vi.spyOn(githubModule, 'createGitHub'),
        vi.spyOn(workspacesModule, 'createWorkspaces'),
        vi.spyOn(executionModule, 'createExecution'),
        vi.spyOn(projects, 'createPreparations'),
        vi.spyOn(projects, 'createProjectsFolder'),
        vi.spyOn(projects, 'createQueue'),
        vi.spyOn(boardModule, 'createBoard'),
        vi.spyOn(projects, 'createProjects'),
        vi.spyOn(projects, 'createDeletionCoordinator'),
        vi.spyOn(projects, 'createProjectDeletions'),
        vi.spyOn(projects, 'createProjectImports'),
        vi.spyOn(projects, 'createScaffold'),
        vi.spyOn(pipelines, 'createPipeline'),
        vi.spyOn(diagnostics, 'createDiagnostics'),
      ];
      const interrupt = vi.spyOn(storage, 'interruptAttempts');
      const storageClose = spyStorageClose();
      const executionFactory = vi.fn<typeof createExecution>(options => createExecution(options));

      const failure = await compose({ execution, executionFactory }).then(() => undefined, (error: unknown) => error);

      expect(failure).toBeInstanceOf(Error);
      expect(failure).toHaveProperty('message', 'COMPOSITION_EXECUTION_AMBIGUOUS');
      for (const creator of created) expect(creator).not.toHaveBeenCalled();
      expect(executionFactory).not.toHaveBeenCalled();
      expect(interrupt).not.toHaveBeenCalled();
      expect(executionClose).not.toHaveBeenCalled();
      expect(storageClose).toHaveBeenCalledOnce();
      expect(lock.close).toHaveBeenCalledOnce();
      expect(events).toEqual(['storage.close', 'lock.close']);
    });
  });

  describe('revoke() in one synchronous turn (T-C3)', () => {
    it('closes the deletion coordinator and the pipeline before an await while a deletion is still running, and does not repeat', async () => {
      const composition = await compose();
      const { deletionCoordinator, pipeline } = composition.modules;
      // A deletion in flight: the coordinator closes only when its active deletion settles.
      let finishDeletion: () => void = () => undefined;
      const closeCoordinator = deletionCoordinator.close.bind(deletionCoordinator);
      const deletionClose = vi.spyOn(deletionCoordinator, 'close').mockImplementation(async () => {
        await new Promise<void>(resolve => { finishDeletion = resolve; });
        await closeCoordinator();
      });
      const pipelineClose = vi.spyOn(pipeline, 'close');

      const revoking = composition.revoke();
      // No await has happened since revoke(): both closes already started, in the same turn.
      expect(deletionClose).toHaveBeenCalledOnce();
      expect(pipelineClose).toHaveBeenCalledOnce();
      expect(composition.revoke()).toBe(revoking);
      expect(deletionClose).toHaveBeenCalledOnce();
      expect(pipelineClose).toHaveBeenCalledOnce();

      finishDeletion();
      await expect(revoking).resolves.toEqual({ clean: true });
      await composition.revoke();
      expect(deletionClose).toHaveBeenCalledOnce();
      expect(pipelineClose).toHaveBeenCalledOnce();
    });
  });

  describe('state machine of revoke() and close() (T-C4)', () => {
    it('(a) revoke() twice closes every module once and returns the same { clean }', async () => {
      const composition = await compose();
      const closes = spyModuleCloses(composition);

      const first = composition.revoke();
      const second = composition.revoke();
      expect(second).toBe(first);
      const results = [await first, await second];

      expect(results[0]).toEqual({ clean: true });
      expect(results[1]).toBe(results[0]);
      for (const spy of Object.values(closes)) expect(spy).toHaveBeenCalledOnce();
    });

    it('(b) close() during a running revoke() is one sequence and storage.close waits for every module close', async () => {
      const storageClose = spyStorageClose();
      const composition = await compose();
      const { pipeline } = composition.modules;
      // Taken before the spy: the slow replacement must reach the real close(), not itself.
      const closePipeline = pipeline.close.bind(pipeline);
      const closes = spyModuleCloses(composition);
      let finishPipeline: () => void = () => undefined;
      closes.pipeline.mockImplementation(async () => {
        events.push('pipeline.close:start');
        await new Promise<void>(resolve => { finishPipeline = resolve; });
        await closePipeline();
        events.push('pipeline.close:settled');
      });

      const revoking = composition.revoke();
      const closing = composition.close();
      expect(composition.close()).toBe(closing);
      await new Promise<void>(resolve => setImmediate(resolve));
      // The slow pipeline keeps revoke() pending, so storage and lock are untouched.
      expect(storageClose).not.toHaveBeenCalled();
      expect(lock.close).not.toHaveBeenCalled();

      finishPipeline();
      await expect(revoking).resolves.toEqual({ clean: true });
      await closing;

      for (const spy of Object.values(closes)) {
        expect(spy).toHaveBeenCalledOnce();
        expect(spy.mock.invocationCallOrder[0]!).toBeLessThan(storageClose.mock.invocationCallOrder[0]!);
      }
      expect(storageClose).toHaveBeenCalledOnce();
      expect(events).toEqual(['pipeline.close:start', 'pipeline.close:settled', 'storage.close', 'lock.close']);
    });

    it('(c) revoke() after close() does not touch the modules', async () => {
      const composition = await compose();
      const closes = spyModuleCloses(composition);
      await composition.close();
      for (const spy of Object.values(closes)) expect(spy).toHaveBeenCalledOnce();
      for (const spy of Object.values(closes)) spy.mockClear();

      await expect(composition.revoke()).resolves.toEqual({ clean: true });
      await composition.close();

      for (const spy of Object.values(closes)) expect(spy).not.toHaveBeenCalled();
      expect(lock.close).toHaveBeenCalledOnce();
    });

    it('(d) a pipeline.close() that rejects gives { clean: false } and close() still closes storage and lock without rejecting', async () => {
      const storageClose = spyStorageClose();
      const composition = await compose();
      const { pipeline } = composition.modules;
      const closePipeline = pipeline.close.bind(pipeline);
      vi.spyOn(pipeline, 'close').mockImplementation(async () => {
        await closePipeline();
        throw new Error('PIPELINE_CLOSE_FAILED');
      });

      await expect(composition.close()).resolves.toBeUndefined();

      await expect(composition.revoke()).resolves.toEqual({ clean: false });
      expect(storageClose).toHaveBeenCalledOnce();
      expect(lock.close).toHaveBeenCalledOnce();
      expect(events).toEqual(['storage.close', 'lock.close']);
    });

    it('(e) a storage.close() that throws makes close() reject, and the lock was still closed', async () => {
      const composition = await compose();
      vi.spyOn(storage, 'close').mockImplementation(() => { events.push('storage.close'); throw new Error('STORAGE_CLOSE_FAILED'); });

      await expect(composition.close()).rejects.toThrow('STORAGE_CLOSE_FAILED');

      expect(lock.close).toHaveBeenCalledOnce();
      expect(events).toEqual(['storage.close', 'lock.close']);
    });
  });
});

describe('startController', () => {
  it('releases storage and lock on app.close(), and a second close does not throw (T-C1)', async () => {
    const directory = startupEnvironment();
    localHttp();
    const opened = captureOpenedStorages();
    const executionFactory = vi.fn<typeof createExecution>(options => ({ ...createExecution(options), preflight: async () => ({ ready: true, code: null, ompVersion: '18.11.1' }) }));
    const app = await startController({}, { executionFactory, dataDirectory: directory });
    apps.push(app);
    const running = opened[0]!;
    expect(() => storageModule.acquireControllerLock(directory)).toThrow();
    expect(() => running.checkHealth()).not.toThrow();

    await app.close();
    apps.splice(apps.indexOf(app), 1);

    expectLockReleased(directory);
    storageModule.openStorage({ dataDirectory: directory }).close();
    expect(() => running.checkHealth()).toThrow();
    await expect(app.close()).resolves.toBeUndefined();
  });

  it('rethrows the original error, closes the execution once and leaves no lock, storage or signal listener when a module fails mid-composition (T-C2)', async () => {
    const directory = startupEnvironment();
    localHttp();
    const opened = captureOpenedStorages();
    const failure = new Error('DIAGNOSTICS_FAILED');
    vi.spyOn(diagnostics, 'createDiagnostics').mockImplementation(() => { throw failure; });
    const close = vi.fn(async () => undefined);
    const executionFactory = vi.fn<typeof createExecution>(options => ({ ...createExecution(options), close }));
    const listeners = signalListeners();

    await expect(startController({}, { executionFactory, dataDirectory: directory })).rejects.toBe(failure);

    expect(executionFactory).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expectLockReleased(directory);
    expect(() => opened[0]!.checkHealth()).toThrow();
    expect(signalListeners()).toEqual(listeners);
  });

  it('closes only storage and lock when executionFactory fails before a module exists (T-C2, variant)', async () => {
    const directory = startupEnvironment();
    localHttp();
    const opened = captureOpenedStorages();
    const failure = new Error('FACTORY_FAILED');
    const createPipeline = vi.spyOn(pipelines, 'createPipeline');
    const createDiagnostics = vi.spyOn(diagnostics, 'createDiagnostics');
    const executionFactory = vi.fn<typeof createExecution>(() => { throw failure; });
    const listeners = signalListeners();

    await expect(startController({}, { executionFactory, dataDirectory: directory })).rejects.toBe(failure);

    expect(createPipeline).not.toHaveBeenCalled();
    expect(createDiagnostics).not.toHaveBeenCalled();
    expectLockReleased(directory);
    expect(() => opened[0]!.checkHealth()).toThrow();
    expect(signalListeners()).toEqual(listeners);
  });

  it('closes storage and lock and rethrows the original error when captureLocalHost() throws, without composing (T-C5)', async () => {
    const directory = startupEnvironment();
    localHttp();
    const failure = new Error('CAPTURE_LOCAL_HOST_FAILED');
    const opened: Storage[] = [];
    const realOpen = storageModule.openStorage;
    vi.spyOn(storageModule, 'openStorage').mockImplementation(options => {
      const storage = realOpen(options);
      vi.spyOn(storage, 'captureLocalHost').mockImplementation(() => { throw failure; });
      opened.push(storage);
      return storage;
    });
    const compose = vi.spyOn(compositionModule, 'composeController');
    const executionFactory = vi.fn<typeof createExecution>(options => createExecution(options));

    await expect(startController({}, { executionFactory, dataDirectory: directory })).rejects.toBe(failure);

    expect(compose).not.toHaveBeenCalled();
    expect(executionFactory).not.toHaveBeenCalled();
    expectLockReleased(directory);
    expect(() => opened[0]!.checkHealth()).toThrow();
  });
});

// SPEC §8: T-Q1, T-L1, T-L2, T-P1, T-E1, T-R1 and T-U1. Contracts of the composition: one Queue, log scopes, authorization, equivalence with
// the production wiring of `5d2c094`, `recover()` and `updates`. Spies are by module namespace; no module is replaced by a partial double.
describe('composition contract', () => {
  let directory: string;
  let storage: Storage;
  let realClose: () => void;
  let lock: { close: ReturnType<typeof vi.fn<() => void>> };
  let logFailure: ReturnType<typeof vi.fn<CompositionInput['logFailure']>>;
  let logNotice: ReturnType<typeof vi.fn<CompositionInput['logNotice']>>;

  beforeEach(() => {
    directory = temporaryDirectory();
    storage = storageModule.openStorage({ dataDirectory: directory, busyTimeoutMs: 10 });
    realClose = storage.close.bind(storage);
    lock = { close: vi.fn<() => void>() };
    logFailure = vi.fn<CompositionInput['logFailure']>();
    logNotice = vi.fn<CompositionInput['logNotice']>();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    realClose();
  });

  interface Options { ports?: CompositionPorts; environment?: CompositionInput['environment']; withUpdates?: boolean; storage?: Storage }

  /** `composeController` with the test defaults of `composeForTest`, but with the inert `updates` optional (T-L2, T-U1). */
  async function compose(options: Options = {}): Promise<Composition> {
    const composition = await composeController({ configuration: configurationForTest(directory), storage: options.storage ?? storage, lock,
      environment: options.environment ?? {}, logFailure, logNotice,
      ports: { toolObserver: defaultToolObserver(), ...(options.withUpdates === false ? {} : { updates: inertUpdates() }), ...options.ports } });
    compositions.push(composition);
    return composition;
  }

  /** Never reaches a real Maestri: the composition builds the Execution through this factory, with the host removed. */
  const executionFactoryDouble = () => vi.fn<typeof createExecution>(({ host: _host, ...options }) => createExecution(options));

  const mutationAuthorization = { accountId: 'ACCOUNT_test', repositoryIds: ['REPO_test'], projectIds: ['PROJECT_test'] };
  function hostDouble(extra: ControllerHostContext = {}): ControllerHostContext {
    return { github: { kind: 'gh_config', cwd: directory, executable: '/usr/local/bin/gh' }, git: { kind: 'gh_config', executable: '/usr/bin/git' },
      toolPaths: { git: '/usr/bin/git', gh: '/usr/local/bin/gh', omp: '/data/omp/bin/omp', maestri: '/usr/local/bin/maestri' },
      githubMutationAuthorization: mutationAuthorization, scaffoldAuthorization: { kind: 'confirmed_plan' },
      execution: { maestriExecutable: '/usr/local/bin/maestri', ompExecutable: '/data/omp/bin/omp', inheritedEnvironment: {} }, ...extra };
  }

  describe('one Board (T-Q1)', () => {
    it('calls createBoard once and hands the same instance to createPipeline and the modules', async () => {
      const createBoard = vi.spyOn(boardModule, 'createBoard');
      const createQueue = vi.spyOn(projects, 'createQueue');
      const createProjects = vi.spyOn(projects, 'createProjects');
      const createPipeline = vi.spyOn(pipelines, 'createPipeline');

      const composition = await compose();

      expect(createBoard).toHaveBeenCalledOnce();
      const board = createBoard.mock.results[0]!.value;
      expect(createPipeline.mock.calls[0]![0].board).toBe(board);
      expect(composition.modules.board).toBe(board);
      // The queue survives only to serve GET/PUT /api/v1/queue: one instance, for the projects module alone.
      expect(createQueue).toHaveBeenCalledOnce();
      expect(createProjects.mock.calls[0]![0].queue).toBe(createQueue.mock.results[0]!.value);
      expect(composition.modules.queue).toBe(createQueue.mock.results[0]!.value);
    });

    it('closes the board in revoke(), as any Closable, and stops its timer', async () => {
      const createBoard = vi.spyOn(boardModule, 'createBoard');
      const composition = await compose();
      const close = vi.spyOn(createBoard.mock.results[0]!.value, 'close');
      await composition.revoke();
      expect(close).toHaveBeenCalledOnce();
      expect(composition.modules.board.nextCandidate()).toBeNull();
    });
  });

  describe('scope of each module in logFailure (T-L1)', () => {
    it('reaches logFailure with the scope of scaffold, imports, diagnostics, pipeline and deletion', async () => {
      const scaffold = vi.spyOn(projects, 'createScaffold');
      const imports = vi.spyOn(projects, 'createProjectImports');
      const deletion = vi.spyOn(projects, 'createDeletionCoordinator');
      const pipeline = vi.spyOn(pipelines, 'createPipeline');
      const diagnosticsFactory = vi.spyOn(diagnostics, 'createDiagnostics');
      await compose();

      const wired: [string, ((code: string) => void) | undefined, FailureScope][] = [
        ['SCAFFOLD_FAILED', scaffold.mock.calls[0]![0].logFailure, 'scaffold'],
        ['IMPORT_FAILED', imports.mock.calls[0]![0].logFailure, 'project-import'],
        ['DIAGNOSTICS_FAILED', diagnosticsFactory.mock.calls[0]![0].logFailure, 'diagnostics'],
        ['PIPELINE_FAILED', pipeline.mock.calls[0]![0].logFailure, 'pipeline'],
        ['DELETION_FAILED', deletion.mock.calls[0]![0].logFailure, 'project-deletion'],
      ];
      for (const [code, module, scope] of wired) {
        expect(module).toBeTypeOf('function');
        module!(code);
        expect(logFailure).toHaveBeenLastCalledWith(code, scope);
      }
      expect(logFailure).toHaveBeenCalledTimes(wired.length);
    });

    describe('the production log of main.ts', () => {
      afterEach(() => vi.restoreAllMocks());
      const printed = (spy: { mock: { calls: unknown[][] } }): Record<string, unknown>[] => spy.mock.calls.map(call => JSON.parse(String(call[0])) as Record<string, unknown>);

      it('prints the scope and suppresses the repetition of scope:code inside the window', () => {
        const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
        const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const { logFailure: log } = createProcessLog();

        log('SCAFFOLD_FAILED', 'scaffold');
        log('SCAFFOLD_FAILED', 'scaffold');
        clock.mockReturnValue(1_000_000 + failureRepeatWindowMs - 1);
        log('SCAFFOLD_FAILED', 'scaffold');
        expect(printed(error)).toHaveLength(1);
        expect(printed(error)[0]).toMatchObject({ level: 'error', code: 'SCAFFOLD_FAILED', scope: 'scaffold' });

        clock.mockReturnValue(1_000_000 + failureRepeatWindowMs);
        log('SCAFFOLD_FAILED', 'scaffold');
        expect(printed(error)).toHaveLength(2);
        expect(printed(error)[1]).toMatchObject({ scope: 'scaffold', suppressedRepeats: 2 });
      });

      it('(a, b) emits github-login, ai-login and update-check exactly, and only the pipeline scope speaks of the pipeline', () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const { logFailure: log } = createProcessLog();
        const scopes: FailureScope[] = ['pipeline', 'project-deletion', 'scaffold', 'project-import', 'diagnostics', 'github-login', 'ai-login', 'update-check'];
        for (const scope of scopes) log('SOME_UNKNOWN_CODE', scope);

        const lines = printed(error);
        expect(lines.map(line => line.scope)).toEqual(scopes);
        for (const line of lines) {
          if (line.scope === 'pipeline') expect(line.message).toBe('Pipeline operation failed.');
          else expect(String(line.message)).not.toMatch(/pipeline/i);
        }
      });

      it('(c) does not suppress the same code across two scopes', () => {
        vi.spyOn(Date, 'now').mockReturnValue(5_000);
        const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const { logFailure: log } = createProcessLog();
        log('SAME_CODE', 'github-login');
        log('SAME_CODE', 'ai-login');
        expect(printed(error).map(line => line.scope)).toEqual(['github-login', 'ai-login']);
      });

      it('(d) evicts the oldest pair on the 257th distinct one', () => {
        vi.spyOn(Date, 'now').mockReturnValue(9_000);
        const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const { logFailure: log } = createProcessLog();
        for (let index = 0; index < 256; index++) log(`CODE_${index}`, 'scaffold');
        expect(printed(error)).toHaveLength(256);
        log('CODE_0', 'scaffold'); // still remembered: suppressed
        expect(printed(error)).toHaveLength(256);

        log('CODE_256', 'scaffold'); // the 257th distinct pair
        expect(printed(error)).toHaveLength(257);
        log('CODE_0', 'scaffold'); // the oldest was evicted: printed again, without a count of repeats
        expect(printed(error)).toHaveLength(258);
        expect(printed(error)[257]).not.toHaveProperty('suppressedRepeats');
        log('CODE_2', 'scaffold'); // the others are still remembered
        expect(printed(error)).toHaveLength(258);
      });

      it('(e) sends logNotice through console.log at info level, outside the suppression', () => {
        vi.spyOn(Date, 'now').mockReturnValue(7_000);
        const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
        const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const { logNotice: notice } = createProcessLog();
        notice('UPDATE_NO_RELEASE', 'update-check');
        notice('UPDATE_NO_RELEASE', 'update-check');
        expect(printed(log)).toHaveLength(2);
        expect(printed(log)[0]).toMatchObject({ level: 'info', code: 'UPDATE_NO_RELEASE', scope: 'update-check' });
        expect(error).not.toHaveBeenCalled();
      });
    });

    it('(a) wires the github-login, ai-login and update-check scopes in the composition, and logNotice apart from logFailure', async () => {
      const login = vi.spyOn(githubModule, 'createGitHubLogin');
      const aiLogin = vi.spyOn(executionModule, 'createAiLogin');
      const createUpdates = vi.spyOn(updatesModule, 'createUpdates');
      vi.spyOn(updatesModule, 'readInstalledVersion').mockReturnValue('1.0.0');
      await compose({ withUpdates: false, environment: { GH_CONFIG_DIR: join(directory, 'gh') }, ports: { host: hostDouble(), executionFactory: executionFactoryDouble() } });

      login.mock.calls[0]![0].logFailure!('LOGIN_FAILED');
      expect(logFailure).toHaveBeenLastCalledWith('LOGIN_FAILED', 'github-login');
      aiLogin.mock.calls[0]![0].logFailure!('AI_LOGIN_FAILED');
      expect(logFailure).toHaveBeenLastCalledWith('AI_LOGIN_FAILED', 'ai-login');
      createUpdates.mock.calls[0]![0].logFailure('UPDATE_CHECK_FAILED');
      expect(logFailure).toHaveBeenLastCalledWith('UPDATE_CHECK_FAILED', 'update-check');
      expect(logFailure).toHaveBeenCalledTimes(3);

      createUpdates.mock.calls[0]![0].logNotice('UPDATE_NO_RELEASE');
      expect(logNotice).toHaveBeenCalledExactlyOnceWith('UPDATE_NO_RELEASE', 'update-check');
      expect(logFailure).toHaveBeenCalledTimes(3);
    });

    it('(f) prints github_mutation_rejected for every rejection, without suppression, and not through logFailure', async () => {
      const createGitHub = vi.spyOn(githubModule, 'createGitHub');
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      await compose();

      const observe = createGitHub.mock.calls[0]![0]!.observeProviderError!;
      observe({ reason: 'FORBIDDEN', message: 'Resource not accessible', operationId: 'operation-1' });
      observe({ reason: 'FORBIDDEN', message: 'Resource not accessible', operationId: 'operation-1' });

      const lines = error.mock.calls.map(call => JSON.parse(String(call[0])) as unknown);
      expect(lines).toEqual(Array(2).fill({ level: 'error', event: 'github_mutation_rejected', code: 'FORBIDDEN', operationId: 'operation-1', providerMessage: 'Resource not accessible' }));
      expect(logFailure).not.toHaveBeenCalled();
    });
  });

  describe('authorization comes only from the host (T-P1)', () => {
    const authorizationKeys = ['mutationAuthorization', 'pushAuthorization', 'scaffoldAuthorization', 'attemptEffectAuthorization'] as const;

    it('(a) without a host, createGitHub and createWorkspaces receive no authorization of any kind', async () => {
      const createGitHub = vi.spyOn(githubModule, 'createGitHub');
      const createWorkspaces = vi.spyOn(workspacesModule, 'createWorkspaces');
      await compose();
      expect(createGitHub).toHaveBeenCalledOnce();
      expect(createWorkspaces).toHaveBeenCalledOnce();
      for (const key of authorizationKeys) {
        expect(createGitHub.mock.calls[0]![0]).not.toHaveProperty(key);
        expect(createWorkspaces.mock.calls[0]![0]).not.toHaveProperty(key);
      }
    });

    it('(b) the authorizations of the host reach createGitHub and createWorkspaces', async () => {
      const createGitHub = vi.spyOn(githubModule, 'createGitHub');
      const createWorkspaces = vi.spyOn(workspacesModule, 'createWorkspaces');
      const host = hostDouble();
      await compose({ ports: { host, executionFactory: executionFactoryDouble() } });
      expect(createGitHub.mock.calls[0]![0]).toMatchObject({ mutationAuthorization: host.githubMutationAuthorization, scaffoldAuthorization: host.scaffoldAuthorization });
      expect(createWorkspaces.mock.calls[0]![0]).toMatchObject({ pushAuthorization: host.githubMutationAuthorization, scaffoldAuthorization: host.scaffoldAuthorization });
    });

    it('(c) host.github gives attemptEffectAuthorization confirmed_attempt, and without a mutation authorization there is none', async () => {
      const createGitHub = vi.spyOn(githubModule, 'createGitHub');
      await compose({ ports: { host: { github: hostDouble().github! }, executionFactory: executionFactoryDouble() } });
      expect(createGitHub.mock.calls[0]![0]!.attemptEffectAuthorization?.kind).toBe('confirmed_attempt');
      expect(createGitHub.mock.calls[0]![0]).not.toHaveProperty('mutationAuthorization');
    });

    it('(d) a ready ports.github means createGitHub does not run', async () => {
      const ready = githubModule.createGitHub();
      const createGitHub = vi.spyOn(githubModule, 'createGitHub');
      const composition = await compose({ ports: { github: ready } });
      expect(createGitHub).not.toHaveBeenCalled();
      expect(composition.modules.preparations).toBeDefined();
    });
  });

  describe('equivalence with the wiring of main.ts at 5d2c094 (T-E1)', () => {
    it('hands each module the keys and the instances of the production wiring', async () => {
      const createGitHub = vi.spyOn(githubModule, 'createGitHub');
      const createWorkspaces = vi.spyOn(workspacesModule, 'createWorkspaces');
      const createQueue = vi.spyOn(projects, 'createQueue');
      const createBoard = vi.spyOn(boardModule, 'createBoard');
      const createPreparations = vi.spyOn(projects, 'createPreparations');
      const createProjects = vi.spyOn(projects, 'createProjects');
      const createPipeline = vi.spyOn(pipelines, 'createPipeline');
      const createCoordinator = vi.spyOn(projects, 'createDeletionCoordinator');
      const createDiagnostics = vi.spyOn(diagnostics, 'createDiagnostics');
      const withProcessGroups = vi.spyOn(executionModule, 'withTerminalProcessGroups');
      const executionFactory = executionFactoryDouble();
      const toolObserver = defaultToolObserver();
      const host = hostDouble();

      const composition = await compose({ ports: { host, executionFactory, toolObserver } });
      const { configuration } = composition;
      const keys = (value: object) => Object.keys(value).sort();

      // Workspaces: once, with the keys of main.ts.
      expect(createWorkspaces).toHaveBeenCalledOnce();
      const github = createGitHub.mock.results[0]!.value;
      const workspaces = createWorkspaces.mock.results[0]!.value;
      const workspaceOptions = createWorkspaces.mock.calls[0]![0];
      expect(keys(workspaceOptions)).toEqual(['commitIdentity', 'context', 'dataDirectory', 'deletionRoots', 'github', 'historyMigration', 'projectStorage', 'pushAuthorization', 'scaffoldAuthorization']);
      expect(workspaceOptions.github).toBe(github);
      expect(workspaceOptions.dataDirectory).toBe(configuration.dataDirectory);
      expect(workspaceOptions.projectStorage).toBe(storage);
      expect(workspaceOptions.historyMigration).toBe(storage);
      expect(workspaceOptions.context).toBe(host.git);
      expect(workspaceOptions.pushAuthorization).toBe(host.githubMutationAuthorization);
      expect(workspaceOptions.scaffoldAuthorization).toBe(host.scaffoldAuthorization);
      expect(workspaceOptions.deletionRoots).toEqual([configuration.projectsDirectory, join(configuration.dataDirectory, 'projects'), join(configuration.dataDirectory, 'runtime', 'bootstrap')]);

      // One Queue, one Board and one Preparations (I-1, I-6), the same Board in the pipeline and in the routes.
      expect(createQueue).toHaveBeenCalledOnce();
      expect(createBoard).toHaveBeenCalledOnce();
      expect(keys(createBoard.mock.calls[0]![0])).toEqual(['github', 'logFailure', 'storage']);
      expect(createBoard.mock.calls[0]![0].github).toBe(github);
      expect(createBoard.mock.calls[0]![0].storage).toBe(storage);
      expect(createPreparations).toHaveBeenCalledOnce();
      const preparations = createPreparations.mock.results[0]!.value;
      expect(composition.modules.preparations).toBe(preparations);
      expect(createPipeline.mock.calls[0]![0].preparations).toBe(preparations);

      // Execution: the keys of main.ts, with the host wrapped by withTerminalProcessGroups.
      expect(executionFactory).toHaveBeenCalledOnce();
      const executionOptions = executionFactory.mock.calls[0]![0];
      expect(keys(executionOptions)).toEqual(['dataDirectory', 'host', 'persistence', 'projectStorageAreaForAttempt', 'projectStorageRootForAttempt', 'validatePassageScope', 'validateReviewerResult']);
      expect(executionOptions.projectStorageRootForAttempt).toBe(workspaces.resolveAttemptRoot);
      expect(executionOptions.projectStorageAreaForAttempt).toBe(workspaces.resolveAttemptArea);
      expect(withProcessGroups).toHaveBeenCalledOnce();
      expect(withProcessGroups.mock.calls[0]![0]).toMatchObject({ ...host.execution, commitIdentity: workspaceOptions.commitIdentity });
      expect(executionOptions.host).toBe(withProcessGroups.mock.results[0]!.value);

      // Projects: nothing is left to a default of the module.
      const projectOptions = createProjects.mock.calls[0]![0];
      expect(keys(projectOptions)).toEqual(['execution', 'github', 'githubSetup', 'projectsFolder', 'queue', 'storage', 'toolObserver', 'workspaces']);
      expect(projectOptions.toolObserver).toBe(toolObserver);
      expect(projectOptions.execution).toBe(composition.modules.execution);
      expect(projectOptions.githubSetup).toBe(github);
      expect(projectOptions.github).toBe(github);
      expect(projectOptions.queue).toBe(createQueue.mock.results[0]!.value);

      // Pipeline, deletion and diagnostics.
      const pipelineOptions = createPipeline.mock.calls[0]![0];
      expect(keys(pipelineOptions)).toEqual(['board', 'execution', 'github', 'logFailure', 'observeTools', 'preparations', 'publication', 'storage', 'workspaces']);
      expect(pipelineOptions.board).toBe(createBoard.mock.results[0]!.value);
      expect(pipelineOptions.execution).toBe(composition.modules.execution);
      expect(pipelineOptions.github).toBe(github);
      expect(pipelineOptions.workspaces).toBe(workspaces);
      expect(pipelineOptions.publication?.github).toBe(github);
      expect(pipelineOptions.publication?.workspaces).toBe(workspaces);
      expect(keys(createCoordinator.mock.calls[0]![0])).toEqual(['logFailure', 'prepareAttempts', 'storage', 'workspaces']);
      const diagnosticsOptions = createDiagnostics.mock.calls[0]![0];
      expect(keys(diagnosticsOptions)).toEqual(['execution', 'github', 'logFailure', 'projects', 'storage']);
      expect(diagnosticsOptions.execution).toBe(composition.modules.execution);
      expect(diagnosticsOptions.projects).toBe(composition.modules.projects);
    });
  });

  describe('recover() (T-R1)', () => {
    it('(a) calls deletion and imports recover once each, after createPipeline', async () => {
      const createPipeline = vi.spyOn(pipelines, 'createPipeline');
      const recovers: { spy: { mock: { invocationCallOrder: number[] } } }[] = [];
      const createCoordinator = projects.createDeletionCoordinator;
      vi.spyOn(projects, 'createDeletionCoordinator').mockImplementation(options => { const module = createCoordinator(options); recovers.push({ spy: vi.spyOn(module, 'recover') }); return module; });
      const createImports = projects.createProjectImports;
      vi.spyOn(projects, 'createProjectImports').mockImplementation(options => { const module = createImports(options); recovers.push({ spy: vi.spyOn(module, 'recover') }); return module; });

      await compose();

      expect(recovers).toHaveLength(2);
      for (const { spy } of recovers) {
        expect(spy.mock.invocationCallOrder).toHaveLength(1);
        expect(spy.mock.invocationCallOrder[0]!).toBeGreaterThan(createPipeline.mock.invocationCallOrder[0]!);
      }
    });

    it('(b) resumes a running import seeded in a reopened storage without app.ready()', async () => {
      const seeded = storage;
      const settings = seeded.getGlobalConfiguration();
      const changes = { projects_root: join(directory, 'projects') };
      seeded.saveSettings({ operationId: randomUUID(), expectedRevision: settings.etag, body: { changes }, changes });
      const accepted = seeded.acceptProjectImport({ operationId: randomUUID(), body: { name: 'Widgets', repository_url: 'https://github.com/acme/widgets', folder_name: 'widgets' } },
        { projectsRoot: join(directory, 'projects'), destination: join(directory, 'projects', 'widgets'), repositoryUrl: 'https://github.com/acme/widgets' });
      const id = accepted.operation.resource.id;
      seeded.advanceProjectImport(id, seeded.getProjectImportWork(id).revision, { step: 'repository' });
      expect(seeded.getProjectImportWork(id).state).toBe('running');
      realClose();

      const reopened = storageModule.openStorage({ dataDirectory: directory, busyTimeoutMs: 10 });
      const getRepository = vi.fn<githubModule.GitHubClient['getRepository']>(async () => ({ state: 'unavailable', data: null, diagnostics: [], retryAtMs: null }));
      try {
        await compose({ storage: reopened, ports: { github: withGitHub({ getRepository }) } });
        // No createApp and no app.ready(): the composition itself resumed the import.
        await vi.waitFor(() => expect(getRepository).toHaveBeenCalled());
      } finally {
        for (const composition of compositions.splice(0)) await composition.close().catch(() => undefined);
        reopened.close();
      }
    });

    it('(c) rejects with the original error when resumableProjectImports throws, closing storage, lock and the execution once', async () => {
      const failure = new Error('RESUMABLE_IMPORTS_FAILED');
      vi.spyOn(storage, 'resumableProjectImports').mockImplementation(() => { throw failure; });
      const storageClose = vi.spyOn(storage, 'close').mockImplementation(() => { realClose(); });
      const execution = createExecution({ dataDirectory: directory, persistence: storage.executionPersistence() });
      const executionClose = vi.spyOn(execution, 'close');

      await expect(compose({ ports: { execution } })).rejects.toBe(failure);

      expect(executionClose).toHaveBeenCalledOnce();
      expect(storageClose).toHaveBeenCalledOnce();
      expect(lock.close).toHaveBeenCalledOnce();
    });
  });

  describe('updates and environment (T-U1)', () => {
    it('(a) composeForTest without ports.updates registers /api/v1/update-notice with an inert stub and never calls fetch', async () => {
      const fetchSpy = vi.fn();
      vi.stubGlobal('fetch', fetchSpy);
      const app = await appForTest({ directory, storage });
      try {
        await app.ready();
        expect(app.hasRoute({ method: 'GET', url: '/api/v1/update-notice' })).toBe(true);
      } finally { await app.close(); }
      const otherDirectory = temporaryDirectory();
      const composition = await composeForTest({ directory: otherDirectory, storage: storageModule.openStorage({ dataDirectory: otherDirectory, busyTimeoutMs: 10 }) });
      try {
        expect(await composition.modules.updates!.notice()).toEqual({ available: false, current_version: '0.0.0-test', latest_version: null, commands: [] });
      } finally { await composition.close(); }
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('(b) GH_CONFIG_DIR in the process does not create githubLogin, because environment is {}', async () => {
      vi.stubEnv('GH_CONFIG_DIR', join(directory, 'gh'));
      const createLogin = vi.spyOn(githubModule, 'createGitHubLogin');
      const composition = await composeForTest({ directory, storage, ports: { host: { github: hostDouble().github! } } });
      compositions.push(composition);
      expect(createLogin).not.toHaveBeenCalled();
      expect(composition.modules.githubLogin).toBeUndefined();
    });

    it('(c) readInstalledVersion throwing logs UPDATE_CURRENT_VERSION_INVALID in update-check and the composition goes on without updates', async () => {
      vi.spyOn(updatesModule, 'readInstalledVersion').mockImplementation(() => { throw new Error('UPDATE_CURRENT_VERSION_INVALID'); });
      const composition = await compose({ withUpdates: false });
      expect(logFailure).toHaveBeenCalledExactlyOnceWith('UPDATE_CURRENT_VERSION_INVALID', 'update-check');
      expect(composition.modules.updates).toBeUndefined();
      expect(composition.modules.pipeline).toBeDefined();
    });
  });
});
