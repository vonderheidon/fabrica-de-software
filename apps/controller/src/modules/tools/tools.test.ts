import { describe, expect, it, vi } from 'vitest';

const child = vi.hoisted(() => ({ execFile: vi.fn() }));
vi.mock('node:child_process', () => ({ execFile: child.execFile }));
import { Value } from '@sinclair/typebox/value';
import { AttemptCapture } from '#contracts';
import { createToolObserver, imageToolPaths, observeToolsForCapture, resolveToolPaths } from './index.js';

const paths = { git: '/usr/bin/git', gh: '/usr/local/bin/gh', omp: '/data/omp/bin/omp', maestri: '/home/node/.maestri/bin/maestri' };
const answers: Record<string, string> = {
  '/usr/bin/git': 'git version 2.47.3\n', '/usr/local/bin/gh': 'gh version 2.70.0 (2026-01-01)\nhttps://github.com/cli/cli/releases/tag/v2.70.0\n',
  '/data/omp/bin/omp': 'omp/14.2.1\n', '/home/node/.maestri/bin/maestri': 'Remote connection healthy.\nTerminal ID: 35323ED7\nTransport: TCP\n',
};

describe('fixed tool paths', () => {
  it('uses MAESTRI_CLI for the Maestri CLI and falls back to $HOME/.maestri/bin/maestri', () => {
    expect(resolveToolPaths({ MAESTRI_CLI: '/opt/maestri/bin/maestri', HOME: '/home/node' }, '/root').maestri).toBe('/opt/maestri/bin/maestri');
    expect(resolveToolPaths({ HOME: '/home/node' }, '/root').maestri).toBe('/home/node/.maestri/bin/maestri');
    expect(resolveToolPaths({ MAESTRI_CLI: '' }, '/home/aluno').maestri).toBe('/home/aluno/.maestri/bin/maestri');
  });

  it('keeps Git, gh and OMP at the image paths whatever the environment says', () => {
    const resolved = resolveToolPaths({ PATH: '/tmp/evil', GH_PATH: '/tmp/gh', GIT_EXEC_PATH: '/tmp/git' }, '/home/node');
    expect(resolved).toMatchObject(imageToolPaths);
  });
});

