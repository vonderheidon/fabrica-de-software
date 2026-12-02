import { EventEmitter } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';
import type { GitHubLoginView } from '#contracts';
import { openStorage } from '../../apps/controller/src/modules/storage/index.js';
import { createApp } from '../../apps/controller/src/http/app.js';
import { loadConfiguration } from '../../apps/controller/src/config.js';
import { createGitHub, createGitHubLogin, type LoginPortal } from '../../apps/controller/src/modules/github/index.js';
import { PortalError } from '../../apps/controller/src/modules/execution/index.js';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const host = '127.0.0.1:4310', origin = `http://${host}`;
const executable = join(tmpdir(), 'gh');

/** Simulated `gh auth login`: a process whose stdin is recorded and whose output and exit the test drives. */
function fakeGh() {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(() => { child.emit('close', null, 'SIGTERM'); return true; }) });
  const written: string[] = [];
  child.stdin.on('data', chunk => written.push(String(chunk)));
  return { child: child as unknown as ChildProcessWithoutNullStreams, stderr: child.stderr, written,
    printCode: (code = 'ABCD-1234') => child.stderr.write(`! First copy your one-time code: ${code}\nOpen this URL to continue in your web browser: https://github.com/login/device\n`),
    exit: (exitCode: number) => child.emit('close', exitCode, null) };
}

function setup(options: { environment?: NodeJS.ProcessEnv; portalFails?: boolean; codeTimeoutMs?: number } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'factory-login-'));
  const configDirectory = join(directory, 'gh');
  const storage = openStorage({ dataDirectory: directory });
  const processes: ReturnType<typeof fakeGh>[] = [];
  const spawnProcess = vi.fn((_executable: string, _args: readonly string[], _options: { cwd: string; env: NodeJS.ProcessEnv }) => { const gh = fakeGh(); processes.push(gh); return gh.child; });
  const portalCalls: string[] = [];
  const portal: LoginPortal = {
    navigate: async address => { if (options.portalFails) throw new PortalError('PORTAL_REJECTED'); portalCalls.push(`navigate ${address}`); },
    backToPanel: async () => { portalCalls.push('back'); },
  };
  const login = createGitHubLogin({ executable, configDirectory, cwd: directory, environment: options.environment ?? {}, portal, spawnProcess,
    ...(options.codeTimeoutMs ? { codeTimeoutMs: options.codeTimeoutMs } : {}) });
  const app = createApp(loadConfiguration({ FACTORY_LOG_LEVEL: 'silent' }, directory), storage, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, login);
  cleanups.push(async () => { await app.close(); rmSync(directory, { recursive: true, force: true }); });
  const open = async () => {
    const session = await app.inject({ method: 'POST', url: '/api/v1/session', headers: { host, origin, 'x-factory-client': 'web' }, payload: {} });
    const headers = { host, origin, cookie: String(session.headers['set-cookie']).split(';')[0]!, 'x-csrf-token': session.json<{ csrf_token: string }>().csrf_token };
    return {
      status: () => app.inject({ method: 'GET', url: '/api/v1/github/login', headers }),
      start: () => app.inject({ method: 'POST', url: '/api/v1/github/login', headers, payload: {} }),
      devicePage: () => app.inject({ method: 'POST', url: '/api/v1/github/login/device-page', headers, payload: {} }),
    };
  };
  return { app, open, processes, spawnProcess, portalCalls, configDirectory, directory };
}

it('runs gh auth login --web, reads the one-time code and presses Enter for gh', async () => {
  const f = setup();
  const api = await f.open();
  const starting = api.start();
  await vi.waitFor(() => expect(f.processes).toHaveLength(1));
  expect(f.processes[0]!.written).toEqual([]);
  f.processes[0]!.printCode('WXYZ-9876');
  const response = await starting;
  expect(response.statusCode).toBe(200);
  expect(response.json<GitHubLoginView>()).toEqual({ state: 'waiting_authorization', code: 'WXYZ-9876', verification_uri: 'https://github.com/login/device', portal_opened: false, error_code: null });
  const [spawnedExecutable, args, spawnOptions] = f.spawnProcess.mock.calls[0]!;
  expect(spawnedExecutable).toBe(executable);
  expect(args).toEqual(expect.arrayContaining(['auth', 'login', '--web', '--hostname', 'github.com', '--insecure-storage']));
  expect(args.slice(0, 3)).toEqual(['auth', 'login', '--web']);
  expect(spawnOptions.env.GH_CONFIG_DIR).toBe(f.configDirectory);
  // Enter is written after the code, on the stdin that stayed open.
  expect(f.processes[0]!.written.join('')).toBe('\n');
});

