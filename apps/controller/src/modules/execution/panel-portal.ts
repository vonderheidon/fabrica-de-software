import type { ExecutionHost } from './index.js';
import { inheritedAnchor, runCli, type CliRunner } from './adapters/maestri-omp/native.js';

/** Name of the panel portal on the canvas when none is configured. Maestri names a second `create` with the same name "Fábrica 2", so it is never created blind. */
const defaultPanelPortalName = 'Fábrica';

export type PortalErrorCode = 'PORTAL_CONTEXT_UNAVAILABLE' | 'PORTAL_UNCERTAIN' | 'PORTAL_REJECTED' | 'PORTAL_ADDRESS_INVALID';
export class PortalError extends Error {
  constructor(readonly code: PortalErrorCode) { super(code); this.name = 'PortalError'; }
}

export interface PanelPortal {
  /** Opens the panel in the portal named by the configuration: re-points it when it exists, creates it only when its absence is confirmed. */
  openPanel(): Promise<{ state: 'reused' | 'created' }>;
  /** Takes the portal to an address (a login page, for instance). */
  navigate(address: string): Promise<void>;
  /** Takes the portal to the panel address. Not a history step: after a provider's pages and a callback one step back would not land on the panel. */
  backToPanel(): Promise<void>;
}

export interface PanelPortalOptions { host: ExecutionHost; panelUrl: string; portalName?: string; run?: CliRunner }

/** The portal exists on the canvas, is confirmed absent, or the CLI could not tell. */
type Observation = 'present' | 'absent' | 'uncertain';

function webAddress(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new PortalError('PORTAL_ADDRESS_INVALID'); }
  if (!['http:', 'https:'].includes(url.protocol) || /[\x00-\x1f\x7f\s]/.test(value)) throw new PortalError('PORTAL_ADDRESS_INVALID');
  return value;
}

export function createPanelPortal(options: PanelPortalOptions): PanelPortal {
  const { host } = options;
  const run = options.run ?? runCli;
  const panelUrl = webAddress(options.panelUrl);
  const panelPortalName = options.portalName ?? defaultPanelPortalName;
  const invoke = (args: string[]) => run(host.maestriExecutable, args, process.cwd(), host.inheritedEnvironment);
  // The CLI is the only transport, so a failed call is a rejection by Maestri and an unreachable CLI is an uncertain state.
  const call = async (args: string[]): Promise<string> => {
    let reply;
    try { reply = await invoke(args); } catch { throw new PortalError('PORTAL_UNCERTAIN'); }
    if (reply.exitCode !== 0) throw new PortalError('PORTAL_REJECTED');
    return reply.stdout;
  };

  const observe = async (): Promise<Observation> => {
    const list = await invoke(['list']);
    // Our own entry under "You:" proves the Bridge answered for this anchor.
    if (list.exitCode !== 0 || !/^You:/m.test(list.stdout)) return 'uncertain';
    // Real formats: '  - name: "X" - url: ...' under 'Connected portals' and '⎿ portal: "X" - url: ...' under an agent.
    if ([...list.stdout.matchAll(/^\s*(?:⎿\s*portal:|-\s*name:)\s*"([^"\r\n]*)"\s+-\s+url:/gm)].some(match => match[1] === panelPortalName)) return 'present';
    // `list` shows only what is connected to this terminal: a portal opened by hand is absent from it and still exists.
    // Only the CLI's own "No portal named 'X' found" proves absence.
    const info = await invoke(['portal', 'info', panelPortalName]);
    if (info.exitCode === 0) return 'present';
    // A portal just created is not loaded yet: it exists on the canvas, only its page is not available to the CLI.
    if (info.stdout.trim() === '' && (info.stderr ?? '').includes('portal not loaded')) return 'present';
    return info.stdout.trim() === '' && (info.stderr ?? '').includes(`No portal named '${panelPortalName}' found`) ? 'absent' : 'uncertain';
  };

  // One operation at a time: two concurrent openings could both see "absent" and create two portals.
  let tail: Promise<unknown> = Promise.resolve();
  const serialized = <T>(operation: () => Promise<T>): Promise<T> => {
    const next = tail.then(operation, operation);
    tail = next.catch(() => undefined);
    return next;
  };
  const guarded = async <T>(operation: () => Promise<T>): Promise<T> => {
    try { inheritedAnchor(host); } catch { throw new PortalError('PORTAL_CONTEXT_UNAVAILABLE'); }
    return serialized(operation);
  };

  return {
    openPanel: () => guarded(async () => {
      let observation: Observation;
      try { observation = await observe(); } catch { throw new PortalError('PORTAL_UNCERTAIN'); }
      if (observation === 'uncertain') throw new PortalError('PORTAL_UNCERTAIN');
      if (observation === 'present') {
        await call(['portal', 'navigate', panelPortalName, panelUrl]);
        return { state: 'reused' as const };
      }
      await call(['portal', 'create', panelUrl, panelPortalName]);
      // A name taken in the meantime makes Maestri create "Fábrica 2": the portal must carry exactly the configured name.
      let created: Observation;
      try { created = await observe(); } catch { throw new PortalError('PORTAL_UNCERTAIN'); }
      if (created !== 'present') throw new PortalError('PORTAL_UNCERTAIN');
      return { state: 'created' as const };
    }),
    navigate: address => guarded(async () => {
      const target = webAddress(address);
      await call(['portal', 'navigate', panelPortalName, target]);
    }),
    backToPanel: () => guarded(async () => {
      try { await call(['portal', 'navigate', panelPortalName, panelUrl]); }
      // A portal unloaded by a page that closed its own window refuses `navigate`; `edit --url` still re-points it,
      // so the panel is what it shows once reloaded.
      catch { await call(['portal', 'edit', panelPortalName, '--url', panelUrl]); }
    }),
  };
}
