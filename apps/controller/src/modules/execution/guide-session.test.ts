import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ExecutionHost, ExecutionOptions, ExecutionPersistence, GuideSessionRequest } from './index.js';
import { createMaestriOmp } from './adapters/maestri-omp/adapter.js';
import type { CliRunner } from './adapters/maestri-omp/native.js';
import { loadRoleResources } from './roles.js';

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
const until = async (condition: () => boolean, ms = 5000) => {
  const deadline = Date.now() + ms;
  while (!condition()) { if (Date.now() > deadline) throw new Error('CONDITION_TIMEOUT'); await new Promise(resolve => setTimeout(resolve, 20)); }
};

/**
 * A Maestri double. The terminal runs a shell wrapper that records its own terminal id and, when OMP exits, an end marker;
 * subprocesses are forbidden here, so the double plays that wrapper: it writes the first file at once and `stop` writes the second.
 */
function fixture(hostOptions: { focus?: boolean } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'factory-guide-session-'));
  const project = join(directory, 'project');
  mkdirSync(project);
  const workspaceId = randomUUID(); const anchorId = randomUUID();
  const terminals: string[] = [];
  const commands: string[] = [];
  const directories: string[] = [];
  const asks: string[][] = [];
  const recruited: string[] = [];
  const run = vi.fn<CliRunner>(async (_executable, args) => {
    if (args[0] === 'recruit') {
      const terminalId = randomUUID(); terminals.push(terminalId); recruited.push(args[1]!);
      const command = args[args.indexOf('--command') + 1]!;
      commands.push(command); directories.push(args[args.indexOf('--dir') + 1]!);
      const marker = (name: string) => new RegExp(`'([^']*/${name})'`, 'u').exec(command)![1]!;
      writeFileSync(marker('terminal-id'), terminalId);
      endings.set(terminalId, marker('ended'));
    }
    if (args[0] === 'ask') asks.push([...args]);
    return { exitCode: 0, stdout: '' };
  });
  const endings = new Map<string, string>();
  const opened: Array<{ workspaceId: string; terminalId: string }> = [];
  const host: ExecutionHost = { maestriExecutable: '/maestri', ompExecutable: '/data/omp/bin/omp',
    inheritedEnvironment: { MAESTRI_HOST: 'h', MAESTRI_TOKEN: 't', MAESTRI_TERMINAL_ID: anchorId, MAESTRI_WORKSPACE_ID: workspaceId },
    ...(hostOptions.focus === false ? {} : { openExistingTerminal: async (reference: { workspaceId: string; terminalId: string }) => { opened.push(reference); } }) };
  const options: ExecutionOptions = { dataDirectory: join(directory, 'data'), persistence: {} as ExecutionPersistence, host, guidePollMs: 20 };
  mkdirSync(options.dataDirectory);
  const execution = createMaestriOmp(options, loadRoleResources(), { runCli: run });
  cleanups.push(() => { void execution.close(); rmSync(directory, { recursive: true, force: true }); });
  const profile = { name: 'Guia', executor: 'maestri-omp' as const, provider: 'anthropic', model: 'model-g', effort: 'high', guidance: '' };
  const request = (extra: Partial<GuideSessionRequest> = {}): GuideSessionRequest =>
    ({ projectId: 'p1', cwd: project, profile, briefing: 'Você é o Guia.', onEnded: () => undefined, ...extra });
  const stop = (terminalId: string) => writeFileSync(endings.get(terminalId)!, '');
  return { directory, project, workspaceId, terminals, commands, directories, asks, recruited, opened, run, execution, request, stop };
}

