import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Writable } from 'node:stream';
import { vi } from 'vitest';
import { containerProjectsDirectory, type GitHubQueryResult, type IssueContext, type ProjectItem, type ToolObservation, type UpdateNoticeView } from '#contracts';
import { composeController, type Composition, type CompositionInput, type CompositionOverrides, type CompositionPorts } from '../../apps/controller/src/composition.js';
import type { ControllerConfiguration } from '../../apps/controller/src/config.js';
import { createApp } from '../../apps/controller/src/http/app.js';
import type { Storage } from '../../apps/controller/src/modules/storage/index.js';
import { agentBriefOf, createGitHub, type GitHub, type GitHubClient, type IssueCommentConfirmationContext, type IssueQueueContext, type IssueStatusConfirmationContext } from '../../apps/controller/src/modules/github/index.js';
import { createWorkspaces, type WorkspaceOptions, type Workspaces } from '../../apps/controller/src/modules/workspaces/index.js';
import { createExecution, type Execution } from '../../apps/controller/src/modules/execution/index.js';
import type { RequiredSkills, ToolObserver } from '../../apps/controller/src/modules/tools/index.js';
import type { Updates } from '../../apps/controller/src/modules/updates/index.js';

// Test-only defaults of the composition. Every one of them is visible here, replaceable by an argument of `composeForTest`,
// and none of them lives in `apps/controller/src/composition.ts` (SPEC §5.7.5 and §5.7.6).

/** A tool as the fixtures observe it: present, with a version, `omp` being the one the Execution double reports. */
export function fixtureTool(tool: ToolObservation['tool']): ToolObservation {
  return { tool, state: 'observed', version: tool === 'omp' ? '18.11.1' : '1.0.0', cause: null, affectedRequirements: [], observedAtMs: 1 };
}

/** Default `ports.toolObserver`: observes `git`, `gh`, `maestri` and `omp`. `node` comes from `observeToolsForCapture`, never from an observer. */
export function defaultToolObserver(): ToolObserver {
  return { observe: async () => (['git', 'gh', 'maestri', 'omp'] as const).map(fixtureTool) };
}

/** Default `ports.skills`: the plugin is installed and every required skill present, so no launch is blocked. */
export function completeSkills(): RequiredSkills {
  return {
    check: async () => ({ state: 'complete', list_version: 1, missing: [], recovery: null }),
    readSkill: async name => {
      const content = `---\nname: ${name}\n---\n\n# ${name}\n`;
      return {
        name,
        plugin: 'mattpocock-skills',
        path: `skills/engineering/${name}/SKILL.md`,
        content,
        sha256: createHash('sha256').update(content, 'utf8').digest('hex'),
      };
    },
  };
}

/** Default `ports.updates`: inert, no network. The real URL of `package.json` does not resolve from the sources. */
export function inertUpdates(): Updates {
  const notice: UpdateNoticeView = { available: false, current_version: '0.0.0-test', latest_version: null, commands: [] };
  return { notice: async () => structuredClone(notice) };
}

/**
 * Test adapter: a `ToolObserver` over an `observeTools` that also reports `node` (the shape the fixtures expose as `f.observeTools`).
 * `observeToolsForCapture` puts `node` in front of what the observer returns, so the entry is dropped here. The function is called
 * on every `observe()`, never captured, so `vi.spyOn(fixture, 'observeTools')` and `mockImplementationOnce` keep working.
 */
export function toolObserverFrom(observeTools: () => Promise<ToolObservation[]>): ToolObserver {
  return { observe: async () => (await observeTools()).filter(observation => observation.tool !== 'node') };
}

/**
 * `real` with `layers` on top, read live: at every access the first layer that has the property wins, then `real`. A fixture hands its double
 * (a plain object) as a layer, so what a test does to it after composing (`Object.assign(f.workspaces, …)`, `vi.spyOn(f.github, …)`, an assignment)
 * reaches the module that was built over it, as it did when the pipeline held the double itself.
 */
export function layered<T extends object>(real: T, ...layers: readonly object[]): T {
  const owner = (key: string | symbol): object => layers.find(layer => key in layer) ?? real;
  return new Proxy(real, {
    get: (_target, key) => Reflect.get(owner(key), key),
    has: (_target, key) => key in owner(key),
    ownKeys: () => [...new Set([...layers.flatMap(layer => Reflect.ownKeys(layer)), ...Reflect.ownKeys(real)])],
    getOwnPropertyDescriptor: (_target, key) => {
      const descriptor = Reflect.getOwnPropertyDescriptor(owner(key), key);
      return descriptor ? { ...descriptor, configurable: true } : undefined;
    },
  });
}

/**
 * The real `Workspaces` without Git context, with the methods of `partial` on top (live). Never a `Partial` handed to a module.
 * `absent` names members the module must not offer: the pipeline treats them as optional, so they read as `undefined` unless `partial` has them.
 */
export function withWorkspaces(partial: Partial<Workspaces>, options: Pick<WorkspaceOptions, 'dataDirectory' | 'projectStorage'> & { github?: WorkspaceOptions['github']; absent?: readonly (keyof Workspaces)[] } = {}): Workspaces {
  const { github = createGitHub(), absent = [], ...rest } = options;
  return layered(createWorkspaces({ github, ...rest }), partial, Object.fromEntries(absent.map(name => [name, undefined])));
}

/** The real GitHub client without context, with the functions of `partial` on top (live). */
export function withGitHub(partial: Partial<GitHubClient>): GitHubClient {
  return layered(createGitHub(), partial);
}

