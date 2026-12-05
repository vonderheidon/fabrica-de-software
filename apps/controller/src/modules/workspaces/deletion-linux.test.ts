import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, writeFile, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { nativeDeletionInspectionPlatform, type DeletionInspectionPlatform } from './deletion.js';

const linux = process.platform === 'linux' ? describe : describe.skip;

linux('Linux removal by verified directory handles', () => {
  let base: string;
  let projetos: string;
  let platform: DeletionInspectionPlatform;
  beforeEach(async () => {
    base = await mkdtemp(join(await realpath(tmpdir()), 'deletion-linux-'));
    projetos = join(base, 'projetos');
    await mkdir(projetos);
    platform = nativeDeletionInspectionPlatform({ removalRoots: [projetos] });
  });
  afterEach(async () => { await rm(base, { recursive: true, force: true }); });

  const exists = (path: string) => lstat(path).then(() => true, () => false);
  const code = async (promise: Promise<unknown>): Promise<unknown> => promise.then(() => null, (error: unknown) => (error as { code?: unknown }).code);

  it('is only advertised when removal roots are supplied', () => {
    expect(nativeDeletionInspectionPlatform().safeReferenceRemoval).toBe(false);
    expect(nativeDeletionInspectionPlatform().removeReference).toBeUndefined();
    expect(platform.safeReferenceRemoval).toBe(true);
    expect(platform.removeReference).toBeTypeOf('function');
  });

  it('removes the whole project tree and nothing next to it', async () => {
    const project = join(projetos, 'x');
    const neighbour = join(projetos, 'y');
    await mkdir(join(project, 'src', 'deep'), { recursive: true });
    await writeFile(join(project, 'src', 'deep', 'a.txt'), 'a');
    await writeFile(join(project, 'readme'), 'r');
    await mkdir(neighbour);
    await writeFile(join(neighbour, 'keep'), 'keep');
    await platform.removeReference!(await platform.observe(project));
    expect(await exists(project)).toBe(false);
    expect(await readFile(join(neighbour, 'keep'), 'utf8')).toBe('keep');
  });

  it('does not follow a symlink inside the project that points outside', async () => {
    const project = join(projetos, 'x');
    const outside = join(base, 'outside');
    await mkdir(project);
    await mkdir(outside);
    await writeFile(join(outside, 'precious'), 'p');
    await symlink(outside, join(project, 'link-dir'));
    await symlink(join(outside, 'precious'), join(project, 'link-file'));
    await symlink(join(base, 'missing'), join(project, 'dangling'));
    await platform.removeReference!(await platform.observe(project));
    expect(await exists(project)).toBe(false);
    expect(await readFile(join(outside, 'precious'), 'utf8')).toBe('p');
  });

  it('unlinks a project folder that is itself a symlink without touching its destination', async () => {
    const outside = join(base, 'outside');
    await mkdir(outside);
    await writeFile(join(outside, 'precious'), 'p');
    const link = join(projetos, 'x');
    await symlink(outside, link);
    const observed = await platform.observe(link);
    expect(observed.kind).toBe('symlink');
    await platform.removeReference!(observed);
    expect(await exists(link)).toBe(false);
    expect(await readFile(join(outside, 'precious'), 'utf8')).toBe('p');
  });

  it('refuses a target swapped for another object (other inode) between inspection and removal', async () => {
    const project = join(projetos, 'x');
    await mkdir(project);
    await writeFile(join(project, 'original'), 'o');
    const inspected = await platform.observe(project);
    await rename(project, join(base, 'moved'));
    await mkdir(project);
    await writeFile(join(project, 'substitute'), 's');
    expect(await code(platform.removeReference!(inspected))).toBe('IDENTITY_CHANGED');
    expect(await readFile(join(project, 'substitute'), 'utf8')).toBe('s');
    expect(await readFile(join(base, 'moved', 'original'), 'utf8')).toBe('o');
  });

  it('refuses when an ancestor was replaced by a symlink to the same place', async () => {
    const project = join(projetos, 'x');
    await mkdir(project);
    await writeFile(join(project, 'keep'), 'k');
    const inspected = await platform.observe(project);
    const real = join(base, 'real');
    await rename(projetos, real);
    await symlink(real, projetos);
    expect(await code(platform.removeReference!(inspected))).toBe('IDENTITY_CHANGED');
    expect(await readFile(join(real, 'x', 'keep'), 'utf8')).toBe('k');
  });

  it('refuses a directory whose identity differs even if the path is the same', async () => {
    const project = join(projetos, 'x');
    await mkdir(project);
    await writeFile(join(project, 'keep'), 'k');
    const inspected = await platform.observe(project);
    const forged = { ...inspected, identity: inspected.identity!.replace(/^(\d+):(\d+)/, (_m, dev: string, ino: string) => `${dev}:${Number(ino) + 1}`) };
    expect(await code(platform.removeReference!(forged))).toBe('IDENTITY_CHANGED');
    expect(await readFile(join(project, 'keep'), 'utf8')).toBe('k');
  });

  it('treats a target that vanished meanwhile as already removed', async () => {
    const project = join(projetos, 'x');
    await mkdir(project);
    const inspected = await platform.observe(project);
    await rm(project, { recursive: true });
    await expect(platform.removeReference!(inspected)).resolves.toBeUndefined();
  });

  describe('explicit protections', () => {
    const refuse = async (path: string) => {
      await mkdir(path, { recursive: true }).catch(() => undefined);
      const observed = await platform.observe(path).catch(() => ({
        path, resolvedPath: path, kind: 'directory' as const, identity: '1:1:1', ancestors: [{ path: '/', identity: '1:1:1', resolvedPath: '/' }] }));
      expect(await code(platform.removeReference!(observed))).toBe('DELETION_TARGET_REFUSED');
    };
    it('refuses the projects root itself', async () => {
      await writeFile(join(projetos, 'keep'), 'k');
      await refuse(projetos);
      expect(await exists(join(projetos, 'keep'))).toBe(true);
    });
    it('refuses the filesystem root, /data, /app and /projetos', async () => {
      for (const path of ['/', '/data', '/app', '/projetos']) {
        expect(await code(platform.removeReference!({ path, resolvedPath: path, kind: 'directory', identity: '1:1:1',
          ancestors: [{ path: '/', identity: '1:1:1', resolvedPath: '/' }] }))).toBe('DELETION_TARGET_REFUSED');
      }
      expect((await stat('/')).isDirectory()).toBe(true);
    });
    it('refuses what lies outside the removal roots, including a parent of the root', async () => {
      await refuse(join(base, 'elsewhere'));
      await refuse(base);
    });
    it('refuses a path that is not normalized', async () => {
      const project = join(projetos, 'x');
      await mkdir(project);
      const observed = await platform.observe(project);
      expect(await code(platform.removeReference!({ ...observed, path: `${projetos}/../projetos/x` }))).toBe('DELETION_TARGET_REFUSED');
      expect(await code(platform.removeReference!({ ...observed, path: `${projetos}/x/` }))).toBe('DELETION_TARGET_REFUSED');
      expect(await exists(project)).toBe(true);
    });
  });
});
