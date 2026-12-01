import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { createServer, type AddressInfo, type Server } from 'node:net';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PortInUseError } from '../../apps/controller/src/config.js';
import { startController } from '../../apps/controller/src/main.js';
import { createExecution } from '../../apps/controller/src/modules/execution/index.js';

const directories: string[] = [];
const apps: Awaited<ReturnType<typeof startController>>[] = [];
const blockers: Server[] = [];
const dependencies = (dataDirectory: string) => ({
  dataDirectory,
  executionFactory: ((options) => ({ ...createExecution(options), preflight: async () => ({ ready: true, code: null, ompVersion: '18.11.1' }) })) as typeof createExecution,
});

function dataDirectory() {
  mkdirSync(resolve('.cache'), { recursive: true });
  const directory = mkdtempSync(resolve('.cache', 'listen-'));
  directories.push(directory);
  return directory;
}
async function freePort() {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, '127.0.0.1', done));
  const { port } = probe.address() as AddressInfo;
  await new Promise((done) => probe.close(done));
  return port;
}
function configure(port: number, bindHost?: string) {
  vi.stubEnv('FACTORY_LOG_LEVEL', 'silent');
  vi.stubEnv('FACTORY_PORT', String(port));
  vi.stubEnv('FACTORY_BROWSER_ORIGIN', `http://127.0.0.1:${port}`);
  if (bindHost) vi.stubEnv('FACTORY_BIND_HOST', bindHost); else vi.stubEnv('FACTORY_BIND_HOST', undefined);
}
/** Raw request: fetch cannot override Host. */
function send(port: number, headers: Record<string, string>, method = 'GET', path = '/api/v1/health') {
  return new Promise<number>((done, fail) => {
    const call = request({ host: '127.0.0.1', port, method, path, headers }, (response) => { response.resume(); done(response.statusCode ?? 0); });
    call.on('error', fail);
    call.end(method === 'POST' ? '{}' : undefined);
  });
}
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const blocker of blockers.splice(0)) await new Promise((done) => blocker.close(done));
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

describe('listen address', () => {
  it.each([[undefined, '127.0.0.1'], ['127.0.0.1', '127.0.0.1'], ['0.0.0.0', '0.0.0.0']])('FACTORY_BIND_HOST=%s listens on %s', async (bindHost, expected) => {
    const port = await freePort(); configure(port, bindHost);
    const app = await startController({}, dependencies(dataDirectory())); apps.push(app);
    expect(app.server.address()).toMatchObject({ address: expected, port });
    expect(await send(port, { host: `127.0.0.1:${port}` })).toBe(200);
  });
  it('refuses ::1 at startup', async () => {
    configure(await freePort(), '::1');
    await expect(startController({}, dependencies(dataDirectory()))).rejects.toMatchObject({ code: 'CONFIGURATION_INVALID' });
  });
});

describe('single browser origin', () => {
  it.each([undefined, '0.0.0.0'])('is http://127.0.0.1:<port> and refuses localhost with bind %s', async (bindHost) => {
    const port = await freePort(); configure(port, bindHost);
    const app = await startController({}, dependencies(dataDirectory())); apps.push(app);
    const origin = `http://127.0.0.1:${port}`;
    const bootstrap = { 'content-type': 'application/json', 'x-factory-client': 'web' };
    expect(await send(port, { host: `127.0.0.1:${port}`, origin, ...bootstrap }, 'POST', '/api/v1/session')).toBe(200);
    expect(await send(port, { host: `localhost:${port}` })).toBe(403);
    expect(await send(port, { host: `localhost:${port}`, origin, ...bootstrap }, 'POST', '/api/v1/session')).toBe(403);
    expect(await send(port, { host: `127.0.0.1:${port}`, origin: `http://localhost:${port}`, ...bootstrap }, 'POST', '/api/v1/session')).toBe(403);
  });
});

describe('occupied port', () => {
  it('fails with PortInUseError naming the port and releases the lock for a later start', async () => {
    const port = await freePort();
    const blocker = createServer(); blockers.push(blocker);
    await new Promise<void>((done) => blocker.listen(port, '127.0.0.1', done));
    const directory = dataDirectory();
    configure(port);
    const failure = await startController({}, dependencies(directory)).then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(PortInUseError);
    expect(failure).toMatchObject({ code: 'PORT_IN_USE', port });
    const free = await freePort(); configure(free);
    const app = await startController({}, dependencies(directory)); apps.push(app);
    expect(app.server.address()).toMatchObject({ port: free });
  });
});
