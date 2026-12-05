import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';
import type { AiLoginView } from '#contracts';
import { openStorage } from '../../apps/controller/src/modules/storage/index.js';
import { createApp } from '../../apps/controller/src/http/app.js';
import { loadConfiguration } from '../../apps/controller/src/config.js';
import { createAiLogin, createFileAiConnection, PortalError, type AiLoginRelayStarter } from '../../apps/controller/src/modules/execution/index.js';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const host = '127.0.0.1:4310', origin = `http://${host}`;
const executable = join(tmpdir(), 'omp');
/** Simulated `omp login <provider>`: a process whose stdin is recorded and whose exit the test drives. */
function fakeOmp() {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(() => { child.emit('close', null, 'SIGTERM'); return true; }) });
  const written: string[] = [];
  child.stdin.on('data', chunk => written.push(String(chunk)));
  let ended = false;
  child.stdin.on('end', () => { ended = true; });
  return { child: child as unknown as ChildProcessWithoutNullStreams, written, stdinEnded: () => ended, kill: child.kill, exit: (exitCode: number) => child.emit('close', exitCode, null), stdout: (text: string) => child.stdout.write(text) };
}

/** The relay double: records where it listens and whether it still does; `callbacks` deliver the provider's redirect. */
function fakeRelays(startable = true) {
  const relays: { address: string; port: number; listening: boolean }[] = [];
  const callbacks: (() => void)[] = [];
  const panelUrls: string[] = [];
  const startRelay: AiLoginRelayStarter = async (address, port, hooks) => {
    if (!startable) return null;
    const relay = { address, port, listening: true };
    relays.push(relay); callbacks.push(hooks.onCallback); panelUrls.push(hooks.panelUrl);
    return { close: async () => { relay.listening = false; } };
  };
  return { relays, callbacks, panelUrls, startRelay };
}

function setup(options: { relayAddress?: string; windowMs?: number; portalFails?: boolean; relayStartable?: boolean; environment?: NodeJS.ProcessEnv; callbackReady?: (port: number) => Promise<boolean> } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'factory-ai-login-'));
  const storage = openStorage({ dataDirectory: directory });
  const processes: ReturnType<typeof fakeOmp>[] = [];
  const spawnProcess = vi.fn((_executable: string, _args: readonly string[], _options: { cwd: string; env: NodeJS.ProcessEnv }) => { const omp = fakeOmp(); processes.push(omp); return omp.child; });
  const portalCalls: string[] = [];
  const portal = {
    navigate: async (address: string) => { if (options.portalFails) throw new PortalError('PORTAL_REJECTED'); portalCalls.push(`navigate ${address}`); },
    backToPanel: async () => { portalCalls.push('back'); },
  };
  const { relays, callbacks, panelUrls, startRelay } = fakeRelays(options.relayStartable ?? true);
  const login = createAiLogin({ executable, cwd: directory, environment: options.environment ?? {}, portal, spawnProcess, startRelay,
    callbackReady: options.callbackReady ?? (async () => true), panelUrl: 'http://localhost:4310/',
    relayAddress: options.relayAddress ?? '127.0.0.1', ...(options.windowMs ? { windowMs: options.windowMs } : {}) });
  const app = createApp(loadConfiguration({ FACTORY_LOG_LEVEL: 'silent' }, directory), storage, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, login);
  cleanups.push(async () => { await app.close(); rmSync(directory, { recursive: true, force: true }); });
  const open = async () => {
    const session = await app.inject({ method: 'POST', url: '/api/v1/session', headers: { host, origin, 'x-factory-client': 'web' }, payload: {} });
    const headers = { host, origin, cookie: String(session.headers['set-cookie']).split(';')[0]!, 'x-csrf-token': session.json<{ csrf_token: string }>().csrf_token };
    return {
      status: () => app.inject({ method: 'GET', url: '/api/v1/ai-login', headers }),
      start: (provider: string) => app.inject({ method: 'POST', url: '/api/v1/ai-login', headers, payload: { provider } }),
      portal: () => app.inject({ method: 'POST', url: '/api/v1/ai-login/portal', headers, payload: {} }),
      paste: (text: string) => app.inject({ method: 'POST', url: '/api/v1/ai-login/paste', headers, payload: { text } }),
      saveKey: (provider: string, key: string) => app.inject({ method: 'POST', url: '/api/v1/ai-login/api-key', headers, payload: { provider, key } }),
    };
  };
  return { app, open, processes, spawnProcess, portalCalls, relays, callbacks, panelUrls, directory };
}

