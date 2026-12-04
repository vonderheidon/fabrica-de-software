import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';
import { Value } from '@sinclair/typebox/value';
import { FirstUseView } from '#contracts';
import { openStorage, type Storage } from '../../apps/controller/src/modules/storage/index.js';
import { createApp } from '../../apps/controller/src/http/app.js';
import { loadConfiguration } from '../../apps/controller/src/config.js';
import { createAiLogin, createFileAiConnection, type AiLogin } from '../../apps/controller/src/modules/execution/index.js';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const host = '127.0.0.1:4310', origin = `http://${host}`;
const executable = join(tmpdir(), 'omp');

/** Simulated `omp login <provider>`: the test drives its exit. */
function fakeOmp() {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(() => { child.emit('close', null, 'SIGTERM'); return true; }) });
  return { child: child as unknown as ChildProcessWithoutNullStreams, exit: (code: number) => child.emit('close', code, null) };
}

/** One controller process over `directory`: opening it again later is a restart of the container over the same volume. */
function boot(directory: string, options: { ai?: boolean } = {}) {
  const storage: Storage = openStorage({ dataDirectory: directory });
  const processes: ReturnType<typeof fakeOmp>[] = [];
  const login: AiLogin | undefined = options.ai === false ? undefined : createAiLogin({
    executable, cwd: directory, environment: {}, relayAddress: '127.0.0.1', panelUrl: 'http://localhost:4310/', connection: createFileAiConnection(join(directory, 'ai-connection.json')),
    spawnProcess: () => { const omp = fakeOmp(); processes.push(omp); return omp.child; },
  });
  const app = createApp(loadConfiguration({ FACTORY_LOG_LEVEL: 'silent' }, directory), storage, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, login);
  const closed = { value: false };
  const close = async () => { if (!closed.value) { closed.value = true; await app.close(); } };
  cleanups.push(close);
  const open = async () => {
    const session = await app.inject({ method: 'POST', url: '/api/v1/session', headers: { host, origin, 'x-factory-client': 'web' }, payload: {} });
    const headers = { host, origin, cookie: String(session.headers['set-cookie']).split(';')[0]!, 'x-csrf-token': session.json<{ csrf_token: string }>().csrf_token };
    return {
      firstUse: async () => {
        const response = await app.inject({ method: 'GET', url: '/api/v1/first-use', headers });
        expect(response.statusCode, response.body).toBe(200);
        expect(Value.Check(FirstUseView, response.json())).toBe(true);
        return response.json<FirstUseView>();
      },
      startAi: (provider: string) => app.inject({ method: 'POST', url: '/api/v1/ai-login', headers, payload: { provider } }),
      aiStatus: () => app.inject({ method: 'GET', url: '/api/v1/ai-login', headers }).then(response => response.json<{ state: string }>()),
    };
  };
  const linkGitHub = () => {
    const before = storage.getGlobalConfiguration();
    storage.saveSettings({ operationId: randomUUID(), expectedRevision: before.etag, changes: {},
      body: { changes: {}, account_binding: { action: 'bind', account_id: 'ACCOUNT_first_use' } }, account: { id: 'ACCOUNT_first_use', login: 'student' } });
  };
  return { app, open, processes, linkGitHub, close };
}

function newVolume(): string {
  const directory = mkdtempSync(join(tmpdir(), 'factory-first-use-'));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

it('starts at GitHub, then the AI, and releases the panel only when both logins are done', async () => {
  const f = boot(newVolume());
  const api = await f.open();
  expect(await api.firstUse()).toEqual({ step: 'github', github_linked: false, ai_connected: false });

  f.linkGitHub();
  expect(await api.firstUse()).toEqual({ step: 'ai', github_linked: true, ai_connected: false });

  await api.startAi('claude');
  // A login still running, or one that failed, does not complete the step.
  expect((await api.firstUse()).step).toBe('ai');
  f.processes[0]!.exit(1);
  await vi.waitFor(async () => expect((await api.aiStatus()).state).toBe('failed'));
  expect(await api.firstUse()).toEqual({ step: 'ai', github_linked: true, ai_connected: false });

  await api.startAi('claude');
  f.processes[1]!.exit(0);
  await vi.waitFor(async () => expect((await api.aiStatus()).state).toBe('succeeded'));
  expect(await api.firstUse()).toEqual({ step: null, github_linked: true, ai_connected: true });
});

it('asks for GitHub first even when the AI is already connected', async () => {
  const f = boot(newVolume());
  const api = await f.open();
  await api.startAi('chatgpt');
  f.processes[0]!.exit(0);
  await vi.waitFor(async () => expect((await api.aiStatus()).state).toBe('succeeded'));
  expect(await api.firstUse()).toEqual({ step: 'github', github_linked: false, ai_connected: true });
  f.linkGitHub();
  expect((await api.firstUse()).step).toBeNull();
});

it('resumes at the step the controller kept after a restart or a new session, never from the page', async () => {
  const volume = newVolume();
  const first = boot(volume);
  await first.open();
  first.linkGitHub();
  // Restart in the middle: GitHub done, AI pending.
  await first.close();

  const second = boot(volume);
  const secondApi = await second.open();
  expect(await secondApi.firstUse()).toEqual({ step: 'ai', github_linked: true, ai_connected: false });
  // A second session (another page) reads the same step.
  expect((await (await second.open()).firstUse()).step).toBe('ai');
  await secondApi.startAi('claude');
  second.processes[0]!.exit(0);
  await vi.waitFor(async () => expect((await secondApi.aiStatus()).state).toBe('succeeded'));
  await second.close();

  // Updated or recreated container over the same volume: the assistant is gone and stays gone.
  const third = boot(volume);
  const thirdApi = await third.open();
  expect(await thirdApi.firstUse()).toEqual({ step: null, github_linked: true, ai_connected: true });
  expect((await (await third.open()).firstUse()).step).toBeNull();
  expect(existsSync(join(volume, 'ai-connection.json'))).toBe(true);
});

it('does not require an AI login from a controller that offers none', async () => {
  const f = boot(newVolume(), { ai: false });
  const api = await f.open();
  expect(await api.firstUse()).toEqual({ step: 'github', github_linked: false, ai_connected: false });
  f.linkGitHub();
  expect(await api.firstUse()).toEqual({ step: null, github_linked: true, ai_connected: false });
});

it('keeps first use behind the session like the rest of the API', async () => {
  const f = boot(newVolume());
  const response = await f.app.inject({ method: 'GET', url: '/api/v1/first-use', headers: { host, origin } });
  expect(response.statusCode).toBe(401);
});
