import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { Value } from '@sinclair/typebox/value';
import { UpdateNoticeView } from '#contracts';
import { openStorage } from '../../apps/controller/src/modules/storage/index.js';
import { createApp } from '../../apps/controller/src/http/app.js';
import { loadConfiguration } from '../../apps/controller/src/config.js';
import { createUpdates, fetchLatestReleaseTag } from '../../apps/controller/src/modules/updates/index.js';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const host = '127.0.0.1:4310', origin = `http://${host}`;

/** Controller over a temporary volume whose release lookup is simulated: nothing reaches the network. */
async function boot(currentVersion: string, latestReleaseTag: () => Promise<string | null>) {
  const directory = mkdtempSync(join(tmpdir(), 'factory-update-'));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const logFailure = vi.fn(); const logNotice = vi.fn();
  const storage = openStorage({ dataDirectory: directory });
  const updates = createUpdates({ currentVersion, latestReleaseTag, logFailure, logNotice });
  const app = createApp(loadConfiguration({ FACTORY_LOG_LEVEL: 'silent' }, directory), storage, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, updates);
  cleanups.push(() => app.close());
  const session = await app.inject({ method: 'POST', url: '/api/v1/session', headers: { host, origin, 'x-factory-client': 'web' }, payload: {} });
  const headers = { host, origin, cookie: String(session.headers['set-cookie']).split(';')[0]!, 'x-csrf-token': session.json<{ csrf_token: string }>().csrf_token };
  return { app, headers, logFailure, logNotice, notice: () => app.inject({ method: 'GET', url: '/api/v1/update-notice', headers }) };
}

it('announces a newer release with the host commands', async () => {
  const f = await boot('0.1.0', async () => 'v0.2.0');
  const response = await f.notice();
  expect(response.statusCode, response.body).toBe(200);
  expect(Value.Check(UpdateNoticeView, response.json())).toBe(true);
  expect(response.json()).toEqual({ available: true, current_version: '0.1.0', latest_version: '0.2.0', commands: ['docker compose pull', 'docker compose up -d'] });
  expect(f.logFailure).not.toHaveBeenCalled();
});

it('compares versions numerically, not as text', async () => {
  expect((await (await boot('0.9.0', async () => 'v0.10.0')).notice()).json().available).toBe(true);
  expect((await (await boot('0.10.0', async () => 'v0.9.0')).notice()).json().available).toBe(false);
});

it('stays quiet when the release equals the running version', async () => {
  const f = await boot('0.1.0', async () => 'v0.1.0');
  const response = await f.notice();
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ available: false, current_version: '0.1.0', latest_version: '0.1.0', commands: [] });
  expect(f.logFailure).not.toHaveBeenCalled();
});

it('shows nothing and blocks nothing when the lookup fails, leaving only a code in the diagnostic log', async () => {
  const lookup = vi.fn(async (): Promise<string> => { throw new Error('connect ETIMEDOUT api.github.com secret-detail'); });
  const f = await boot('0.1.0', lookup);
  const response = await f.notice();
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ available: false, current_version: '0.1.0', latest_version: null, commands: [] });
  expect(response.body).not.toMatch(/ETIMEDOUT|secret-detail|error/i);
  expect(f.logFailure).toHaveBeenCalledExactlyOnceWith('UPDATE_CHECK_FAILED');
  // The rest of the API keeps answering, and the failed lookup is not repeated on every page load.
  expect((await f.app.inject({ method: 'GET', url: '/api/v1/first-use', headers: f.headers })).statusCode).toBe(200);
  expect((await f.app.inject({ method: 'GET', url: '/api/v1/health', headers: f.headers })).statusCode).toBe(200);
  await f.notice();
  expect(lookup).toHaveBeenCalledTimes(1);
});

it('treats an unreadable release tag as a failed lookup', async () => {
  const f = await boot('0.1.0', async () => 'nightly');
  expect((await f.notice()).json().available).toBe(false);
  expect(f.logFailure).toHaveBeenCalledExactlyOnceWith('UPDATE_RELEASE_TAG_INVALID');
});

it('reports a repository without any published release as information, not as a failure', async () => {
  const lookup = vi.fn(async (): Promise<string | null> => null);
  const f = await boot('0.1.0', lookup);
  expect((await f.notice()).json()).toEqual({ available: false, current_version: '0.1.0', latest_version: null, commands: [] });
  expect(f.logFailure).not.toHaveBeenCalled();
  expect(f.logNotice).toHaveBeenCalledExactlyOnceWith('UPDATE_NO_RELEASE');
  await f.notice();
  expect(lookup).toHaveBeenCalledTimes(1);
});

it('keeps the notice behind the session like the rest of the API', async () => {
  const f = await boot('0.1.0', async () => 'v0.2.0');
  expect((await f.app.inject({ method: 'GET', url: '/api/v1/update-notice', headers: { host, origin } })).statusCode).toBe(401);
});

it('reads the tag of the latest release from GitHub and rejects any other answer', async () => {
  const ok = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ tag_name: 'v1.2.3' }), { status: 200 }));
  expect(await fetchLatestReleaseTag('owner/repo', ok as unknown as typeof fetch)).toBe('v1.2.3');
  expect(ok.mock.calls[0]![0]).toBe('https://api.github.com/repos/owner/repo/releases/latest');
  expect(await fetchLatestReleaseTag('owner/repo', (async () => new Response('{}', { status: 404 })) as unknown as typeof fetch)).toBeNull();
  await expect(fetchLatestReleaseTag('owner/repo', (async () => new Response('{}', { status: 403 })) as unknown as typeof fetch)).rejects.toThrow('UPDATE_RELEASE_LOOKUP_REJECTED');
  await expect(fetchLatestReleaseTag('owner/repo', (async () => new Response('{"name":"x"}', { status: 200 })) as unknown as typeof fetch)).rejects.toThrow('UPDATE_RELEASE_TAG_INVALID');
});
