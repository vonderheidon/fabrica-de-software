import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { launchCommand } from '../../apps/controller/src/modules/execution/index.js';

// Opt-in proof (npm run test:http), outside the standard suite that forbids subprocesses. Real Linux processes: the command is what a managed terminal receives, run by a POSIX shell.
const posix = describe.skipIf(process.platform === 'win32');
const secret = 'capability-that-must-stay-in-the-file';

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'factory-launcher-')); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

const recorder = `const fs = require('node:fs');
fs.writeFileSync(process.argv[2], JSON.stringify({ argv: process.argv.slice(3), cwd: process.cwd(), cache: process.env.npm_config_cache,
  bootstrap: process.env.FACTORY_PASSAGE_BOOTSTRAP, inherited: process.env.PASSAGE_TEST_INHERITED, leaked: JSON.stringify(process.env).includes(${JSON.stringify(secret)}) }));
process.stdout.write('stdout-of-omp');
process.exit(Number(process.env.PASSAGE_TEST_EXIT));`;
const waiter = `const fs = require('node:fs');
for (const name of ['SIGHUP', 'SIGINT', 'SIGQUIT', 'SIGTERM']) process.on(name, () => { fs.writeFileSync(process.argv[3], name); process.exit(5); });
fs.writeFileSync(process.argv[2], 'ready'); setInterval(() => {}, 1000);`;
const stubborn = `require('node:fs').writeFileSync(process.argv[2], 'ready'); setInterval(() => {}, 1000);`;

/** Writes `<dir>/launch.json` the way the bootstrap does (file 0600 in a 0700 directory) unless told otherwise. */
async function bootstrap(script: string, args: string[], { directoryMode = 0o700, fileMode = 0o600, name = 'bootstrap' } = {}) {
  const directory = join(root, name); await mkdir(directory); await chmod(directory, directoryMode);
  const cwd = join(root, 'work dir'); await mkdir(cwd, { recursive: true });
  const program = join(root, 'program.cjs'); await writeFile(program, script);
  const path = join(directory, 'launch.json');
  await writeFile(path, JSON.stringify({ protocolVersion: 1, token: secret, cwd, ompExecutable: process.execPath, npmCacheDirectory: join(root, 'npm cache'),
    args: [program, ...args] }), { mode: fileMode });
  await chmod(path, fileMode);
  return { path, cwd };
}
function launch(path: string, environment: NodeJS.ProcessEnv = {}) {
  // `exec` makes the shell the launcher itself, so signals sent to the child process reach the launcher.
  const child = spawn('sh', ['-c', `exec ${launchCommand(path)}`], { env: { ...process.env, ...environment }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = ''; let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => child.on('close', (code, signal) => resolve({ code, signal })));
  return { child, exit, output: () => ({ stdout, stderr }) };
}
const ready = (path: string) => expect.poll(() => existsSync(path), { timeout: 5000 }).toBe(true);

posix('passage launcher', () => {
  it('starts OMP from the bootstrap with its exact arguments, cwd and env, inheriting stdio and the exit status', async () => {
    const observed = join(root, 'observed.json');
    const { path, cwd } = await bootstrap(recorder, [observed, 'espaço 😀', '$(literal)', 'a;b', '--continue']);
    const run = launch(path, { PASSAGE_TEST_INHERITED: 'kept', PASSAGE_TEST_EXIT: '7' });
    expect(await run.exit).toEqual({ code: 7, signal: null });
    expect(JSON.parse(await readFile(observed, 'utf8'))).toEqual({ argv: ['espaço 😀', '$(literal)', 'a;b', '--continue'], cwd,
      cache: join(root, 'npm cache'), bootstrap: path, inherited: 'kept', leaked: false });
    expect(run.output().stdout).toBe('stdout-of-omp');
  });
  it('carries only the opaque bootstrap path in argv, quoted for a shell', async () => {
    const observed = join(root, 'observed.json');
    const { path } = await bootstrap(recorder, [observed], { name: "Dados ç 😀 O'Brien" });
    const command = launchCommand(path);
    expect(command).not.toContain(secret);
    expect(command.endsWith(`'${path.replaceAll("'", "'\\''")}'`)).toBe(true);
    expect(await launch(path, { PASSAGE_TEST_EXIT: '0' }).exit).toEqual({ code: 0, signal: null });
    expect(JSON.parse(await readFile(observed, 'utf8')).bootstrap).toBe(path);
  });
  it.each([['group-readable file', { fileMode: 0o640 }], ['world-readable file', { fileMode: 0o644 }],
    ['group-accessible directory', { directoryMode: 0o750 }], ['world-accessible directory', { directoryMode: 0o755 }]])(
    'refuses a %s without starting OMP', async (_name, mode) => {
      const observed = join(root, 'observed.json');
      const { path } = await bootstrap(recorder, [observed], mode);
      const result = await launch(path, { PASSAGE_TEST_EXIT: '0' }).exit;
      expect(result.code).not.toBe(0);
      expect(existsSync(observed)).toBe(false);
    });
  it('refuses a missing bootstrap, extra arguments and a malformed file, printing only a fixed code', async () => {
    const observed = join(root, 'observed.json');
    const { path } = await bootstrap(recorder, [observed]);
    const missing = launch(join(root, 'absent', 'launch.json'));
    expect((await missing.exit).code).toBe(2); expect(missing.output().stderr).toBe('passage-launcher: BOOTSTRAP_UNREADABLE\n');
    const extra = spawn('sh', ['-c', `exec ${launchCommand(path)} extra`], { stdio: 'ignore' });
    expect(await new Promise(resolve => extra.on('close', resolve))).toBe(2);
    const broken = await bootstrap(recorder, [observed], { name: 'broken' });
    await writeFile(broken.path, `{"token":"${secret}"`);
    const malformed = launch(broken.path);
    expect((await malformed.exit).code).toBe(2);
    expect(malformed.output().stderr).toBe('passage-launcher: BOOTSTRAP_INVALID\n');
    expect(existsSync(observed)).toBe(false);
  });
  it.each(['SIGHUP', 'SIGINT', 'SIGQUIT', 'SIGTERM'] as const)('relays %s to OMP and exits with its status', async signal => {
    const marker = join(root, 'ready'); const received = join(root, 'received');
    const { path } = await bootstrap(waiter, [marker, received]);
    const run = launch(path);
    await ready(marker);
    run.child.kill(signal);
    expect(await run.exit).toEqual({ code: 5, signal: null });
    expect(await readFile(received, 'utf8')).toBe(signal);
  });
  it('exits like the shell does when OMP dies from the relayed signal', async () => {
    const marker = join(root, 'ready');
    const { path } = await bootstrap(stubborn, [marker]);
    const run = launch(path);
    await ready(marker);
    run.child.kill('SIGTERM');
    expect(await run.exit).toEqual({ code: 143, signal: null });
  });
});
