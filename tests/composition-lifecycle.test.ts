import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi, type Mock } from 'vitest';
import { composeController, type Composition, type CompositionInput, type FailureScope } from '../apps/controller/src/composition.js';
import type { ControllerConfiguration } from '../apps/controller/src/config.js';
import { openStorage, type Storage } from '../apps/controller/src/modules/storage/index.js';
import type { GitHubClient } from '../apps/controller/src/modules/github/index.js';
import { withGitHub } from './fixtures/composition.js';
import type { Execution } from '../apps/controller/src/modules/execution/index.js';

const hooks = vi.hoisted(() => ({ diagnosticsError: undefined as Error | undefined }));
vi.mock('../apps/controller/src/modules/diagnostics/index.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../apps/controller/src/modules/diagnostics/index.js')>();
  return { ...actual, createDiagnostics: (...args: Parameters<typeof actual.createDiagnostics>) => {
    if (hooks.diagnosticsError) throw hooks.diagnosticsError;
    return actual.createDiagnostics(...args);
  } };
});

let directory: string;
let storage: Storage;
let realClose: () => void;
let events: string[];
let lock: { close: Mock<() => void> };
let logFailure: ReturnType<typeof vi.fn<(code: string, scope: FailureScope) => void>>;
let logNotice: ReturnType<typeof vi.fn<(code: string, scope: 'update-check') => void>>;

const configuration = (): ControllerConfiguration => ({ host: '127.0.0.1', port: 4310, browserOrigin: 'http://127.0.0.1:4310',
  dataDirectory: directory, projectsDirectory: join(directory, 'projetos'), projectsHostPath: null, logLevel: 'silent', portalName: 'Fábrica' });
const github: GitHubClient = withGitHub({ getCommitIdentity: vi.fn() });
/** Non-idempotent double, as the real fixtures are: the composition must call close() once. */
const executionDouble = (): Execution & { close: Mock<() => Promise<void>> } => {
  const unexpected = (name: string) => () => Promise.reject(new Error(`UNEXPECTED_EXECUTION_CALL_${name}`));
  return {
    preparePassageHandoff: unexpected('preparePassageHandoff'), getCatalog: unexpected('getCatalog'), continuePassage: unexpected('continuePassage'),
    observeVersions: async () => [], roleResources: () => [], preflight: async () => ({ ready: true, code: null, ompVersion: null }),
    startPassage: unexpected('startPassage'), observe: () => [], getResult: () => null, answerQuestion: unexpected('answerQuestion'),
    cancelAttempt: async () => [],
    interactionSurface: () => ({ kind: 'terminal', reference: 'test', available: false, reason: null, open: null }),
    openGuideSession: unexpected('openGuideSession'),
    close: vi.fn(async () => { events.push('execution.close'); }),
  };
};
const updatesDouble = { notice: () => ({ available: false, current_version: '0.0.0-test', latest_version: null, commands: [] }) } as never;

function input(extra: Partial<CompositionInput> = {}): CompositionInput {
  return { configuration: configuration(), storage, lock, environment: {}, logFailure, logNotice,
    ports: { github, execution: executionDouble(), updates: updatesDouble }, ...extra };
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'composition-lifecycle-'));
  storage = openStorage({ dataDirectory: directory, busyTimeoutMs: 10 });
  events = [];
  realClose = storage.close.bind(storage);
  vi.spyOn(storage, 'close').mockImplementation(() => { events.push('storage.close'); realClose(); });
  lock = { close: vi.fn<() => void>(() => { events.push('lock.close'); }) };
  logFailure = vi.fn(); logNotice = vi.fn();
  hooks.diagnosticsError = undefined;
});
afterEach(() => {
  vi.restoreAllMocks();
  realClose();
  rmSync(directory, { recursive: true, force: true });
});

