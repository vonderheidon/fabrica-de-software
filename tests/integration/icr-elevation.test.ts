import { randomUUID } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import type { AuthorizeUpgrade, EffectView } from '#contracts';
import { publicationFixture, type PublicationFixture } from '../fixtures/publication.js';
import { CaptureError } from '../../apps/controller/src/modules/workspaces/index.js';

const fixtures: PublicationFixture[] = [];
afterEach(async () => { for (const f of fixtures.splice(0)) await f.close(); });
const effect = (f: PublicationFixture, kind: EffectView['kind']) => f.storage.getEffects(f.attemptId).find(e => e.kind === kind);
const implementation = (f: PublicationFixture) => f.storage.getResources(f.attemptId).entries.find(r => r.kind === 'implementation')!;
const login = { name: 'feat/login', sha: '1'.repeat(40) };
async function approvedIcr(options: Parameters<typeof publicationFixture>[3] = {}) {
  const f = await publicationFixture(true, 'icr', true, options); fixtures.push(f);
  await f.implement(); await f.approve();
  expect(f.status()).toMatchObject({ phase: 'finished', result: 'delivered' });
  return f;
}
function elevation(f: PublicationFixture, targetMode: 'commit' | 'pr', deliveryBranch?: AuthorizeUpgrade['deliveryBranch']): AuthorizeUpgrade {
  const summary = f.storage.getPublicationSummary(f.attemptId);
  return { deliveryId: f.status().deliveryId!, currentMode: summary.mode, targetMode, authorized: true,
    authorizedAdditionalEffectsHash: summary.upgrades!.find(u => u.targetMode === targetMode)!.summaryHash, ...(deliveryBranch ? { deliveryBranch } : {}) };
}
async function removeEnvironment(f: PublicationFixture) {
  const plan = await f.pipeline.getRemovalPlan(f.attemptId, implementation(f).id);
  await f.pipeline.removeResource(f.attemptId, implementation(f).id, { planHash: plan.view.planHash, confirmed: true }, { operationId: randomUUID(), expectedRevision: plan.etag });
  await f.pipeline.drain();
  expect(implementation(f).removed).toBe(true);
}

it('offers the elevation dialog defaults: the project Branch de entrega, the suggested name and the base branch, PR forcing a branch nova', async () => {
  const f = await approvedIcr({ deliveryBranch: { kind: 'existing' } });
  const upgrades = f.storage.getPublicationSummary(f.attemptId).upgrades!;
  expect(upgrades.find(u => u.targetMode === 'commit')).toMatchObject({ deliveryBranch: { kind: 'existing' }, suggestedBranch: 'feat/17-executable-issue', baseBranch: 'main' });
  expect(upgrades.find(u => u.targetMode === 'pr')).toMatchObject({ deliveryBranch: { kind: 'new' }, suggestedBranch: 'feat/17-executable-issue' });
});

it('elevates an ICR to Commit on the branch em checkout read when the elevation is authorized, without a new review', async () => {
  const f = await approvedIcr({ checkout: login });
  const reviews = f.storage.getRounds(f.attemptId).entries.length;
  await f.pipeline.authorizePublicationUpgrade(f.attemptId, elevation(f, 'commit', { kind: 'existing' }), f.context()); await f.pipeline.drain();
  expect(f.workspaces.inspectDeliveryTarget).toHaveBeenCalledWith(expect.anything(),
    expect.objectContaining({ baseBranch: 'feat/login', deliveryBranch: { kind: 'existing', name: 'feat/login' } }), expect.anything());
  expect(effect(f, 'local_commit')).toMatchObject({ state: 'confirmed', expectedIdentity: { branchRef: 'refs/heads/feat/login', branchKind: 'existing' } });
  expect(f.storage.getPublicationSummary(f.attemptId)).toMatchObject({ mode: 'commit', localState: 'completed' });
  expect(f.storage.getRounds(f.attemptId).entries).toHaveLength(reviews);
});

