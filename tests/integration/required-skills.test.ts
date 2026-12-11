import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ImplementerResult, ReviewerResult } from '#contracts';
import { createRequiredSkills, requiredSkillNames, type RequiredSkills } from '../../apps/controller/src/modules/tools/index.js';
import { digest } from '../../apps/controller/src/modules/execution/roles.js';
import { attemptBase, composeAttemptFixture, type AttemptFixture } from '../fixtures/attempt.js';
import { completeSkills } from '../fixtures/composition.js';

const fixtures: AttemptFixture[] = [];
const directories: string[] = [];
afterEach(async () => {
  for (const f of fixtures.splice(0)) await f.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function createPluginFixture(contents: Partial<Record<string, string>> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'required-skills-integration-'));
  directories.push(root);
  const installPath = join(root, 'cache', 'plugins', 'mattpocock___mattpocock-skills___1.3.2');
  for (const skill of requiredSkillNames()) {
    const folder = join(installPath, 'skills', skill === 'grilling' ? 'productivity' : 'engineering', skill);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'SKILL.md'), contents[skill] ?? `---\nname: ${skill}\n---\n\n# ${skill}\n`, 'utf8');
  }
  writeFileSync(join(root, 'installed_plugins.json'), JSON.stringify({
    version: 2,
    plugins: { 'mattpocock-skills@mattpocock': [{ scope: 'user', installPath, version: '1.3.2' }] },
  }), 'utf8');
  return { root, installPath, skills: createRequiredSkills({ pluginsDirectory: root }) };
}

const recovery = 'Faltam skills do plugin mattpocock-skills: tdd. Reinicie a Fábrica digitando fabrica no Terminal-âncora.';
const missingTdd: RequiredSkills = {
  check: async () => ({ state: 'missing', list_version: 1, missing: ['tdd'], recovery }),
  readSkill: async () => null,
};
const complete = completeSkills();

async function fixture(skills: RequiredSkills) {
  const f = await composeAttemptFixture(attemptBase(process.cwd()), { ports: { skills } });
  fixtures.push(f);
  return f;
}