describe('Sessão do Guia fora de tentativa', () => {
  it('opens a managed terminal that runs OMP in the project folder with the guide profile', async () => {
    const f = fixture();
    const outcome = await f.execution.openGuideSession(f.request());
    expect(outcome.action).toBe('opened');
    expect(f.recruited).toEqual([outcome.terminalName]);
    expect(f.directories).toEqual([f.project]);
    expect(f.commands[0]).toEqual(expect.stringContaining('/data/omp/bin/omp'));
    expect(f.commands[0]).toEqual(expect.stringContaining('model-g'));
  });

  it('AC-2: opening again with the session open focuses the same terminal, and Nova sessão opens another', async () => {
    const f = fixture();
    const first = await f.execution.openGuideSession(f.request());
    const again = await f.execution.openGuideSession(f.request());
    expect(again).toMatchObject({ action: 'focused', focused: true, sessionId: first.sessionId, terminalName: first.terminalName });
    expect(f.recruited).toHaveLength(1);
    expect(f.opened).toEqual([{ workspaceId: f.workspaceId, terminalId: f.terminals[0] }]);

    const fresh = await f.execution.openGuideSession(f.request({ newSession: true }));
    expect(fresh.action).toBe('opened');
    expect(fresh.sessionId).not.toBe(first.sessionId);
    expect(f.recruited).toHaveLength(2);
    // The new one is now the current session.
    expect((await f.execution.openGuideSession(f.request())).sessionId).toBe(fresh.sessionId);
    expect(f.opened.at(-1)).toEqual({ workspaceId: f.workspaceId, terminalId: f.terminals[1] });
  });

  it('AC-2: a host that cannot focus answers with the session\'s terminal, focused false, and opens nothing else', async () => {
    const f = fixture({ focus: false });
    const first = await f.execution.openGuideSession(f.request());
    const again = await f.execution.openGuideSession(f.request());
    expect(again).toMatchObject({ action: 'focused', focused: false, sessionId: first.sessionId, terminalName: first.terminalName });
    expect(f.recruited).toHaveLength(1);
    expect((await f.execution.openGuideSession(f.request({ newSession: true }))).action).toBe('opened');
  });

  it('keeps one current session per project', async () => {
    const f = fixture();
    const a = await f.execution.openGuideSession(f.request({ projectId: 'p1' }));
    const b = await f.execution.openGuideSession(f.request({ projectId: 'p2' }));
    expect(b.action).toBe('opened');
    expect(b.sessionId).not.toBe(a.sessionId);
  });

  it('sends an instruction to the open session instead of opening another', async () => {
    const f = fixture();
    const first = await f.execution.openGuideSession(f.request());
    const outcome = await f.execution.openGuideSession(f.request({ instruction: 'Triar a issue #7' }));
    expect(outcome).toMatchObject({ action: 'instructed', sessionId: first.sessionId });
    expect(f.recruited).toHaveLength(1);
    expect(f.asks).toHaveLength(1);
    expect(f.asks[0]![1]).toBe(first.terminalName);
    expect(f.asks[0]).toContain('--raw');
  });

  it('AC-4: newSession with an instruction opens another session already carrying that instruction without asking the open one', async () => {
    const f = fixture();
    const first = await f.execution.openGuideSession(f.request());
    const fresh = await f.execution.openGuideSession(f.request({ newSession: true, instruction: 'Use /triage na issue #42.' }));
    expect(fresh.action).toBe('opened');
    expect(fresh.sessionId).not.toBe(first.sessionId);
    expect(f.recruited).toHaveLength(2);
    expect(f.asks).toHaveLength(0);
    expect(f.commands[1]).toContain('Use /triage na issue #42.');
  });

  it('AC-3: when OMP ends, the session is reported ended once and the next open starts a new one', async () => {
    const f = fixture();
    const onEnded = vi.fn();
    const first = await f.execution.openGuideSession(f.request({ onEnded }));
    expect(onEnded).not.toHaveBeenCalled();
    f.stop(f.terminals[0]!);
    await until(() => onEnded.mock.calls.length > 0);
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(onEnded).toHaveBeenCalledTimes(1);
    const next = await f.execution.openGuideSession(f.request());
    expect(next.action).toBe('opened');
    expect(next.sessionId).not.toBe(first.sessionId);
  });
});
