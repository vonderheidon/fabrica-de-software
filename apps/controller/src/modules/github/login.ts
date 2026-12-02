import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { chmod } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { GitHubLoginView } from '#contracts';

/** The only page a login sends the portal to: gh's device flow is completed there with the one-time code. */
export const deviceLoginAddress = 'https://github.com/login/device';

export type GitHubLoginErrorCode = 'GITHUB_LOGIN_NOT_PENDING' | 'GITHUB_LOGIN_UNAVAILABLE';
export class GitHubLoginError extends Error {
  constructor(readonly code: GitHubLoginErrorCode) { super(code); this.name = 'GitHubLoginError'; }
}

/** What the login needs from the panel portal (`PanelPortal` satisfies it); the github module does not import execution. */
export interface LoginPortal { navigate(address: string): Promise<void>; backToPanel(): Promise<void> }

export type LoginSpawner = (executable: string, args: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => ChildProcessWithoutNullStreams;

export interface GitHubLoginOptions {
  /** Fixed gh path of the image and the gh configuration directory on the volume (GH_CONFIG_DIR). Neither is chosen by a request. */
  executable: string;
  configDirectory: string;
  cwd: string;
  environment?: NodeJS.ProcessEnv;
  portal?: LoginPortal;
  /** gh must print the one-time code within this time or the login is abandoned. */
  codeTimeoutMs?: number;
  /** Upper bound of a whole login; gh itself gives up when the device code expires. */
  loginTimeoutMs?: number;
  /** Test seam. */
  spawnProcess?: LoginSpawner;
  logFailure?: (code: string) => void;
}

export interface GitHubLogin {
  /** Runs `gh auth login --web`, reads the code and presses Enter for gh. Resolves once the code is known or the login already ended. */
  start(): Promise<GitHubLoginView>;
  /** Takes the portal to the device page. Fails with GITHUB_LOGIN_NOT_PENDING unless a login is waiting for authorization. */
  openDevicePage(): Promise<GitHubLoginView>;
  status(): GitHubLoginView;
  close(): Promise<void>;
}

const tokenVariables = ['GH_TOKEN', 'GITHUB_TOKEN'] as const;
/** "! First copy your one-time code: ABCD-1234" */
const codePattern = /one-time code:\s*([A-Z0-9]{4}-[A-Z0-9]{4})\b/;
const defaultSpawner: LoginSpawner = (executable, args, options) =>
  spawn(executable, [...args], { cwd: options.cwd, env: options.env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });

export function createGitHubLogin(options: GitHubLoginOptions): GitHubLogin {
  const environment = options.environment ?? process.env;
  const spawnProcess = options.spawnProcess ?? defaultSpawner;
  const codeTimeoutMs = options.codeTimeoutMs ?? 30_000;
  const loginTimeoutMs = options.loginTimeoutMs ?? 20 * 60_000;
  let state: GitHubLoginView['state'] = 'idle';
  let code: string | null = null;
  let portalOpened = false;
  let errorCode: GitHubLoginView['error_code'] = null;
  let current: { child: ChildProcessWithoutNullStreams; ready: Promise<void>; timers: NodeJS.Timeout[]; kill: () => void } | null = null;
  let closed = false;

  const view = (): GitHubLoginView => ({ state, code, verification_uri: code ? deviceLoginAddress : null, portal_opened: portalOpened, error_code: errorCode });
  const tokenEnvironment = () => tokenVariables.some(name => (environment[name] ?? '') !== '');

  /** Brings the portal back to the panel, which then reads the outcome. A portal that is gone is not a login failure. */
  async function returnToPanel(): Promise<void> {
    if (!portalOpened) return;
    portalOpened = false;
    try { await options.portal?.backToPanel(); } catch { options.logFailure?.('GITHUB_LOGIN_PORTAL_RETURN_FAILED'); }
  }

  async function start(): Promise<GitHubLoginView> {
    if (current) { await current.ready; return view(); }
    if (closed || !isAbsolute(options.executable) || !isAbsolute(options.configDirectory)) throw new GitHubLoginError('GITHUB_LOGIN_UNAVAILABLE');
    code = null; portalOpened = false; errorCode = null;
    // gh refuses to store credentials while a token variable overrides its configuration; the diagnostic tells the operator.
    if (tokenEnvironment()) { state = 'failed'; errorCode = 'GITHUB_LOGIN_TOKEN_ENVIRONMENT'; return view(); }
    state = 'awaiting_code';
    // The token stays only in hosts.yml of the volume: no keyring exists in the container and none is used. `project` is
    // needed beyond gh's defaults for the GitHub Project board.
    const args = ['auth', 'login', '--web', '--hostname', 'github.com', '--git-protocol', 'https', '--scopes', 'project', '--insecure-storage'];
    const env = { ...environment, GH_CONFIG_DIR: options.configDirectory, NO_COLOR: '1' };
    let child: ChildProcessWithoutNullStreams;
    try { child = spawnProcess(options.executable, args, { cwd: options.cwd, env }); }
    catch { state = 'failed'; errorCode = 'GITHUB_LOGIN_UNAVAILABLE'; return view(); }

    let finished = false;
    let release!: () => void;
    const ready = new Promise<void>(resolve => { release = resolve; });
    const run = { child, ready, timers: [] as NodeJS.Timeout[], kill: () => { try { child.kill(); } catch { /* already gone */ } } };
    current = run;
    const finish = async (exitCode: number | null, failure: GitHubLoginView['error_code']) => {
      if (finished) return;
      finished = true;
      run.timers.forEach(clearTimeout);
      if (exitCode === 0) {
        // gh writes hosts.yml with 0600; this keeps it so whatever the umask.
        await chmod(join(options.configDirectory, 'hosts.yml'), 0o600).catch(() => undefined);
        state = 'succeeded'; errorCode = null;
      } else { state = 'failed'; errorCode = failure ?? 'GITHUB_LOGIN_FAILED'; }
      if (current === run) current = null;
      release();
      await returnToPanel();
    };
    let output = '';
    let abandoned: GitHubLoginView['error_code'] = null;
    const abandon = (reason: NonNullable<GitHubLoginView['error_code']>) => { abandoned = reason; run.kill(); };
    const read = (chunk: Buffer | string) => {
      if (code !== null) return;
      output = (output + String(chunk)).slice(-4096);
      const found = codePattern.exec(output)?.[1];
      if (!found) return;
      code = found; state = 'waiting_authorization';
      // Enter lets gh start polling for the authorization.
      child.stdin.write('\n');
      release();
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.stdin.on('error', () => undefined);
    child.on('error', () => { void finish(null, 'GITHUB_LOGIN_UNAVAILABLE'); });
    child.on('close', exitCode => { void finish(exitCode, abandoned); });
    run.timers.push(setTimeout(() => { if (code === null) abandon('GITHUB_LOGIN_CODE_TIMEOUT'); }, codeTimeoutMs),
      setTimeout(() => abandon('GITHUB_LOGIN_FAILED'), loginTimeoutMs));
    await ready;
    return view();
  }

  return {
    start,
    status: view,
    async openDevicePage() {
      if (state !== 'waiting_authorization' || !options.portal) throw new GitHubLoginError('GITHUB_LOGIN_NOT_PENDING');
      await options.portal.navigate(deviceLoginAddress);
      portalOpened = true;
      // gh ended while the portal was on its way: nobody else will bring it back.
      if (state !== 'waiting_authorization') await returnToPanel();
      return view();
    },
    async close() {
      closed = true;
      const run = current;
      if (!run) return;
      run.kill();
      await run.ready;
    },
  };
}
