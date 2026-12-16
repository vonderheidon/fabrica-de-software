import { randomUUID } from 'node:crypto';
import { access, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ExecutionHost, GuideSessionOutcome, GuideSessionRequest } from './index.js';
import { ExecutionError } from './errors.js';
import { commitIdentityEnvironment, inheritedAnchor, runCli, type CliRunner, type createNative } from './adapters/maestri-omp/native.js';
import { executionLimits } from './adapters/maestri-omp/wire.js';
import { observeTerminalAvailability } from './terminal-observation.js';

type Native = ReturnType<typeof createNative>;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
/** `ask --raw` types a line into a running terminal and returns at once. Everything outside printable ASCII travels as \\xNN. */
function encodeLine(text: string): string {
  const flat = text.replace(/\s+/gu, ' ').trim();
  return [...Buffer.from(flat, 'utf8')].map(byte => byte >= 0x20 && byte < 0x7f && byte !== 0x5c ? String.fromCharCode(byte) : `\\x${byte.toString(16).padStart(2, '0')}`).join('') + '\\n';
}
const exists = (path: string) => access(path).then(() => true, () => false);

interface Session {
  id: string; projectId: string; terminalName: string; terminalId: string; workspaceId: string;
  onEnded: () => void; timer: ReturnType<typeof setInterval> | undefined; ended: boolean;
}
export interface GuideSessionsDependencies {
  dataDirectory: string;
  /** The host and the native CLI of the anchor, resolved on use. */
  resolve: () => Promise<{ host: ExecutionHost; native: Native }>;
  run?: CliRunner;
  pollMs?: number;
}

/**
 * Sessões do Guia: managed terminals running OMP in the project folder, outside any attempt. Nothing here touches the passage store.
 * The terminal runs a small shell wrapper that writes its own MAESTRI_TERMINAL_ID (the only way to learn it without an agent channel) and, when OMP exits, an end marker.
 * At most one session is "current" per project; a new one is opened only on request or when none is open.
 * The current session lives in memory, but the truth is the canvas: after a restart the first action adopts the project's session whose terminal the Maestri still lists,
 * and a current terminal the canvas no longer lists is dropped so the action opens a new session instead of failing.
 */
