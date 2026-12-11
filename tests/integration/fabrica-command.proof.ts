import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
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
  writeFileSync(resolve(directory, 'dist/apps/controller/src/main.js'), "console.log(JSON.stringify({ started: true, argv: process.argv.slice(2), token: process.env.MAESTRI_TOKEN, update: process.env.FABRICA_OMP_UPDATE, agentDir: process.env.PI_CODING_AGENT_DIR, pluginsDir: process.env.FABRICA_OMP_PLUGINS_DIR }));\n");
  return directory;
}
/**
 * An OMP volume plus an image seed: the stand-in OMP records each call and exits with FAKE_OMP_EXIT. `plugin` calls go to `plugin-calls`
 * and behave like the real OMP: the plugin lives in `$HOME/.omp/plugins`, which `fabrica` must have linked to the volume.
 */
function omp({ seed = true, volume = false }: { seed?: boolean; volume?: boolean } = {}) {
  const base = mkdtempSync(resolve(home(), 'omp-'));
  const agentDir = resolve(base, 'volume');
  const seedDir = resolve(base, 'seed');
  const homeDir = resolve(base, 'home');
  mkdirSync(homeDir, { recursive: true });
  const fake = (name: string) => `#!/bin/sh
if [ "$1" = plugin ]; then
  echo "$*" >> "\${PI_CODING_AGENT_DIR}/plugin-calls"
  registry="$HOME/.omp/plugins/installed_plugins.json"
  case "$2" in
    list) [ -f "$registry" ] && echo "  mattpocock-skills@mattpocock (1.3.2) (user)"; exit 0 ;;
    marketplace) if [ "$3" = list ]; then [ -f "$HOME/.omp/marketplaces.json" ] && echo "mattpocock"; exit 0; fi
      [ "$3" = add ] && echo registered > "$HOME/.omp/marketplaces.json"; exit 0 ;;
    install) [ "\${FAKE_PLUGIN_EXIT:-0}" = 0 ] || exit "$FAKE_PLUGIN_EXIT"; mkdir -p "$HOME/.omp/plugins"; echo '{"version":2}' > "$registry"; exit 0 ;;
  esac
  exit 0
fi
echo "${name} $*" >> "\${PI_CODING_AGENT_DIR}/calls"
command -v omp > "\${PI_CODING_AGENT_DIR}/resolved"
exit "\${FAKE_OMP_EXIT:-0}"
`;
  mkdirSync(seedDir, { recursive: true });
  if (seed) {
    writeFileSync(resolve(seedDir, 'omp'), fake('seed'));
    chmodSync(resolve(seedDir, 'omp'), 0o755);
    writeFileSync(resolve(seedDir, 'config.yml'), 'startup:\n  setupWizard: false\n');
    writeFileSync(resolve(seedDir, 'mcp.json'), '{"mcpServers":{"playwright":{}}}\n');
  }
  if (volume) {
    mkdirSync(resolve(agentDir, 'bin'), { recursive: true });
    writeFileSync(resolve(agentDir, 'bin/omp'), fake('volume'));
    chmodSync(resolve(agentDir, 'bin/omp'), 0o755);
  }
  return { agentDir, homeDir, env: { PI_CODING_AGENT_DIR: agentDir, FABRICA_OMP_SEED: seedDir, HOME: homeDir } };
}
function run(environment: Record<string, string>, fabricaHome = home()) {
  const result = spawnSync('bash', [script], { env: { PATH: process.env.PATH ?? '', FABRICA_HOME: fabricaHome, ...environment }, encoding: 'utf8', cwd: process.cwd() });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe('fabrica anchor validation', () => {
  it('starts the controller from a valid Bridge anchor without putting the token in argv', () => {
    const volume = omp();
    const result = run({ ...anchor, ...volume.env });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ started: true, argv: [], token, update: 'ok', agentDir: volume.agentDir, pluginsDir: resolve(volume.agentDir, 'plugins') });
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
    [{ MAESTRI_BIN: 'C:\\Program Files\\Maestri\\maestri' }, 'MAESTRI_BIN'],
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
  it('copies the image OMP and the initial config to the volume, then updates the volume OMP once', () => {
    const volume = omp();
    const result = run({ ...anchor, ...volume.env });
    expect(result.status).toBe(0);
    expect(readFileSync(resolve(volume.agentDir, 'config.yml'), 'utf8')).toContain('setupWizard: false');
    expect(readFileSync(resolve(volume.agentDir, 'mcp.json'), 'utf8')).toBe('{"mcpServers":{"playwright":{}}}\n');
    // The seed copy is what ran `update`: exactly one call, before the controller started.
    expect(readFileSync(resolve(volume.agentDir, 'calls'), 'utf8')).toBe('seed update\n');
    expect(JSON.parse(result.stdout).update).toBe('ok');
  });
  it('keeps an existing volume OMP and a config the student already changed', () => {
    const volume = omp({ volume: true });
    writeFileSync(resolve(volume.agentDir, 'config.yml'), 'theme:\n  dark: mine\n');
    writeFileSync(resolve(volume.agentDir, 'mcp.json'), '{"mcpServers":{}}\n');
    const result = run({ ...anchor, ...volume.env });
    expect(result.status).toBe(0);
    expect(readFileSync(resolve(volume.agentDir, 'config.yml'), 'utf8')).toBe('theme:\n  dark: mine\n');
    expect(readFileSync(resolve(volume.agentDir, 'mcp.json'), 'utf8')).toBe('{"mcpServers":{}}\n');
    expect(readFileSync(resolve(volume.agentDir, 'calls'), 'utf8')).toBe('volume update\n');
    // `omp update` finds its own binary through PATH, so the volume directory must resolve `omp` first.
    expect(readFileSync(resolve(volume.agentDir, 'resolved'), 'utf8').trim()).toBe(resolve(volume.agentDir, 'bin/omp'));
    expect(existsSync(resolve(volume.agentDir, 'bin')) && readFileSync(resolve(volume.agentDir, 'bin/omp'), 'utf8')).toContain('volume');
  });
  it('starts anyway when omp update fails and tells the controller', () => {
    const volume = omp();
    const result = run({ ...anchor, ...volume.env, FAKE_OMP_EXIT: '3' });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ started: true, update: 'failed' });
    expect(result.stderr).toContain('omp update falhou (código 3)');
  });
  it('starts anyway, reporting the failed update, when there is no OMP at all', () => {
    const volume = omp({ seed: false });
    const result = run({ ...anchor, ...volume.env });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ started: true, update: 'failed' });
    expect(result.stderr).toContain('omp update não rodou');
  });
  it('on a new volume adds the marketplace and installs the plugin into the volume', () => {
    const volume = omp();
    const result = run({ ...anchor, ...volume.env });
    expect(result.status).toBe(0);
    expect(readFileSync(resolve(volume.agentDir, 'plugin-calls'), 'utf8').trim().split('\n')).toEqual([
      'plugin marketplace list', 'plugin marketplace add mattpocock/skills', 'plugin list', 'plugin install mattpocock-skills@mattpocock']);
    // OMP writes under ~/.omp/plugins; that folder is the volume's.
    expect(existsSync(resolve(volume.agentDir, 'plugins/installed_plugins.json'))).toBe(true);
    expect(lstatSync(resolve(volume.homeDir, '.omp/plugins')).isSymbolicLink()).toBe(true);
    expect(JSON.parse(result.stdout).pluginsDir).toBe(resolve(volume.agentDir, 'plugins'));
  });
  it('reinstalls the plugin when it is gone from the volume, and leaves an installed one alone', () => {
    const volume = omp();
    run({ ...anchor, ...volume.env });
    const calls = resolve(volume.agentDir, 'plugin-calls');
    writeFileSync(calls, '');
    run({ ...anchor, ...volume.env });
    expect(readFileSync(calls, 'utf8')).not.toContain('install');
    rmSync(resolve(volume.agentDir, 'plugins/installed_plugins.json'));
    writeFileSync(calls, '');
    const result = run({ ...anchor, ...volume.env });
    expect(result.status).toBe(0);
    expect(readFileSync(calls, 'utf8')).toContain('plugin install mattpocock-skills@mattpocock');
    expect(existsSync(resolve(volume.agentDir, 'plugins/installed_plugins.json'))).toBe(true);
  });
  it('AC-3: the omp update at startup is a plain update that never touches plugins', () => {
    const volume = omp();
    run({ ...anchor, ...volume.env });
    run({ ...anchor, ...volume.env });
    // Second start: the plugin is installed and a newer one may exist; nothing upgrades it.
    expect(readFileSync(resolve(volume.agentDir, 'calls'), 'utf8')).toBe('seed update\nseed update\n');
    const plugin = readFileSync(resolve(volume.agentDir, 'plugin-calls'), 'utf8');
    expect(plugin).not.toMatch(/upgrade|marketplace update|--plugins/);
  });
  it('starts anyway, with a warning, when the plugin cannot be installed', () => {
    const volume = omp();
    const result = run({ ...anchor, ...volume.env, FAKE_PLUGIN_EXIT: '4' });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).started).toBe(true);
    expect(result.stderr).toContain('mattpocock-skills');
  });
  it('reports an incomplete image instead of failing opaquely', () => {
    const result = run(anchor, resolve('.cache/does-not-exist'));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('docker compose build');
  });
});

