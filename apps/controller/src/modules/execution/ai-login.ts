import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { connect, createServer, type Socket } from 'node:net';
import { networkInterfaces } from 'node:os';
import { isAbsolute } from 'node:path';
import type { AiApiKeyView, AiConnectionState, AiLoginProvider, AiLoginView } from '#contracts';
import { createMemoryAiConnection, type AiConnection } from './ai-connection.js';

export type AiLoginErrorCode = 'AI_LOGIN_NOT_RUNNING' | 'AI_LOGIN_INPUT_INVALID' | 'AI_LOGIN_UNAVAILABLE' | 'AI_LOGIN_NOT_READY' | 'AI_API_KEY_REJECTED' | 'AI_API_KEY_FORMAT';
export class AiLoginError extends Error {
  constructor(readonly code: AiLoginErrorCode) { super(code); this.name = 'AiLoginError'; }
}

/** What the login needs from the panel portal (`PanelPortal` satisfies it). */
interface AiLoginPortal { navigate(address: string): Promise<void>; backToPanel(): Promise<void> }

type AiLoginSpawner = (executable: string, args: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => ChildProcessWithoutNullStreams;

export interface AiLoginOptions {
  /** Fixed OMP path of the image (the volume copy). Never chosen by a request. */
  executable: string;
  cwd: string;
  environment?: NodeJS.ProcessEnv;
  portal?: AiLoginPortal;
  /**
   * Address the callback relay would listen on: the IP of the container interface (bridge network), where the published
   * port arrives. A loopback address (container on the host network) turns the relay off: the callback reaches OMP directly.
   */
  relayAddress: string;
  /** How long a login lasts, and so how long the relay stays up. OMP itself gives up after the same 5 minutes. */
  windowMs?: number;
  /** Test seam: callback port per provider. OMP's own ports are fixed by the providers' registered redirect URIs. */
  ports?: Partial<Record<AiLoginProvider, number>>;
  spawnProcess?: AiLoginSpawner;
  /** Test seam: the relay that listens on `address:port`; `null` when it could not. */
  startRelay?: AiLoginRelayStarter;
  /** Test seam: whether OMP answers on its callback port, waiting a few seconds for it to start listening. */
  callbackReady?: (port: number) => Promise<boolean>;
  /** Where a finished login is recorded, so that the first-use assistant knows it across restarts. Volatile when omitted. */
  connection?: AiConnection;
  logFailure?: (code: string) => void;
}

interface AiLoginRelay { close(): Promise<void> }
interface AiLoginRelayHooks {
  /** Runs once OMP answered the provider's redirect to the callback path and the relay answered the portal in its place. */
  onCallback: () => void;
}
/** Starts the relay on `address:port`. */
export type AiLoginRelayStarter = (address: string, port: number, hooks: AiLoginRelayHooks) => Promise<AiLoginRelay | null>;

/** Runs once an AI account is connected (login or API key). A failure only reaches `logFailure`: the connection already stands. */
export type AiConnectedListener = (connection: AiConnectionState) => void | Promise<void>;

export interface AiLogin {
  /** Runs `omp login <provider>` and, unless the listen address is loopback, the callback relay of that provider's port. */
  start(provider: AiLoginProvider): Promise<AiLoginView>;
  /** Takes the portal to the provider through the launch page of OMP's callback server. */
  openLaunchPage(): Promise<AiLoginView>;
  /**
   * Stores an API key through OMP's own credential path (`omp auth import -`), with no `omp login` and no 5-minute window.
   * It never touches the running login nor the stored OAuth credentials.
   */
  saveApiKey(provider: AiLoginProvider, key: string): Promise<AiApiKeyView>;
  /** Writes one line to the stdin of `omp login`: the address of the browser, the code or an API key. */
  paste(text: string): AiLoginView;
  status(): AiLoginView;
  /** An AI account was connected through the panel (kept by the controller, not by the page). */
  connected(): boolean;
  onConnected(listener: AiConnectedListener): void;
  close(): Promise<void>;
}

/** OMP provider id and the callback port its redirect URI is registered with. */
const providers: Record<AiLoginProvider, { id: string; port: number }> = {
  claude: { id: 'anthropic', port: 54545 },
  chatgpt: { id: 'openai-codex', port: 1455 },
};

/**
 * Per login provider: the OMP provider id an API key is stored under (the API providers, not the subscription ones: `openai-codex`
 * is the ChatGPT login), and the key format. OMP stores any string as a key, so the format is checked here: Anthropic keys start
 * with `sk-ant-`, OpenAI keys with `sk-`.
 */
const apiKeyProviders: Record<AiLoginProvider, { omp: string; format: RegExp }> = {
  claude: { omp: 'anthropic', format: /^sk-ant-\S{3,}$/ },
  chatgpt: { omp: 'openai', format: /^sk-(?!ant-)\S{3,}$/ },
};

/**
 * The JSON `omp auth import -` reads (the format of `omp auth export`, version 1): one credential of type `api_key` per provider.
 * Importing it keeps the stored OAuth credentials and replaces only the earlier API key of that provider. Kept isolated: it is
 * the one place that knows OMP's credential file format.
 */
function apiKeyImportPayload(provider: AiLoginProvider, key: string): string {
  return JSON.stringify({ version: 1, credentials: [{ provider: apiKeyProviders[provider].omp, credential: { type: 'api_key', key } }] });
}

const apiKeyImportTimeoutMs = 15_000;

function apiKeyMatchesProvider(provider: AiLoginProvider, key: string): boolean { return apiKeyProviders[provider].format.test(key); }

const defaultSpawner: AiLoginSpawner = (executable, args, options) =>
  spawn(executable, [...args], { cwd: options.cwd, env: options.env, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });

const isLoopbackAddress = (address: string): boolean =>
  address === 'localhost' || address === '::1' || /^127\./.test(address) || /^::ffff:127\./i.test(address);

/** The IPv4 of the first non-loopback interface (the container's eth0 on the bridge network), or loopback when there is none. */
export function containerInterfaceAddress(): string {
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) if (entry.family === 'IPv4' && !entry.internal) return entry.address;
  }
  return '127.0.0.1';
}

