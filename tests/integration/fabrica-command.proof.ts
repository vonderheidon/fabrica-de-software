import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const script = resolve('scripts/fabrica');
const token = 'tok-0123456789abcdef-never-printed';
const anchor = {
  MAESTRI_HOST: 'host.docker.internal:4000', MAESTRI_TOKEN: token,
  MAESTRI_TERMINAL_ID: '3f1c2b4a-0d5e-4f6a-9b7c-8d9e0f1a2b3c', MAESTRI_WORKSPACE_ID: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d',
};
const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true }); });

function home() {
  mkdirSync(resolve('.cache'), { recursive: true });
  const directory = mkdtempSync(resolve('.cache', 'fabrica-'));
  directories.push(directory);
  mkdirSync(resolve(directory, 'dist/apps/controller/src'), { recursive: true });
  // Stand-in for the compiled controller: proves the exec and that the token only travels in the environment.
  writeFileSync(resolve(directory, 'dist/apps/controller/src/main.js'), "console.log(JSON.stringify({ started: true, argv: process.argv.slice(2), token: process.env.MAESTRI_TOKEN }));\n");
  return directory;
}
function run(environment: Record<string, string>, fabricaHome = home()) {
  const result = spawnSync('bash', [script], { env: { PATH: process.env.PATH ?? '', FABRICA_HOME: fabricaHome, ...environment }, encoding: 'utf8', cwd: process.cwd() });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe.skipIf(process.platform === 'win32')('fabrica anchor validation', () => {
  it('starts the controller from a valid Bridge anchor without putting the token in argv', () => {
    const result = run(anchor);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ started: true, argv: [], token });
  });
  it('refuses outside the anchor and says what to do', () => {
    const result = run({});
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Terminal-âncora');
    for (const name of Object.keys(anchor)) expect(result.stderr).toContain(name);
    expect(result.stdout).toBe('');
  });
  it.each([
    ['MAESTRI_HOST', ''], ['MAESTRI_TOKEN', ''], ['MAESTRI_TERMINAL_ID', ''], ['MAESTRI_WORKSPACE_ID', ''],
  ])('refuses when %s is empty', (name, value) => {
    const result = run({ ...anchor, [name]: value });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(name);
    expect(result.stderr).not.toContain(token);
  });
  it.each([
    [{ MAESTRI_PIPE: '\\\\.\\pipe\\maestri' }, 'MAESTRI_PIPE'],
    [{ MAESTRI_BIN: 'C:\\Program Files\\Maestri\\maestri.exe' }, 'MAESTRI_BIN'],
    [{ MAESTRI_BIN: '/usr/local/bin/maestri.exe' }, 'MAESTRI_BIN'],
    [{ MAESTRI_TERMINAL_ID: 'not-a-uuid' }, 'MAESTRI_TERMINAL_ID'],
    [{ MAESTRI_WORKSPACE_ID: '123' }, 'MAESTRI_WORKSPACE_ID'],
    [{ MAESTRI_HOST: 'host name with spaces' }, 'MAESTRI_HOST'],
    [{ MAESTRI_TOKEN: 'has space' }, 'MAESTRI_TOKEN'],
  ])('refuses invalid anchor %j without leaking the token', (change, name) => {
    const result = run({ ...anchor, ...change });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(name);
    expect(result.stderr).toContain('Terminal-âncora');
    expect(result.stderr + result.stdout).not.toContain(token);
    expect(result.stderr + result.stdout).not.toContain('has space');
  });
  it('reports an incomplete image instead of failing opaquely', () => {
    const result = run(anchor, resolve('.cache/does-not-exist'));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('docker compose build');
  });
});