it('runs omp login for the chosen provider on that provider\'s port and starts no relay on a loopback address', async () => {
  const f = setup({ relayAddress: '127.0.0.1' });
  const api = await f.open();
  expect((await api.status()).json<AiLoginView>()).toEqual({ state: 'idle', provider: null, launch_url: null, relay_active: false, portal_opened: false, expires_at: null, error_code: null, connection: null });

  const claude = (await api.start('claude')).json<AiLoginView>();
  expect(claude).toMatchObject({ state: 'running', provider: 'claude', launch_url: 'http://localhost:54545/launch', relay_active: false, error_code: null });
  expect(f.spawnProcess.mock.calls[0]!.slice(0, 2)).toEqual([executable, ['login', 'anthropic']]);

  // Another provider replaces the running login.
  const chatgpt = (await api.start('chatgpt')).json<AiLoginView>();
  expect(chatgpt).toMatchObject({ state: 'running', provider: 'chatgpt', launch_url: 'http://localhost:1455/launch', relay_active: false });
  expect(f.spawnProcess.mock.calls[1]!.slice(0, 2)).toEqual([executable, ['login', 'openai-codex']]);
  expect(f.processes[0]!.kill).toHaveBeenCalled();
  expect(f.processes[1]!.kill).not.toHaveBeenCalled();
  expect(f.relays).toEqual([]);
});

it('turns the relay on only for the chosen provider\'s port, only while omp runs', async () => {
  const f = setup({ relayAddress: '172.18.0.2' });
  const api = await f.open();
  expect(f.relays).toEqual([]);
  expect((await api.status()).json<AiLoginView>().relay_active).toBe(false);

  expect((await api.start('chatgpt')).json<AiLoginView>()).toMatchObject({ state: 'running', relay_active: true });
  expect(f.relays).toEqual([{ address: '172.18.0.2', port: 1455, listening: true }]);
  expect((await api.status()).json<AiLoginView>().relay_active).toBe(true);

  f.processes[0]!.exit(0);
  await vi.waitFor(async () => expect((await api.status()).json<AiLoginView>()).toMatchObject({ state: 'succeeded', relay_active: false }));
  expect(f.relays).toEqual([{ address: '172.18.0.2', port: 1455, listening: false }]);

  // Claude is the other port; the first relay stays off.
  await api.start('claude');
  expect(f.relays.map(relay => [relay.port, relay.listening])).toEqual([[1455, false], [54545, true]]);
});

it('turns the relay off when omp fails or another provider replaces the login', async () => {
  const f = setup({ relayAddress: '172.18.0.2' });
  const api = await f.open();
  await api.start('claude');
  f.processes[0]!.exit(1);
  await vi.waitFor(async () => expect((await api.status()).json<AiLoginView>()).toMatchObject({ state: 'failed', relay_active: false, error_code: 'AI_LOGIN_FAILED' }));
  expect(f.relays.map(relay => relay.listening)).toEqual([false]);

  await api.start('claude');
  await api.start('chatgpt');
  expect(f.relays.map(relay => [relay.port, relay.listening])).toEqual([[54545, false], [54545, false], [1455, true]]);
});

