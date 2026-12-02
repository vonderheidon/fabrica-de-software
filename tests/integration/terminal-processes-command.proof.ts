import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { launchCommand, withTerminalProcessGroups, type ExecutionHost } from '../../apps/controller/src/modules/execution/index.js';
import { readProcess } from '../../apps/controller/src/modules/execution/process-table.js';
import { observeTerminalAvailability } from '../../apps/controller/src/modules/execution/terminal-observation.js';

// Opt-in proof (npm run test:http), outside the standard suite that forbids subprocesses. Real Linux processes: the
// command the controller hands to a managed terminal is run by a POSIX shell, as Maestri does, with the terminal's own
// MAESTRI_TERMINAL_ID. Nothing here talks to Maestri: its CLI is a script answering list/check from a file.
const linux = describe.skipIf(process.platform !== 'linux');

// Stands in for OMP: a helper in the group, an escapee in a session of its own, and a state file for the test.
const agent = `const fs = require('node:fs'); const { spawn } = require('node:child_process');
const [state, mode] = process.argv.slice(2);
const stubborn = mode === 'stubborn';
process.on('SIGTERM', () => { if (stubborn) return; fs.writeFileSync(state + '.term', 'SIGTERM'); process.exit(0); });
const sleeper = stubborn ? "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)" : 'setInterval(() => {}, 1000)';
const helper = spawn(process.execPath, ['-e', sleeper], { stdio: 'ignore' });
const escapee = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true });
fs.writeFileSync(state + '.tmp', JSON.stringify({ agent: process.pid, launcher: process.ppid, helper: helper.pid, escapee: escapee.pid,
  agentStat: fs.readFileSync('/proc/self/stat', 'utf8'), launcherStat: fs.readFileSync('/proc/' + process.ppid + '/stat', 'utf8') }));
fs.renameSync(state + '.tmp', state);
setInterval(() => {}, 1000);`;

// A controller reduced to the wire protocol, so that the proof can SIGKILL it like a crashed process.
const miniController = `const net = require('node:net'); const fs = require('node:fs');
const [path] = process.argv.slice(2);
net.createServer(socket => { socket.once('data', () => socket.write('ready\\n')); }).listen(path, () => fs.writeFileSync(path + '.up', '1'));`;

type Reference = { workspaceId: string; terminalName: string; generation: number };
interface Pids { agent: number; launcher: number; helper: number; escapee: number; agentStat: string; launcherStat: string }

let root: string; let state: string; let listed: string;
let hosts: ExecutionHost[]; let spawned: ChildProcess[]; let pids: number[];
const workspaceId = randomUUID();

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'factory-terminals-')); state = join(root, 'state.json'); listed = join(root, 'listed');
  hosts = []; spawned = []; pids = [];
});
afterEach(async () => {
  for (const host of hosts) await host.closeTerminalProcesses?.();
  for (const pid of pids) { try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ } try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  for (const child of spawned) child.kill('SIGKILL');
  await rm(root, { recursive: true, force: true });
});

async function maestri(): Promise<string> {
  const path = join(root, 'maestri');
  await writeFile(path, `#!/bin/sh
if [ "$1" = list ]; then
  printf 'You:\\n  - name: "factory-anchor", maestro: true\\n\\nConnected agents:\\n'
  [ -f '${listed}' ] && printf '  - name: "%s"\\n' "$(cat '${listed}')"
  exit 0
fi
echo "maestri: Terminal '$2' not found" >&2; exit 1
`);
  await chmod(path, 0o755);
  return path;
}
async function controller(): Promise<ExecutionHost> {
  const base: ExecutionHost = { maestriExecutable: await maestri(), ompExecutable: '/usr/bin/true',
    inheritedEnvironment: { MAESTRI_HOST: 'fixture-only', MAESTRI_TOKEN: 'fixture-only', MAESTRI_TERMINAL_ID: randomUUID(), MAESTRI_WORKSPACE_ID: workspaceId } };
  const host = withTerminalProcessGroups(base, { termGraceMs: 400, killWaitMs: 5000 });
  hosts.push(host);
  return host;
}
const newReference = (generation = 1): Reference => ({ workspaceId, terminalName: `factory-${randomUUID()}`, generation });

