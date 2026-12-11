import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { GitReader } from './git.js';
import { ProjectFolderError, createProjectFolderWorkspace } from './project-folder.js';

const sha = 'a'.repeat(40);
const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true }))); });

/**
 * A runner that models the argv/results of the setup commit on a real directory; it does not prove Git semantics (the `status --porcelain=v1 -z` output format is Git's).
 * `status` answers `dirty` (porcelain entries) for the pathspec the commit asks about.
 */
async function checkout(options: { head: string; dirty?: string[] }) {
  const root = await mkdtemp(join(tmpdir(), 'factory-setup-commit-')); directories.push(root);
  await writeFile(join(root, 'CLAUDE.md'), 'edição minha, ainda não commitada\n');
  const calls: (readonly string[])[] = [];
  const ok = (stdout = '') => ({ exitCode: 0, stdout });
  const git: GitReader = async (_cwd, args) => {
    calls.push(args);
    const name = args.find(arg => ['rev-parse', 'config', 'symbolic-ref', 'status', 'add', 'commit', 'read-tree', 'hash-object', 'update-index', 'write-tree', 'commit-tree', 'update-ref'].includes(arg));
    if (name === 'rev-parse' && args.includes('--git-dir')) return ok(`${join(root, '.git')}\n`);
    if (name === 'rev-parse') return ok(`${sha}\n`);
    if (name === 'config') return { exitCode: 1, stdout: '' };
    if (name === 'symbolic-ref') return ok(`${options.head}\n`);
    if (name === 'status') return ok((options.dirty ?? []).map(entry => `${entry}\0`).join(''));
    if (name === 'hash-object' || name === 'write-tree' || name === 'commit-tree') return ok(`${sha}\n`);
    return ok();
  };
  const workspace = createProjectFolderWorkspace({ getRepository: async () => { throw new Error('unused'); } }, git);
  const commit = (paths: string[]) => workspace.commitBaseSetupFiles({ root, baseBranch: 'main', files: paths.map(path => ({ path, content: `modelo de ${path}\n` })), message: 'chore: setup' });
  return { root, calls, commit, names: () => calls.map(args => args.find(arg => ['status', 'add', 'commit', 'commit-tree', 'update-ref'].includes(arg)) ?? '') };
}

describe('setup commit with the base branch checked out', () => {
  it('refuses, naming the files, when one the setup writes has uncommitted changes, and writes and commits nothing', async () => {
    const { root, calls, commit, names } = await checkout({ head: 'refs/heads/main', dirty: [' M CLAUDE.md', '?? docs/agents/domain.md'] });
    const refused = await commit(['CLAUDE.md', 'docs/agents/domain.md', 'docs/agents/issue-tracker.md']).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ProjectFolderError);
    expect(refused).toMatchObject({ code: 'IMPORT_SETUP_WORKTREE_DIRTY', paths: ['CLAUDE.md', 'docs/agents/domain.md'] });
    // The question asked to Git covers untracked and ignored files and exactly the paths the setup writes, taken literally.
    const status = calls.find(args => args.includes('status'))!;
    expect(status).toEqual(expect.arrayContaining(['--untracked-files=all', '--ignored=matching', ':(literal)CLAUDE.md', ':(literal)docs/agents/domain.md', ':(literal)docs/agents/issue-tracker.md']));
    expect(await readFile(join(root, 'CLAUDE.md'), 'utf8')).toBe('edição minha, ainda não commitada\n');
    expect(names()).not.toContain('add');
    expect(names()).not.toContain('commit');
  });

  it('writes and commits the files when none of them has uncommitted changes', async () => {
    const { root, commit, names } = await checkout({ head: 'refs/heads/main' });
    await expect(commit(['CLAUDE.md'])).resolves.toEqual({ commitSha: sha });
    expect(await readFile(join(root, 'CLAUDE.md'), 'utf8')).toBe('modelo de CLAUDE.md\n');
    expect(names().filter(Boolean)).toEqual(['status', 'add', 'commit']);
  });

  it('does not look at the working tree when another branch is checked out, because the commit is built without touching it', async () => {
    const { root, commit, names } = await checkout({ head: 'refs/heads/feature', dirty: [' M CLAUDE.md'] });
    await expect(commit(['CLAUDE.md'])).resolves.toEqual({ commitSha: sha });
    expect(names()).not.toContain('status');
    expect(names()).toContain('update-ref');
    expect(await readFile(join(root, 'CLAUDE.md'), 'utf8')).toBe('edição minha, ainda não commitada\n');
  });
});