it('ends the login and shuts the relay when the 5-minute window expires, and a new start runs omp again', async () => {
  const f = setup({ relayAddress: '172.18.0.2', windowMs: 80 });
  const api = await f.open();
  const started = (await api.start('claude')).json<AiLoginView>();
  expect(started).toMatchObject({ state: 'running', relay_active: true });
  expect(Date.parse(started.expires_at!)).toBeGreaterThan(Date.now() - 1000);
  await api.portal();

  await vi.waitFor(async () => expect((await api.status()).json<AiLoginView>()).toMatchObject({ state: 'expired', relay_active: false, expires_at: null, portal_opened: false, error_code: null }));
  expect(f.processes[0]!.kill).toHaveBeenCalled();
  expect(f.relays[0]!.listening).toBe(false);
  expect(f.portalCalls).toEqual(['navigate http://localhost:54545/launch', 'back']);

  expect((await api.start('claude')).json<AiLoginView>()).toMatchObject({ state: 'running', relay_active: true });
  expect(f.spawnProcess).toHaveBeenCalledTimes(2);
});

it('keeps the login running when the relay cannot listen, so the pasted address still concludes it', async () => {
  const f = setup({ relayAddress: '172.18.0.2', relayStartable: false });
  const api = await f.open();
  expect((await api.start('claude')).json<AiLoginView>()).toMatchObject({ state: 'running', relay_active: false });
  expect((await api.paste('http://localhost:54545/callback?code=a&state=b')).statusCode).toBe(200);
  f.processes[0]!.exit(0);
  await vi.waitFor(async () => expect((await api.status()).json<AiLoginView>().state).toBe('succeeded'));
});

it('takes the portal to the launch page and brings it back to the panel when omp ends', async () => {
  const f = setup();
  const api = await f.open();
  expect((await api.portal()).statusCode).toBe(409);
  await api.start('claude');
  const opened = await api.portal();
  expect(opened.statusCode).toBe(200);
  expect(opened.json<AiLoginView>().portal_opened).toBe(true);
  expect(f.portalCalls).toEqual(['navigate http://localhost:54545/launch']);

  f.processes[0]!.exit(0);
  await vi.waitFor(() => expect(f.portalCalls).toEqual(['navigate http://localhost:54545/launch', 'back']));
  expect((await api.status()).json<AiLoginView>()).toMatchObject({ state: 'succeeded', portal_opened: false, error_code: null });
  expect((await api.portal()).statusCode).toBe(409);
});

it('takes the portal back to the panel with a portal command as soon as the relay answered the callback', async () => {
  // The relay's page cannot send the portal to the panel itself: localhost:<port> -> panel is cross-site and the panel
  // refuses it (FETCH_SITE_NOT_ALLOWED). `portal navigate` counts as an address-bar navigation, which the panel accepts.
  const f = setup({ relayAddress: '172.18.0.2' });
  const api = await f.open();
  await api.start('claude');
  expect(f.panelUrls).toEqual(['http://localhost:4310/']);
  await api.portal();
  f.callbacks[0]!();
  await vi.waitFor(() => expect(f.portalCalls).toEqual(['navigate http://localhost:54545/launch', 'back']));
  expect((await api.status()).json<AiLoginView>()).toMatchObject({ state: 'running', portal_opened: false });
  f.processes[0]!.exit(0);
  await vi.waitFor(async () => expect((await api.status()).json<AiLoginView>().state).toBe('succeeded'));
  expect(f.portalCalls).toEqual(['navigate http://localhost:54545/launch', 'back']);
});

it('does not navigate the portal on omp\'s "Finishing sign-in" while the relay is still answering the callback', async () => {
  const f = setup({ relayAddress: '172.18.0.2' });
  const api = await f.open();
  await api.start('claude');
  await api.portal();
  f.processes[0]!.stdout('Finishing sign-in\n');
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(f.portalCalls).toEqual(['navigate http://localhost:54545/launch']);
  expect((await api.status()).json<AiLoginView>()).toMatchObject({ state: 'running', portal_opened: true });
  // The login ended without the relay having seen a callback (address pasted): nobody else brings the portal back.
  f.processes[0]!.exit(0);
  await vi.waitFor(() => expect(f.portalCalls).toEqual(['navigate http://localhost:54545/launch', 'back']));
});

