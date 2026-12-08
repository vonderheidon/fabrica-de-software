import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ToolObservation } from '#contracts';
import { attemptFixture, type AttemptFixture } from './fixtures/attempt.js';
import { composeForTest, defaultToolObserver, fixtureTool, inertUpdates, toolObserverFrom, withExecution, withGitHub, withWorkspaces } from './fixtures/composition.js';
import { publicationFixture, type PublicationFixture } from './fixtures/publication.js';
import { observationFixture, observationScenarios } from './fixtures/observation-baseline.js';
import { openStorage } from '../apps/controller/src/modules/storage/index.js';
import { observeToolsForCapture } from '../apps/controller/src/modules/tools/index.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (closers.length) await closers.pop()!(); vi.restoreAllMocks(); });

function bareStorage() {
  const directory = mkdtempSync(join(tmpdir(), 'factory-compose-fixture-'));
  const storage = openStorage({ dataDirectory: directory, busyTimeoutMs: 10 });
  closers.push(() => rmSync(directory, { recursive: true, force: true }));
  return { directory, storage };
}

describe('composeForTest', () => {
  it('declares its defaults in the helper: no host, empty environment, inert updates and a tool observer without node', async () => {
    const { directory, storage } = bareStorage();
    const fetch = vi.spyOn(globalThis, 'fetch');
    const logFailure = vi.fn(); const logNotice = vi.fn();
    const composition = await composeForTest({ directory, storage, logFailure, logNotice });
    closers.push(() => composition.close());
    // `environment: {}`: a GH_CONFIG_DIR in the shell never creates a login, and with no host there is no portal or AI login either.
    expect(composition.modules.githubLogin).toBeUndefined();
    expect(composition.modules.aiLogin).toBeUndefined();
    expect(composition.modules.panelPortal).toBeUndefined();
    await expect(composition.modules.updates!.notice()).resolves.toEqual({ available: false, current_version: '0.0.0-test', latest_version: null, commands: [] });
    expect(fetch).not.toHaveBeenCalled();
    expect(logFailure).not.toHaveBeenCalled(); expect(logNotice).not.toHaveBeenCalled();
    const observed = await defaultToolObserver().observe();
    expect(observed.map(item => item.tool)).toEqual(['git', 'gh', 'maestri', 'omp']);
    expect(observed.every(item => item.state === 'observed')).toBe(true);
  });

  it('defaults logFailure and logNotice to vi.fn() and each default is replaceable by an argument', async () => {
    const { directory, storage } = bareStorage();
    const updates = { notice: vi.fn(async () => ({ available: true, current_version: '1.0.0', latest_version: '2.0.0', commands: [] })) };
    const composition = await composeForTest({ directory, storage, ports: { updates } });
    closers.push(() => composition.close());
    expect(composition.modules.updates).toBe(updates);
    expect(composition.configuration.dataDirectory).toBe(directory);
  });

  it('a duplicated Execution source is still rejected by the composition', async () => {
    const { directory, storage } = bareStorage();
    const f = await attemptFixture();
    closers.push(() => f.close());
    await expect(composeForTest({ directory, storage, ports: { execution: f.execution, executionFactory: withExecution({}) } })).rejects.toThrow('COMPOSITION_EXECUTION_AMBIGUOUS');
  });
});

