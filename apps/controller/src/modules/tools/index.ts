import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { posix } from 'node:path';
import type { ToolObservation } from '#contracts';
import { gitSafety } from '../workspaces/index.js';

export { createRequiredSkills, installedPluginPaths, requiredSkillNames, requiredSkillsMissingError, resolvePluginsDirectory, type LoadedSkill, type RequiredSkills, type RequiredSkillsDependencies } from './skills.js';

type FixedTool = 'git' | 'gh' | 'omp' | 'maestri';
export type ToolPaths = Readonly<Record<FixedTool, string>>;
type Runner = (path: string, args: readonly string[], timeoutMs: number) => Promise<string>;

/** Fixed locations inside the image. Nothing is discovered, saved or chosen at runtime. */
export const imageToolPaths = Object.freeze({ git: '/usr/bin/git', gh: '/usr/local/bin/gh', omp: '/data/omp/bin/omp' });

/** The Maestri CLI comes from `MAESTRI_CLI`; without it, from `$HOME/.maestri/bin/maestri`. */
export function resolveToolPaths(environment: Readonly<Record<string, string | undefined>> = process.env, home: string = homedir()): ToolPaths {
  const configured = environment.MAESTRI_CLI;
  const base = environment.HOME || home;
  return { ...imageToolPaths, maestri: configured ? configured : posix.join(base, '.maestri', 'bin', 'maestri') };
}

const probeTimeoutMs = 5_000;
const unavailableRequirements = ['RF-01', 'RF-06'];
const versionPatterns: Record<Exclude<FixedTool, 'maestri'>, RegExp> = {
  git: /^git version (\S+)/u,
  gh: /^gh version (\S+)/u,
  omp: /^(?:omp\/)?(\S+)$/u,
};

/** The Maestri CLI in the container is the Bridge wrapper: it has no `--version`, and `debug` is the only query that proves the connection. */
const bridgeHealthy = /^Remote connection healthy\.$/u;

/** Diagnostic of an OMP that works but could not be updated when the controller was started. */
const ompUpdateFailedCause = 'OMP_UPDATE_FAILED';

class ToolProbeError extends Error {
  constructor(readonly code: string) { super(code); }
}

function nativeRun(path: string, args: readonly string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(path, [...args], { cwd: process.cwd(), env: process.env, shell: false, timeout: timeoutMs, maxBuffer: 16_384, encoding: 'utf8' },
      (error, stdout) => {
        if (error) {
          const missing = 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
          reject(new ToolProbeError(missing ? 'TOOL_NOT_FOUND' : 'TOOL_VERSION_UNAVAILABLE'));
          return;
        }
        resolve(typeof stdout === 'string' ? stdout : '');
      });
  });
}

function parseVersion(tool: Exclude<FixedTool, 'maestri'>, stdout: string): string | null {
  const line = stdout.split(/\r?\n/u).map(item => item.trim()).find(Boolean);
  const version = line ? versionPatterns[tool].exec(line)?.[1]?.trim() : undefined;
  return version && version.length <= 256 && !/[\x00-\x1f\x7f]/u.test(version) ? version : null;
}

function bridgeConnected(stdout: string): boolean {
  const line = stdout.split(/\r?\n/u).map(item => item.trim()).find(Boolean);
  return line !== undefined && bridgeHealthy.test(line);
}

export interface ToolObserverDependencies {
  paths?: ToolPaths;
  run?: Runner;
  clock?: () => number;
  /** The `omp update` that `fabrica` runs before the controller starts failed. OMP stays usable, so it stays `observed`, with this diagnostic. */
  ompUpdateFailed?: boolean;
}

export interface ToolObserver {
  /** Reads the real `--version` of git, gh and OMP, and confirms the Maestri Bridge, whose CLI has no version (recorded as `observed` with a null version). A missing or broken tool is `unavailable`, never an exception. */
  observe(): Promise<ToolObservation[]>;
}

export function createToolObserver(dependencies: ToolObserverDependencies = {}): ToolObserver {
  const paths = dependencies.paths ?? resolveToolPaths();
  const run = dependencies.run ?? nativeRun;
  const clock = dependencies.clock ?? Date.now;

  async function probe(tool: FixedTool): Promise<{ version: string | null } | { cause: string }> {
    const path = paths[tool];
    if (!posix.isAbsolute(path) || /[\x00-\x1f\x7f]/u.test(path)) return { cause: 'TOOL_PATH_INVALID' };
    try {
      if (tool === 'maestri') return bridgeConnected(await run(path, ['debug'], probeTimeoutMs)) ? { version: null } : { cause: 'TOOL_VERSION_UNAVAILABLE' };
      const version = parseVersion(tool, await run(path, ['--version'], probeTimeoutMs));
      if (!version) return { cause: 'TOOL_VERSION_UNAVAILABLE' };
      if (tool === 'git') {
        // A bare --version succeeds on old Git, but does not attest the no-lazy-fetch protection every workspace operation needs.
        try { await run(path, [...gitSafety.options, '--version'], probeTimeoutMs); }
        catch { return { cause: 'GIT_VERSION_UNSUPPORTED' }; }
      }
      return { version };
    } catch (error) {
      return { cause: error instanceof ToolProbeError ? error.code : 'TOOL_VERSION_UNAVAILABLE' };
    }
  }

  return {
    observe: async () => {
      const tools = ['git', 'gh', 'maestri', 'omp'] as const;
      const results = await Promise.all(tools.map(probe));
      const observedAtMs = clock();
      return tools.map((tool, index): ToolObservation => {
        const result = results[index]!;
        if (!('version' in result)) return { tool, state: 'unavailable', version: null, cause: result.cause, affectedRequirements: unavailableRequirements, observedAtMs };
        const cause = tool === 'omp' && dependencies.ompUpdateFailed ? ompUpdateFailedCause : null;
        return { tool, state: 'observed', version: result.version, cause, affectedRequirements: [], observedAtMs };
      });
    },
  };
}

/** The observations recorded in every Attempt capture: Node plus the four fixed tools, each with its real version (the Maestri Bridge has none). */
export async function observeToolsForCapture(observer: ToolObserver, nodeVersion: string = process.versions.node, clock: () => number = Date.now): Promise<ToolObservation[]> {
  const tools = await observer.observe();
  const node: ToolObservation = { tool: 'node', state: 'observed', version: nodeVersion, cause: null, affectedRequirements: [], observedAtMs: clock() };
  return [node, ...tools];
}
