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
import { containerInterfaceAddress, createAiLogin } from '../../apps/controller/src/modules/execution/index.js';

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

/** What OMP's callback server is: an HTTP server on the container loopback answering its launch page. */
async function startOmpCallbackServer(port: number): Promise<void> {
  const server = createHttpServer((_request, response) => { response.end('omp-launch'); });
  await new Promise<void>(resolve => server.listen(port, '127.0.0.1', resolve));
  cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
}

const reply = (port: number, path = '/launch') =>
  fetch(`http://${interfaceAddress}:${port}${path}`, { signal: AbortSignal.timeout(2000) }).then(response => response.text(), () => 'no answer');

async function setup(ports: { claude: number; chatgpt: number }, windowMs?: number) {
  const directory = mkdtempSync(join(tmpdir(), 'factory-ai-relay-'));
  const storage = openStorage({ dataDirectory: directory });
  const processes: ReturnType<typeof fakeOmp>[] = [];
  const portalCalls: string[] = [];
  const portal = { navigate: async (address: string) => { portalCalls.push(`navigate ${address}`); }, backToPanel: async () => { portalCalls.push('back'); } };
  const login = createAiLogin({ executable: join(tmpdir(), 'omp'), cwd: directory, environment: {}, relayAddress: interfaceAddress, ports, portal, ...(windowMs ? { windowMs } : {}),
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

it.skipIf(!hasInterface)('brings the portal back to the panel once OMP answers the provider\'s callback, and not for its launch page', async () => {
  const ports = { claude: await freePort(), chatgpt: await freePort() };
  await startOmpCallbackServer(ports.claude);
  const api = await setup(ports);
  await api.start('claude');
  // OMP already listens: the readiness probe lets the portal go to the launch page at once.
  expect(await api.portal()).toBe(200);
  expect(await reply(ports.claude)).toBe('omp-launch');
  expect(api.portalCalls).toEqual([`navigate http://localhost:${ports.claude}/launch`]);

  expect(await reply(ports.claude, '/callback?code=a&state=b')).toBe('omp-launch');
  await vi.waitFor(() => expect(api.portalCalls).toEqual([`navigate http://localhost:${ports.claude}/launch`, 'back']));
  expect(await api.status()).toMatchObject({ state: 'running', portal_opened: false });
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