/** A private launch.json for the agent stand-in, as the controller writes it. */
async function bootstrap(mode: string) {
  const directory = join(root, `launch-${randomUUID()}`); await mkdir(directory, { mode: 0o700 });
  const program = join(root, 'agent.cjs'); await writeFile(program, agent);
  const path = join(directory, 'launch.json');
  await writeFile(path, JSON.stringify({ protocolVersion: 1, cwd: root, ompExecutable: process.execPath, npmCacheDirectory: join(root, 'cache'), args: [program, state, mode] }), { mode: 0o600 });
  return path;
}
/** Runs `command` in a shell that leads its own group, the way a terminal's shell does. */
function terminal(command: string, terminalId: string) {
  const child = spawn('sh', ['-c', command], { env: { ...process.env, MAESTRI_TERMINAL_ID: terminalId }, detached: true, stdio: 'ignore' });
  spawned.push(child);
  const exit = new Promise<number | null>(resolve => child.on('close', code => resolve(code)));
  return { child, exit };
}
async function awaitAgent(): Promise<Pids> {
  await expect.poll(() => existsSync(state), { timeout: 5000 }).toBe(true);
  const read = JSON.parse(await readFile(state, 'utf8')) as Pids;
  pids.push(read.launcher, read.agent, read.helper, read.escapee);
  return read;
}
const gone = async (...list: number[]) => (await Promise.all(list.map(readProcess))).every(entry => entry === null);
const awaitGone = (...list: number[]) => expect.poll(() => gone(...list), { timeout: 5000 }).toBe(true);
const fields = (stat: string) => { const [, , group, session] = stat.slice(stat.lastIndexOf(')') + 2).split(' '); return { group: Number(group), session: Number(session) }; };

async function launchTerminal(host: ExecutionHost, reference: Reference, terminalId: string, mode: string) {
  const command = await host.prepareTerminalLaunch!(reference, launchCommand(await bootstrap(mode)));
  const run = terminal(command, terminalId);
  const started = await awaitAgent();
  host.bindTerminalProcess!({ ...reference, terminalId });
  return { ...run, started };
}

