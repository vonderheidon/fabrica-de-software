import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { ExecutionHost } from './index.js';
import type { CliReply, CliRunner } from './adapters/maestri-omp/native.js';
import { observeTerminalAvailability, type TerminalProcessProbe } from './terminal-observation.js';

function fixture() {
  const anchorId = randomUUID(); const workspaceId = randomUUID();
  const reference = { workspaceId, terminalId: randomUUID(), terminalName: `factory-${randomUUID()}`, generation: 2 };
  const host: ExecutionHost = { maestriExecutable: '/home/node/.maestri/bin/maestri', ompExecutable: '/data/omp/bin/omp',
    inheritedEnvironment: { MAESTRI_HOST: 'host.docker.internal:4000', MAESTRI_TOKEN: 'test-only', MAESTRI_TERMINAL_ID: anchorId, MAESTRI_WORKSPACE_ID: workspaceId } };
  const listing = (...names: string[]) => `You:\n  - name: "factory-anchor", maestro: true\n\nConnected agents:\n${names.map(name => `  - name: "${name}"\n`).join('')}`;
  let list: CliReply = { exitCode: 0, stdout: listing() };
  let check: CliReply = { exitCode: 1, stdout: '', stderr: `maestri: Terminal '${reference.terminalName}' not found\n` };
  const run = vi.fn<CliRunner>(async (_executable, args) => args[0] === 'list' ? list : check);
  const probe = vi.fn<TerminalProcessProbe>(async () => false);
  return { host, reference, run, probe, listing, observe: (target: { terminalName: string; workspaceId?: string; terminalId?: string } = reference) =>
    observeTerminalAvailability(host, target, run, probe),
  setList: (reply: CliReply) => { list = reply; }, setCheck: (reply: CliReply) => { check = reply; } };
}

describe('terminal availability through the Maestri CLI', () => {
  it('asks the CLI at the fixed path, with the anchor environment, for list and then check by name', async () => {
    const f = fixture();
    expect(await f.observe()).toBe('missing');
    expect(f.run.mock.calls.map(call => [call[0], call[1], call[3]])).toEqual([
      [f.host.maestriExecutable, ['list'], f.host.inheritedEnvironment],
      [f.host.maestriExecutable, ['check', f.reference.terminalName], f.host.inheritedEnvironment],
    ]);
  });
  it('reads running and stopped from the processes carrying the terminal id once the canvas lists it', async () => {
    const f = fixture();
    f.setList({ exitCode: 0, stdout: f.listing(f.reference.terminalName) });
    expect(await f.observe()).toBe('stopped');
    expect(f.probe).toHaveBeenCalledExactlyOnceWith(f.reference.terminalId);
    f.probe.mockResolvedValue(true);
    expect(await f.observe()).toBe('running');
    expect(f.run).toHaveBeenCalledTimes(2); // list only: a listed name needs no check
  });
  it('is uncertain where canvas and processes diverge or the identity needed to look for processes is missing', async () => {
    const f = fixture();
    f.probe.mockResolvedValue(true); // absent from the canvas, yet something still runs under its id
    expect(await f.observe()).toBe('uncertain');
    f.probe.mockRejectedValue(new Error('no /proc'));
    expect(await f.observe()).toBe('uncertain');
    f.setList({ exitCode: 0, stdout: f.listing(f.reference.terminalName) });
    expect(await f.observe()).toBe('uncertain');
    expect(await f.observe({ terminalName: f.reference.terminalName })).toBe('uncertain'); // listed, no id to look for
  });
  it('confirms absence only from the CLI own not-found answer for an unlisted name', async () => {
    const f = fixture();
    expect(await f.observe({ terminalName: f.reference.terminalName })).toBe('missing');
    f.setCheck({ exitCode: 1, stdout: '', stderr: `Terminal '${f.reference.terminalName}' not found` });
    expect(await f.observe()).toBe('missing');
    for (const reply of [
      { exitCode: 1, stdout: '', stderr: `maestri: No connection to '${f.reference.terminalName}'` },
      { exitCode: 1, stdout: '', stderr: `maestri: Terminal 'factory-${randomUUID()}' not found` },
      { exitCode: 0, stdout: 'terminal contents', stderr: '' },
      { exitCode: 1, stdout: 'terminal contents', stderr: `maestri: Terminal '${f.reference.terminalName}' not found` },
      { exitCode: 1, stdout: '' },
    ]) {
      f.setCheck(reply);
      expect(await f.observe()).toBe('uncertain');
    }
  });
  it('stays uncertain when the Bridge does not answer for this anchor or the reference is foreign', async () => {
    const f = fixture();
    for (const reply of [{ exitCode: 1, stdout: '' }, { exitCode: 0, stdout: '' }, { exitCode: 0, stdout: 'Connected agents:\n' }]) {
      f.setList(reply); expect(await f.observe()).toBe('uncertain');
    }
    expect(f.run).toHaveBeenCalledTimes(3);
    f.setList({ exitCode: 0, stdout: f.listing() });
    f.run.mockClear();
    expect(await f.observe({ ...f.reference, workspaceId: randomUUID() })).toBe('uncertain');
    expect(await f.observe({ terminalName: 'manual' })).toBe('uncertain');
    expect(await f.observe({ terminalName: f.reference.terminalName, terminalId: randomUUID() })).toBe('uncertain');
    expect(await f.observe({ ...f.reference, terminalId: 'not-a-uuid' })).toBe('uncertain');
    expect(f.run).not.toHaveBeenCalled();
  });
  it('keeps an unreachable CLI uncertain', async () => {
    const f = fixture();
    f.run.mockRejectedValueOnce(new Error('CLI_UNAVAILABLE'));
    expect(await f.observe()).toBe('uncertain');
    expect(await observeTerminalAvailability({ ...f.host, inheritedEnvironment: {} }, f.reference, f.run)).toBe('uncertain');
  });
});
