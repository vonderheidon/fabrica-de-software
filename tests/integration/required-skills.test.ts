import { afterEach, describe, expect, it } from 'vitest';
import type { RequiredSkills } from '../../apps/controller/src/modules/tools/index.js';
import { attemptBase, composeAttemptFixture, type AttemptFixture } from '../fixtures/attempt.js';
import { completeSkills } from '../fixtures/composition.js';

const fixtures: AttemptFixture[] = [];
afterEach(async () => { for (const f of fixtures.splice(0)) await f.close(); });

const recovery = 'Faltam skills do plugin mattpocock-skills: tdd. Reinicie a Fábrica digitando fabrica no Terminal-âncora.';
const missingTdd: RequiredSkills = { check: async () => ({ state: 'missing', list_version: 1, missing: ['tdd'], recovery }) };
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
});
