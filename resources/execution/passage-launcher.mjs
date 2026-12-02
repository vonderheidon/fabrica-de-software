// Passage launcher: the only thing a managed terminal runs. It receives one opaque argument, the path of the
// private launch.json, and starts OMP from it. Neither the task nor the channel capability travel in argv.
//
// The controller wraps the launch in `setsid`, so the launcher leads its own process group and session, and passes
// FACTORY_LAUNCH_SOCKET/FACTORY_LAUNCH_ID. The launcher then keeps one connection to that private Unix socket open
// for its whole life: OMP starts only after the controller answers `ready`, and if the connection drops (the
// controller stopped, crashed or closed it) the launcher SIGKILLs its own group, itself and every descendant included.
import { spawn } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { constants } from 'node:os';
import { dirname, isAbsolute } from 'node:path';

const maxBytes = 4_194_304;
const relayed = ['SIGHUP', 'SIGINT', 'SIGQUIT', 'SIGTERM'];

// Only fixed codes reach stderr: the file holds a capability and OMP output is never echoed.
function fail(code, exitCode = 2) {
  process.stderr.write(`passage-launcher: ${code}\n`);
  process.exit(exitCode);
}

/** A private entry belongs to this user and grants nothing to group or others. */
function isPrivate(stat) {
  return stat.uid === process.getuid() && (stat.mode & 0o077) === 0;
}

function readLaunch(path) {
  let bytes;
  try {
    const directory = lstatSync(dirname(path));
    const file = lstatSync(path);
    if (!directory.isDirectory() || !isPrivate(directory) || !file.isFile() || !isPrivate(file) || file.size > maxBytes) fail('BOOTSTRAP_NOT_PRIVATE');
    bytes = readFileSync(path);
  } catch { return fail('BOOTSTRAP_UNREADABLE'); }
  let launch;
  try { launch = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { return fail('BOOTSTRAP_INVALID'); }
  const text = value => typeof value === 'string' && isAbsolute(value) && !/[\x00-\x1f\x7f]/.test(value);
  if (!launch || typeof launch !== 'object' || !text(launch.cwd) || !text(launch.ompExecutable) || !text(launch.npmCacheDirectory) ||
    !Array.isArray(launch.args) || launch.args.some(item => typeof item !== 'string' || item.includes('\0'))) return fail('BOOTSTRAP_INVALID');
  return launch;
}

const [bootstrap, ...unexpected] = process.argv.slice(2);
if (!bootstrap || unexpected.length > 0 || !isAbsolute(bootstrap)) fail('USAGE');
const launch = readLaunch(bootstrap);
const { FACTORY_LAUNCH_SOCKET: watchSocket, FACTORY_LAUNCH_ID: watchId, ...inherited } = process.env;

/** True only when this process leads both its process group and its session, as `setsid` arranges. */
function leadsOwnGroup() {
  try {
    const stat = readFileSync('/proc/self/stat', 'utf8');
    const [, , group, session] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return Number(group) === process.pid && Number(session) === process.pid;
  } catch { return false; }
}

function startOmp() {
  const child = spawn(launch.ompExecutable, launch.args, {
    cwd: launch.cwd,
    env: { ...inherited, npm_config_cache: launch.npmCacheDirectory, FACTORY_PASSAGE_BOOTSTRAP: bootstrap },
    stdio: 'inherit',
    shell: false,
  });
  for (const signal of relayed) process.on(signal, () => { child.kill(signal); });
  child.on('error', () => fail('LAUNCH_FAILED', 127));
  child.on('exit', (code, signal) => process.exit(signal ? 128 + (constants.signals[signal] ?? 0) : code ?? 1));
}

if (watchSocket === undefined) startOmp();
else {
  if (!watchId || !leadsOwnGroup()) fail('NOT_ISOLATED');
  let started = false;
  const connection = connect(watchSocket);
  const handshake = setTimeout(() => fail('WATCH_UNAVAILABLE'), 5000);
  connection.setEncoding('utf8');
  connection.on('error', () => {});
  connection.on('connect', () => connection.write(`hello ${watchId} ${process.pid}\n`));
  connection.on('data', reply => {
    if (started) return;
    clearTimeout(handshake);
    if (reply.trim() !== 'ready') fail('WATCH_REFUSED');
    started = true; startOmp();
  });
  connection.on('close', () => {
    if (!started) fail('WATCH_UNAVAILABLE');
    try { process.kill(-process.pid, 'SIGKILL'); } catch { /* falls through to the exit below */ }
    process.exit(137);
  });
}
