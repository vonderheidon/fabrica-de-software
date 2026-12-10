import { randomUUID } from 'node:crypto';
import { access, mkdir, readFile } from 'node:fs/promises';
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

  async function launch(request: GuideSessionRequest, host: ExecutionHost, native: Native, workspaceId: string): Promise<GuideSessionOutcome> {
    const id = randomUUID(); const terminalName = `factory-${id}`; const directory = directoryOf(id);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const arguments_ = ['--provider', request.profile.provider, '--model', request.profile.model,
      ...(request.profile.effort === null ? [] : ['--thinking', request.profile.effort]), '--session-dir', join(directory, 'omp'),
      [request.briefing, request.instruction].filter(Boolean).join('\n\n')];
    const script = [`printf %s "$MAESTRI_TERMINAL_ID" > ${quote(join(directory, 'terminal-id.tmp'))} && mv ${quote(join(directory, 'terminal-id.tmp'))} ${quote(join(directory, 'terminal-id'))}`,
      `${[host.ompExecutable, ...arguments_].map(quote).join(' ')}`, `: > ${quote(join(directory, 'ended'))}`].join('; ');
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
      const session = request.newSession ? undefined : current.get(request.projectId);
      if (!session) return launch(request, host, native, anchor.workspaceId);
      if (request.instruction) {
        const reply = await run(host.maestriExecutable, ['ask', session.terminalName, '--raw', encodeLine(request.instruction)], dataDirectory, host.inheritedEnvironment);
        if (reply.exitCode !== 0) throw new ExecutionError('CONTEXT_STALE');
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
