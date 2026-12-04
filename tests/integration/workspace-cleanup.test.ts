import { randomUUID } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import { publicationFixture, type PublicationFixture } from '../fixtures/publication.js';

const fixtures: PublicationFixture[] = [];
afterEach(async () => { for (const f of fixtures.splice(0)) await f.close(); });
const implementation = (f: PublicationFixture, attemptId = f.attemptId) => f.storage.getResources(attemptId).entries.find(r => r.kind === 'implementation')!;
const cleanup = (f: PublicationFixture, attemptId = f.attemptId) => f.storage.listAttempts({}).items.find(item => item.id === attemptId)!.workspaceCleanup;
async function deliver(f: PublicationFixture) { await f.implement(); await f.approve(); }

it.each(['commit', 'pr'] as const)('removes only the issue workspace after a successful %s delivery when the project default is on', async mode => {
  const f = await publicationFixture(true, mode, true, { cleanupWorkspace: true }); fixtures.push(f);
  expect(f.storage.getAttemptCapture(f.attemptId).configuration.cleanup_workspace).toBe(true);
  expect(cleanup(f)).toEqual({ state: 'scheduled', reason: null });
  await deliver(f);
  expect(f.status()).toMatchObject({ phase: 'finished', result: 'delivered' });
  expect(f.workspaces.removeEnvironment).toHaveBeenCalledTimes(1);
  expect(implementation(f).removed).toBe(true);
  expect(cleanup(f)).toEqual({ state: 'completed', reason: null });
  const summary = f.storage.getDeliveryDetail(f.status().deliveryId!, {}).deliverySummary;
  expect(summary.workspace_cleanup).toEqual({ state: 'completed', reason: null });
  // The approved version, its history and the attempt records stay consultable.
  expect(f.storage.getDelivery(f.status().deliveryId!).delivery.gitRef).toMatch(/^refs\/factory\/deliveries\//);
  expect(f.storage.getRounds(f.attemptId).entries).toHaveLength(1);
});

it('keeps the workspace when the Preparar turns the project default off for this attempt', async () => {
  const f = await publicationFixture(true, 'commit', true, { cleanupWorkspace: true, preparationCleanup: false }); fixtures.push(f);
  await deliver(f);
  expect(f.status().result).toBe('delivered');
  expect(f.workspaces.removeEnvironment).not.toHaveBeenCalled();
  expect(implementation(f).removed).toBe(false);
  expect(cleanup(f)).toEqual({ state: 'not_requested', reason: null });
});

it('cleans up when only the Preparar turns it on, sealing the choice in the attempt capture', async () => {
  const f = await publicationFixture(true, 'commit', true, { cleanupWorkspace: false, preparationCleanup: true }); fixtures.push(f);
  expect(f.storage.getConfiguration(f.projectId).view.configuration.cleanup_workspace).toBe(false);
  expect(f.storage.getAttemptCapture(f.attemptId).configuration.cleanup_workspace).toBe(true);
  await deliver(f);
  expect(implementation(f).removed).toBe(true);
  expect(cleanup(f)?.state).toBe('completed');
});

it('never cleans up a blocked commit, and leaves the delivery and the workspace intact', async () => {
  const f = await publicationFixture(true, 'commit', true, { cleanupWorkspace: true }); fixtures.push(f);
  f.workspaces.createTargetCommit.mockResolvedValueOnce({ state: 'failed_known', receipt: null, reason: 'PROJECT_FOLDER_DIRTY' });
  await deliver(f);
  expect(f.status().result).toBeNull();
  expect(f.workspaces.removeEnvironment).not.toHaveBeenCalled();
  expect(implementation(f).removed).toBe(false);
  expect(cleanup(f)).toEqual({ state: 'scheduled', reason: null });
});

it('keeps the delivery and marks the cleanup pending with its reason when a barrier stops it, without retrying', async () => {
  const f = await publicationFixture(true, 'commit', true, { cleanupWorkspace: true }); fixtures.push(f);
  f.workspaces.inspectEnvironment.mockResolvedValueOnce({ exists: true, contentSafe: false, stamp: 'filesystem-identity', reason: 'RETAINED_CONTENT_AT_RISK', fileCount: 3, bytes: 30 });
  await deliver(f);
  expect(f.status().result).toBe('delivered');
  expect(cleanup(f)).toEqual({ state: 'pending', reason: 'RETAINED_CONTENT_AT_RISK' });
  expect(f.workspaces.removeEnvironment).not.toHaveBeenCalled();
  await f.pipeline.tick(); await f.pipeline.drain();
  expect(f.workspaces.removeEnvironment).not.toHaveBeenCalled();
  expect(cleanup(f)?.state).toBe('pending');
  // The manual Remover ambiente resolves it.
  const plan = await f.pipeline.getRemovalPlan(f.attemptId, implementation(f).id);
  await f.pipeline.removeResource(f.attemptId, implementation(f).id, { planHash: plan.view.planHash, confirmed: true }, { operationId: randomUUID(), expectedRevision: plan.etag });
  await f.pipeline.drain();
  expect(implementation(f).removed).toBe(true);
  expect(cleanup(f)).toEqual({ state: 'completed', reason: null });
});

it('keeps the delivery when the removal itself fails, recording the filesystem reason', async () => {
  const f = await publicationFixture(true, 'pr', true, { cleanupWorkspace: true }); fixtures.push(f);
  f.workspaces.removeEnvironment.mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EBUSY' }));
  await deliver(f);
  expect(f.status().result).toBe('delivered');
  expect(f.storage.getEffects(f.attemptId).find(e => e.kind === 'pull_request')?.state).toBe('confirmed');
  expect(cleanup(f)).toEqual({ state: 'pending', reason: 'EBUSY' });
  expect(implementation(f).removed).toBe(false);
});

it('runs a cleanup left scheduled by a restart once, on the next controller tick', async () => {
  const f = await publicationFixture(true, 'commit', true, { cleanupWorkspace: true }); fixtures.push(f);
  f.workspaces.inspectEnvironment.mockRejectedValueOnce(Object.assign(new Error('closing'), { code: 'PIPELINE_CLOSED' }));
  await deliver(f);
  // Model a controller that stopped after the delivery and before the cleanup recorded anything.
  f.db.prepare('UPDATE attempts SET workspace_cleanup=NULL,workspace_cleanup_reason=NULL WHERE id=?').run(f.attemptId);
  expect(cleanup(f)?.state).toBe('scheduled');
  expect(f.workspaces.removeEnvironment).not.toHaveBeenCalled();
  await f.pipeline.tick(); await f.pipeline.drain();
  expect(f.workspaces.removeEnvironment).toHaveBeenCalledTimes(1);
  expect(cleanup(f)).toEqual({ state: 'completed', reason: null });
  await f.pipeline.tick(); await f.pipeline.drain();
  expect(f.workspaces.removeEnvironment).toHaveBeenCalledTimes(1);
});

it('does not clean up an ICR automatically, and warns in the manual plan that the changed files are lost', async () => {
  const f = await publicationFixture(true, 'icr', true, { cleanupWorkspace: true, preparationCleanup: true }); fixtures.push(f);
  expect(f.storage.getAttemptCapture(f.attemptId).configuration.cleanup_workspace).toBe(false);
  await deliver(f);
  expect(f.status().result).toBe('delivered');
  expect(f.workspaces.removeEnvironment).not.toHaveBeenCalled();
  expect(cleanup(f)).toEqual({ state: 'not_requested', reason: null });
  const plan = await f.pipeline.getRemovalPlan(f.attemptId, implementation(f).id);
  expect(plan.view.capability.available).toBe(true);
  expect(plan.view.losses.join(' ')).toMatch(/ICR.*somem da pasta de trabalho/);
});

it('recreates the workspace from the Preparar base in a new attempt after the cleanup, keeping the previous history', async () => {
  const f = await publicationFixture(true, 'commit', true, { cleanupWorkspace: true }); fixtures.push(f);
  await deliver(f);
  expect(implementation(f).removed).toBe(true);
  const next = await f.prepare(f.projectId, 'commit', undefined, f.attemptId);
  const op = await f.pipeline.startAttempt(next.body, next.context); await f.pipeline.drain();
  const capture = f.storage.getAttemptCapture(op.resource.id);
  expect(capture.workspace.initial_state).toEqual({ kind: 'base_checkout', content_identity: capture.baseSha });
  expect(f.workspaces.prepareAttempt).toHaveBeenLastCalledWith(expect.objectContaining({ attemptId: op.resource.id, predecessorAttemptId: f.attemptId, inheritedBaseSha: null }));
  expect(f.storage.getAttempt(f.attemptId).result).toBe('delivered');
  expect(f.storage.getRounds(f.attemptId).entries).toHaveLength(1);
});