it('takes the portal to the launch page only once omp answers on the callback port', async () => {
  const callbackReady = vi.fn(async (_port: number) => false);
  const f = setup({ callbackReady });
  const api = await f.open();
  await api.start('claude');
  const refused = await api.portal();
  expect(refused.statusCode).toBe(503);
  expect(refused.json()).toMatchObject({ code: 'AI_LOGIN_NOT_READY' });
  expect(callbackReady).toHaveBeenCalledWith(54545);
  expect(f.portalCalls).toEqual([]);
  callbackReady.mockResolvedValue(true);
  expect((await api.portal()).statusCode).toBe(200);
  expect(f.portalCalls).toEqual(['navigate http://localhost:54545/launch']);
});

it('brings the portal back after an error and a new start runs omp again', async () => {
  const f = setup();
  const api = await f.open();
  await api.start('chatgpt');
  await api.portal();
  f.processes[0]!.exit(1);
  await vi.waitFor(() => expect(f.portalCalls).toEqual(['navigate http://localhost:1455/launch', 'back']));
  expect((await api.status()).json<AiLoginView>()).toMatchObject({ state: 'failed', portal_opened: false, error_code: 'AI_LOGIN_FAILED' });
  expect((await api.start('chatgpt')).json<AiLoginView>()).toMatchObject({ state: 'running', error_code: null });
  expect(f.spawnProcess).toHaveBeenCalledTimes(2);
});

it('keeps the login running when the portal cannot be reached', async () => {
  const f = setup({ portalFails: true });
  const api = await f.open();
  await api.start('claude');
  const response = await api.portal();
  expect(response.statusCode).toBe(503);
  expect(response.json()).toMatchObject({ code: 'PORTAL_REJECTED' });
  expect((await api.status()).json<AiLoginView>()).toMatchObject({ state: 'running', portal_opened: false });
});

it('writes the pasted address, code or API key as one line to the stdin of omp', async () => {
  const f = setup();
  const api = await f.open();
  expect((await api.paste('x')).statusCode).toBe(409);
  await api.start('claude');
  const address = 'http://localhost:54545/callback?code=abc&state=def';
  expect((await api.paste(`  ${address}  `)).statusCode).toBe(200);
  expect((await api.paste('sk-ant-api03-key')).statusCode).toBe(200);
  expect(f.processes[0]!.written.join('')).toBe(`${address}\nsk-ant-api03-key\n`);
  // A line break would answer prompts the student never saw; an empty paste says nothing.
  expect((await api.paste(`${address}\nnext`)).statusCode).toBe(400);
  expect((await api.paste('')).statusCode).toBe(400);
  expect(f.processes[0]!.written.join('')).toBe(`${address}\nsk-ant-api03-key\n`);
  // What was pasted is neither stored in the view nor echoed.
  expect(JSON.stringify((await api.status()).json())).not.toContain('code=abc');

  f.processes[0]!.exit(0);
  await vi.waitFor(async () => expect((await api.status()).json<AiLoginView>().state).toBe('succeeded'));
  expect((await api.paste('late')).statusCode).toBe(409);
});

it('starts one omp for concurrent requests of the same provider and keeps Maestri variables out of it', async () => {
  const f = setup({ environment: { PI_CODING_AGENT_DIR: '/data/omp', MAESTRI_TOKEN: 'secret', MAESTRI_HOST: 'h' } });
  const api = await f.open();
  await Promise.all([api.start('claude'), api.start('claude')]);
  expect(f.spawnProcess).toHaveBeenCalledTimes(1);
  const env = f.spawnProcess.mock.calls[0]![2].env;
  expect(env.PI_CODING_AGENT_DIR).toBe('/data/omp');
  expect(Object.keys(env).filter(name => name.startsWith('MAESTRI_'))).toEqual([]);
});

it('refuses without a CSRF token and rejects an unknown provider', async () => {
  const f = setup();
  const session = await f.app.inject({ method: 'POST', url: '/api/v1/session', headers: { host, origin, 'x-factory-client': 'web' }, payload: {} });
  const headers = { host, origin, cookie: String(session.headers['set-cookie']).split(';')[0]!, 'x-csrf-token': 'wrong' };
  expect((await f.app.inject({ method: 'POST', url: '/api/v1/ai-login', headers, payload: { provider: 'claude' } })).statusCode).toBe(403);
  const api = await f.open();
  expect((await api.start('gemini')).statusCode).toBe(400);
  expect(f.spawnProcess).not.toHaveBeenCalled();
});

