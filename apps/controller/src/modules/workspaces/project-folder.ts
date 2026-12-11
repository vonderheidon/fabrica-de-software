import { mkdir, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { ProjectFolderInspection } from '#contracts';
import type { GitHub } from '../github/index.js';
import { cloneArguments, directoryIdentity, observeClone, pathExists } from './clone-support.js';
import type { CommitIdentityResolver } from './commit-identity.js';
import type { GitReader } from './git.js';
import { githubReference, validBranch } from './inspect.js';

/** Codes are the import diagnostics the coordinator records. `paths` are repository-relative setup files (`IMPORT_SETUP_WORKTREE_DIRTY` lists the ones with uncommitted changes); no machine paths or URLs. */
export class ProjectFolderError extends Error { constructor(readonly code: string, readonly paths: readonly string[] = []) { super(code); } }
const fail = (code: string): never => { throw new ProjectFolderError(code); };
const cloneTimeoutMs = 30 * 60_000;
const oidPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export interface FolderReservation {
  /** True only when this call created the directory: the sole proof allowing the factory to remove it later. */
  created: boolean;
  adopted: boolean;
  identity: string | null;
}
export interface ProjectFolderReservationInput { projectsRoot: string; destination: string; repositoryId: string }
export interface ProjectFolderCloneInput { root: string; repositoryUrl: string; baseBranch: string }
export interface ProjectFolderVerificationInput { root: string; repositoryId: string; baseBranch: string; adopted: boolean; identity: string | null }
export interface BaseSetupCommitInput {
  root: string;
  baseBranch: string;
  files: readonly { path: string; content: string }[];
  message: string;
}

function safeRelativeSetupPath(filePath: string): void {
  if (!filePath || filePath.length > 1024 || isAbsolute(filePath) || /[\\:<>"|?*\x00-\x1f\x7f]/.test(filePath)) {
    fail('IMPORT_SETUP_PATH_INVALID');
  }
  const parts = filePath.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) {
    fail('IMPORT_SETUP_PATH_INVALID');
  }
}

export function createProjectFolderWorkspace(github: Pick<GitHub, 'getRepository'>, git?: GitReader, commitIdentity?: CommitIdentityResolver) {
  async function requireIdentity(root: string, identity: string | null): Promise<void> {
    if (identity === null) return;
    const current = await directoryIdentity(root).catch(() => null);
    if (current !== identity) fail('IMPORT_CLEANUP_REFUSED');
  }
  async function parentIsProjectsRoot(projectsRoot: string, destination: string): Promise<void> {
    const parent = await realpath(dirname(destination)).catch(() => null);
    const root = await realpath(projectsRoot).catch(() => null);
    if (!parent || !root || parent !== root || dirname(destination) !== projectsRoot) fail('IMPORT_FOLDER_INVALID');
  }
  async function reserve(input: ProjectFolderReservationInput): Promise<FolderReservation> {
    if (!git) return fail('CONTEXT_UNAVAILABLE');
    if (!isAbsolute(input.destination)) fail('IMPORT_FOLDER_INVALID');
    const destination = resolve(input.destination);
    await parentIsProjectsRoot(input.projectsRoot, destination);
    if (!(await pathExists(destination))) {
      try { await mkdir(destination); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        return reserve(input);
      }
      const identity = await directoryIdentity(destination);
      if (identity === null) return fail('IMPORT_DESTINATION_OCCUPIED');
      return { created: true, adopted: false, identity };
    }
    if (await directoryIdentity(destination) === null) return fail('IMPORT_DESTINATION_OCCUPIED');
    if ((await readdir(destination)).length === 0) return { created: false, adopted: false, identity: null };
    const observed = await observeClone(git, github, destination);
    if (observed.state === 'observed' && observed.repositoryId === input.repositoryId) return { created: false, adopted: true, identity: null };
    return fail('IMPORT_DESTINATION_OCCUPIED');
  }
  return {
    /** Creates the destination, or recognizes an empty plain folder or an existing clone of the same repository. Never touches other content. */
    reserveProjectFolder: reserve,
    /** Empties a folder this import created after an interrupted clone, keeping the directory (and so its recorded identity). */
    async resetCreatedProjectFolder(projectsRoot: string, root: string, identity: string): Promise<void> {
      await parentIsProjectsRoot(projectsRoot, root);
      await requireIdentity(root, identity);
      try { for (const entry of await readdir(root)) await rm(join(root, entry), { recursive: true, force: true, maxRetries: 3 }); }
      catch { fail('IMPORT_CLEANUP_FAILED'); }
    },
    async cloneProjectFolder(input: ProjectFolderCloneInput): Promise<void> {
      if (!git) return fail('CONTEXT_UNAVAILABLE');
      // Credential helpers stay the host's; URL rewriting could silently redirect the clone elsewhere.
      const rewrites = await git(input.root, ['config', '--get-regexp', '^url\\..*\\.(insteadof|pushinsteadof)$']);
      if (rewrites.exitCode !== 1 || rewrites.stdout !== '') fail('IMPORT_URL_REWRITE_UNSUPPORTED');
      if ((await readdir(input.root)).length) fail('IMPORT_DESTINATION_OCCUPIED');
      const result = await git(input.root, cloneArguments(input.repositoryUrl, ['--no-recurse-submodules', '--branch', input.baseBranch]), { timeoutMs: cloneTimeoutMs })
        .catch(() => ({ exitCode: -1, stdout: '' }));
      if (result.exitCode !== 0) fail('IMPORT_CLONE_FAILED');
    },
    async verifyProjectFolder(input: ProjectFolderVerificationInput): Promise<void> {
      if (!git) return fail('CONTEXT_UNAVAILABLE');
      const current = await directoryIdentity(input.root).catch(() => null);
      if (current === null || (input.identity !== null && current !== input.identity)) fail('IMPORT_VERIFICATION_FAILED');
      const observed = await observeClone(git, github, input.root);
      if (observed.state !== 'observed' || observed.repositoryId !== input.repositoryId) fail('IMPORT_VERIFICATION_FAILED');
      const base = await git(input.root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/heads/${input.baseBranch}^{commit}`]);
      if (base.exitCode !== 0) fail('IMPORT_VERIFICATION_FAILED');
      if (!input.adopted) {
        const head = await git(input.root, ['symbolic-ref', '--quiet', 'HEAD']);
        if (head.exitCode !== 0 || head.stdout.trim() !== `refs/heads/${input.baseBranch}`) fail('IMPORT_VERIFICATION_FAILED');
      }
    },
    /** Removes a folder only while it still is the directory this import created. */
    async removeCreatedProjectFolder(projectsRoot: string, root: string, identity: string): Promise<void> {
      if (!(await pathExists(root))) return;
      await parentIsProjectsRoot(projectsRoot, root);
      await requireIdentity(root, identity);
      try { await rm(root, { recursive: true, force: true, maxRetries: 3 }); } catch { fail('IMPORT_CLEANUP_FAILED'); }
    },
    /** Read-only: how a candidate Pasta do projeto relates to the project's repository. */
    async inspectProjectFolder(location: string, repositoryId: string, repositoryUrl: string): Promise<ProjectFolderInspection> {
      const reference = githubReference(repositoryUrl);
      const view = (clone: ProjectFolderInspection['clone'], checkout: ProjectFolderInspection['checkout'], diagnostic: string | null): ProjectFolderInspection => ({
        location, clone, repository: reference ? `${reference.owner}/${reference.name}` : null, checkout, diagnostic, observed_at_ms: Date.now(),
      });
      if (!git) return view('unavailable', null, 'CONTEXT_UNAVAILABLE');
      if (!isAbsolute(location) || /[\x00-\x1f\x7f]/.test(location)) return view('unavailable', null, 'FOLDER_UNAVAILABLE');
      try {
        const root = await realpath(location);
        if (await directoryIdentity(root) === null) return view('unavailable', null, 'FOLDER_UNAVAILABLE');
        const observed = await observeClone(git, github, root);
        if (observed.state === 'not_clone' || observed.state === 'no_remote') return view('not_clone', null, null);
        const branch = await git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
        const checkout: ProjectFolderInspection['checkout'] = branch.exitCode === 0 && branch.stdout.trim() !== ''
          ? { kind: 'branch', name: branch.stdout.trim() } : branch.exitCode === 1 ? { kind: 'detached' } : null;
        if (observed.repositoryId === null) return view('unavailable', checkout, 'REMOTE_UNCONFIRMED');
        return view(observed.repositoryId === repositoryId ? 'same_repository' : 'other_repository', checkout, null);
      } catch { return view('unavailable', null, 'FOLDER_UNAVAILABLE'); }
    },
    async hasBaseSetupDirectory(root: string, baseBranch: string, directory: string): Promise<boolean> {
      if (!git) return fail('CONTEXT_UNAVAILABLE');
      if (!validBranch(baseBranch)) fail('BASE_BRANCH_INVALID');
      safeRelativeSetupPath(directory);
      const res = await git(root, ['ls-tree', '--name-only', '--end-of-options', `refs/heads/${baseBranch}`, '--', `${directory}/`]);
      return res.exitCode === 0 && res.stdout.trim() !== '';
    },
    async readBaseSetupFiles(root: string, baseBranch: string, paths: readonly string[]): Promise<Array<{ path: string; content: string }>> {
      if (!git) return fail('CONTEXT_UNAVAILABLE');
      if (!validBranch(baseBranch)) fail('BASE_BRANCH_INVALID');
      const result: Array<{ path: string; content: string }> = [];
      for (const filePath of paths) {
        safeRelativeSetupPath(filePath);
        const showed = await git(root, ['show', '--end-of-options', `refs/heads/${baseBranch}:${filePath}`]);
        if (showed.exitCode === 0) result.push({ path: filePath, content: showed.stdout });
      }
      return result;
    },
    async commitBaseSetupFiles(input: BaseSetupCommitInput): Promise<{ commitSha: string }> {
      if (!git) return fail('CONTEXT_UNAVAILABLE');
      if (!validBranch(input.baseBranch) || input.files.length === 0) fail('IMPORT_SETUP_COMMIT_INVALID');
      for (const file of input.files) safeRelativeSetupPath(file.path);
      const baseRef = `refs/heads/${input.baseBranch}`;
      const parentResult = await git(input.root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${baseRef}^{commit}`]);
      const parentSha = parentResult.stdout.trim();
      if (parentResult.exitCode !== 0 || !oidPattern.test(parentSha)) fail('IMPORT_SETUP_COMMIT_FAILED');
      let author: { name: string; email: string } | null = null;
      try { author = (await commitIdentity?.()) ?? null; } catch { fail('COMMIT_IDENTITY_UNAVAILABLE'); }
      if (!author) {
        const nameRes = await git(input.root, ['config', '--get', 'user.name']);
        const emailRes = await git(input.root, ['config', '--get', 'user.email']);
        const name = nameRes.exitCode === 0 ? nameRes.stdout.trim() : '';
        const email = emailRes.exitCode === 0 ? emailRes.stdout.trim() : '';
        author = name && email && !/[\r\n\x00<>]/.test(name) && !/[\r\n\x00<>]/.test(email)
          ? { name, email }
          : { name: 'Nova Fabrica', email: 'factory@local' };
      }
      const head = await git(input.root, ['symbolic-ref', '--quiet', 'HEAD']);
      if (head.exitCode === 0 && head.stdout.trim() === baseRef) {
        // The base branch is checked out: the setup writes its files into the working tree, so it never runs over changes that are not committed (staged, modified, untracked or ignored).
        const status = await git(input.root, ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--ignored=matching', '--', ...input.files.map(file => `:(literal)${file.path}`)]);
        if (status.exitCode !== 0) fail('IMPORT_SETUP_COMMIT_FAILED');
        const dirty = status.stdout.split('\0').filter(entry => entry.length > 3).map(entry => entry.slice(3));
        if (dirty.length > 0) throw new ProjectFolderError('IMPORT_SETUP_WORKTREE_DIRTY', dirty);
        const writtenPaths: string[] = [];
        for (const file of input.files) {
          const target = join(input.root, file.path);
          await mkdir(dirname(target), { recursive: true });
          await writeFile(target, file.content, 'utf8');
          writtenPaths.push(file.path);
        }
        const add = await git(input.root, ['add', '--', ...writtenPaths]);
        if (add.exitCode !== 0) fail('IMPORT_SETUP_COMMIT_FAILED');
        const commit = await git(input.root, [
          '-c', 'commit.gpgsign=false', '-c', `user.name=${author.name}`, '-c', `user.email=${author.email}`,
          'commit', '--only', '-m', input.message, '--', ...writtenPaths,
        ], { isolatedConfig: true });
        if (commit.exitCode !== 0) fail('IMPORT_SETUP_COMMIT_FAILED');
        const headSha = await git(input.root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${baseRef}^{commit}`]);
        const commitSha = headSha.stdout.trim();
        if (headSha.exitCode !== 0 || !oidPattern.test(commitSha)) fail('IMPORT_SETUP_COMMIT_FAILED');
        return { commitSha };
      }
      const gitDirRes = await git(input.root, ['rev-parse', '--git-dir']);
      const rawGitDir = gitDirRes.exitCode === 0 ? gitDirRes.stdout.trim() : '';
      if (!rawGitDir) fail('IMPORT_SETUP_COMMIT_FAILED');
      const gitDir = resolve(input.root, rawGitDir);
      const tempIndex = join(gitDir, `factory-setup-index-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
      try {
        const readTree = await git(input.root, ['read-tree', `${parentSha}^{tree}`], { indexFile: tempIndex });
        if (readTree.exitCode !== 0) fail('IMPORT_SETUP_COMMIT_FAILED');
        for (const file of input.files) {
          const hashed = await git(input.root, ['hash-object', '-w', '--stdin'], { input: file.content });
          const blobSha = hashed.stdout.trim();
          if (hashed.exitCode !== 0 || !oidPattern.test(blobSha)) fail('IMPORT_SETUP_COMMIT_FAILED');
          const updated = await git(input.root, ['update-index', '--add', '--cacheinfo', `100644,${blobSha},${file.path}`], { indexFile: tempIndex });
          if (updated.exitCode !== 0) fail('IMPORT_SETUP_COMMIT_FAILED');
        }
        const treeRes = await git(input.root, ['write-tree'], { indexFile: tempIndex });
        const treeSha = treeRes.stdout.trim();
        if (treeRes.exitCode !== 0 || !oidPattern.test(treeSha)) fail('IMPORT_SETUP_COMMIT_FAILED');
        const committed = await git(input.root, [
          '-c', 'commit.gpgsign=false', '-c', `user.name=${author.name}`, '-c', `user.email=${author.email}`,
          'commit-tree', treeSha, '-p', parentSha,
        ], { input: input.message, isolatedConfig: true });
        const commitSha = committed.stdout.trim();
        if (committed.exitCode !== 0 || !oidPattern.test(commitSha)) fail('IMPORT_SETUP_COMMIT_FAILED');
        const updatedRef = await git(input.root, ['update-ref', baseRef, commitSha, parentSha]);
        if (updatedRef.exitCode !== 0) fail('IMPORT_SETUP_COMMIT_FAILED');
        return { commitSha };
      } finally {
        await rm(tempIndex, { force: true }).catch(() => {});
      }
    },
    async hasPendingBasePush(root: string, baseBranch: string): Promise<boolean> {
      if (!git || !validBranch(baseBranch)) return false;
      try {
        const local = await git(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/heads/${baseBranch}^{commit}`]);
        const remote = await git(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/remotes/origin/${baseBranch}^{commit}`]);
        if (local.exitCode !== 0 || remote.exitCode !== 0) return false;
        const count = await git(root, ['rev-list', '--count', '--end-of-options', `refs/remotes/origin/${baseBranch}..refs/heads/${baseBranch}`]);
        if (count.exitCode !== 0) return false;
        const n = Number(count.stdout.trim());
        return Number.isSafeInteger(n) && n > 0;
      } catch {
        return false;
      }
    },
  };
}
/**
 * Why a Pasta do projeto cannot receive a delivery, before any agent runs: not a clone of this repository, unreadable, or in detached HEAD.
 * A remote or Git context that cannot be confirmed is reported by the origin inspection instead.
 */
export function projectFolderBlocker(folder: ProjectFolderInspection): 'PROJECT_FOLDER_INVALID' | 'PROJECT_FOLDER_DETACHED_HEAD' | null {
  if (folder.clone === 'not_clone' || folder.clone === 'other_repository' || folder.diagnostic === 'FOLDER_UNAVAILABLE') return 'PROJECT_FOLDER_INVALID';
  if (folder.checkout?.kind === 'detached') return 'PROJECT_FOLDER_DETACHED_HEAD';
  if (folder.clone === 'same_repository' && folder.checkout === null) return 'PROJECT_FOLDER_INVALID';
  return null;
}