describe('fabrica --restart', () => {
  const lines = (file: string) => existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
  async function until(condition: () => boolean) {
    for (let i = 0; i < 100 && !condition(); i++) await sleep(50);
    expect(condition()).toBe(true);
  }

  it('refuses when no controller is running', () => {
    const fabricaHome = home();
    const result = spawnSync('bash', [script, '--restart'], { env: { PATH: process.env.PATH ?? '', FABRICA_HOME: fabricaHome, FABRICA_RESTART_FLAG: resolve(fabricaHome, 'restart') }, encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('nenhum controlador em execução');
  });

  it('makes the running anchor start the controller again, then exits normally once it stops on its own', async () => {
    const fabricaHome = home();
    const runs = resolve(fabricaHome, 'runs');
    // First run waits for SIGTERM like the controller; the second one stops by itself.
    writeFileSync(resolve(fabricaHome, 'dist/apps/controller/src/main.js'), `import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(runs)}, 'run\\n');
if (fs.readFileSync(${JSON.stringify(runs)}, 'utf8').split('\\n').filter(Boolean).length === 1) { setInterval(() => {}, 1000); process.once('SIGTERM', () => process.exit(0)); }
`);
    const env = { PATH: process.env.PATH ?? '', FABRICA_HOME: fabricaHome, FABRICA_RESTART_FLAG: resolve(fabricaHome, 'restart'), ...anchor, ...omp({ volume: true }).env };
    const anchorShell = spawn('bash', [script], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    anchorShell.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    const exited = once(anchorShell, 'exit');
    await until(() => lines(runs).length === 1);

    const restart = spawnSync('bash', [script, '--restart'], { env: { PATH: env.PATH, FABRICA_HOME: fabricaHome, FABRICA_RESTART_FLAG: env.FABRICA_RESTART_FLAG }, encoding: 'utf8' });
    expect(restart.status).toBe(0);
    expect((await exited)[0]).toBe(0);
    expect(lines(runs)).toHaveLength(2);
    expect(stderr).toContain('reiniciando o controlador');
    expect(existsSync(env.FABRICA_RESTART_FLAG)).toBe(false);
  });
});