it('without a relay (host network), brings the portal back as soon as omp reports the callback, before omp ends', async () => {
  // On Linux the provider's success page would close its window, unloading the portal, before omp ends.
  const f = setup({ relayAddress: '127.0.0.1' });
  const api = await f.open();
  await api.start('claude');
  await api.portal();
  f.processes[0]!.stdout('Waiting for you to finish in the browser\nPaste the address from your browser (or the code it shows): ');
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(f.portalCalls).toEqual(['navigate http://localhost:54545/launch']);
  f.processes[0]!.stdout('Finishing sign-');
  f.processes[0]!.stdout('in\n');
  await vi.waitFor(() => expect(f.portalCalls).toEqual(['navigate http://localhost:54545/launch', 'back']));
  expect((await api.status()).json<AiLoginView>()).toMatchObject({ state: 'running', portal_opened: false });
  f.processes[0]!.exit(0);
  await vi.waitFor(async () => expect((await api.status()).json<AiLoginView>().state).toBe('succeeded'));
  expect(f.portalCalls).toEqual(['navigate http://localhost:54545/launch', 'back']);
});

/** The API key goes through OMP's own credential path (`omp auth import -`), never through the stdin of `omp login`. */
const credentialFile = (provider: string, key: string) => ({ version: 1, credentials: [{ provider, credential: { type: 'api_key', key } }] });

it('saves an API key with omp auth import over stdin, without starting omp login', async () => {
  const f = setup({ environment: { PI_CODING_AGENT_DIR: '/data/omp', MAESTRI_TOKEN: 'secret' } });
  const api = await f.open();
  const pending = api.saveKey('claude', 'sk-ant-api03-key');
  await vi.waitFor(() => expect(f.spawnProcess).toHaveBeenCalledTimes(1));
  const [spawned, args, options] = f.spawnProcess.mock.calls[0]!;
  expect([spawned, args]).toEqual([executable, ['auth', 'import', '-']]);
  // The key travels on stdin only: never in the arguments nor in the environment.
  expect(JSON.stringify([args, options.env])).not.toContain('sk-ant-api03-key');
  expect(Object.keys(options.env).filter(name => name.startsWith('MAESTRI_'))).toEqual([]);
  expect(options.env.PI_CODING_AGENT_DIR).toBe('/data/omp');
  await vi.waitFor(() => expect(f.processes[0]!.stdinEnded()).toBe(true));
  expect(JSON.parse(f.processes[0]!.written.join(''))).toEqual(credentialFile('anthropic', 'sk-ant-api03-key'));
  f.processes[0]!.exit(0);
  const response = await pending;
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ provider: 'claude', method: 'api_key' });
  expect(response.body).not.toContain('sk-ant-api03-key');
  // No OAuth login ran, so the login view is untouched (no 5-minute window, no "expired").
  expect((await api.status()).json<AiLoginView>()).toMatchObject({ state: 'idle', provider: null, expires_at: null, error_code: null });
  expect(f.spawnProcess).toHaveBeenCalledTimes(1);
});

it('saves a ChatGPT key under the OpenAI API provider, not the subscription provider', async () => {
  const f = setup();
  const api = await f.open();
  const pending = api.saveKey('chatgpt', 'sk-proj-key');
  await vi.waitFor(() => expect(f.processes[0]?.stdinEnded()).toBe(true));
  expect(JSON.parse(f.processes[0]!.written.join(''))).toEqual(credentialFile('openai', 'sk-proj-key'));
  f.processes[0]!.exit(0);
  expect((await pending).json()).toEqual({ provider: 'chatgpt', method: 'api_key' });
});

