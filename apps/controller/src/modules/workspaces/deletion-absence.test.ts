import { expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, rmdir, symlink } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createDeletionInspector, nativeDeletionInspectionPlatform, type DeletionInspectionInput } from './deletion.js';

const projectId = '00000000-0000-4000-8000-000000000001';
const inputFor = (path: string, protectedPaths: string[] = []): DeletionInspectionInput => ({
  projectId, projectName: 'Projeto', projectRevision: 2, sourceKind: 'local', inventoryVersion: 'a'.repeat(64),
  blockers: [], containers: [], protectedPaths, originalProtectedPaths: [],
  targets: [{ key: 'original', kind: 'original_directory', path, ownerKind: 'project', ownerId: projectId }],
});
async function workspace() {
  const cache = resolve('.cache');
  await mkdir(cache, { recursive: true });
  return mkdtemp(join(cache, 'absence-proof-'));
}

it('recognizes absence below an uncreated managed container without inventing ancestors', async () => {
  const base = await workspace();
  try {
    const observation = await nativeDeletionInspectionPlatform().observe(join(base, 'not-created', 'target'));
    expect(observation).toMatchObject({ kind: 'absent', identity: null, resolvedPath: null });
    expect(observation.ancestors.at(-1)?.path).toBe(base);
  } finally { await rmdir(base); }
});

it('does not confuse a symlinked ancestor with an absent managed container', async () => {
  const base = await workspace();
  const real = join(base, 'real');
  const link = join(base, 'link');
  try {
    await mkdir(real);
    await symlink(real, link, 'junction');
    await expect(nativeDeletionInspectionPlatform().observe(join(link, 'missing'))).rejects.toThrow('DELETION_ANCESTOR_UNSAFE');
  } finally { await rm(base, { recursive: true, force: true }); }
});

it('refuses a target redirected by a symlink to a protected directory', async () => {
  const base = await workspace();
  const protectedDirectory = join(base, 'protected');
  const target = join(base, 'target');
  try {
    await mkdir(protectedDirectory);
    await symlink(protectedDirectory, target, 'junction');
    const observation = await nativeDeletionInspectionPlatform().observe(target);
    expect(observation.kind).toBe('symlink');
    const inspection = await createDeletionInspector(nativeDeletionInspectionPlatform())
      .inspectProjectDeletion(inputFor(target, [protectedDirectory]));
    expect(inspection.preview.can_confirm).toBe(false);
    expect(inspection.preview.blockers.some(b => b.reason.includes('outro cadastro'))).toBe(true);
  } finally { await rm(base, { recursive: true, force: true }); }
});