describe('required skills block the launch of agents', () => {
  it('AC-4: the panel observation lists the missing skill and the way to fix it', async () => {
    const f = await fixture(missingTdd);
    const options = await f.composition.modules.projects.getToolOptions();
    expect(options.skills).toEqual({ state: 'missing', list_version: 1, missing: ['tdd'], recovery });
  });

  it('AC-4: Executar is refused with the missing skill as the reason, before any workspace or agent', async () => {
    const f = await fixture(missingTdd);
    const command = await f.prepare();
    await expect(f.pipeline.startAttempt(command.body, command.context)).rejects.toMatchObject({ statusCode: 409, code: 'REQUIRED_SKILLS_MISSING',
      message: expect.stringContaining('tdd'), details: { recovery: expect.stringContaining('fabrica') } });
    expect(f.workspaces.prepareAttempt).not.toHaveBeenCalled();
    expect(f.execution.startPassage).not.toHaveBeenCalled();
    expect(f.db.prepare('SELECT count(*) AS n FROM attempts').get()).toEqual({ n: 0 });
  });

  it('AC-5: with every skill present the attempt starts as before', async () => {
    const f = await fixture(complete);
    const command = await f.prepare();
    const operation = await f.pipeline.startAttempt(command.body, command.context);
    await f.pipeline.drain();
    expect(f.storage.getAttempt(operation.resource.id)).toMatchObject({ result: null, phase: 'implementing' });
    expect((await f.composition.modules.projects.getToolOptions()).skills).toEqual({ state: 'complete', list_version: 1, missing: [], recovery: null });
  });

  it('AC-1: passage instructions include SKILL.md read from plugin and missing skill blocks the passage', async () => {
    const tddText = '---\nname: tdd\n---\n\n# TDD Skill\n\nRed before green from plugin.\n';
    const reviewText = '---\nname: code-review\n---\n\n# Code Review Skill\n\nStandards axis from plugin.\n';
    const plugin = createPluginFixture({ tdd: tddText, 'code-review': reviewText });
    const f = await fixture(plugin.skills);
    Object.assign(f.workspaces, {
      captureDelivery: vi.fn(async (input: { deliveryId: string }) => ({
        gitRef: `refs/factory/deliveries/${input.deliveryId}`,
        contentIdentity: digest(input).slice(0, 40),
        commitSha: digest({ commit: input }).slice(0, 40),
        hasDelta: false,
        warnings: [],
      })),
      materializeReview: vi.fn(async () => f.directory),
      getDeliveryDiff: vi.fn(async () => ({ entries: [], nextCursor: null, hasMore: false })),
    });

    const command = await f.prepare();
    const operation = await f.pipeline.startAttempt(command.body, command.context);
    await f.pipeline.drain();

    const implRequest = vi.mocked(f.execution.startPassage).mock.calls[0]![0];
    const implTask = JSON.parse(implRequest.task) as { skill?: { name: string; content: string; sha256: string }; resultSubmission: { tddProofs: string } };
    expect(implTask.skill).toMatchObject({
      name: 'tdd',
      content: tddText,
      sha256: createHash('sha256').update(tddText, 'utf8').digest('hex'),
    });
    expect(implTask.resultSubmission.tddProofs).not.toContain('skill://tdd');
    expect(implRequest.skillResource).toMatchObject({
      name: 'tdd',
      plugin: 'mattpocock-skills',
      sha256: createHash('sha256').update(tddText, 'utf8').digest('hex'),
    });
    expect(f.persistence.getPassage({ passageId: implRequest.binding.passageId }).skillResource).toEqual(implRequest.skillResource);

    const implResult: ImplementerResult = {
      formatVersion: 1,
      summary: 'Implemented',
      writesStopped: true,
      additionalChangesJustification: null,
      criteria: ['ac-1', 'ac-2'].map(criterionId => ({ criterionId, verdict: 'passed', evidence: ['ok'] })),
      checks: [],
      tddProofs: ['ac-1', 'ac-2'].map(criterionId => ({ criterionId, kind: 'tdd', testCommand: 'npx vitest run', redOutput: 'FAIL', greenOutput: 'PASS' })),
    };
    f.persistence.acceptResult({ binding: implRequest.binding, result: implResult, sha256: digest(implResult) });
    await f.pipeline.drain();

    const reviewRequest = vi.mocked(f.execution.startPassage).mock.calls[1]![0];
    const reviewTask = JSON.parse(reviewRequest.task) as { skill?: { name: string; content: string; sha256: string }; resultSubmission: { standards: string } };
    expect(reviewTask.skill).toMatchObject({
      name: 'code-review',
      content: reviewText,
      sha256: createHash('sha256').update(reviewText, 'utf8').digest('hex'),
    });
    expect(reviewTask.resultSubmission.standards).not.toContain('skill://code-review');
    expect(reviewTask.resultSubmission.standards).toContain('testCommand');
    expect(reviewRequest.skillResource).toMatchObject({
      name: 'code-review',
      plugin: 'mattpocock-skills',
      sha256: createHash('sha256').update(reviewText, 'utf8').digest('hex'),
    });

    // If the tdd SKILL.md becomes unreadable before a correction passage, the passage does not start.
    const review = f.storage.getReview(f.storage.getAttempt(operation.resource.id).deliveryId!)!;
    f.storage.recordReviewIntegrity({ ...reviewRequest.binding, passageId: review.passageId, role: 'reviewer' }, true);
    const rejectedReview: ReviewerResult = {
      formatVersion: 1,
      summary: 'Needs fix',
      verdict: 'rejected',
      standardsAssessment: { checkedRules: ['AGENTS.md'], findings: [] },
      tddProofReview: { verdict: 'insufficient', notes: 'Need fix.' },
      assessments: [],
      disputeResponses: [],
      commandRepetitions: [],
      criteria: ['ac-1', 'ac-2'].map(criterionId => ({ criterionId, verdict: 'failed', evidence: ['Needs fix'] })),
      findings: [{ key: 'f1', criterionIds: ['ac-1'], category: 'correctness', problem: 'Fix', evidence: ['obs'], expectedResult: 'fixed', blocking: true, priority: 'high', originFindingId: null }],
      resolutions: [],
    };
    unlinkSync(join(plugin.installPath, 'skills', 'engineering', 'tdd', 'SKILL.md'));
    const continueCallsBefore = vi.mocked(f.execution.continuePassage).mock.calls.length;
    f.persistence.acceptResult({ binding: { ...reviewRequest.binding, passageId: review.passageId, role: 'reviewer' }, result: rejectedReview, sha256: digest(rejectedReview) });
    await f.pipeline.drain();
    expect(vi.mocked(f.execution.continuePassage).mock.calls.length).toBe(continueCallsBefore);
    expect(f.storage.getAttempt(operation.resource.id)).toMatchObject({ suspension: 'DISPATCH_FAILED', diagnostic: 'REQUIRED_SKILLS_MISSING' });
  });
});