export function createGuideSessions({ dataDirectory, resolve, run = runCli, pollMs = 2000 }: GuideSessionsDependencies) {
  const current = new Map<string, Session>();
  const all = new Set<Session>();
  let closed = false;
  const directoryOf = (id: string) => join(dataDirectory, 'runtime', 'guide', id);

  const finish = (session: Session) => {
    if (session.ended) return;
    session.ended = true; clearInterval(session.timer); all.delete(session);
    if (current.get(session.projectId) === session) current.delete(session.projectId);
    try { session.onEnded(); } catch { /* the caller owns what ending triggers */ }
  };
  const watch = (session: Session, host: ExecutionHost) => {
    let ticks = 0;
    session.timer = setInterval(() => {
      void (async () => {
        if (session.ended || closed) return;
        if (await exists(join(directoryOf(session.id), 'ended'))) { finish(session); return; }
        // A terminal closed on the canvas never writes the marker: the canvas and the process table say so, less often.
        if (++ticks % 10 !== 0) return;
        const observed = await observeTerminalAvailability(host, { workspaceId: session.workspaceId, terminalId: session.terminalId, terminalName: session.terminalName }, run);
        if (observed === 'stopped' || observed === 'missing') finish(session);
      })().catch(() => undefined);
    }, pollMs);
    session.timer.unref();
  };
  const readTerminalId = async (id: string): Promise<string | null> => {
    try { const value = (await readFile(join(directoryOf(id), 'terminal-id'), 'utf8')).trim(); return uuid.test(value) ? value.toLowerCase() : null; }
    catch { return null; }
  };

  /** The names of the terminals the Maestri lists, or null when it did not answer for this anchor. */
  const listedTerminals = async (host: ExecutionHost): Promise<Set<string> | null> => {
    try {
      const list = await run(host.maestriExecutable, ['list'], dataDirectory, host.inheritedEnvironment);
      if (list.exitCode !== 0 || !/^You:/m.test(list.stdout)) return null;
      return new Set([...list.stdout.matchAll(/^\s*-\s*name:\s*"([^"\r\n]*)"/gm)].map(match => match[1]!));
    } catch { return null; }
  };
  /** After a restart: the newest unended session of the project whose terminal the Maestri still lists becomes the current one again. */
  async function adopt(request: GuideSessionRequest, host: ExecutionHost, workspaceId: string): Promise<Session | undefined> {
    const ids = await readdir(join(dataDirectory, 'runtime', 'guide')).catch(() => [] as string[]);
    const candidates: Array<{ id: string; at: number }> = [];
    for (const id of ids) {
      if (!uuid.test(id) || [...all].some(session => session.id === id)) continue;
      const directory = directoryOf(id);
      if (await readFile(join(directory, 'project'), 'utf8').catch(() => null) !== request.projectId || await exists(join(directory, 'ended'))) continue;
      const at = await stat(join(directory, 'project')).then(info => info.mtimeMs, () => null);
      if (at !== null) candidates.push({ id, at });
    }
    if (candidates.length === 0) return undefined;
    const listed = await listedTerminals(host);
    if (!listed) return undefined;
    for (const { id } of candidates.sort((a, b) => b.at - a.at)) {
      const terminalName = `factory-${id}`; const terminalId = await readTerminalId(id);
      if (!terminalId || !listed.has(terminalName)) continue;
      const session: Session = { id, projectId: request.projectId, terminalName, terminalId, workspaceId, onEnded: request.onEnded, timer: undefined, ended: false };
      current.set(request.projectId, session); all.add(session);
      watch(session, host);
      return session;
    }
    return undefined;
  }

  async function launch(request: GuideSessionRequest, host: ExecutionHost, native: Native, workspaceId: string): Promise<GuideSessionOutcome> {
    const id = randomUUID(); const terminalName = `factory-${id}`; const directory = directoryOf(id);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(join(directory, 'project'), request.projectId);
    const base = ['--provider', request.profile.provider, '--model', request.profile.model,
      ...(request.profile.effort === null ? [] : ['--thinking', request.profile.effort]), '--session-dir', join(directory, 'omp')];
    const omp = (...extra: string[]) => [host.ompExecutable, ...base, ...extra].map(quote).join(' ');
    const marker = (name: string) => quote(join(directory, name));
    // The Maestri reruns this command when it restores the canvas, so it is safe to repeat: the first run leaves `started` and opens OMP with the briefing and instruction;
    // every later run writes its terminal id again, clears the end marker and resumes the last conversation of this session, without a prompt.
    const script = [`printf %s "$MAESTRI_TERMINAL_ID" > ${marker('terminal-id.tmp')} && mv ${marker('terminal-id.tmp')} ${marker('terminal-id')}`,
      `if [ -e ${marker('started')} ]; then rm -f ${marker('ended')}; ${omp('--continue')}; else : > ${marker('started')}; ${omp([request.briefing, request.instruction].filter(Boolean).join('\n\n'))}; fi`,
      `: > ${marker('ended')}`].join('; ');
    const command = `/bin/sh -c ${quote(script)}`;
    let identity: Awaited<ReturnType<NonNullable<ExecutionHost['commitIdentity']>>> = null;
    try { identity = await host.commitIdentity?.() ?? null; } catch { throw new ExecutionError('CONTEXT_MISSING'); }
    await native.recruit(terminalName, request.cwd, identity ? commitIdentityEnvironment(identity, command) : command);
    const deadline = Date.now() + executionLimits.handshakeMs;
    let terminalId: string | null = null;
    while (!(terminalId = await readTerminalId(id))) {
      if (closed || Date.now() > deadline) throw new ExecutionError('LAUNCH_UNCERTAIN');
      await new Promise(resume => setTimeout(resume, Math.min(pollMs, 100)));
    }
    const session: Session = { id, projectId: request.projectId, terminalName, terminalId, workspaceId, onEnded: request.onEnded, timer: undefined, ended: false };
    current.set(request.projectId, session); all.add(session);
    watch(session, host);
    return { sessionId: id, terminalName, action: 'opened' };
  }

  return {
    async open(request: GuideSessionRequest): Promise<GuideSessionOutcome> {
      if (closed) throw new ExecutionError('CANCELLED');
      const { host, native } = await resolve();
      const anchor = inheritedAnchor(host);
      const session = request.newSession ? undefined : current.get(request.projectId) ?? await adopt(request, host, anchor.workspaceId);
      if (!session) return launch(request, host, native, anchor.workspaceId);
      if (request.instruction) {
        const reply = await run(host.maestriExecutable, ['ask', session.terminalName, '--raw', encodeLine(request.instruction)], dataDirectory, host.inheritedEnvironment);
        if (reply.exitCode !== 0) {
          // A terminal closed on the canvas before the observation noticed: the session is over, so open another one already carrying the instruction.
          const listed = await listedTerminals(host);
          if (!listed || listed.has(session.terminalName)) throw new ExecutionError('CONTEXT_STALE');
          finish(session);
          return launch(request, host, native, anchor.workspaceId);
        }
        return { sessionId: session.id, terminalName: session.terminalName, action: 'instructed' };
      }
      if (!host.openExistingTerminal) return { sessionId: session.id, terminalName: session.terminalName, action: 'focused', focused: false };
      await host.openExistingTerminal({ workspaceId: session.workspaceId, terminalId: session.terminalId });
      return { sessionId: session.id, terminalName: session.terminalName, action: 'focused', focused: true };
    },
    /** The terminals stay on the canvas; only the observation stops. */
    close(): void { closed = true; for (const session of all) clearInterval(session.timer); all.clear(); current.clear(); },
  };
}
