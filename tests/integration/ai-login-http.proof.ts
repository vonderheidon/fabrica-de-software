import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';
import type { AiLoginView } from '#contracts';
import { openStorage } from '../../apps/controller/src/modules/storage/index.js';
import { createApp } from '../../apps/controller/src/http/app.js';
import { loadConfiguration } from '../../apps/controller/src/config.js';
import { containerInterfaceAddress, createAiLogin, createCallbackRelayStarter } from '../../apps/controller/src/modules/execution/index.js';

// Explicit opt-in (`npm run test:http`): the relay is a real TCP forwarder, so these cases bind ephemeral ports on the
// first non-loopback interface (the container's eth0 in the image) and talk to it over real sockets.
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const host = '127.0.0.1:4310', origin = `http://${host}`;
const interfaceAddress = containerInterfaceAddress();
const hasInterface = interfaceAddress !== '127.0.0.1';

function fakeOmp() {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => { child.emit('close', null, 'SIGTERM'); return true; } });
  return { child: child as unknown as ChildProcessWithoutNullStreams, exit: (code: number) => child.emit('close', code, null) };
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
}

const panelUrl = 'http://localhost:4310/';

/**
 * What OMP's callback server is: an HTTP server on the container loopback answering its launch page and, on the provider's
 * callback, a success page that closes its own window (which is what unloads the portal). `requests` records what reached it.
 */
async function startOmpCallbackServer(port: number) {
  const requests: string[] = [];
  const server = createHttpServer((request, response) => {
    requests.push(request.url ?? '');
    response.end(/\/callback(\?|$)/.test(request.url ?? '') ? '<script>window.close()</script>omp-success' : 'omp-launch');
  });
  await new Promise<void>(resolve => server.listen(port, '127.0.0.1', resolve));
  const stop = () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); });
  cleanups.push(stop);
  return { requests, stop };
}

const reply = (port: number, path = '/launch') =>
  fetch(`http://${interfaceAddress}:${port}${path}`, { signal: AbortSignal.timeout(2000) }).then(response => response.text(), () => 'no answer');
/** The raw answer, without following redirects. */
const answer = (port: number, path: string) =>
  fetch(`http://${interfaceAddress}:${port}${path}`, { redirect: 'manual', signal: AbortSignal.timeout(2000) })
    .then(async response => ({ status: response.status, location: response.headers.get('location'), type: response.headers.get('content-type'), body: await response.text() }), () => null);

async function setup(ports: { claude: number; chatgpt: number }, windowMs?: number, graceMs?: number) {
  const directory = mkdtempSync(join(tmpdir(), 'factory-ai-relay-'));
  const storage = openStorage({ dataDirectory: directory });
  const processes: ReturnType<typeof fakeOmp>[] = [];
  const portalCalls: string[] = [];
  const portal = { navigate: async (address: string) => { portalCalls.push(`navigate ${address}`); }, backToPanel: async () => { portalCalls.push('back'); } };
  const login = createAiLogin({ executable: join(tmpdir(), 'omp'), cwd: directory, environment: {}, relayAddress: interfaceAddress, panelUrl, ports, portal, ...(windowMs ? { windowMs } : {}), ...(graceMs ? { startRelay: createCallbackRelayStarter(graceMs) } : {}),
    spawnProcess: () => { const omp = fakeOmp(); processes.push(omp); return omp.child; } });
  const app = createApp(loadConfiguration({ FACTORY_LOG_LEVEL: 'silent' }, directory), storage, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, login);
  cleanups.push(async () => { await app.close(); rmSync(directory, { recursive: true, force: true }); });
  const session = await app.inject({ method: 'POST', url: '/api/v1/session', headers: { host, origin, 'x-factory-client': 'web' }, payload: {} });
  const headers = { host, origin, cookie: String(session.headers['set-cookie']).split(';')[0]!, 'x-csrf-token': session.json<{ csrf_token: string }>().csrf_token };
  return {
    processes, portalCalls,
    portal: async () => (await app.inject({ method: 'POST', url: '/api/v1/ai-login/portal', headers, payload: {} })).statusCode,
    status: async () => (await app.inject({ method: 'GET', url: '/api/v1/ai-login', headers })).json<AiLoginView>(),
    start: async (provider: string) => (await app.inject({ method: 'POST', url: '/api/v1/ai-login', headers, payload: { provider } })).json<AiLoginView>(),
  };
}

