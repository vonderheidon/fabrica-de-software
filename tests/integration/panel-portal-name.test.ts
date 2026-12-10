import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { loadConfiguration, ConfigurationError } from '../../apps/controller/src/config.js';
import { createPanelPortal, type ExecutionHost } from '../../apps/controller/src/modules/execution/index.js';
import type { CliRunner } from '../../apps/controller/src/modules/execution/adapters/maestri-omp/native.js';

const panelUrl = 'http://127.0.0.1:4330/';
const executionHost: ExecutionHost = { maestriExecutable: '/usr/local/bin/maestri', ompExecutable: '/data/omp/bin/omp',
  inheritedEnvironment: { MAESTRI_HOST: 'host.docker.internal:4000', MAESTRI_TOKEN: 'test-only', MAESTRI_TERMINAL_ID: randomUUID(), MAESTRI_WORKSPACE_ID: randomUUID() } };

/** Canvas seen by the session: the operator's portal "Fábrica" is connected and visible; nothing else exists. */
function operatorCanvas() {
  const portals = new Map<string, string>([['Fábrica', 'http://127.0.0.1:4320/']]);
  const calls: string[][] = [];
  const run = vi.fn<CliRunner>(async (_executable, args) => {
    calls.push([...args]);
    const [verb, action, first, second] = args;
    if (verb === 'list') {
      const listed = [...portals].map(([name, url]) => `  - name: "${name}" - url: ${url}\n`).join('');
      return { exitCode: 0, stdout: `You:\n  - name: "ancora", maestro: true\n\nConnected portals (use \`maestri portal check\`):\n${listed}` };
    }
    if (verb !== 'portal') return { exitCode: 2, stdout: '' };
    if (action === 'info') return portals.has(first ?? '') ? { exitCode: 0, stdout: `url: ${portals.get(first!)}\n` }
      : { exitCode: 1, stdout: '', stderr: `maestri: error: No portal named '${first}' found.\n` };
    if (action === 'create') { portals.set(second ?? '', first ?? ''); return { exitCode: 0, stdout: `Created portal "${second}"\n` }; }
    if (action === 'navigate' && portals.has(first ?? '')) { portals.set(first!, second ?? ''); return { exitCode: 0, stdout: 'ok\n' }; }
    return { exitCode: 1, stdout: '', stderr: 'rejected\n' };
  });
  return { portals, calls, run };
}

describe('portal name', () => {
  it('AC-3: with a name set, opens its own portal and never re-points a visible portal "Fábrica"', async () => {
    const canvas = operatorCanvas();
    const portal = createPanelPortal({ host: executionHost, panelUrl, portalName: 'Homolog', run: canvas.run });
    expect(await portal.openPanel()).toEqual({ state: 'created' });
    await portal.navigate('https://example.com/login');
    await portal.backToPanel();
    expect(canvas.portals.get('Fábrica')).toBe('http://127.0.0.1:4320/');
    expect(canvas.portals.get('Homolog')).toBe(panelUrl);
    expect(canvas.calls.filter(call => call[0] === 'portal' && call.includes('Fábrica'))).toEqual([]);
    // The second opening re-points the same-named portal.
    expect(await portal.openPanel()).toEqual({ state: 'reused' });
  });

  it('AC-4: without a name, the portal is "Fábrica"', async () => {
    expect(loadConfiguration({}, resolve('.')).portalName).toBe('Fábrica');
    expect(loadConfiguration({ FACTORY_PORTAL_NAME: '' }, resolve('.')).portalName).toBe('Fábrica');
    const canvas = operatorCanvas();
    const portal = createPanelPortal({ host: executionHost, panelUrl: 'http://127.0.0.1:4320/', run: canvas.run });
    expect(await portal.openPanel()).toEqual({ state: 'reused' });
    expect(canvas.calls).toContainEqual(['portal', 'navigate', 'Fábrica', 'http://127.0.0.1:4320/']);
  });

  it('AC-3: FACTORY_PORTAL_NAME defines the configured name and rejects names the CLI cannot carry', () => {
    expect(loadConfiguration({ FACTORY_PORTAL_NAME: 'Homolog' }, resolve('.')).portalName).toBe('Homolog');
    for (const value of ['  ', 'a"b', 'a\nb', 'x'.repeat(65)]) expect(() => loadConfiguration({ FACTORY_PORTAL_NAME: value }, resolve('.'))).toThrow(ConfigurationError);
  });
});