/** Replaces `close` of every registered module with a controllable one; the order of calls is recorded. */
function instrument(composition: Composition, reject: readonly string[] = []) {
  const { modules } = composition;
  const registered = { pipeline: modules.pipeline, scaffold: modules.scaffold, diagnostics: modules.diagnostics, projectImports: modules.projectImports,
    deletionCoordinator: modules.deletionCoordinator } as Record<string, { close: () => unknown }>;
  const gates: Record<string, () => void> = {};
  for (const [name, module] of Object.entries(registered)) {
    vi.spyOn(module, 'close').mockImplementation(() => {
      events.push(`${name}.close:start`);
      return new Promise<void>((resolve, rejectPromise) => {
        gates[name] = () => { events.push(`${name}.close:end`); if (reject.includes(name)) rejectPromise(new Error(`${name} failed`)); else resolve(); };
      });
    });
  }
  const release = () => Object.values(gates).forEach(gate => gate());
  return { names: Object.keys(registered), release };
}

describe('composeController: revoke()', () => {
  it('starts close() of every registered module in the same synchronous turn, before any await', async () => {
    const composition = await composeController(input());
    const { names, release } = instrument(composition);
    const pending = composition.revoke();
    // No await happened yet: all of them must already have started, none finished.
    expect(events.filter(event => event.endsWith(':start')).sort()).toEqual(names.map(name => `${name}.close:start`).sort());
    expect(events.some(event => event.endsWith(':end'))).toBe(false);
    release();
    await expect(pending).resolves.toEqual({ clean: true });
    await composition.close();
  });

  it('never rejects and reports clean=false when a module rejected; repeated calls do not touch the modules again', async () => {
    const composition = await composeController(input());
    const { names, release } = instrument(composition, ['scaffold']);
    const first = composition.revoke();
    release();
    await expect(first).resolves.toEqual({ clean: false });
    const started = events.filter(event => event.endsWith(':start')).length;
    expect(started).toBe(names.length);
    await expect(composition.revoke()).resolves.toEqual({ clean: false });
    expect(composition.revoke()).toBe(first);
    expect(events.filter(event => event.endsWith(':start')).length).toBe(started);
    await composition.close();
  });

  it('treats a module whose close() throws synchronously as a rejection', async () => {
    const composition = await composeController(input());
    vi.spyOn(composition.modules.scaffold, 'close').mockImplementation(() => { throw new Error('sync'); });
    await expect(composition.revoke()).resolves.toEqual({ clean: false });
    await composition.close();
  });
});

describe('composeController: close()', () => {
  it('closes storage only after revoke() settled completely (I-7) and the lock last', async () => {
    const composition = await composeController(input());
    const { release } = instrument(composition);
    const closing = composition.close();
    await Promise.resolve(); await Promise.resolve();
    expect(events).not.toContain('storage.close');
    expect(lock.close).not.toHaveBeenCalled();
    release();
    await closing;
    const last = events.slice(-2);
    expect(last).toEqual(['storage.close', 'lock.close']);
    expect(events.indexOf('storage.close')).toBeGreaterThan(Math.max(...events.map((event, index) => event.endsWith(':end') ? index : -1)));
  });

  it('releases the lock in a finally when storage.close() throws, and then rejects', async () => {
    const composition = await composeController(input());
    vi.mocked(storage.close).mockImplementation(() => { events.push('storage.close'); throw new Error('STORAGE_CLOSE'); });
    await expect(composition.close()).rejects.toThrow('STORAGE_CLOSE');
    expect(lock.close).toHaveBeenCalledTimes(1);
  });

  it('is idempotent and shares one execution with a revoke() in progress; revoke() after close() does not touch the modules', async () => {
    const composition = await composeController(input());
    const { release } = instrument(composition);
    const revoking = composition.revoke();
    const first = composition.close();
    expect(composition.close()).toBe(first);
    release();
    await revoking; await first;
    const starts = events.filter(event => event.endsWith(':start')).length;
    await composition.close();
    await expect(composition.revoke()).resolves.toEqual({ clean: true });
    expect(events.filter(event => event.endsWith(':start')).length).toBe(starts);
    expect(storage.close).toHaveBeenCalledTimes(1);
    expect(lock.close).toHaveBeenCalledTimes(1);
  });

  it('closes Execution exactly once: by the pipeline when it exists', async () => {
    const execution = executionDouble();
    const composition = await composeController(input({ ports: { github, execution, updates: updatesDouble } }));
    await composition.close();
    await composition.close();
    expect(execution.close).toHaveBeenCalledTimes(1);
  });

  it('closes Execution exactly once, directly by the composition, when overrides.pipeline was passed (I-5)', async () => {
    const execution = executionDouble();
    // A real pipeline (from a first composition) with `close` observed, never a partial one.
    const donor = await composeController(input({ ports: { github, execution: executionDouble(), updates: updatesDouble } }));
    const pipeline = donor.modules.pipeline;
    const pipelineClose = vi.spyOn(pipeline, 'close');
    const composition = await composeController(input({ ports: { github, execution, updates: updatesDouble }, overrides: { pipeline } }));
    await composition.close();
    expect(execution.close).toHaveBeenCalledTimes(1);
    expect(pipelineClose).toHaveBeenCalledTimes(1);
  });
});

