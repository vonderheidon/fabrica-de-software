import { lstat, mkdir, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';

export class ScaffoldWorkspaceError extends Error {
  constructor(readonly code: string) { super(code); }
}

export interface ScaffoldPathGuard {
  createDirectory(path: string, exclusive: boolean): Promise<void>;
  assertHeld(): void;
  close(): Promise<void>;
}
export type ScaffoldPathGuardFactory = (parent: string) => Promise<ScaffoldPathGuard>;

/** Every directory from the filesystem root down to `path`, inclusive. */
function chain(path: string): string[] {
  const result: string[] = [];
  for (let current = path; ; current = dirname(current)) {
    result.unshift(current);
    if (dirname(current) === current) return result;
  }
}

/**
 * POSIX guard: Node cannot hold directories open against replacement, so the
 * guard detects substitution instead. Before each mkdir every ancestor must be a
 * real directory (no symlink, `realpath` equal to the path, case-sensitive) and
 * its `dev`/`ino` is recorded. After the mkdir the same chain is observed again;
 * any difference, including the created directory itself, aborts and invalidates
 * the guard so no further write proceeds.
 */
export const acquireScaffoldPathGuard: ScaffoldPathGuardFactory = async parent => {
  let held = true;
  const unavailable = () => new ScaffoldWorkspaceError('SCAFFOLD_PATH_GUARD_UNAVAILABLE');
  const redirected = () => new ScaffoldWorkspaceError('SCAFFOLD_PATH_REDIRECTED');
  const pinned = new Map<string, string>();
  const abort = (error: ScaffoldWorkspaceError): never => { held = false; throw error; };
  const observe = async (path: string): Promise<string> => {
    const info = await lstat(path, { bigint: true }).catch(() => abort(unavailable()));
    if (!info.isDirectory() || info.isSymbolicLink()) return abort(redirected());
    const canonical = await realpath(path).catch(() => abort(unavailable()));
    if (canonical !== path) return abort(redirected());
    return `${info.dev}:${info.ino}`;
  };
  const observeChain = async (path: string): Promise<string[]> => {
    const identities: string[] = [];
    for (const ancestor of chain(path)) {
      const identity = await observe(ancestor);
      const known = pinned.get(ancestor);
      if (known !== undefined && known !== identity) abort(redirected());
      identities.push(identity);
    }
    return identities;
  };
  const absolute = (path: string): string => {
    if (!isAbsolute(path)) abort(redirected());
    return resolve(path);
  };
  const pin = async (path: string): Promise<void> => {
    const directory = absolute(path);
    const identities = await observeChain(directory);
    chain(directory).forEach((ancestor, index) => pinned.set(ancestor, identities[index]!));
  };
  await pin(parent);
  return {
    async createDirectory(path, exclusive) {
      if (!held) throw unavailable();
      const target = absolute(path);
      const container = dirname(target);
      const before = await observeChain(container);
      try { await mkdir(target); }
      catch (error) {
        const code = error instanceof Error && 'code' in error ? error.code : null;
        if (code !== 'EEXIST') abort(unavailable());
        if (exclusive) abort(new ScaffoldWorkspaceError('SCAFFOLD_DESTINATION_EXISTS'));
      }
      const after = await observeChain(container);
      if (after.some((identity, index) => identity !== before[index])) abort(redirected());
      await pin(target);
    },
    assertHeld() { if (!held) throw unavailable(); },
    async close() { held = false; pinned.clear(); },
  };
};