it('reports a clear error when omp refuses the key, never echoes it and keeps the running OAuth login', async () => {
  const f = setup();
  const api = await f.open();
  await api.start('claude');
  const pending = api.saveKey('claude', 'sk-ant-bad-key');
  await vi.waitFor(() => expect(f.spawnProcess).toHaveBeenCalledTimes(2));
  f.processes[1]!.exit(1);
  const response = await pending;
  expect(response.statusCode).toBe(400);
  expect(response.json()).toMatchObject({ code: 'AI_API_KEY_REJECTED' });
  expect(response.body).not.toContain('sk-ant-bad-key');
  // The OAuth login that was running keeps running; nothing is recorded as connected.
  expect((await api.status()).json<AiLoginView>()).toMatchObject({ state: 'running', provider: 'claude', error_code: null });
  expect(f.processes[0]!.kill).not.toHaveBeenCalled();
});

it('refuses a key in the wrong format for the provider before touching omp, with a clear error', async () => {
  const f = setup();
  const api = await f.open();
  for (const [provider, key] of [['claude', 'abc'], ['claude', 'sk-proj-openaikey'], ['chatgpt', 'abc'], ['chatgpt', 'sk-ant-api03-key']] as const) {
    const response = await api.saveKey(provider, key);
    expect(response.statusCode, key).toBe(400);
    expect(response.json(), key).toMatchObject({ code: 'AI_API_KEY_FORMAT' });
    expect(response.body).not.toContain(key);
  }
  expect(f.spawnProcess).not.toHaveBeenCalled();
});

it('rejects a key that is not a single clean line, and unknown providers', async () => {
  const f = setup();
  const api = await f.open();
  for (const key of ['', 'two words', 'line\nbreak', 'x'.repeat(5000)]) expect((await api.saveKey('claude', key)).statusCode, key).toBe(400);
  expect((await api.saveKey('gemini', 'sk-key')).statusCode).toBe(400);
  expect(f.spawnProcess).not.toHaveBeenCalled();
});

it('answers unavailable when omp cannot be started for the key', async () => {
  const f = setup();
  f.spawnProcess.mockImplementationOnce(() => { throw new Error('ENOENT'); });
  const api = await f.open();
  const response = await api.saveKey('claude', 'sk-ant-key');
  expect(response.statusCode).toBe(503);
  expect(response.json()).toMatchObject({ code: 'AI_LOGIN_UNAVAILABLE' });
});

it('exposes the connected account and its method in the status: subscription after a login, API key after a saved key', async () => {
  const f = setup();
  const api = await f.open();
  expect((await api.status()).json<AiLoginView>().connection).toBeNull();

  await api.start('claude');
  // A login still running connects nothing yet.
  expect((await api.status()).json<AiLoginView>().connection).toBeNull();
  f.processes[0]!.exit(0);
  await vi.waitFor(async () => expect((await api.status()).json<AiLoginView>().connection).toEqual({ provider: 'claude', method: 'subscription' }));

  const pending = api.saveKey('chatgpt', 'sk-proj-key');
  await vi.waitFor(() => expect(f.processes[1]?.stdinEnded()).toBe(true));
  f.processes[1]!.exit(0);
  await pending;
  expect((await api.status()).json<AiLoginView>().connection).toEqual({ provider: 'chatgpt', method: 'api_key' });
});

it('keeps the connection record across a restart and reads a record from before the method was stored as a subscription', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'factory-ai-connection-'));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'ai-connection.json');
  const first = createFileAiConnection(path);
  expect(first.current()).toBeNull();
  first.save('api_key', 'claude');
  expect(createFileAiConnection(path).current()).toEqual({ provider: 'claude', method: 'api_key' });
  writeFileSync(path, JSON.stringify({ connected_at: '2026-01-01T00:00:00.000Z' }));
  expect(createFileAiConnection(path).current()).toEqual({ provider: null, method: 'subscription' });
  writeFileSync(path, JSON.stringify({ connected_at: '2026-01-01T00:00:00.000Z', method: 'other', provider: 'gemini' }));
  expect(createFileAiConnection(path).current()).toEqual({ provider: null, method: 'subscription' });
});
