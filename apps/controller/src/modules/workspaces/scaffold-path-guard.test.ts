import { afterEach, describe, expect, it, vi } from 'vitest';
import { lstat, mkdir, mkdtemp, rename, rm, symlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { acquireScaffoldPathGuard } from './scaffold-path-guard.js';

const { afterMkdir } = vi.hoisted(() => ({ afterMkdir: { hook: undefined as undefined | ((path: string) => Promise<void>) } }));
vi.mock('node:fs/promises', async importOriginal => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return { ...original, mkdir: async (path: string, ...rest: unknown[]) => {
    const result = await (original.mkdir as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
    await afterMkdir.hook?.(path);
    return result;
  } };
});

let base: string | undefined;
async function workspace() {
  const cache = resolve('.cache');
  await mkdir(cache, { recursive: true });
  base = await mkdtemp(join(cache, 'scaffold-guard-'));
  const parent = join(base, 'parent');
  await mkdir(parent);
  return { base, parent };
}
afterEach(async () => {
  afterMkdir.hook = undefined;
  if (base) await rm(base, { recursive: true, force: true });
  base = undefined;
});

describe('POSIX scaffold path guard', () => {
  it('creates directories below real ancestors and refuses to adopt an existing exclusive destination', async () => {
    const { parent } = await workspace();
    const guard = await acquireScaffoldPathGuard(parent);
    await guard.createDirectory(join(parent, 'project'), true);
    await guard.createDirectory(join(parent, 'project', 'docs'), false);
    await guard.createDirectory(join(parent, 'project', 'docs'), false);
    await expect(guard.createDirectory(join(parent, 'project'), true)).rejects.toMatchObject({ code: 'SCAFFOLD_DESTINATION_EXISTS' });
    expect(() => guard.assertHeld()).toThrow();
    await guard.close();
  });

  it('refuses a symlinked ancestor before any mkdir', async () => {
    const { base, parent } = await workspace();
    const real = join(base, 'real');
    const link = join(base, 'link');
    await mkdir(real);
    await symlink(real, link, 'junction');
    await expect(acquireScaffoldPathGuard(link)).rejects.toMatchObject({ code: 'SCAFFOLD_PATH_REDIRECTED' });
    const guard = await acquireScaffoldPathGuard(parent);
    await expect(guard.createDirectory(join(link, 'project'), true)).rejects.toMatchObject({ code: 'SCAFFOLD_PATH_REDIRECTED' });
    await expect(lstat(join(real, 'project'))).rejects.toMatchObject({ code: 'ENOENT' });
    await guard.close();
  });

  it('aborts when an ancestor is replaced by a symlink during the mkdir and stops later writes', async () => {
    const { base, parent } = await workspace();
    const guard = await acquireScaffoldPathGuard(parent);
    const target = join(parent, 'project');
    afterMkdir.hook = async path => {
      if (path !== target) return;
      afterMkdir.hook = undefined;
      const moved = join(base, 'moved');
      await rename(parent, moved);
      await symlink(moved, parent, 'junction');
    };
    await expect(guard.createDirectory(target, true)).rejects.toMatchObject({ code: 'SCAFFOLD_PATH_REDIRECTED' });
    expect(() => guard.assertHeld()).toThrow();
    await expect(guard.createDirectory(join(parent, 'other'), true)).rejects.toMatchObject({ code: 'SCAFFOLD_PATH_GUARD_UNAVAILABLE' });
  });

  it('aborts when an ancestor is replaced by another real directory (identity change)', async () => {
    const { base, parent } = await workspace();
    const guard = await acquireScaffoldPathGuard(parent);
    const target = join(parent, 'project');
    afterMkdir.hook = async path => {
      if (path !== target) return;
      afterMkdir.hook = undefined;
      await rename(parent, join(base, 'moved'));
      await mkdir(parent);
    };
    await expect(guard.createDirectory(target, true)).rejects.toMatchObject({ code: 'SCAFFOLD_PATH_REDIRECTED' });
  });
});