/** The request line of a redirect to OMP's callback path (`/callback` for Claude, `/auth/callback` for ChatGPT). */
const callbackRequest = /^GET \/(?:[^\s?/]+\/)*callback[?\s]/;

/**
 * Line OMP prints as soon as its callback server holds the provider's code, before the token exchange. It marks the same
 * moment the relay sees, and it also comes without a relay (host network on Linux), where nobody else sees the callback.
 */
const callbackReceived = /Finishing sign-in/;

/** Relays that already answered a callback and stay up, only answering repetitions, for a few seconds: by `address:port`, to shut them down. */
const lingeringRelays = new Map<string, () => Promise<void>>();

function httpResponse(status: string, headers: Record<string, string>, body: string): string {
  const lines = { ...headers, 'Content-Length': String(Buffer.byteLength(body)), 'Cache-Control': 'no-store', Connection: 'close' };
  return `HTTP/1.1 ${status}\r\n${Object.entries(lines).map(([name, value]) => `${name}: ${value}\r\n`).join('')}\r\n${body}`;
}

/**
 * The relay's own answer to the provider's callback. OMP's success page closes its own window, which unloads the portal and
 * leaves it stuck on the callback address. This page keeps the portal loaded; the controller then takes it to the panel with
 * `portal navigate`. The page cannot send the portal there itself: a navigation from `localhost:<port>` to the panel is
 * cross-site, and the panel refuses it (FETCH_SITE_NOT_ALLOWED).
 */
function callbackPage(): string {
  const body = '<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>Login recebido</title></head>'
    + '<body><p>Login recebido. Voltando ao painel da Fábrica...</p></body></html>';
  return httpResponse('200 OK', { 'Content-Type': 'text/html; charset=utf-8' }, body);
}

/**
 * Forwarder to OMP's callback server on the container loopback. It reads only the request lines, to tell the provider's callback
 * apart from the launch page; OMP validates `state` and the code. The callback is forwarded, but OMP's answer is not: the relay
 * answers the portal itself with a page that never redirects (see `callbackPage`) and, for `graceMs` after the relay is closed, keeps
 * answering repetitions instead of leaving them to a closed port (which the published port turns into an empty reply).
 */
