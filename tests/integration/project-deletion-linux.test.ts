import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDeletionCoordinator } from '../../apps/controller/src/modules/projects/index.js';
import { createDeletionInspector, nativeDeletionInspectionPlatform } from '../../apps/controller/src/modules/workspaces/index.js';
import { attemptFixture } from '../fixtures/attempt.js';

/**
 * Real filesystem, real SQLite, real coordinator and the Linux removal primitive. A temporary tree stands for the
 * container: `<root>/projetos` is `/projetos` (the folder mounted from the computer) and `<root>/factory` is `/data`.
 */
const linux = process.platform === 'linux' ? describe : describe.skip;
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const exists = (path: string) => lstat(path).then(() => true, () => false);

async function container() {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'fabrica-projetos-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const projetos = join(root, 'projetos');
  const project = join(projetos, 'x');
  await mkdir(join(project, '.git', 'objects'), { recursive: true });
  await mkdir(join(project, 'src', 'deep'), { recursive: true });
  await writeFile(join(project, 'src', 'deep', 'main.ts'), 'export {};');
  await writeFile(join(project, 'README.md'), '# x');
  // What must survive: a sibling folder and a file that only a followed symlink could reach.
  const sibling = join(projetos, 'sibling');
  await mkdir(sibling);
  await writeFile(join(sibling, 'keep.txt'), 'keep');
  const outside = join(root, 'outside');
  await mkdir(outside);
  await writeFile(join(outside, 'precious.txt'), 'precious');
  await symlink(outside, join(project, 'escape'));
  await symlink(join(outside, 'precious.txt'), join(project, 'escape-file'));

  const f = await attemptFixture(root, undefined, undefined, 'factory', false, 'local', project);
  cleanup.push(() => f.close());
  // The Pasta dos projetos setting is `/projetos` in the container.
  f.db.prepare('UPDATE factory_settings SET projects_root=?').run(projetos);
  const otherSource = { kind: 'local' as const, location: sibling };
  const otherId = f.storage.registerProject({ operationId: randomUUID(), expectedRevision: undefined,
    body: { name: 'Other', source: otherSource, base_branch: 'main' }, source: otherSource, originNotes: [] }).resource.id;
  const inspector = createDeletionInspector(nativeDeletionInspectionPlatform({
    removalRoots: [projetos, join(f.directory, 'projects'), join(f.directory, 'runtime', 'bootstrap')] }));
  const logFailure = vi.fn();
  const coordinator = createDeletionCoordinator({ storage: f.storage, workspaces: inspector, logFailure });
  cleanup.push(() => coordinator.close());
  const accept = async () => {
    const inspection = await inspector.inspectProjectDeletion(f.storage.getProjectDeletionPaths(f.projectId));
    expect(inspection.preview.blockers).toEqual([]);
    expect(inspection.preview.can_confirm).toBe(true);
    const operationId = randomUUID();
    f.storage.acceptProjectDeletion({ inspection, command: { operationId, projectId: f.projectId,
      expectedRevision: f.storage.getProject(f.projectId).etag,
      body: { confirmed: true, authorization_digest: inspection.preview.authorization_digest } } });
    return operationId;
  };
  return { f, root, projetos, project, sibling, outside, otherId, inspector, coordinator, accept, logFailure };
}

linux('project deletion in the container layout (Linux)', () => {
  it('creates the project under /projetos/x and deletes folder and registration', async () => {
    const c = await container();
    const operationId = await c.accept();
    await c.coordinator.schedule(operationId);
    expect(c.f.storage.getProjectDeletion(operationId)).toEqual({ operation_id: operationId, state: 'succeeded' });
    expect(await exists(c.project)).toBe(false);
    expect(c.f.db.prepare('SELECT id FROM projects WHERE id=?').get(c.f.projectId)).toBeUndefined();
    expect(c.f.db.pragma('foreign_key_check')).toEqual([]);
    // The neighbours, the other registration and the state directory are untouched.
    expect(await readFile(join(c.sibling, 'keep.txt'), 'utf8')).toBe('keep');
    expect(c.f.db.prepare('SELECT id FROM projects WHERE id=?').get(c.otherId)).toBeDefined();
    expect(await exists(join(c.f.directory, 'factory.sqlite'))).toBe(true);
    expect(await exists(c.projetos)).toBe(true);
  });

  it('does not follow symlinks inside the project that point outside', async () => {
    const c = await container();
    await c.coordinator.schedule(await c.accept());
    expect(await exists(c.project)).toBe(false);
    expect(await readFile(join(c.outside, 'precious.txt'), 'utf8')).toBe('precious');
  });

  it('refuses a target swapped for another inode between inspection and removal', async () => {
    const c = await container();
    const operationId = await c.accept();
    await rename(c.project, join(c.root, 'moved'));
    await mkdir(c.project);
    await writeFile(join(c.project, 'substitute.txt'), 'substitute');
    await c.coordinator.schedule(operationId);
    expect(c.f.storage.getProjectDeletion(operationId)).toMatchObject({ state: expect.stringMatching(/^(pending|reconfirmation_required)$/) });
    expect(c.f.db.prepare('SELECT id FROM projects WHERE id=?').get(c.f.projectId)).toBeDefined();
    expect(await readFile(join(c.project, 'substitute.txt'), 'utf8')).toBe('substitute');
    expect(await readFile(join(c.root, 'moved', 'README.md'), 'utf8')).toBe('# x');
  });

  describe('refused as a target', () => {
    const attempt = async (path: (c: Awaited<ReturnType<typeof container>>) => string) => {
      const c = await container();
      const paths = c.f.storage.getProjectDeletionPaths(c.f.projectId);
      const inspection = await c.inspector.inspectProjectDeletion({ ...paths,
        targets: paths.targets.map(target => ({ ...target, path: path(c) })) });
      expect(inspection.preview.can_confirm).toBe(false);
      expect(inspection.preview.blockers.length).toBeGreaterThan(0);
      return c;
    };
    it('/projetos itself', async () => { const c = await attempt(x => x.projetos); expect(await exists(c.sibling)).toBe(true); });
    it('/data (the state directory)', async () => { const c = await attempt(x => x.f.directory); expect(await exists(join(c.f.directory, 'factory.sqlite'))).toBe(true); });
    it('/data and /app by their fixed container paths', async () => {
      await attempt(() => '/data');
      await attempt(() => '/app');
    });
    it('another project', async () => { const c = await attempt(x => x.sibling); expect(await readFile(join(c.sibling, 'keep.txt'), 'utf8')).toBe('keep'); });
    it('the filesystem root', async () => { await attempt(() => '/'); });
  });
});
