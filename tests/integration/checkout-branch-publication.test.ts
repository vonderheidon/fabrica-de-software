import { afterEach, expect, it } from 'vitest';
import type { EffectView } from '#contracts';
import { publicationFixture, type PublicationFixture } from '../fixtures/publication.js';
import { attemptFixture, type AttemptFixture } from '../fixtures/attempt.js';
import { CaptureError } from '../../apps/controller/src/modules/workspaces/index.js';

const fixtures: Array<PublicationFixture | AttemptFixture> = [];
afterEach(async () => { for (const f of fixtures.splice(0)) await f.close(); });
const effect = (f: PublicationFixture,kind: EffectView['kind']) => f.storage.getEffects(f.attemptId).find(e => e.kind === kind)!;
const tip = '1'.repeat(40);
const login = { name: 'feat/login', sha: tip };

it('records the branch em checkout and its tip in the Preparar and starts the attempt from that tip, not from the base branch', async () => {
  const f = await publicationFixture(true,'commit',true,{ deliveryBranch:{ kind:'existing' },checkout:login }); fixtures.push(f);
  const capture = f.storage.getAttemptCapture(f.attemptId);
  expect(capture.configuration.delivery_branch).toEqual({ kind:'existing',name:'feat/login' });
  expect(capture.baseSha).toBe(tip);
  expect(capture.configuration.configuration.base_branch).toBe('main');
  expect(f.workspaces.inspectOrigin).toHaveBeenCalledWith(expect.objectContaining({ baseBranch:'feat/login' }));
  expect(f.workspaces.prepareAttempt).toHaveBeenCalledWith(expect.objectContaining({ baseSha:tip }));
  await f.implement(); await f.approve();
  expect(f.status()).toMatchObject({ phase:'finished',result:'delivered' });
  expect(f.workspaces.inspectDeliveryTarget).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({ baseBranch:'feat/login',baseSha:tip }),expect.anything());
  expect(effect(f,'local_commit')).toMatchObject({ state:'confirmed',expectedIdentity:{ branchRef:'refs/heads/feat/login',branchKind:'existing',parentSha:tip } });
});

it('uses the branch em checkout read when a queue-style attempt starts with the project default', async () => {
  const f = await publicationFixture(true,'commit',true,{ deliveryBranch:{ kind:'existing' },checkout:{ name:'feat/other',sha:'2'.repeat(40) } }); fixtures.push(f);
  expect(f.storage.getAttemptCapture(f.attemptId)).toMatchObject({ baseSha:'2'.repeat(40),configuration:{ delivery_branch:{ kind:'existing',name:'feat/other' } } });
});

it('takes a base that advanced on the branch em checkout to the existing integration round', async () => {
  const f = await publicationFixture(true,'commit',true,{ deliveryBranch:{ kind:'existing' },checkout:login }); fixtures.push(f);
  await f.implement(); const original = f.status().deliveryId!;
  f.workspaces.inspectDeliveryTarget.mockRejectedValueOnce(new CaptureError('DELIVERY_BASE_CHANGED'));
  f.workspaces.inspectIntegrationTarget.mockImplementationOnce(async localPath => ({ localPath,baseSha:'3'.repeat(40),rootIdentity:'controlled-target' }));
  await f.approve();
  expect(f.workspaces.inspectIntegrationTarget).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({ baseBranch:'feat/login',baseSha:tip }));
  expect(f.status()).toMatchObject({ round:2,phase:'implementing',result:null });
  await f.implement(); expect(f.status().deliveryId).not.toBe(original);
  await f.approve();
  expect(f.status()).toMatchObject({ round:2,result:'delivered' });
  expect(effect(f,'local_commit')).toMatchObject({ state:'confirmed',expectedIdentity:{ branchRef:'refs/heads/feat/login',parentSha:'3'.repeat(40) } });
});

it.each([
  ['PROJECT_FOLDER_DETACHED_HEAD',{ clone:'same_repository' as const,checkout:{ kind:'detached' as const } }],
  ['PROJECT_FOLDER_INVALID',{ clone:'other_repository' as const,checkout:{ kind:'branch' as const,name:'main' } }],
  ['PROJECT_FOLDER_INVALID',{ clone:'not_clone' as const,checkout:null }],
])('does not start with %s, before any agent or workspace, in Commit and PR', async (code,state) => {
  for (const mode of ['commit','pr'] as const) {
    const f = await attemptFixture(); fixtures.push(f);
    f.workspaces.inspectProjectFolder.mockImplementation(async location => ({ location,repository:'test-org/repo',diagnostic:null,observed_at_ms:1,...state }));
    const prepared = await f.prepare(f.projectId,mode);
    expect(prepared.saved.view.preparation.prerequisites.map(item => item.code)).toContain(code);
    await expect(f.pipeline.startAttempt(prepared.body,prepared.context)).rejects.toMatchObject({ code });
    expect(f.workspaces.prepareAttempt).not.toHaveBeenCalled();
    expect(f.execution.startPassage).not.toHaveBeenCalled();
  }
});

it('does not read the Pasta do projeto in ICR', async () => {
  const f = await attemptFixture(); fixtures.push(f);
  f.workspaces.inspectProjectFolder.mockImplementation(async location => ({ location,repository:'test-org/repo',diagnostic:null,observed_at_ms:1,clone:'same_repository',checkout:{ kind:'detached' } }));
  const prepared = await f.prepare(f.projectId,'icr');
  expect(prepared.saved.view.preparation.prerequisites.map(item => item.code)).not.toContain('PROJECT_FOLDER_DETACHED_HEAD');
  expect(f.workspaces.inspectProjectFolder).not.toHaveBeenCalled();
});