/**
 * `getIssueContextById` of a `GitHub` double (queue and complete reads only) as the full-purpose reader of `GitHubClient`, which the
 * publication of the pipeline needs. Queue reads keep their options; the other purposes get the complete context, a superset of every projection.
 */
export function purposeIssueReader(source: Pick<GitHub, 'getIssueContextById'>): GitHubClient['getIssueContextById'] {
  function getIssueContextById(id: string, options: { purpose: 'comment_confirmation' }): Promise<GitHubQueryResult<IssueCommentConfirmationContext>>;
  function getIssueContextById(id: string, options: { purpose: 'status_confirmation' }): Promise<GitHubQueryResult<IssueStatusConfirmationContext>>;
  function getIssueContextById(id: string, options: { purpose: 'queue' }): Promise<GitHubQueryResult<IssueQueueContext | ProjectItem>>;
  function getIssueContextById(id: string, options?: { purpose?: undefined }): Promise<GitHubQueryResult<IssueContext | ProjectItem>>;
  function getIssueContextById(id: string, options?: { purpose?: 'queue' | 'comment_confirmation' | 'status_confirmation' | undefined }): Promise<GitHubQueryResult<unknown>> {
    // Read from `source` at every call: a test may replace `getIssueContextById` of the double after composing.
    return options?.purpose === 'queue' ? source.getIssueContextById(id, { purpose: 'queue' }) : source.getIssueContextById(id);
  }
  return getIssueContextById;
}

/**
 * `getIssueObservation` of a `GitHub` double: the account, the complete issue and the project read through the double's own
 * `getIdentity`, `getIssueContextById` and `getProject` at every call, so a test that replaces one of them still steers the observation.
 */
export function observationFrom(source: Pick<GitHub, 'getIdentity' | 'getIssueContextById' | 'getProject'>): GitHubClient['getIssueObservation'] {
  return async (id, projectId) => {
    const [identity, issue, project] = await Promise.all([source.getIdentity(), source.getIssueContextById(id), projectId === null ? null : source.getProject(projectId)]);
    const parts = [identity, issue, ...(project ? [project] : [])];
    const state = parts.find(part => part.state !== 'complete')?.state ?? 'complete';
    const retryAtMs = Math.max(0, ...parts.map(part => part.retryAtMs ?? 0)) || null;
    const full = issue.data && 'body' in issue.data ? issue.data : null;
    if (!identity.data || !full) return { state: state === 'complete' ? 'unavailable' : state, data: null, diagnostics: [], retryAtMs };
    const { comments, references: _references, ...queue } = full;
    const agentBrief = agentBriefOf(comments);
    return { state, data: { identity: identity.data, issue: agentBrief === null ? queue : { ...queue, agentBrief }, project: project?.data ?? null }, diagnostics: [], retryAtMs };
  };
}

/** An `executionFactory` for `ports.executionFactory`: the real `createExecution(options)` with the methods of `partial` on top. */
export function withExecution(partial: Partial<Execution>): typeof createExecution {
  return options => ({ ...createExecution(options), ...partial });
}

export interface ComposeForTestOptions {
  /** Data directory of the default configuration. A new temporary directory when absent. */
  directory?: string;
  /** Already open; the composition owns it from here on. */
  storage: Storage;
  configuration?: ControllerConfiguration;
  ports?: CompositionPorts;
  /** Overrides of internal modules, with the same name as `CompositionOverrides`. They are allowlisted per file (`tests/composition-overrides.test.ts`). */
  overrides?: CompositionOverrides;
  /** Default: `vi.fn()`. */
  logFailure?: CompositionInput['logFailure'];
  /** Default: `vi.fn()`. */
  logNotice?: CompositionInput['logNotice'];
  /** Default: `{}`, so `GH_CONFIG_DIR` or `FABRICA_OMP_UPDATE` of the shell never reach the composition. */
  environment?: CompositionInput['environment'];
}

export function configurationForTest(directory: string): ControllerConfiguration {
  return Object.freeze({ host: '127.0.0.1' as const, port: 4310, browserOrigin: 'http://127.0.0.1:4310', dataDirectory: directory,
    projectsDirectory: containerProjectsDirectory, projectsHostPath: null, logLevel: 'silent', portalName: 'Fábrica' });
}

/**
 * The production composition with explicit test defaults: `logFailure` and `logNotice` are `vi.fn()`, `environment` is `{}`, there is
 * no `host` (so no authorization of any kind), `ports.updates` is inert, `ports.skills` finds every required skill and `ports.toolObserver` observes git, gh, maestri and omp.
 * What is not passed is the real module, never a partial one.
 */
export async function composeForTest(options: ComposeForTestOptions): Promise<Composition> {
  const configuration = options.configuration ?? configurationForTest(options.directory ?? mkdtempSync(join(tmpdir(), 'factory-composition-')));
  return composeController({
    configuration, storage: options.storage,
    logFailure: options.logFailure ?? vi.fn<CompositionInput['logFailure']>(),
    logNotice: options.logNotice ?? vi.fn<CompositionInput['logNotice']>(),
    environment: options.environment ?? {},
    ports: { toolObserver: defaultToolObserver(), skills: completeSkills(), updates: inertUpdates(), ...options.ports },
    ...(options.overrides ? { overrides: options.overrides } : {}),
  });
}

/** `composeForTest` plus `createApp`. If `createApp` throws, the composition is closed and the error is rethrown. */
export async function appForTest(options: ComposeForTestOptions & { logDestination?: Writable }): Promise<ReturnType<typeof createApp>> {
  const { logDestination, ...composeOptions } = options;
  const composition = await composeForTest(composeOptions);
  try { return createApp(composition, logDestination ? { logDestination } : {}); }
  catch (error) { await composition.close(); throw error; }
}