export function createCallbackRelayStarter(graceMs = 5_000): AiLoginRelayStarter {
  return async (address, port, { onCallback }) => {
    const key = `${address}:${port}`;
    // A login started right after another one that is still answering takes the port over.
    await lingeringRelays.get(key)?.();
    const page = callbackPage();
    const sockets = new Set<Socket>();
    let answered = false;
    const server = createServer(client => {
      sockets.add(client);
      client.on('error', () => client.destroy());
      client.on('close', () => sockets.delete(client));
      if (answered) { client.once('data', () => client.end(page)); return; }
      const upstream = connect({ host: '127.0.0.1', port });
      sockets.add(upstream);
      const drop = () => { client.destroy(); upstream.destroy(); sockets.delete(upstream); };
      upstream.on('error', drop); upstream.on('close', drop); client.on('close', drop);
      // A kept-alive connection (the launch page's) can carry the callback later: every request line is checked. A GET
      // request line fits the first chunk of its request.
      let callback = false;
      client.on('data', (chunk: Buffer) => {
        if (answered) { upstream.destroy(); client.end(page); return; }
        if (callbackRequest.test(chunk.toString('latin1', 0, Math.min(chunk.length, 512)))) callback = true;
        upstream.write(chunk);
      });
      upstream.on('data', (chunk: Buffer) => {
        if (!callback) { client.write(chunk); return; }
        // OMP already holds the code when it answers: its own page is dropped and the portal goes to the panel.
        callback = false; answered = true;
        upstream.destroy();
        client.end(page);
        onCallback();
      });
    });
    const shutdown = (): Promise<void> => {
      if (lingeringRelays.get(key) === shutdown) lingeringRelays.delete(key);
      for (const socket of sockets) socket.destroy();
      return new Promise<void>(done => server.close(() => done()));
    };
    return new Promise(resolve => {
      // A busy port is not a login failure: the pasted address still concludes it.
      server.once('error', () => resolve(null));
      server.listen({ host: address, port }, () => {
        server.on('error', () => undefined);
        resolve({
          close: () => {
            if (!answered) return shutdown();
            lingeringRelays.set(key, shutdown);
            setTimeout(() => { void shutdown(); }, graceMs).unref();
            return Promise.resolve();
          },
        });
      });
    });
  };
}

const startCallbackRelay = createCallbackRelayStarter();

/** Polls OMP's callback server on the container loopback until it accepts a connection, for at most `timeoutMs`. */
function waitForCallbackPort(port: number, timeoutMs = 10_000, intervalMs = 200): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  const attempt = (): Promise<boolean> => new Promise<boolean>(resolve => {
    const socket = connect({ host: '127.0.0.1', port });
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => { socket.destroy(); resolve(false); });
  }).then(ready => ready || Date.now() >= deadline ? ready : new Promise<boolean>(next => setTimeout(() => next(attempt()), intervalMs)));
  return attempt();
}

/** The OMP provider whose models the connected account unlocks; `null` for a record from before the provider was stored. */
export function ompProviderOf(connection: AiConnectionState): string | null {
  if (connection.provider === null) return null;
  return connection.method === 'api_key' ? apiKeyProviders[connection.provider].omp : providers[connection.provider].id;
}

