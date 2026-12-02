import { randomBytes } from 'node:crypto';
import { createServer, type Server, type Socket } from 'node:net';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExecutionHost } from './index.js';
import { ExecutionError } from './errors.js';
import { listProcesses, readProcess, terminalProcesses, type ProcessEntry } from './process-table.js';
import { observeTerminalAvailability } from './terminal-observation.js';

type Reference = { workspaceId: string; terminalName: string; terminalId?: string; generation?: number };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** One launch of a managed terminal. `pgid` is the launcher's own group and session, reported once it connects. */
interface Launch { id: string; generation: number; terminalId?: string; pgid?: number; connection?: Socket | undefined; refused: boolean }

export interface TerminalProcessOptions {
  /** Time between SIGTERM and SIGKILL. */
  termGraceMs?: number;
  /** Time SIGKILL gets to take effect before the stop is reported unconfirmed. */
  killWaitMs?: number;
}

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/**
 * Managed terminals as process groups of the Linux container.
 *
 * Every launch runs under `setsid`, so the launcher leads its own group and session. It keeps one connection to a
 * private Unix socket of this controller and SIGKILLs its group if that connection drops, so the agents die with the
 * controller. Stopping signals the group (SIGTERM, then SIGKILL) and is confirmed only by the absence of processes
 * of that group or carrying the terminal's MAESTRI_TERMINAL_ID. After a restart the registry is empty and the
 * terminal is observed through those processes alone.
 */