describe('test adapters', () => {
  const tools = (): ToolObservation[] => (['node', 'git', 'gh', 'maestri', 'omp'] as const).map(fixtureTool);

  it('toolObserverFrom drops node and calls observeTools on every observe()', async () => {
    const observeTools = vi.fn(async () => tools());
    const observer = toolObserverFrom(() => observeTools());
    expect((await observer.observe()).map(item => item.tool)).toEqual(['git', 'gh', 'maestri', 'omp']);
    observeTools.mockImplementationOnce(async () => tools().map(item => item.tool === 'git' ? { ...item, state: 'unavailable' as const, version: null } : item));
    expect((await observer.observe()).find(item => item.tool === 'git')?.state).toBe('unavailable');
    expect((await observer.observe()).find(item => item.tool === 'git')?.state).toBe('observed');
    expect(observeTools).toHaveBeenCalledTimes(3);
    // observeToolsForCapture puts node back in front, so the indexes of git/gh/maestri/omp match fixture `tools[1..4]`.
    expect((await observeToolsForCapture(observer)).map(item => item.tool)).toEqual(['node', 'git', 'gh', 'maestri', 'omp']);
  });

  it('withWorkspaces, withGitHub and withExecution keep the real module and put the double on top', async () => {
    const inspectOrigin = vi.fn();
    const workspaces = withWorkspaces({ inspectOrigin });
    expect(workspaces.inspectOrigin).toBe(inspectOrigin);
    expect(typeof workspaces.prepareAttempt).toBe('function');
    const getIdentity = vi.fn();
    const github = withGitHub({ getIdentity });
    expect(github.getIdentity).toBe(getIdentity);
    expect(typeof github.getProject).toBe('function');
    const { directory, storage } = bareStorage();
    closers.push(() => storage.close());
    const preflight = vi.fn(async () => ({ ready: true, code: null, ompVersion: null }));
    const execution = withExecution({ preflight })({ dataDirectory: directory, persistence: storage.executionPersistence() });
    expect(execution.preflight).toBe(preflight);
    expect(typeof execution.startPassage).toBe('function');
    expect(inertUpdates().notice).toBeTypeOf('function');
  });
});

describe('attemptFixture over the composition', () => {
  async function fixture(): Promise<AttemptFixture> {
    const f = await attemptFixture();
    closers.push(() => f.close());
    return f;
  }

  it('keeps f.observeTools, f.tools, f.dependencies, f.pipeline and f.preparations', async () => {
    const f = await fixture();
    expect(f.tools.map(item => item.tool)).toEqual(['node', 'git', 'gh', 'maestri', 'omp']);
    expect(f.pipeline).toBe(f.composition.modules.pipeline);
    expect(f.preparations).toBe(f.composition.modules.preparations);
    expect(f.dependencies).toMatchObject({ storage: f.storage, preparations: f.preparations, execution: f.execution, workspaces: f.workspaces, observeTools: f.observeTools, hostName: 'test-host', logFailure: f.logFailure });
    expect(f.composition.modules.execution).toBe(f.execution);
  });

  it('runs the pipeline of the composition through f.observeTools, read at every call', async () => {
    const f = await fixture();
    const { body, context } = await f.prepare();
    const operation = await f.pipeline.startAttempt(body, context); await f.pipeline.drain();
    expect(f.observeTools).toHaveBeenCalledTimes(1);
    expect(f.execution.preflight).toHaveBeenCalled();
    expect(f.storage.getAttemptCapture(operation.resource.id).tools.map(item => item.tool)).toEqual(['node', 'git', 'gh', 'maestri', 'omp']);
  });

  it('close() is only composition.close(): one Execution.close() and a closed storage', async () => {
    const f = await attemptFixture();
    await f.close();
    expect(f.execution.close).toHaveBeenCalledTimes(1);
    expect(() => f.storage.checkHealth()).toThrow();
  });
});

describe('publicationFixture and observationFixture', () => {
  it('composed variant uses the pipeline of the composition; the other keeps a module pipeline without publication', async () => {
    const composed: PublicationFixture = await publicationFixture(true);
    closers.push(() => composed.close());
    expect(composed.pipeline).toBe(composed.composition.modules.pipeline);
    const plain: PublicationFixture = await publicationFixture(false);
    closers.push(() => plain.close());
    expect(plain.pipeline).toBe(plain.composition.modules.pipeline);
    expect(plain.pipeline).not.toBe(composed.pipeline);
    expect(composed.workspaces.verifyRetainedDelivery).toBe(composed.verifyRetainedDelivery);
  });

  it('observation fixture exposes the queue that the composition and its projects use, counted over the synthetic GitHub', async () => {
    const f = await observationFixture(observationScenarios[0]!);
    closers.push(() => f.close());
    expect(f.queue).toBeDefined();
    const read = await f.read({ purpose: 'display', trigger: 'manual', repetition: 0, phase: 'cold', consumerId: 'test' });
    expect(read.items.length).toBeGreaterThan(0);
    expect(f.samples.some(sample => sample.category === 'logical')).toBe(true);
  });
});