it('reads a code split across output chunks and ignores later output', async () => {
  const f = setup();
  const api = await f.open();
  const starting = api.start();
  await vi.waitFor(() => expect(f.processes).toHaveLength(1));
  f.processes[0]!.stderr.write('! First copy your one-time ');
  f.processes[0]!.stderr.write('code: ABCD-12');
  f.processes[0]!.stderr.write('34\n');
  expect((await starting).json<GitHubLoginView>().code).toBe('ABCD-1234');
  f.processes[0]!.stderr.write('one-time code: ZZZZ-0000\n');
  expect((await api.status()).json<GitHubLoginView>().code).toBe('ABCD-1234');
  expect(f.processes[0]!.written.join('')).toBe('\n');
});

it('takes the portal to the device page and brings it back to the panel when gh exits with code 0', async () => {
  const f = setup();
  const api = await f.open();
  // gh writes hosts.yml in the configuration directory; the double has no gh, so it leaves one with a loose mode.
  mkdirSync(f.configDirectory, { recursive: true });
  writeFileSync(join(f.configDirectory, 'hosts.yml'), 'github.com:\n');
  chmodSync(join(f.configDirectory, 'hosts.yml'), 0o644);
  const starting = api.start();
  await vi.waitFor(() => expect(f.processes).toHaveLength(1));
  f.processes[0]!.printCode();
  await starting;
  const opened = await api.devicePage();
  expect(opened.statusCode).toBe(200);
  expect(opened.json<GitHubLoginView>().portal_opened).toBe(true);
  expect(f.portalCalls).toEqual(['navigate https://github.com/login/device']);

  f.processes[0]!.exit(0);
  await vi.waitFor(() => expect(f.portalCalls).toEqual(['navigate https://github.com/login/device', 'back']));
  expect((await api.status()).json<GitHubLoginView>()).toEqual({ state: 'succeeded', code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', portal_opened: false, error_code: null });
  if (process.platform !== 'win32') expect(statSync(join(f.configDirectory, 'hosts.yml')).mode & 0o777).toBe(0o600);
});

it('brings the portal back with the retry option when gh exits with an error, and a new start runs gh again', async () => {
  const f = setup();
  const api = await f.open();
  const starting = api.start();
  await vi.waitFor(() => expect(f.processes).toHaveLength(1));
  f.processes[0]!.printCode();
  await starting;
  await api.devicePage();
  f.processes[0]!.exit(1);
  await vi.waitFor(() => expect(f.portalCalls).toEqual(['navigate https://github.com/login/device', 'back']));
  expect((await api.status()).json<GitHubLoginView>()).toMatchObject({ state: 'failed', portal_opened: false, error_code: 'GITHUB_LOGIN_FAILED' });

  const again = api.start();
  await vi.waitFor(() => expect(f.processes).toHaveLength(2));
  f.processes[1]!.printCode('NEXT-0001');
  expect((await again).json<GitHubLoginView>()).toMatchObject({ state: 'waiting_authorization', code: 'NEXT-0001', error_code: null });
  expect(f.processes[1]!.written.join('')).toBe('\n');
});

it('fails without touching the portal when gh ends before printing a code', async () => {
  const f = setup();
  const api = await f.open();
  const starting = api.start();
  await vi.waitFor(() => expect(f.processes).toHaveLength(1));
  f.processes[0]!.exit(1);
  expect((await starting).json<GitHubLoginView>()).toEqual({ state: 'failed', code: null, verification_uri: null, portal_opened: false, error_code: 'GITHUB_LOGIN_FAILED' });
  expect(f.processes[0]!.written).toEqual([]);
  expect(f.portalCalls).toEqual([]);
  expect((await api.devicePage()).statusCode).toBe(409);
});

it('abandons a gh that never prints the code', async () => {
  const f = setup({ codeTimeoutMs: 20 });
  const api = await f.open();
  const response = await api.start();
  expect(response.json<GitHubLoginView>()).toMatchObject({ state: 'failed', error_code: 'GITHUB_LOGIN_CODE_TIMEOUT' });
  expect(f.processes[0]!.child.kill).toHaveBeenCalled();
});

it('starts one gh for concurrent requests', async () => {
  const f = setup();
  const api = await f.open();
  const first = api.start(); const second = api.start();
  await vi.waitFor(() => expect(f.processes).toHaveLength(1));
  f.processes[0]!.printCode();
  expect((await first).json<GitHubLoginView>().code).toBe('ABCD-1234');
  expect((await second).json<GitHubLoginView>().code).toBe('ABCD-1234');
  expect(f.spawnProcess).toHaveBeenCalledTimes(1);
  expect(f.processes[0]!.written.join('')).toBe('\n');
});

it('keeps the login running when the portal cannot be reached', async () => {
  const f = setup({ portalFails: true });
  const api = await f.open();
  const starting = api.start();
  await vi.waitFor(() => expect(f.processes).toHaveLength(1));
  f.processes[0]!.printCode();
  await starting;
  const response = await api.devicePage();
  expect(response.statusCode).toBe(503);
  expect(response.json()).toMatchObject({ code: 'PORTAL_REJECTED' });
  expect((await api.status()).json<GitHubLoginView>()).toMatchObject({ state: 'waiting_authorization', portal_opened: false });
  f.processes[0]!.exit(0);
  await vi.waitFor(async () => expect((await api.status()).json<GitHubLoginView>().state).toBe('succeeded'));
});

it('does not run gh while GH_TOKEN or GITHUB_TOKEN overrides the volume credentials', async () => {
  for (const environment of [{ GH_TOKEN: 'x' }, { GITHUB_TOKEN: 'y' }]) {
    const f = setup({ environment });
    const response = await (await f.open()).start();
    expect(response.json<GitHubLoginView>()).toMatchObject({ state: 'failed', error_code: 'GITHUB_LOGIN_TOKEN_ENVIRONMENT' });
    expect(f.spawnProcess).not.toHaveBeenCalled();
  }
});

it('refuses without a CSRF token', async () => {
  const f = setup();
  const session = await f.app.inject({ method: 'POST', url: '/api/v1/session', headers: { host, origin, 'x-factory-client': 'web' }, payload: {} });
  const headers = { host, origin, cookie: String(session.headers['set-cookie']).split(';')[0]!, 'x-csrf-token': 'wrong' };
  expect((await f.app.inject({ method: 'POST', url: '/api/v1/github/login', headers, payload: {} })).statusCode).toBe(403);
  expect(f.spawnProcess).not.toHaveBeenCalled();
});

it('reports the GH_TOKEN and GITHUB_TOKEN diagnostic with the authentication accounts', async () => {
  const bare = createGitHub({ context: { kind: 'gh_config', cwd: tmpdir(), executable }, environment: {} });
  expect((await bare.getAuthenticationAccounts()).diagnostics.map(item => item.code)).not.toContain('GITHUB_TOKEN_ENVIRONMENT');
  const github = createGitHub({ context: { kind: 'gh_config', cwd: tmpdir(), executable }, environment: { GH_TOKEN: 'a', GITHUB_TOKEN: 'b' } });
  const { diagnostics } = await github.getAuthenticationAccounts();
  expect(diagnostics.find(item => item.code === 'GITHUB_TOKEN_ENVIRONMENT')?.message).toContain('GH_TOKEN e GITHUB_TOKEN');
  expect(JSON.stringify(diagnostics)).not.toMatch(/"a"|"b"/);
});
