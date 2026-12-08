import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { openStorage } from '../../apps/controller/src/modules/storage/index.js';
import { loadConfiguration } from '../../apps/controller/src/config.js';
import { appForTest } from '../fixtures/composition.js';
import { createPanelPortal, type ExecutionHost } from '../../apps/controller/src/modules/execution/index.js';
import type { CliReply, CliRunner } from '../../apps/controller/src/modules/execution/adapters/maestri-omp/native.js';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const host = '127.0.0.1:4310', origin = `http://${host}`;
const panelUrl = `${origin}/`;

type Portal = 'listed' | 'unlisted' | 'ghost';
/** Simulated Maestri CLI: `list` shows the connected portals, `portal info` answers for any existing one. */
async function setup(options: { portal?: Portal; anchor?: boolean; infoReply?: CliReply } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'factory-portal-'));
  const storage = openStorage({ dataDirectory: directory });
  const anchor = options.anchor !== false;
  const executionHost: ExecutionHost = { maestriExecutable: '/usr/local/bin/maestri', ompExecutable: '/data/omp/bin/omp',
    inheritedEnvironment: anchor ? { MAESTRI_HOST: 'host.docker.internal:4000', MAESTRI_TOKEN: 'test-only', MAESTRI_TERMINAL_ID: randomUUID(), MAESTRI_WORKSPACE_ID: randomUUID() } : {} };
  // exists: the portal "Fábrica" is on the canvas; name: what `list` shows; loaded: whether `portal info` can read its page.
  const hidden = options.portal === 'ghost';
  const canvas = { exists: options.portal === 'listed' || options.portal === 'unlisted' || hidden, name: options.portal === 'listed' ? 'Fábrica' : null as string | null,
    loaded: true, closedByPage: false, address: options.portal === 'listed' || options.portal === 'unlisted' ? panelUrl : null as string | null };
  const created: string[][] = [];
  const absent = { exitCode: 1, stdout: '', stderr: "maestri: error: No portal named 'Fábrica' found. Run \`maestri list\` to see available portals.\n" };
  const run = vi.fn<CliRunner>(async (_executable, args) => {
    const [verb, action, name, value] = args;
    if (verb === 'list') {
      const listed = canvas.name ? `\nConnected portals (use \`maestri portal check\`):\n  - name: "${canvas.name}" - url: ${canvas.address}\n` : '';
      return { exitCode: 0, stdout: `You:\n  - name: "fabrica-ancora", maestro: true\n\nConnected agents:\n  - name: "Shell #5"\n${listed}` };
    }
    if (verb !== 'portal') return { exitCode: 2, stdout: '' };
    if (action === 'info') {
      if (options.infoReply) return options.infoReply;
      if (!canvas.exists || hidden) return absent;
      // Right after `create` Maestri has not loaded the page yet.
      if (!canvas.loaded) return { exitCode: 1, stdout: '', stderr: 'maestri: error: portal not loaded, reload it in the canvas first\n' };
      return { exitCode: 0, stdout: `url: ${canvas.address}\n` };
    }
    if (action === 'create') {
      created.push([...args]);
      // Like Maestri: an existing name gets a suffix, so the exact name is taken only when it was free.
      if (canvas.exists) { canvas.name = 'Fábrica 2'; return { exitCode: 0, stdout: 'Created portal "Fábrica 2"\n' }; }
      canvas.exists = true; canvas.loaded = false; canvas.name = 'Fábrica'; canvas.address = name ?? null;
      return { exitCode: 0, stdout: 'Created portal "Fábrica"\n' };
    }
    if (action === 'navigate' && canvas.exists && canvas.closedByPage) return { exitCode: 1, stdout: '', stderr: 'maestri: error: portal not loaded, reload it in the canvas first\n' };
    if (action === 'edit' && canvas.exists && name === 'Fábrica' && value === '--url') { canvas.address = args[4] ?? null; return { exitCode: 0, stdout: 'ok\n' }; }
    if (action === 'navigate' && canvas.exists && name === 'Fábrica') { canvas.address = value ?? null; return { exitCode: 0, stdout: 'ok\n' }; }
    if (action === 'back' && canvas.exists) return { exitCode: 0, stdout: 'ok\n' };
    return absent;
  });
  const portal = createPanelPortal({ host: executionHost, panelUrl, run });
  const app = await appForTest({ configuration: loadConfiguration({ FACTORY_LOG_LEVEL: 'silent' }, directory), storage, ports: { panelPortal: portal } });
  cleanups.push(async () => { await app.close(); rmSync(directory, { recursive: true, force: true }); });
  const open = async () => {
    const session = await app.inject({ method: 'POST', url: '/api/v1/session', headers: { host, origin, 'x-factory-client': 'web' }, payload: {} });
    const headers = { host, origin, cookie: String(session.headers['set-cookie']).split(';')[0]!, 'x-csrf-token': session.json<{ csrf_token: string }>().csrf_token };
    return { headers, post: () => app.inject({ method: 'POST', url: '/api/v1/portal/panel', headers, payload: {} }) };
  };
  return { app, run, canvas, created, portal, open, cli: () => run.mock.calls.map(call => call[1].join(' ')) };
}