export function withTerminalProcessGroups(host: ExecutionHost, options: TerminalProcessOptions = {}): ExecutionHost {
  if (process.platform !== 'linux' || host.prepareTerminalLaunch || host.stopTerminal || host.confirmStoppedTerminal) return host;
  const termGraceMs = options.termGraceMs ?? 5000; const killWaitMs = options.killWaitMs ?? 5000;
  const launches = new Map<string, Launch>();
  const byId = new Map<string, Launch>();
  const key = (reference: Reference) => `${reference.workspaceId.toLowerCase()}/${reference.terminalName}`;
  let listening: Promise<{ path: string; server: Server; directory: string }> | undefined;

  const answer = (socket: Socket, line: string) => {
    const [verb, id, pid, ...extra] = line.split(' ');
    const launch = id ? byId.get(id) : undefined;
    const target = Number(pid);
    void (async () => {
      const leader = verb === 'hello' && extra.length === 0 && Number.isSafeInteger(target) && target > 1 ? await readProcess(target) : null;
      // Only a launcher that leads its own group and session may be tracked: the group is what stop kills.
      if (!launch || launch.refused || launch.connection || !leader || leader.group !== target || leader.session !== target || socket.destroyed) {
        socket.end('refused\n'); return;
      }
      launch.connection = socket; launch.pgid = target;
      socket.on('close', () => { if (launch.connection === socket) launch.connection = undefined; });
      socket.write('ready\n');
    })().catch(() => socket.destroy());
  };
  const listen = () => listening ??= (async () => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-launch-'));
    const path = join(directory, 'watch.sock');
    const server = createServer(socket => {
      let buffered = '';
      const timer = setTimeout(() => socket.destroy(), 5000);
      socket.setEncoding('utf8');
      socket.on('error', () => {});
      socket.once('close', () => clearTimeout(timer));
      socket.on('data', function onData(chunk: string) {
        buffered += chunk;
        const end = buffered.indexOf('\n');
        if (end < 0 && buffered.length < 256) return;
        socket.off('data', onData); clearTimeout(timer);
        if (end < 0) { socket.destroy(); return; }
        answer(socket, buffered.slice(0, end));
      });
    });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(path, resolve); });
    await chmod(path, 0o600);
    return { path, server, directory };
  })().catch(error => { listening = undefined; throw error; });

  const members = async (launch: { pgid?: number; terminalId?: string }): Promise<ProcessEntry[]> => {
    const group = launch.pgid;
    const inGroup = group === undefined ? [] : (await listProcesses()).filter(entry => entry.group === group || entry.session === group);
    const owned = launch.terminalId ? await terminalProcesses(launch.terminalId) : [];
    return [...new Map([...inGroup, ...owned].map(entry => [entry.pid, entry])).values()];
  };
  const signalAll = async (found: ProcessEntry[], signal: NodeJS.Signals) => {
    const own = (await readProcess(process.pid))?.group;
    const groups = new Set(found.map(entry => entry.group).filter(group => group > 1 && group !== own));
    for (const group of groups) { try { process.kill(-group, signal); } catch { /* already gone */ } }
    // Processes that left the group (setsid of their own) are still the terminal's: signal them directly.
    for (const entry of found) {
      if (groups.has(entry.group) || entry.pid === process.pid || entry.pid <= 1) continue;
      try { process.kill(entry.pid, signal); } catch { /* already gone */ }
    }
  };
  const waitUntilGone = async (launch: { pgid?: number; terminalId?: string }, ms: number) => {
    const deadline = Date.now() + ms;
    for (;;) {
      if ((await members(launch)).length === 0) return true;
      if (Date.now() >= deadline) return false;
      await sleep(25);
    }
  };
  /** SIGTERM to the group, SIGKILL after the grace period; true only when no member is left. */
  const terminate = async (launch: { pgid?: number; terminalId?: string }) => {
    const found = await members(launch);
    if (found.length === 0) return true;
    await signalAll(found, 'SIGTERM');
    if (await waitUntilGone(launch, termGraceMs)) return true;
    await signalAll(await members(launch), 'SIGKILL');
    return waitUntilGone(launch, killWaitMs);
  };
  const release = (launch: Launch, current: string) => {
    launch.connection?.destroy(); byId.delete(launch.id);
    if (launches.get(current) === launch) launches.delete(current);
  };

  return {
    ...host,
    prepareTerminalLaunch: async (reference, command) => {
      if (!uuid.test(reference.workspaceId) || !/^factory-[0-9a-f-]{36}$/i.test(reference.terminalName) || !Number.isSafeInteger(reference.generation) || reference.generation! < 1) throw new ExecutionError('RESOURCE_INVALID');
      const previous = launches.get(key(reference));
      if (previous && (previous.generation > reference.generation! || !await waitUntilGone(previous, 0))) throw new ExecutionError('TRACKING_LOST');
      if (previous) release(previous, key(reference));
      const { path } = await listen();
      const launch: Launch = { id: randomBytes(16).toString('hex'), generation: reference.generation!, refused: false };
      launches.set(key(reference), launch); byId.set(launch.id, launch);
      return `/usr/bin/env ${quote(`FACTORY_LAUNCH_SOCKET=${path}`)} FACTORY_LAUNCH_ID=${launch.id} /usr/bin/setsid --wait ${command}`;
    },
    bindTerminalProcess: reference => {
      const launch = launches.get(key(reference));
      if (!launch || launch.generation !== reference.generation || !uuid.test(reference.terminalId) || (launch.terminalId && launch.terminalId !== reference.terminalId.toLowerCase())) throw new ExecutionError('TRACKING_LOST');
      launch.terminalId = reference.terminalId.toLowerCase();
    },
    stopTerminal: async reference => {
      if (!reference.terminalId || !uuid.test(reference.terminalId)) throw new ExecutionError('RESOURCE_INVALID');
      const launch = launches.get(key(reference));
      if (launch && (launch.generation !== reference.generation || launch.terminalId !== reference.terminalId.toLowerCase())) throw new ExecutionError('TRACKING_LOST');
      // Without a registered launch (controller restarted) the terminal's own processes are the only handle.
      await terminate(launch ?? { terminalId: reference.terminalId.toLowerCase() });
    },
    stopPendingTerminal: async reference => {
      const launch = launches.get(key(reference));
      if (!launch) return await observeTerminalAvailability(host, reference) === 'missing';
      if (launch.generation !== reference.generation || launch.terminalId) return false;
      // A launcher that has not connected yet is refused when it does, so OMP never starts.
      launch.refused = true;
      return terminate(launch);
    },
    confirmStoppedTerminal: async reference => {
      try {
        const launch = launches.get(key(reference));
        if (!launch) {
          // After a restart the former launchers killed their groups; the canvas identity may still hold other processes.
          const observed = await observeTerminalAvailability(host, reference);
          return observed === 'stopped' || observed === 'missing';
        }
        if (!reference.terminalId || launch.terminalId !== reference.terminalId.toLowerCase() ||
          (reference.generation !== launch.generation && reference.generation !== launch.generation + 1)) return false;
        return await waitUntilGone(launch, 0);
      } catch { return false; }
    },
    closeTerminalProcesses: async () => {
      // Closing the connections is what stops the agents: each launcher kills its own group when its connection drops.
      for (const launch of launches.values()) launch.connection?.destroy();
      launches.clear(); byId.clear();
      const current = listening; listening = undefined;
      if (!current) return;
      const { server, directory } = await current;
      await new Promise<void>(resolve => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    },
  };
}