describe('composeController: partial failure', () => {
  it('rethrows the original error after revoking, settling, closing storage and then the lock', async () => {
    const execution = executionDouble();
    const failure = new Error('DIAGNOSTICS_FAILED');
    hooks.diagnosticsError = failure;
    const interrupted = vi.spyOn(storage, 'interruptAttempts');
    await expect(composeController(input({ ports: { github, execution, updates: updatesDouble } }))).rejects.toBe(failure);
    // Bootstrap once, then the close() of the pipeline (the module already created) interrupts again, then it closes the execution.
    expect(interrupted).toHaveBeenCalledTimes(2);
    expect(execution.close).toHaveBeenCalledTimes(1);
    expect(events.slice(-3)).toEqual(['execution.close', 'storage.close', 'lock.close']);
  });

  it('never masks the original error with errors of the partial close', async () => {
    const failure = new Error('DIAGNOSTICS_FAILED');
    hooks.diagnosticsError = failure;
    const execution = executionDouble();
    execution.close.mockRejectedValue(new Error('EXECUTION_CLOSE'));
    vi.mocked(storage.close).mockImplementation(() => { throw new Error('STORAGE_CLOSE'); });
    await expect(composeController(input({ ports: { github, execution, updates: updatesDouble } }))).rejects.toBe(failure);
    expect(lock.close).toHaveBeenCalledTimes(1);
  });

  it('closes only storage and lock when the failure happens before any module is registered (executionFactory throws)', async () => {
    const failure = new Error('FACTORY_FAILED');
    await expect(composeController(input({ ports: { github, updates: updatesDouble, executionFactory: () => { throw failure; } } }))).rejects.toBe(failure);
    expect(events).toEqual(['storage.close', 'lock.close']);
  });

  it('owns storage and lock from the entry: the initial validation failure closes both', async () => {
    const execution = executionDouble();
    await expect(composeController(input({ ports: { github, execution, executionFactory: () => execution } }))).rejects.toThrow('COMPOSITION_EXECUTION_AMBIGUOUS');
    expect(events).toEqual(['storage.close', 'lock.close']);
    expect(execution.close).not.toHaveBeenCalled();
  });
});

describe('composeController: log contract', () => {
  it('reports the invalid installed version under the update-check scope, without any text', async () => {
    // Without ports.updates the real module needs package.json relative to dist/: from the source it does not resolve.
    const composition = await composeController(input({ ports: { github, execution: executionDouble() } }));
    expect(logFailure).toHaveBeenCalledWith('UPDATE_CURRENT_VERSION_INVALID', 'update-check');
    for (const [code, scope] of logFailure.mock.calls) {
      expect(code).toMatch(/^[A-Z0-9_]+$/);
      expect(scope).toBe('update-check');
    }
    expect(logNotice).not.toHaveBeenCalled();
    expect(composition.modules.updates).toBeUndefined();
    await composition.close();
  });

  it('does not create a hidden logFailure: the field is required by the type', () => {
    expectTypeOf<Pick<CompositionInput, 'logFailure' | 'logNotice'>>().not.toEqualTypeOf<Partial<Pick<CompositionInput, 'logFailure' | 'logNotice'>>>();
    expectTypeOf<Record<never, never>>().not.toExtend<Pick<CompositionInput, 'logFailure' | 'logNotice'>>();
  });
});
