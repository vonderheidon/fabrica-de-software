import type { ExecutionHost } from './index.js';
import { inheritedAnchor, runCli, type CliRunner } from './adapters/maestri-omp/native.js';

type Reference = { workspaceId?: string; terminalName: string; terminalId?: string };

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Existence on the canvas, read through the Maestri CLI of the container: `list` names the connected terminals and
 * `check <name>` answers for a name `list` omits. Neither says whether the terminal's process is running, so a
 * terminal that exists is `uncertain`; only a confirmed absence is `missing`. `running` and `stopped` need
 * the host's own process observation and never come from this function.
 */
export async function observeTerminalAvailability(host: ExecutionHost, reference: Reference, run: CliRunner = runCli): Promise<'stopped' | 'running' | 'missing' | 'uncertain'> {
  try {
    const anchor = inheritedAnchor(host);
    if ((reference.workspaceId !== undefined && anchor.workspaceId !== reference.workspaceId.toLowerCase()) ||
        (reference.terminalId !== undefined && (!reference.workspaceId || !uuid.test(reference.terminalId))) ||
        !/^factory-[0-9a-f-]{36}$/i.test(reference.terminalName)) return 'uncertain';
    const invoke = (args: string[]) => run(host.maestriExecutable, args, process.cwd(), host.inheritedEnvironment);
    const list = await invoke(['list']);
    // Our own entry under "You:" proves the Bridge answered for this anchor.
    if (list.exitCode !== 0 || !/^You:/m.test(list.stdout)) return 'uncertain';
    const names = new Set([...list.stdout.matchAll(/^\s*-\s*name:\s*"([^"\r\n]*)"/gm)].map(match => match[1]));
    if (names.has(reference.terminalName)) return 'uncertain';
    // `list` omits disconnected peers, so only the CLI's own "not found" proves absence.
    const lookup = await invoke(['check', reference.terminalName]);
    const message = `Terminal '${reference.terminalName}' not found`;
    return lookup.exitCode !== 0 && lookup.stdout.trim() === '' &&
      [message, `maestri: ${message}`].includes((lookup.stderr ?? '').trim()) ? 'missing' : 'uncertain';
  } catch { return 'uncertain'; }
}