it('reuses the existing portal by re-pointing it to the panel, without creating one', async () => {
  const f = await setup({ portal: 'listed' });
  const response = await (await f.open()).post();
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ state: 'reused' });
  expect(f.created).toEqual([]);
  expect(f.canvas.address).toBe(panelUrl);
  expect(f.cli()).toContain(`portal navigate Fábrica ${panelUrl}`);
});

it('reuses a portal that exists but is not connected to the anchor, which `list` does not show', async () => {
  const f = await setup({ portal: 'unlisted' });
  const response = await (await f.open()).post();
  expect(response.json()).toEqual({ state: 'reused' });
  expect(f.created).toEqual([]);
  expect(f.cli()).toContain(`portal navigate Fábrica ${panelUrl}`);
});

it('creates the portal with the fixed name only after the CLI confirms it does not exist', async () => {
  const f = await setup();
  const response = await (await f.open()).post();
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ state: 'created' });
  expect(f.created).toEqual([['portal', 'create', panelUrl, 'Fábrica']]);
  // Once it exists, a second opening reuses it instead of creating a copy.
  expect((await (await f.open()).post()).json()).toEqual({ state: 'reused' });
  expect(f.created).toHaveLength(1);
});

it('creates a single portal when two openings arrive together', async () => {
  const f = await setup();
  const session = await f.open();
  const [first, second] = await Promise.all([session.post(), session.post()]);
  expect([first.json<{ state: string }>().state, second.json<{ state: string }>().state].sort()).toEqual(['created', 'reused']);
  expect(f.created).toHaveLength(1);
});

it('does not report a portal created under a suffixed name as the panel portal', async () => {
  const f = await setup({ portal: 'ghost' });
  const response = await (await f.open()).post();
  expect(response.statusCode).toBe(503);
  expect(response.json()).toMatchObject({ code: 'PORTAL_UNCERTAIN' });
  expect(f.canvas.name).toBe('Fábrica 2');
});

it('never creates when the CLI cannot tell whether the portal exists', async () => {
  for (const infoReply of [{ exitCode: 1, stdout: '', stderr: 'maestri: connection refused\n' }, { exitCode: 1, stdout: 'x', stderr: "maestri: error: No portal named 'Fábrica' found." }]) {
    const f = await setup({ infoReply });
    const response = await (await f.open()).post();
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ code: 'PORTAL_UNCERTAIN' });
    expect(f.created).toEqual([]);
  }
});

it('refuses outside the Maestri anchor and without a CSRF token', async () => {
  const outside = await setup({ anchor: false });
  const response = await (await outside.open()).post();
  expect(response.statusCode).toBe(503);
  expect(response.json()).toMatchObject({ code: 'PORTAL_CONTEXT_UNAVAILABLE' });
  expect(outside.run).not.toHaveBeenCalled();

  const f = await setup();
  const { headers } = await f.open();
  expect((await f.app.inject({ method: 'POST', url: '/api/v1/portal/panel', headers: { ...headers, 'x-csrf-token': 'wrong' }, payload: {} })).statusCode).toBe(403);
  expect(f.run).not.toHaveBeenCalled();
});

it('navigates the portal to an address and returns to the panel by its address, whatever the history', async () => {
  const f = await setup({ portal: 'listed' });
  await f.portal.navigate('https://github.com/login/device');
  expect(f.canvas.address).toBe('https://github.com/login/device');
  await f.portal.navigate('https://provider.example/oauth/consent');
  await f.portal.backToPanel();
  expect(f.canvas.address).toBe(panelUrl);
  expect(f.cli()).toEqual(['portal navigate Fábrica https://github.com/login/device', 'portal navigate Fábrica https://provider.example/oauth/consent', `portal navigate Fábrica ${panelUrl}`]);
  for (const address of ['javascript:alert(1)', 'file:///etc/passwd', '--url', 'https://x/ y', '']) {
    await expect(f.portal.navigate(address)).rejects.toMatchObject({ code: 'PORTAL_ADDRESS_INVALID' });
  }
  expect(f.run).toHaveBeenCalledTimes(3);
  const missing = await setup();
  await expect(missing.portal.navigate('https://github.com/login/device')).rejects.toMatchObject({ code: 'PORTAL_REJECTED' });
});

it('re-points an unloaded portal to the panel with edit when navigate is refused (a page that closed its own window)', async () => {
  const f = await setup({ portal: 'listed' });
  await f.portal.navigate('http://localhost:54545/launch');
  f.canvas.loaded = false; f.canvas.closedByPage = true; f.canvas.closedByPage = true;
  await f.portal.backToPanel();
  expect(f.canvas.address).toBe(panelUrl);
  expect(f.cli().slice(-2)).toEqual([`portal navigate Fábrica ${panelUrl}`, `portal edit Fábrica --url ${panelUrl}`]);
});

