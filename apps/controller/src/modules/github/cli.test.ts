import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ToolObservation } from '#contracts';
import { observeGitHubCli } from './cli.js';
import type { GitHubContext } from './transport.js';

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });
const observation = (state: 'observed' | 'unavailable', version: string | null): ToolObservation =>
  ({ tool: 'gh', state, version, cause: state === 'observed' ? null : 'GH_VERSION_QUERY_FAILED', affectedRequirements: [], observedAtMs: 1 });

function context(): GitHubContext {
  const directory = mkdtempSync(join(tmpdir(), 'factory-gh-cli-')); directories.push(directory);
  const executable = join(directory, 'gh'); writeFileSync(executable, '#!/bin/sh\n');
  return { kind: 'gh_config', cwd: directory, executable };
}

describe('fixed GitHub CLI observation', () => {
  it('reports the real version of the gh at the fixed path', async () => {
    const granted = context();
    const observeVersion = vi.fn(async () => observation('observed', '2.70.0'));
    expect(await observeGitHubCli(granted, observeVersion)).toEqual({ state: 'observed', path: granted.executable, version: '2.70.0', diagnostics: [] });
    expect(observeVersion).toHaveBeenCalledWith(granted, expect.any(Number));
  });

  it('never looks for another gh: a missing fixed path is not_found', async () => {
    const granted = { ...context(), executable: join(tmpdir(), 'factory-missing-dir', 'gh') };
    const observeVersion = vi.fn(async () => observation('observed', '2.70.0'));
    const result = await observeGitHubCli(granted, observeVersion);
    expect(result).toMatchObject({ state: 'not_found', path: null, version: null, diagnostics: [{ code: 'GITHUB_CLI_NOT_FOUND' }] });
    expect(observeVersion).not.toHaveBeenCalled();
  });

  it('is unavailable without the gh_config capability, whatever binary exists', async () => {
    const observeVersion = vi.fn(async () => observation('observed', '2.70.0'));
    expect(await observeGitHubCli(undefined, observeVersion)).toMatchObject({ state: 'unavailable', diagnostics: [{ code: 'GITHUB_CONTEXT_UNAVAILABLE' }] });
    expect(observeVersion).not.toHaveBeenCalled();
  });

  it('is unavailable when gh does not answer --version', async () => {
    const result = await observeGitHubCli(context(), async () => observation('unavailable', null));
    expect(result).toMatchObject({ state: 'unavailable', path: null, diagnostics: [{ code: 'GH_VERSION_QUERY_FAILED' }] });
  });
});