describe('tool observer', () => {
  it('records the real version of Git, gh and OMP, and the Maestri Bridge as observed without a version', async () => {
    const run = vi.fn(async (path: string) => answers[path]!);
    const observed = await createToolObserver({ paths, run, clock: () => 7 }).observe();
    expect(observed).toEqual([
      { tool: 'git', state: 'observed', version: '2.47.3', cause: null, affectedRequirements: [], observedAtMs: 7 },
      { tool: 'gh', state: 'observed', version: '2.70.0', cause: null, affectedRequirements: [], observedAtMs: 7 },
      { tool: 'maestri', state: 'observed', version: null, cause: null, affectedRequirements: [], observedAtMs: 7 },
      { tool: 'omp', state: 'observed', version: '14.2.1', cause: null, affectedRequirements: [], observedAtMs: 7 },
    ]);
    expect(run.mock.calls.map(call => call[0]).sort()).toEqual([...Object.values(paths), paths.git].sort());
  });

  it('probes the Maestri Bridge with `debug` only, because its CLI has no --version', async () => {
    const run = vi.fn(async (path: string, _args: readonly string[]) => answers[path]!);
    await createToolObserver({ paths, run }).observe();
    expect(run.mock.calls.filter(call => call[0] === paths.maestri).map(call => call[1])).toEqual([['debug']]);
  });

  it.each([['an unhealthy answer', async () => 'Unknown command.\n'], ['a failing CLI', async () => { throw new Error('exit 1'); }]])(
    'reports the Maestri Bridge as unavailable on %s', async (_name, answer) => {
      const run = async (path: string) => path === paths.maestri ? answer() : answers[path]!;
      const observed = await createToolObserver({ paths, run }).observe();
      expect(observed.find(item => item.tool === 'maestri')).toMatchObject({ state: 'unavailable', version: null, cause: 'TOOL_VERSION_UNAVAILABLE' });
      expect(observed.filter(item => item.state === 'observed').map(item => item.tool)).toEqual(['git', 'gh', 'omp']);
    });

  it('reports a failing tool as unavailable without touching the others', async () => {
    const run = async (path: string) => { if (path === paths.omp) throw new Error('boom'); return answers[path]!; };
    const observed = await createToolObserver({ paths, run }).observe();
    expect(observed.find(item => item.tool === 'omp')).toMatchObject({ state: 'unavailable', version: null, cause: 'TOOL_VERSION_UNAVAILABLE' });
    expect(observed.filter(item => item.state === 'observed').map(item => item.tool)).toEqual(['git', 'gh', 'maestri']);
  });

  it('keeps OMP observed, with its version, and flags only OMP when the update at startup failed', async () => {
    const run = async (path: string) => answers[path]!;
    const observed = await createToolObserver({ paths, run, ompUpdateFailed: true }).observe();
    expect(observed.find(item => item.tool === 'omp')).toMatchObject({ state: 'observed', version: '14.2.1', cause: 'OMP_UPDATE_FAILED' });
    expect(observed.filter(item => item.tool !== 'omp').map(item => item.cause)).toEqual([null, null, null]);
  });

  it('does not mask an unavailable OMP with the update diagnostic', async () => {
    const run = async (path: string) => { if (path === paths.omp) throw new Error('boom'); return answers[path]!; };
    const observed = await createToolObserver({ paths, run, ompUpdateFailed: true }).observe();
    expect(observed.find(item => item.tool === 'omp')).toMatchObject({ state: 'unavailable', cause: 'TOOL_VERSION_UNAVAILABLE' });
  });

  it('runs the real binary without a shell and names a missing one TOOL_NOT_FOUND', async () => {
    child.execFile.mockImplementation((path: string, _args: string[], _options: object, callback: (error: Error | null, stdout?: string) => void) => {
      if (path === '/nonexistent-dir/omp') callback(Object.assign(new Error('spawn'), { code: 'ENOENT' }));
      else callback(null, answers[path] ?? '');
    });
    const observed = await createToolObserver({ paths: { ...paths, omp: '/nonexistent-dir/omp' } }).observe();
    expect(observed.find(item => item.tool === 'omp')).toMatchObject({ state: 'unavailable', version: null, cause: 'TOOL_NOT_FOUND' });
    expect(observed.find(item => item.tool === 'gh')).toMatchObject({ state: 'observed', version: '2.70.0' });
    const options = child.execFile.mock.calls[0]?.[2] as { shell: boolean; timeout: number };
    expect({ shell: options.shell, timeout: options.timeout }).toEqual({ shell: false, timeout: 5000 });
    expect(child.execFile.mock.calls.every(call => String(call[0]).startsWith('/'))).toBe(true);
  });

  it('refuses a Git that does not honor --no-lazy-fetch', async () => {
    const run = async (path: string, args: readonly string[]) => {
      if (path === paths.git && args.includes('--no-lazy-fetch')) throw new Error('unknown option');
      return answers[path]!;
    };
    const git = (await createToolObserver({ paths, run }).observe()).find(item => item.tool === 'git');
    expect(git).toMatchObject({ state: 'unavailable', cause: 'GIT_VERSION_UNSUPPORTED', version: null });
  });

  it('never runs a relative path, so nothing is resolved through PATH', async () => {
    const run = vi.fn(async (path: string) => answers[path]!);
    const observed = await createToolObserver({ paths: { ...paths, maestri: 'maestri' }, run }).observe();
    expect(observed.find(item => item.tool === 'maestri')).toMatchObject({ state: 'unavailable', cause: 'TOOL_PATH_INVALID' });
    expect(run.mock.calls.some(call => call[0] === 'maestri')).toBe(false);
  });

  it('treats an unparseable answer as unavailable', async () => {
    const run = async (path: string) => path === paths.gh ? 'something else\n' : answers[path]!;
    const gh = (await createToolObserver({ paths, run }).observe()).find(item => item.tool === 'gh');
    expect(gh).toMatchObject({ state: 'unavailable', cause: 'TOOL_VERSION_UNAVAILABLE' });
  });
});

describe('tools recorded in each Attempt', () => {
  it('captures Node plus the real version of every fixed tool, in the shape the Attempt capture requires', async () => {
    const run = async (path: string) => answers[path]!;
    const tools = await observeToolsForCapture(createToolObserver({ paths, run }), '24.1.0', () => 9);
    expect(tools.map(item => [item.tool, item.version])).toEqual([['node', '24.1.0'], ['git', '2.47.3'], ['gh', '2.70.0'], ['maestri', null], ['omp', '14.2.1']]);
    expect(Value.Check(AttemptCapture.properties.tools, tools)).toBe(true);
  });
});