it('elevates an ICR to PR on a typed branch nova after Remover ambiente, publishing the approved version from the retained history', async () => {
  const f = await approvedIcr();
  await removeEnvironment(f);
  const pr = f.storage.getPublicationSummary(f.attemptId).upgrades!.find(u => u.targetMode === 'pr')!;
  expect(pr.capability).toEqual({ available: true });
  await f.pipeline.authorizePublicationUpgrade(f.attemptId, elevation(f, 'pr', { kind: 'new', name: 'feat/login' }), f.context()); await f.pipeline.drain();
  const deliveryId = f.status().deliveryId!;
  expect(f.workspaces.inspectDeliveryTarget).toHaveBeenCalledWith(expect.anything(),
    expect.objectContaining({ approvedRef: f.storage.getDelivery(deliveryId).delivery.gitRef, deliveryBranch: { kind: 'new', name: 'feat/login', name_origin: 'typed', suggested_name: 'feat/17-executable-issue' } }), expect.anything());
  expect(effect(f, 'local_commit')).toMatchObject({ state: 'confirmed', expectedIdentity: { branchRef: 'refs/heads/feat/login', branchKind: 'new' } });
  expect(effect(f, 'pull_request')?.state).toBe('confirmed');
  expect(f.db.prepare('SELECT json_extract(delivery_branch_json,\'$.name\') AS name FROM publication_upgrades WHERE attempt_id=?').get(f.attemptId)).toEqual({ name: 'feat/login' });
});

it('moves a suggested branch nova in use to the next free suffix', async () => {
  const f = await approvedIcr({ folderBranches: ['main', 'feat/17-executable-issue'] });
  await f.pipeline.authorizePublicationUpgrade(f.attemptId, elevation(f, 'commit', { kind: 'new' }), f.context()); await f.pipeline.drain();
  expect(effect(f, 'local_commit')).toMatchObject({ state: 'confirmed', expectedIdentity: { branchRef: 'refs/heads/feat/17-executable-issue-2' } });
});

it.each([
  ['DELIVERY_BRANCH_PR_REQUIRES_NEW', 'pr', { kind: 'existing' }],
  ['DELIVERY_BRANCH_EXISTS', 'commit', { kind: 'new', name: 'Feat/Login' }],
  ['DELIVERY_BRANCH_INVALID', 'commit', { kind: 'new', name: 'bad..name' }],
] as const)('refuses %s before recording any elevation', async (code, targetMode, deliveryBranch) => {
  const f = await approvedIcr({ folderBranches: ['main', 'feat/login'] });
  await expect(f.pipeline.authorizePublicationUpgrade(f.attemptId, elevation(f, targetMode, deliveryBranch), f.context())).rejects.toMatchObject({ code });
  expect(f.db.prepare('SELECT count(*) AS n FROM publication_upgrades').get()).toEqual({ n: 0 });
  expect(effect(f, 'local_commit')).toBeUndefined();
});

it('takes an elevation whose base advanced to the existing integration round', async () => {
  const f = await approvedIcr();
  await removeEnvironment(f);
  const original = f.status().deliveryId!;
  f.workspaces.inspectDeliveryTarget.mockRejectedValueOnce(new CaptureError('DELIVERY_BASE_CHANGED'));
  f.workspaces.inspectIntegrationTarget.mockImplementationOnce(async localPath => ({ localPath, baseSha: '3'.repeat(40), rootIdentity: 'controlled-target' }));
  await f.pipeline.authorizePublicationUpgrade(f.attemptId, elevation(f, 'commit'), f.context()); await f.pipeline.drain();
  expect(f.status()).toMatchObject({ round: 2, phase: 'implementing', result: null });
  await f.implement(); expect(f.status().deliveryId).not.toBe(original);
  await f.approve();
  expect(f.status()).toMatchObject({ round: 2, result: 'delivered' });
  expect(effect(f, 'local_commit')).toMatchObject({ state: 'confirmed', expectedIdentity: { parentSha: '3'.repeat(40) } });
});