export function createAiLogin(options: AiLoginOptions): AiLogin {
  const spawnProcess = options.spawnProcess ?? defaultSpawner;
  const startRelay = options.startRelay ?? startCallbackRelay;
  const callbackReady = options.callbackReady ?? (port => waitForCallbackPort(port));
  const windowMs = options.windowMs ?? 5 * 60_000;
  const connection = options.connection ?? createMemoryAiConnection();
  const relayEnabled = !isLoopbackAddress(options.relayAddress);
  let state: AiLoginView['state'] = 'idle';
  let provider: AiLoginProvider | null = null;
  let port: number | null = null;
  let portalOpened = false;
  let expiresAt: string | null = null;
  let errorCode: AiLoginView['error_code'] = null;
  type Run = { provider: AiLoginProvider; child: ChildProcessWithoutNullStreams; relay: AiLoginRelay | null; ended: Promise<void>; abandon: (reason: Abandon) => void };
  type Abandon = 'expired' | 'replaced' | 'unavailable';
  let current: Run | null = null;
  let closed = false;
  const listeners: AiConnectedListener[] = [];
  const announceConnection = (): void => {
    const recorded = connection.current();
    if (!recorded) return;
    for (const listener of listeners) Promise.resolve().then(() => listener(recorded)).catch(() => options.logFailure?.('AI_CONNECTED_LISTENER_FAILED'));
  };

  const view = (): AiLoginView => ({ state, provider, launch_url: port === null ? null : `http://localhost:${port}/launch`,
    relay_active: current?.relay != null, portal_opened: portalOpened, expires_at: state === 'running' ? expiresAt : null, error_code: errorCode, connection: connection.current() });

  /** Brings the portal back to the panel, which then reads the outcome. A portal that is gone is not a login failure. */
  async function returnToPanel(): Promise<void> {
    if (!portalOpened) return;
    portalOpened = false;
    try { await options.portal?.backToPanel(); } catch { options.logFailure?.('AI_LOGIN_PORTAL_RETURN_FAILED'); }
  }

  async function start(requested: AiLoginProvider): Promise<AiLoginView> {
    if (closed || !isAbsolute(options.executable)) throw new AiLoginError('AI_LOGIN_UNAVAILABLE');
    if (current) {
      if (current.provider === requested) return view();
      // Another provider chosen: the running login is dropped without touching the outcome shown.
      const replaced = current;
      replaced.abandon('replaced');
      await replaced.ended;
    }
    // From here to the end of the synchronous part nothing awaits, so two requests never start two processes.
    if (current) return view();
    const target = providers[requested];
    const callbackPort = options.ports?.[requested] ?? target.port;
    provider = requested; port = callbackPort; portalOpened = false; errorCode = null;
    expiresAt = new Date(Date.now() + windowMs).toISOString();
    // The pasted Maestri token and friends are of no use to a login.
    const env = Object.fromEntries(Object.entries(options.environment ?? process.env).filter(([name]) => !name.startsWith('MAESTRI_')));
    let child: ChildProcessWithoutNullStreams;
    try { child = spawnProcess(options.executable, ['login', target.id], { cwd: options.cwd, env: { ...env, NO_COLOR: '1' } }); }
    catch { state = 'failed'; errorCode = 'AI_LOGIN_UNAVAILABLE'; return view(); }
    state = 'running';

    let finished = false;
    let release!: () => void;
    const ended = new Promise<void>(resolve => { release = resolve; });
    const run: Run = { provider: requested, child, relay: null, ended, abandon: () => undefined };
    current = run;
    let timer: NodeJS.Timeout | undefined;
    const finish = async (exitCode: number | null, reason: Abandon | null) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      const relay = run.relay;
      run.relay = null;
      await relay?.close().catch(() => undefined);
      if (current === run) current = null;
      if (reason === 'replaced') { release(); return; }
      if (reason === 'expired') { state = 'expired'; errorCode = null; }
      else if (reason === null && exitCode === 0) {
        // A login that cannot be recorded would leave the student at the same step with no explanation: it is reported as failed.
        try { connection.save('subscription', requested); state = 'succeeded'; errorCode = null; announceConnection(); }
        catch { options.logFailure?.('AI_CONNECTION_NOT_SAVED'); state = 'failed'; errorCode = 'AI_LOGIN_FAILED'; }
      }
      else { state = 'failed'; errorCode = reason === 'unavailable' ? 'AI_LOGIN_UNAVAILABLE' : 'AI_LOGIN_FAILED'; }
      release();
      await returnToPanel();
    };
    // The outcome is settled before the kill: a process that reports its death at once must not turn an expiry into a failure.
    run.abandon = reason => { void finish(null, reason); try { child.kill(); } catch { /* already gone */ } };
    // The address of the browser comes from the launch page; the output is read only for the moment the callback arrives.
    // The provider's success page closes its own window a few seconds later, taking the portal with it: the portal returns
    // to the panel at once, not when OMP ends. A full pipe would stop OMP, so both streams keep flowing.
    let seen = '';
    child.stdout.on('data', (chunk: Buffer) => {
      seen = (seen + chunk.toString('utf8')).slice(-256);
      // With a relay the callback is answered by the relay's own page, which takes the portal to the panel: a `navigate` here
      // would only race it.
      if (callbackReceived.test(seen)) { seen = ''; if (current === run && !run.relay) void returnToPanel(); }
    });
    child.stderr.resume();
    child.stdin.on('error', () => undefined);
    child.on('error', () => { void finish(null, 'unavailable'); });
    child.on('close', exitCode => { void finish(exitCode, null); });
    timer = setTimeout(() => run.abandon('expired'), windowMs);

    if (relayEnabled) {
      // The provider's success page closes its own window a few seconds after loading, which takes a portal with it: the
      // relay answers the callback with its own page instead, and `onCallback` takes the portal back to the panel.
      const relay = await startRelay(options.relayAddress, callbackPort, { onCallback: () => { if (current === run) void returnToPanel(); } });
      if (relay) { if (finished) await relay.close(); else run.relay = relay; }
    }
    return view();
  }

  /** Runs `omp auth import -` with the key on stdin. Resolves on exit code 0; the process output is never read nor surfaced. */
  async function saveApiKey(requested: AiLoginProvider, key: string): Promise<AiApiKeyView> {
    if (closed || !isAbsolute(options.executable)) throw new AiLoginError('AI_LOGIN_UNAVAILABLE');
    if (!apiKeyMatchesProvider(requested, key)) throw new AiLoginError('AI_API_KEY_FORMAT');
    const env = Object.fromEntries(Object.entries(options.environment ?? process.env).filter(([name]) => !name.startsWith('MAESTRI_')));
    let child: ChildProcessWithoutNullStreams;
    try { child = spawnProcess(options.executable, ['auth', 'import', '-'], { cwd: options.cwd, env: { ...env, NO_COLOR: '1' } }); }
    catch { throw new AiLoginError('AI_LOGIN_UNAVAILABLE'); }
    // The failure, if any: null when the key was saved.
    const failure = await new Promise<'AI_LOGIN_UNAVAILABLE' | 'AI_API_KEY_REJECTED' | null>(resolve => {
      const timer = setTimeout(() => { resolve('AI_LOGIN_UNAVAILABLE'); try { child.kill(); } catch { /* already gone */ } }, apiKeyImportTimeoutMs);
      const done = (result: 'AI_LOGIN_UNAVAILABLE' | 'AI_API_KEY_REJECTED' | null) => { clearTimeout(timer); resolve(result); };
      child.stdout.resume(); child.stderr.resume();
      child.stdin.on('error', () => undefined);
      child.on('error', () => done('AI_LOGIN_UNAVAILABLE'));
      child.on('close', exitCode => done(exitCode === 0 ? null : 'AI_API_KEY_REJECTED'));
      child.stdin.end(apiKeyImportPayload(requested, key));
    });
    if (failure) throw new AiLoginError(failure);
    // A key that cannot be recorded would leave the student at the same step with no explanation.
    try { connection.save('api_key', requested); } catch { options.logFailure?.('AI_CONNECTION_NOT_SAVED'); throw new AiLoginError('AI_LOGIN_UNAVAILABLE'); }
    announceConnection();
    return { provider: requested, method: 'api_key' };
  }

  return {
    start,
    saveApiKey,
    status: view,
    connected: () => connection.connected(),
    onConnected: listener => { listeners.push(listener); },
    async openLaunchPage() {
      if (state !== 'running' || !current) throw new AiLoginError('AI_LOGIN_NOT_RUNNING');
      if (!options.portal) throw new AiLoginError('AI_LOGIN_UNAVAILABLE');
      const address = view().launch_url!;
      // The launch page is served by OMP itself: before it listens the portal would land on an error page.
      if (!await callbackReady(port!)) throw new AiLoginError('AI_LOGIN_NOT_READY');
      if (state !== 'running') throw new AiLoginError('AI_LOGIN_NOT_RUNNING');
      await options.portal.navigate(address);
      portalOpened = true;
      // OMP ended while the portal was on its way: nobody else will bring it back.
      if (state !== 'running') await returnToPanel();
      return view();
    },
    paste(text) {
      const line = text.trim();
      if (state !== 'running' || !current) throw new AiLoginError('AI_LOGIN_NOT_RUNNING');
      // One line only: a break would answer prompts the student never saw.
      if (line === '' || /[\x00-\x1f\x7f]/.test(line)) throw new AiLoginError('AI_LOGIN_INPUT_INVALID');
      current.child.stdin.write(`${line}\n`);
      return view();
    },
    async close() {
      closed = true;
      const run = current;
      if (!run) return;
      run.abandon('replaced');
      await run.ended;
    },
  };
}