it.skipIf(!hasInterface)('answers the provider\'s callback with a page that redirects to the panel, and not with the provider\'s own page', async () => {
  const ports = { claude: await freePort(), chatgpt: await freePort() };
  const omp = await startOmpCallbackServer(ports.claude);
  const api = await setup(ports);
  await api.start('claude');
  // OMP already listens: the readiness probe lets the portal go to the launch page at once.
  expect(await api.portal()).toBe(200);
  expect(await reply(ports.claude)).toBe('omp-launch');
  expect(api.portalCalls).toEqual([`navigate http://localhost:${ports.claude}/launch`]);

  const callback = await answer(ports.claude, '/callback?code=a&state=b');
  // OMP got the request (it validates `state` and takes the code), but its page, which closes the window, did not cross.
  expect(omp.requests).toEqual(['/launch', '/callback?code=a&state=b']);
  expect(callback).toMatchObject({ status: 200, type: expect.stringContaining('text/html') });
  expect(callback!.body).not.toContain('omp-success');
  expect(callback!.body).not.toContain('window.close');
  // The page never navigates the portal itself: localhost:<port> -> panel is cross-site and the panel refuses it.
  expect(callback!.body).toContain('Login recebido');
  expect(callback!.body).not.toMatch(/http-equiv="refresh"|location\.|<a href/);
  // The controller moves the portal, with an address-bar navigation the panel accepts.
  await vi.waitFor(() => expect(api.portalCalls).toEqual([`navigate http://localhost:${ports.claude}/launch`, 'back']));
  expect(await api.status()).toMatchObject({ state: 'running', portal_opened: false });
});

it.skipIf(!hasInterface)('keeps redirecting repeated requests to the panel for a few seconds after the login ends, then stops answering', async () => {
  const ports = { claude: await freePort(), chatgpt: await freePort() };
  const omp = await startOmpCallbackServer(ports.claude);
  const api = await setup(ports, undefined, 400);
  await api.start('claude');
  expect(await answer(ports.claude, '/callback?code=a&state=b')).toMatchObject({ status: 200 });

  // OMP is gone (it ends right after the exchange) and the login is over: the portal that retries still lands on the panel.
  await omp.stop();
  api.processes[0]!.exit(0);
  await vi.waitFor(async () => expect(await api.status()).toMatchObject({ state: 'succeeded', relay_active: false }));
  for (const path of ['/callback?code=a&state=b', '/callback?code=a&state=b', '/favicon.ico']) {
    expect(await answer(ports.claude, path)).toMatchObject({ status: 200, location: null });
  }
  await vi.waitFor(async () => expect(await answer(ports.claude, '/callback')).toBeNull(), { timeout: 3000 });
});

it.skipIf(!hasInterface)('releases the port at once when no callback was answered, and a new login can listen on it right after one that lingers', async () => {
  const port = await freePort();
  const start = createCallbackRelayStarter(5000);
  const first = await start(interfaceAddress, port, { panelUrl, onCallback: () => undefined });
  expect(first).not.toBeNull();
  await first!.close();
  expect(await answer(port, '/launch')).toBeNull();

  const omp = await startOmpCallbackServer(port);
  const lingering = await start(interfaceAddress, port, { panelUrl, onCallback: () => undefined });
  expect(await answer(port, '/callback?code=a&state=b')).toMatchObject({ status: 200 });
  await lingering!.close();
  expect(await answer(port, '/callback')).toMatchObject({ status: 200 });
  // A second login on the same port does not wait for the grace period of the first.
  const second = await start(interfaceAddress, port, { panelUrl, onCallback: () => undefined });
  expect(second).not.toBeNull();
  expect(await answer(port, '/launch')).toMatchObject({ status: 200, body: 'omp-launch' });
  expect(omp.requests).toContain('/launch');
  await second!.close();
});

it.skipIf(!hasInterface)('answers on the callback port only while the login runs, and only on the chosen provider\'s port', async () => {
  const ports = { claude: await freePort(), chatgpt: await freePort() };
  await startOmpCallbackServer(ports.claude);
  await startOmpCallbackServer(ports.chatgpt);
  const api = await setup(ports);
  expect(await reply(ports.claude)).toBe('no answer');

  expect(await api.start('claude')).toMatchObject({ state: 'running', relay_active: true });
  expect(await reply(ports.claude)).toBe('omp-launch');
  expect(await reply(ports.chatgpt)).toBe('no answer');

  api.processes[0]!.exit(0);
  await vi.waitFor(async () => expect(await api.status()).toMatchObject({ state: 'succeeded', relay_active: false }));
  expect(await reply(ports.claude)).toBe('no answer');
});

it.skipIf(!hasInterface)('stops answering when the 5-minute window expires', async () => {
  const ports = { claude: await freePort(), chatgpt: await freePort() };
  await startOmpCallbackServer(ports.claude);
  const api = await setup(ports, 150);
  await api.start('claude');
  expect(await reply(ports.claude)).toBe('omp-launch');
  await vi.waitFor(async () => expect(await api.status()).toMatchObject({ state: 'expired', relay_active: false }));
  expect(await reply(ports.claude)).toBe('no answer');
});
