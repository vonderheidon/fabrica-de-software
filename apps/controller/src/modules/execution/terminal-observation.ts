import type { ExecutionHost } from './index.js';
import { terminalProcesses } from './process-table.js';
import { inheritedAnchor, runCli, type CliRunner } from './adapters/maestri-omp/native.js';

type Reference = { workspaceId?: string; terminalName: string; terminalId?: string };

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Whether any live process of the container carries the terminal's MAESTRI_TERMINAL_ID. */
export type TerminalProcessProbe = (terminalId: string) => Promise<boolean>;
const hasTerminalProcesses: TerminalProcessProbe = async terminalId => (await terminalProcesses(terminalId)).length > 0;

/**
 * Two independent observations, never one guessing the other. Existence on the canvas comes from the Maestri CLI of
 * the container: `list` names the connected terminals and `check <name>` answers for a name `list` omits.
 * Whether the terminal runs comes from the container's processes that have its MAESTRI_TERMINAL_ID.
 * Listed and with processes is `running`; listed and without is `stopped`; confirmed absent from the canvas and
 * without processes is `missing`. Any divergence (absent but still running, listed without a terminal identity to
 * look for, an unanswered CLI or an unreadable process table) is `uncertain`.
 */
export async function observeTerminalAvailability(host: ExecutionHost, reference: Reference, run: CliRunner = runCli, probe: TerminalProcessProbe = hasTerminalProcesses): Promise<'stopped' | 'running' | 'missing' | 'uncertain'> {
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
    if (names.has(reference.terminalName)) return reference.terminalId ? await probe(reference.terminalId) ? 'running' : 'stopped' : 'uncertain';
    // `list` omits disconnected peers, so only the CLI's own "not found" proves absence.
    const lookup = await invoke(['check', reference.terminalName]);
    const message = `Terminal '${reference.terminalName}' not found`;
    const absent = lookup.exitCode !== 0 && lookup.stdout.trim() === '' &&
      [message, `maestri: ${message}`].includes((lookup.stderr ?? '').trim());
    if (!absent) return 'uncertain';
    return reference.terminalId && await probe(reference.terminalId) ? 'uncertain' : 'missing';
  } catch { return 'uncertain'; }
}
