import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRequiredSkills, requiredSkillNames } from './index.js';

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

/** A plugins directory of the OMP user scope with the plugin installed and only `skills` present in it. */
function pluginsDirectory(skills: readonly string[], options: { registered?: boolean } = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'skills-'));
  directories.push(root);
  const installPath = join(root, 'cache', 'plugins', 'mattpocock___mattpocock-skills___1.3.2');
  for (const skill of skills) {
    const folder = join(installPath, 'skills', skill === 'grilling' ? 'productivity' : 'engineering', skill);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'SKILL.md'), `---\nname: ${skill}\n---\n`);
  }
  if (options.registered !== false) {
    writeFileSync(join(root, 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'mattpocock-skills@mattpocock': [{ scope: 'user', installPath, version: '1.3.2' }] } }));
  }
  return root;
}

describe('required skills of the mattpocock-skills plugin', () => {
  it('AC-4: the versioned list holds the eleven skills the roles call by name', () => {
    expect([...requiredSkillNames()].sort()).toEqual(['ask-matt', 'code-review', 'domain-modeling', 'grill-with-docs', 'grilling', 'setup-matt-pocock-skills', 'tdd', 'to-spec', 'to-tickets', 'triage', 'wayfinder']);
  });

  it('AC-4: names the missing skill and says how to fix it', async () => {
    const present = requiredSkillNames().filter(name => name !== 'tdd');
    const report = await createRequiredSkills({ pluginsDirectory: pluginsDirectory(present) }).check();
    expect(report).toMatchObject({ state: 'missing', missing: ['tdd'] });
    expect(report.recovery).toContain('tdd');
    expect(report.recovery).toContain('fabrica');
  });

  it('AC-4: reports every skill as missing when the plugin is not installed', async () => {
    const report = await createRequiredSkills({ pluginsDirectory: pluginsDirectory([], { registered: false }) }).check();
    expect(report.state).toBe('missing');
    expect(report.missing).toEqual(requiredSkillNames());
  });

  it('AC-5: reports the list complete when every required skill is present', async () => {
    const report = await createRequiredSkills({ pluginsDirectory: pluginsDirectory(requiredSkillNames()) }).check();
    expect(report).toEqual({ state: 'complete', list_version: 1, missing: [], recovery: null });
  });

  it('AC-4: reads the skills again on every check, so an update by the operator is seen without a restart', async () => {
    const directory = pluginsDirectory(requiredSkillNames().filter(name => name !== 'wayfinder'));
    const skills = createRequiredSkills({ pluginsDirectory: directory });
    expect((await skills.check()).missing).toEqual(['wayfinder']);
    const folder = join(directory, 'cache', 'plugins', 'mattpocock___mattpocock-skills___1.3.2', 'skills', 'engineering', 'wayfinder');
    mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, 'SKILL.md'), '---\nname: wayfinder\n---\n');
    expect((await skills.check()).state).toBe('complete');
  });

  it('reads SKILL.md content and sha256 from the installed plugin, returning null when missing or empty', async () => {
    const directory = pluginsDirectory(requiredSkillNames());
    const tddPath = join(directory, 'cache', 'plugins', 'mattpocock___mattpocock-skills___1.3.2', 'skills', 'engineering', 'tdd', 'SKILL.md');
    const tddContent = '# Test-Driven Development\n\nWrite failing test first.\n';
    writeFileSync(tddPath, tddContent, 'utf8');
    const skills = createRequiredSkills({ pluginsDirectory: directory });

    const loaded = await skills.readSkill('tdd');
    expect(loaded).toEqual({
      name: 'tdd',
      plugin: 'mattpocock-skills',
      path: 'skills/engineering/tdd/SKILL.md',
      content: tddContent,
      sha256: createHash('sha256').update(tddContent, 'utf8').digest('hex'),
    });

    const updated = '# Test-Driven Development\n\nUpdated rule.\n';
    writeFileSync(tddPath, updated, 'utf8');
    expect(await skills.readSkill('tdd')).toMatchObject({
      content: updated,
      sha256: createHash('sha256').update(updated, 'utf8').digest('hex'),
    });

    writeFileSync(tddPath, '   \n', 'utf8');
    expect(await skills.readSkill('tdd')).toBeNull();
    expect(await skills.readSkill('unknown-skill')).toBeNull();
    expect(await createRequiredSkills({ pluginsDirectory: pluginsDirectory([], { registered: false }) }).readSkill('tdd')).toBeNull();
  });
});
