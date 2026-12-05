import { constants, existsSync } from 'node:fs';
import { lstat, open, readdir, rmdir, unlink, type FileHandle } from 'node:fs/promises';
import { posix } from 'node:path';
import type { DeletionPathObservation } from './deletion.js';
import { containerLayoutDirectories } from '#contracts';

/** Dev + inode + birth time of an object. Bigint keeps file IDs exact. */
export const statIdentity = (stat: { dev: bigint; ino: bigint; birthtimeNs: bigint }): string =>
  `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;

export interface LinuxRemovalOptions {
  /** Directories whose children may be removed. A root is never removable itself. */
  readonly removalRoots: readonly string[];
}

/** The image layout (Dockerfile) that no removal may ever reach, whatever the roots say. */
const neverRemovable = ['/', ...containerLayoutDirectories] as const;
const codedError = (code: 'DELETION_TARGET_REFUSED' | 'IDENTITY_CHANGED'): Error => Object.assign(new Error(code), { code });
const refused = (): Error => codedError('DELETION_TARGET_REFUSED');
const changed = (): Error => codedError('IDENTITY_CHANGED');
const errorCode = (error: unknown): unknown => error instanceof Error && 'code' in error ? error.code : null;
const isAbsent = (error: unknown): boolean => errorCode(error) === 'ENOENT';
/** A directory handle never follows a link in its last component. */
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const maximumDepth = 512;

/** Removal needs `/proc/self/fd`: paths below it resolve through a handle we hold, not through names. */
export const linuxRemovalAvailable = (): boolean => process.platform === 'linux' && existsSync('/proc/self/fd');

/** Names below an open directory handle. A rename of the directory or of an ancestor cannot redirect them. */
const through = (handle: FileHandle, name?: string): string =>
  name === undefined ? `/proc/self/fd/${handle.fd}` : `/proc/self/fd/${handle.fd}/${name}`;

async function openDirectory(path: string): Promise<FileHandle> {
  try { return await open(path, directoryFlags); }
  catch (error) {
    // A symlink (ELOOP/ENOTDIR), a replaced object or a vanished one: the authorized object is gone.
    if (isAbsent(error) || errorCode(error) === 'ELOOP' || errorCode(error) === 'ENOTDIR') throw changed();
    throw error;
  }
}

/** Removes the children of the directory held by `directory`. Never follows a link, never crosses a mount point. */
async function emptyDirectory(directory: FileHandle, device: bigint, depth: number): Promise<void> {
  if (depth > maximumDepth) throw refused();
  for (const name of await readdir(through(directory))) {
    const entry = through(directory, name);
    const stat = await lstat(entry, { bigint: true }).catch((error: unknown) => { if (isAbsent(error)) return null; throw error; });
    if (!stat) continue;
    if (!stat.isDirectory()) { await unlink(entry); continue; }
    if (stat.dev !== device) throw refused();
    const child = await openDirectory(entry);
    try {
      const opened = await child.stat({ bigint: true });
      if (opened.dev !== stat.dev || opened.ino !== stat.ino) throw changed();
      await emptyDirectory(child, device, depth + 1);
    } finally { await child.close(); }
    await rmdir(entry);
  }
}

/** Removes the authorized object `expected.path` only if it is still the object that was inspected. */
export function createLinuxReferenceRemoval(options: LinuxRemovalOptions) {
  const roots = options.removalRoots.map(root => posix.normalize(root).replace(/(?<=.)\/$/u, ''));
  const protectedPaths = [...new Set([...neverRemovable, ...roots])];
  const contains = (parent: string, child: string): boolean =>
    parent === child || child.startsWith(parent === '/' ? '/' : `${parent}/`);
  /** Lexical policy, before any filesystem access. */
  function authorize(expected: DeletionPathObservation): { parent: string; name: string } {
    const path = expected.path;
    if (!posix.isAbsolute(path) || path.length > 4096 || /[\u0000-\u001f]/u.test(path) || posix.normalize(path) !== path ||
      path.endsWith('/') || !expected.identity || expected.kind === 'absent') throw refused();
    if (protectedPaths.includes(path) || protectedPaths.some(protectedPath => contains(path, protectedPath))) throw refused();
    if (!roots.some(root => root !== '/' && path.startsWith(`${root}/`))) throw refused();
    if (expected.kind !== 'symlink' && expected.resolvedPath !== path) throw refused();
    const parent = posix.dirname(path);
    const chain = expected.ancestors;
    // The inspection recorded every ancestor from `/` down to the parent.
    if (chain[0]?.path !== '/' || chain.at(-1)?.path !== parent ||
      chain.some((ancestor, index) => index > 0 && posix.dirname(ancestor.path) !== chain[index - 1]!.path)) throw refused();
    return { parent, name: posix.basename(path) };
  }
  async function removeReference(expected: DeletionPathObservation): Promise<void> {
    const { name } = authorize(expected);
    const identity = expected.identity!;
    // Walk down from `/`, holding each directory by handle and comparing its identity
    // with the one recorded at inspection. No name is ever resolved through a link.
    let held = await openDirectory('/');
    try {
      const chain = expected.ancestors;
      if (statIdentity(await held.stat({ bigint: true })) !== chain[0]!.identity) throw changed();
      for (const ancestor of chain.slice(1)) {
        const next = await openDirectory(through(held, posix.basename(ancestor.path)));
        await held.close();
        held = next;
        if (statIdentity(await held.stat({ bigint: true })) !== ancestor.identity) throw changed();
      }
      const entry = through(held, name);
      const stat = await lstat(entry, { bigint: true }).catch((error: unknown) => { if (isAbsent(error)) return null; throw error; });
      if (!stat) return;
      const kind = stat.isSymbolicLink() ? 'symlink' : stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : 'other';
      if (kind !== expected.kind || statIdentity(stat) !== identity) throw changed();
      if (kind !== 'directory') { await unlink(entry); return; }
      const directory = await openDirectory(entry);
      try {
        const opened = await directory.stat({ bigint: true });
        if (statIdentity(opened) !== identity) throw changed();
        await emptyDirectory(directory, opened.dev, 0);
      } finally { await directory.close(); }
      await rmdir(entry);
    } finally { await held.close(); }
  }
  return { removeReference };
}
