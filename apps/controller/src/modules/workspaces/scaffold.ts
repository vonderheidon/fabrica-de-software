import { createHash } from 'node:crypto';
import { access, lstat, open, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { ScaffoldPlan, CreationStep } from '#contracts';
import { GitReadError, type GitReader, type GitResponse } from './git.js';
import { acquireScaffoldPathGuard, ScaffoldWorkspaceError, type ScaffoldPathGuardFactory } from './scaffold-path-guard.js';
import type { CommitIdentityResolver } from './commit-identity.js';

export { ScaffoldWorkspaceError } from './scaffold-path-guard.js';
export function scaffoldOwnership(plan: ScaffoldPlan): string {
  const encode = (value: unknown): string => {
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return '['+value.map(encode).join(',')+']';
    return '{'+Object.entries(value).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0).map(([key,item]) => JSON.stringify(key)+':'+encode(item)).join(',')+'}';
  };
  return createHash('sha256').update(encode(plan)).digest('hex');
}
export function validateScaffoldBranch(branch: string): void {
  if (!branch || branch.length > 256 || branch.startsWith('-') || branch === '@' || branch === 'HEAD' || /[\s~^:?*\[\\\x00-\x1f\x7f]/.test(branch) || branch.includes('..') || branch.includes('@{') ||
    branch.split('/').some(s => !s || s.startsWith('.') || s.endsWith('.') || /\.lock$/i.test(s) || /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(s))) throw new ScaffoldWorkspaceError('SCAFFOLD_BRANCH_INVALID');
}
function pathParts(path: string): string[] {
  if (!path || path.length > 1024 || isAbsolute(path) || /[\\:<>"|?*\x00-\x1f\x7f]/.test(path)) throw new ScaffoldWorkspaceError('SCAFFOLD_PATH_INVALID');
  const parts = path.split('/');
  if (parts.some(p => !p || p === '.' || p === '..' || /[. ]$/.test(p) || /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(p))) throw new ScaffoldWorkspaceError('SCAFFOLD_PATH_INVALID');
  return parts;
}
async function directoryIdentity(path: string): Promise<string> {
  const info = await lstat(path); const canonical = await realpath(path);
  if (!info.isDirectory() || info.isSymbolicLink() || relative(resolve(path), canonical) !== '') throw new ScaffoldWorkspaceError('SCAFFOLD_PATH_REDIRECTED');
  return `${canonical}:${info.dev}:${info.ino}:${info.birthtimeMs}`;
}
export async function inspectScaffoldDestination(projectsRoot: string, destinationRelative: string) {
  if (!isAbsolute(projectsRoot) || /^\\\\/.test(projectsRoot)) throw new ScaffoldWorkspaceError('SCAFFOLD_ROOT_INVALID');
  const parts = pathParts(destinationRelative); const configuredRoot = resolve(projectsRoot);
  // Inspect each ancestor as well as every segment inside the configured root.
  const ancestors: string[] = []; let current = configuredRoot;
  while (true) { ancestors.unshift(current); const parent = dirname(current); if (parent === current) break; current = parent; }
  const identities: string[] = [];
  for (const ancestor of ancestors) identities.push(await directoryIdentity(ancestor));
  current = configuredRoot;
  for (const part of parts.slice(0, -1)) { current = join(current, part); identities.push(await directoryIdentity(current)); }
  await access(current, constants.R_OK | constants.W_OK);
  const destination = join(current, parts.at(-1)!);
  try { await lstat(destination); } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return { projectsRoot: configuredRoot, destination, parentIdentity: createHash('sha256').update(JSON.stringify(identities)).digest('hex') };
    throw error;
  }
  throw new ScaffoldWorkspaceError('SCAFFOLD_DESTINATION_EXISTS');
}
export interface LocalScaffoldInput {
  plan: ScaffoldPlan; files: readonly { path: string; content: string }[];
  record: (step: CreationStep['step'], state: CreationStep['state'], baselineSha?: string) => void;
}
async function configuredIdentity(git: GitReader, cwd: string): Promise<{ name: string; email: string }> {
  const identity = await Promise.all(['user.name', 'user.email'].map(async key => {
    let value: GitResponse;
    try { value = await git(cwd, ['config', '--get', key]); }
    catch (error) { throw new ScaffoldWorkspaceError(error instanceof GitReadError ? error.code : 'SCAFFOLD_GIT_CONFIG_FAILED'); }
    // --get returns 1 only for an absent key. Usage/configuration failures
    // (including unsupported global options) must retain their real exit.
    if (value.exitCode !== 0 && value.exitCode !== 1) throw new ScaffoldWorkspaceError(`SCAFFOLD_GIT_CONFIG_FAILED_EXIT_${value.exitCode}`);
    return value;
  }));
  if (identity.some(value => value.exitCode === 1 || !value.stdout.trim() || /[\r\n\x00<>]/.test(value.stdout.trim()))) throw new ScaffoldWorkspaceError('SCAFFOLD_GIT_IDENTITY_REQUIRED');
  return { name: identity[0]!.stdout.trim(), email: identity[1]!.stdout.trim() };
}
/** The initial commit is authored by the linked GitHub account; the Git config is only consulted while no account is linked. */
export function createLocalScaffolder(git?: GitReader, acquireGuard: ScaffoldPathGuardFactory = acquireScaffoldPathGuard, commitIdentity?: CommitIdentityResolver) {
  return {
    scaffoldCapability() { return { available: git !== undefined, ...(git ? {} : { reason_code: 'CONTEXT_UNAVAILABLE', reason: 'The authorized Git host context is unavailable.', recovery: 'Start the controller in the authorized host context.' }) }; },
    inspectScaffoldDestination,
    async createLocalScaffold({ plan, files, record }: LocalScaffoldInput): Promise<{ baselineSha: string; baselineRef: string }> {
      if (!git) throw new ScaffoldWorkspaceError('CONTEXT_UNAVAILABLE');
      validateScaffoldBranch(plan.input.baseBranch);
      if (files.length !== plan.files.length || new Set(files.map(f => f.path.toLowerCase())).size !== files.length || files.some(file => {
        pathParts(file.path); const expected = plan.files.find(f => f.path === file.path);
        return !expected || expected.bytes !== Buffer.byteLength(file.content) || expected.sha256 !== createHash('sha256').update(file.content).digest('hex');
      })) throw new ScaffoldWorkspaceError('SCAFFOLD_PLAN_CHANGED');
      let author: { name: string; email: string } | null;
      try { author = (await commitIdentity?.()) ?? null; }
      catch { throw new ScaffoldWorkspaceError('COMMIT_IDENTITY_UNAVAILABLE'); }
      const { name: authorName, email: authorEmail } = author ?? await configuredIdentity(git, plan.projectsRoot);
      // Pin before revalidation and keep the same guard through every write.
      // Directory creation also runs in the helper that owns the pinned handles.
      const guard = await acquireGuard(dirname(plan.destination));
      try {
        const destination = await inspectScaffoldDestination(plan.projectsRoot, plan.input.destinationRelative);
        if (destination.destination !== plan.destination || destination.parentIdentity !== plan.parentIdentity) throw new ScaffoldWorkspaceError('SCAFFOLD_PLAN_CHANGED');
        guard.assertHeld();
        record('directory', 'running');
        await guard.createDirectory(plan.destination, true); // Exclusive: never adopt an existing destination.
        record('directory', 'confirmed');
        const ownedIdentity = await directoryIdentity(plan.destination);
        const parentIdentity = await directoryIdentity(dirname(plan.destination));
        let gitIdentity: string | undefined;
        const assertOwned = async () => {
          guard.assertHeld();
          if (await directoryIdentity(plan.destination) !== ownedIdentity) throw new ScaffoldWorkspaceError('SCAFFOLD_PATH_REDIRECTED');
          if (await directoryIdentity(dirname(plan.destination)) !== parentIdentity) throw new ScaffoldWorkspaceError('SCAFFOLD_PATH_REDIRECTED');
          if (gitIdentity && await directoryIdentity(join(plan.destination,'.git')) !== gitIdentity) throw new ScaffoldWorkspaceError('SCAFFOLD_PATH_REDIRECTED');
          guard.assertHeld();
        };
        record('files', 'running');
        for (const file of files) {
          const parts = pathParts(file.path);
          if (parts.some(p => /^\.git$/i.test(p))) throw new ScaffoldWorkspaceError('SCAFFOLD_PATH_INVALID');
          await assertOwned(); let parent = plan.destination;
          for (const part of parts.slice(0, -1)) {
            parent = join(parent, part);
            await guard.createDirectory(parent, false);
            await directoryIdentity(parent);
          }
          const expected = plan.files.find(f => f.path === file.path);
          if (!expected || expected.bytes !== Buffer.byteLength(file.content) || expected.sha256 !== createHash('sha256').update(file.content).digest('hex')) throw new ScaffoldWorkspaceError('SCAFFOLD_PLAN_CHANGED');
          guard.assertHeld();
          const handle = await open(join(parent, parts.at(-1)!), 'wx');
          try { await handle.writeFile(file.content, 'utf8'); await handle.sync(); } finally { await handle.close(); }
        }
        record('files', 'confirmed'); await assertOwned();
        record('git', 'running');
        const run = async (args: readonly string[]) => {
          await assertOwned(); const result = await git(plan.destination, args, { isolatedConfig: true });
          guard.assertHeld();
          if (result.exitCode !== 0) throw new ScaffoldWorkspaceError('SCAFFOLD_GIT_FAILED');
          return result.stdout.trim();
        };
        try { await lstat(join(plan.destination,'.git')); throw new ScaffoldWorkspaceError('SCAFFOLD_GIT_EXISTS'); }
        catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error; }
        await run(['init', '--template=', `--initial-branch=${plan.input.baseBranch}`, '.']);
        const gitDirectory = join(plan.destination, '.git'); await directoryIdentity(gitDirectory);
        gitIdentity = await directoryIdentity(gitDirectory);
        const ownership = await open(join(gitDirectory,'factory-scaffold-owner'),'wx');
        try { await ownership.writeFile(scaffoldOwnership(plan),'utf8'); await ownership.sync(); } finally { await ownership.close(); }
        const hooks = join(gitDirectory, 'factory-hooks'); await guard.createDirectory(hooks, true);
        const attributes = join(gitDirectory, 'factory-attributes'); guard.assertHeld();
        const empty = await open(attributes, 'wx'); await empty.close();
        record('git', 'confirmed');
        record('baseline', 'running');
        const flags = ['-c', `core.hooksPath=${hooks}`, '-c', `core.attributesFile=${attributes}`, '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', '-c', `user.name=${authorName}`, '-c', `user.email=${authorEmail}`];
        await run([...flags, 'add', '--', ...files.map(f => f.path)]);
        await run([...flags, 'commit', '-m', 'chore: configura engenharia inicial do projeto']);
        const baselineSha = await run(['rev-parse', '--verify', 'HEAD']);
        const baselineRef = await run(['symbolic-ref', 'HEAD']);
        if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baselineSha) || baselineRef !== `refs/heads/${plan.input.baseBranch}` ||
          await run(['rev-list', '--parents', '--max-count=1', 'HEAD']) !== baselineSha || await run(['status', '--porcelain=v2', '-z']) !== '') throw new ScaffoldWorkspaceError('SCAFFOLD_BASELINE_INVALID');
        record('baseline', 'confirmed', baselineSha);
        return { baselineSha, baselineRef };
      } finally {
        await guard.close();
      }
    },
  };
}