linux('managed terminals as process groups', () => {
  it('runs each launch as leader of its own group and session', async () => {
    const host = await controller(); const reference = newReference(); const terminalId = randomUUID();
    const { started } = await launchTerminal(host, reference, terminalId, 'cooperative');
    for (const stat of [started.launcherStat, started.agentStat]) {
      expect(fields(stat)).toEqual({ group: started.launcher, session: started.launcher });
    }
    expect(fields(await readFile(`/proc/${started.helper}/stat`, 'utf8'))).toEqual({ group: started.launcher, session: started.launcher });
    expect(fields(await readFile(`/proc/${started.escapee}/stat`, 'utf8')).group).toBe(started.escapee);
    expect(started.launcher).not.toBe(process.pid);
  });

  it('refuses to start OMP when the launcher does not lead its own group', async () => {
    const host = await controller();
    const command = await host.prepareTerminalLaunch!(newReference(), launchCommand(await bootstrap('cooperative')));
    // Without `setsid` the launcher shares the shell's group: only the part after it is the shipped command.
    const unisolated = command.replace(' /usr/bin/setsid --wait', '');
    expect(await terminal(unisolated, randomUUID()).exit).toBe(2);
    expect(existsSync(state)).toBe(false);
  });

  it('stops with SIGTERM first and confirms by the absence of the group and of the terminal processes', async () => {
    const host = await controller(); const reference = newReference(); const terminalId = randomUUID();
    const { started, exit } = await launchTerminal(host, reference, terminalId, 'cooperative');
    await writeFile(listed, reference.terminalName);
    const observe = () => observeTerminalAvailability(host, { ...reference, terminalId });
    expect(await observe()).toBe('running');
    expect(await host.confirmStoppedTerminal!({ ...reference, terminalId })).toBe(false);

    await host.stopTerminal!({ ...reference, terminalId });

    expect(await gone(started.launcher, started.agent, started.helper, started.escapee)).toBe(true);
    expect(await readFile(`${state}.term`, 'utf8')).toBe('SIGTERM'); // a cooperative group never needed SIGKILL
    expect(await host.confirmStoppedTerminal!({ ...reference, terminalId })).toBe(true);
    expect(await observe()).toBe('stopped');
    await exit;
  });

  it('escalates to SIGKILL for a group that ignores SIGTERM', async () => {
    const host = await controller(); const reference = newReference(); const terminalId = randomUUID();
    const { started } = await launchTerminal(host, reference, terminalId, 'stubborn');
    const began = Date.now();
    await host.stopTerminal!({ ...reference, terminalId });
    expect(Date.now() - began).toBeGreaterThanOrEqual(400);
    expect(await gone(started.launcher, started.agent, started.helper, started.escapee)).toBe(true);
    expect(await host.confirmStoppedTerminal!({ ...reference, terminalId })).toBe(true);
  });

  it('stops a launch before the terminal handshake and refuses its launcher if it connects late', async () => {
    const host = await controller(); const reference = newReference();
    const command = await host.prepareTerminalLaunch!(reference, launchCommand(await bootstrap('cooperative')));
    expect(await host.stopPendingTerminal!(reference)).toBe(true);
    expect(await terminal(command, randomUUID()).exit).toBe(2);
    expect(existsSync(state)).toBe(false);
  });

  it('kills the group of a launcher whose controller connection drops', async () => {
    const host = await controller(); const reference = newReference(); const terminalId = randomUUID();
    const { started } = await launchTerminal(host, reference, terminalId, 'cooperative');
    await host.closeTerminalProcesses!();
    await awaitGone(started.launcher, started.agent, started.helper);
  });

  it('kills the group when the controller process itself disappears', async () => {
    const path = join(root, 'watch.sock'); const script = join(root, 'controller.cjs'); await writeFile(script, miniController);
    const controllerProcess = spawn(process.execPath, [script, path], { stdio: 'ignore' }); spawned.push(controllerProcess);
    await expect.poll(() => existsSync(`${path}.up`), { timeout: 5000 }).toBe(true);
    const command = `/usr/bin/env 'FACTORY_LAUNCH_SOCKET=${path}' FACTORY_LAUNCH_ID=${'ab'.repeat(16)} /usr/bin/setsid --wait ${launchCommand(await bootstrap('cooperative'))}`;
    terminal(command, randomUUID());
    const started = await awaitAgent();
    expect(await gone(started.launcher, started.agent, started.helper)).toBe(false);

    controllerProcess.kill('SIGKILL');

    await awaitGone(started.launcher, started.agent, started.helper);
  });

  it('observes a terminal after the controller restarts: its group died with the controller, an escapee did not', async () => {
    const reference = newReference(); const terminalId = randomUUID();
    const former = await controller();
    const { started } = await launchTerminal(former, reference, terminalId, 'cooperative');
    await former.closeTerminalProcesses!();
    await awaitGone(started.launcher, started.agent, started.helper);

    const restarted = await controller();
    await writeFile(listed, reference.terminalName);
    const observe = () => observeTerminalAvailability(restarted, { ...reference, terminalId });
    // The escapee left the group but kept the terminal's MAESTRI_TERMINAL_ID: only the processes can tell.
    expect(await observe()).toBe('running');
    expect(await restarted.confirmStoppedTerminal!({ ...reference, terminalId })).toBe(false);
    process.kill(started.escapee, 'SIGKILL');
    await awaitGone(started.escapee);
    expect(await observe()).toBe('stopped');
    expect(await restarted.confirmStoppedTerminal!({ ...reference, terminalId })).toBe(true);
    await rm(listed);
    expect(await observe()).toBe('missing');
    expect(await restarted.confirmStoppedTerminal!({ ...reference, terminalId })).toBe(true);
  });

  it('observes and stops a terminal that outlived the controller restart, by its MAESTRI_TERMINAL_ID', async () => {
    const reference = newReference(); const terminalId = randomUUID();
    const survivor = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { env: { ...process.env, MAESTRI_TERMINAL_ID: terminalId.toUpperCase() }, detached: true, stdio: 'ignore' });
    spawned.push(survivor); pids.push(survivor.pid!);
    await expect.poll(async () => !(await gone(survivor.pid!)), { timeout: 5000 }).toBe(true);
    const restarted = await controller();
    const observe = () => observeTerminalAvailability(restarted, { ...reference, terminalId });

    expect(await observe()).toBe('uncertain'); // not on the canvas, yet running: a divergence
    await writeFile(listed, reference.terminalName);
    expect(await observe()).toBe('running');
    expect(await restarted.confirmStoppedTerminal!({ ...reference, terminalId })).toBe(false);

    await restarted.stopTerminal!({ ...reference, terminalId });

    expect(await gone(survivor.pid!)).toBe(true);
    expect(await observe()).toBe('stopped');
    expect(await restarted.confirmStoppedTerminal!({ ...reference, terminalId })).toBe(true);
  });
});
