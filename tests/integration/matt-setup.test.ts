import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { applyMattSetup, applyMattSetupToDirectory, loadSetupTemplates, setupLabels } from '../../apps/controller/src/modules/projects/matt-setup.js';
import { placeOf } from '../../apps/controller/src/modules/board/flow.js';
import { fakeMattPlugin, mattTemplates } from '../fixtures/matt-plugin.js';

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });
function temporary(): string {
  const cache = resolve('.cache'); mkdirSync(cache, { recursive: true });
  const directory = mkdtempSync(join(cache, 'matt-setup-')); directories.push(directory); return directory;
}
const docs = (files: readonly { path: string; content: string }[]) => files.filter(file => file.path.startsWith('docs/agents/'));

describe('setup of the Matt Pocock skills with the default answers', () => {
  it('AC-1: the docs/agents files are the plugin templates, byte for byte', async () => {
    const templates = await loadSetupTemplates(fakeMattPlugin(temporary()));
    const { files } = applyMattSetup([{ path: 'README.md', content: 'x' }], templates);
    expect(docs(files)).toEqual([
      { path: 'docs/agents/domain.md', content: mattTemplates['domain.md'] },
      { path: 'docs/agents/issue-tracker.md', content: mattTemplates['issue-tracker-github.md'] },
      { path: 'docs/agents/triage-labels.md', content: mattTemplates['triage-labels.md'] },
    ]);
  });

  it('AC-1: a plugin that is not installed, or lacks a template, is an explicit failure and never a fallback copy', async () => {
    await expect(loadSetupTemplates(fakeMattPlugin(temporary(), { registered: false }))).rejects.toMatchObject({ code: 'SETUP_TEMPLATES_UNAVAILABLE' });
    await expect(loadSetupTemplates(join(temporary(), 'nothing'))).rejects.toMatchObject({ code: 'SETUP_TEMPLATES_UNAVAILABLE' });
    await expect(loadSetupTemplates(fakeMattPlugin(temporary(), { templates: { 'domain.md': '  \n' } }))).rejects.toMatchObject({ code: 'SETUP_TEMPLATES_UNAVAILABLE' });
  });

  it('AC-2: with a CLAUDE.md the Agent skills block goes into it and AGENTS.md is not created', async () => {
    const templates = await loadSetupTemplates(fakeMattPlugin(temporary()));
    const { files, instructionFile } = applyMattSetup([{ path: 'CLAUDE.md', content: '# Projeto\n\nRegras minhas.\n' }], templates);
    expect(instructionFile).toBe('CLAUDE.md');
    const claude = files.find(file => file.path === 'CLAUDE.md')!.content;
    expect(claude.startsWith('# Projeto\n\nRegras minhas.\n')).toBe(true);
    expect(claude).toMatch(/^## Agent skills$/m);
    for (const doc of ['issue-tracker', 'triage-labels', 'domain']) expect(claude).toContain(`docs/agents/${doc}.md`);
    expect(files.some(file => file.path === 'AGENTS.md')).toBe(false);
  });

  it('AC-2: without a CLAUDE.md the block goes into AGENTS.md, created when absent', async () => {
    const templates = await loadSetupTemplates(fakeMattPlugin(temporary()));
    const created = applyMattSetup([], templates);
    expect(created.instructionFile).toBe('AGENTS.md');
    expect(created.files.find(file => file.path === 'AGENTS.md')!.content).toMatch(/^## Agent skills$/m);
    const existing = applyMattSetup([{ path: 'AGENTS.md', content: '# Regras\n' }], templates);
    expect(existing.files.find(file => file.path === 'AGENTS.md')!.content.startsWith('# Regras\n')).toBe(true);
    expect(existing.files.some(file => file.path === 'CLAUDE.md')).toBe(false);
  });

  it('AC-2: running again updates the block in place, without duplicating it or touching the rest of the file', async () => {
    const templates = await loadSetupTemplates(fakeMattPlugin(temporary()));
    const original = '# Projeto\n\nAntes.\n\n## Agent skills\n\n### Domain docs\n\nMinha nota própria.\n\n## Depois\n\nFim.\n';
    const once = applyMattSetup([{ path: 'CLAUDE.md', content: original }], templates).files;
    const twice = applyMattSetup(once, templates).files;
    const claude = twice.find(file => file.path === 'CLAUDE.md')!.content;
    expect(claude).toBe(once.find(file => file.path === 'CLAUDE.md')!.content);
    expect(claude.match(/^## Agent skills$/gm)).toHaveLength(1);
    expect(claude).toContain('Minha nota própria.');
    expect(claude.startsWith('# Projeto\n\nAntes.\n\n## Agent skills')).toBe(true);
    expect(claude.endsWith('## Depois\n\nFim.\n')).toBe(true);
  });

  it('AC-3: docs/agents files that already exist are kept as they are, the missing ones are added', async () => {
    const templates = await loadSetupTemplates(fakeMattPlugin(temporary()));
    const { files } = applyMattSetup([{ path: 'docs/agents/domain.md', content: 'Meu domínio.\n' }], templates);
    expect(files.find(file => file.path === 'docs/agents/domain.md')!.content).toBe('Meu domínio.\n');
    expect(files.find(file => file.path === 'docs/agents/issue-tracker.md')!.content).toBe(mattTemplates['issue-tracker-github.md']);
  });

  it('AC-3: in a repository on disk only the missing files are written and the existing ones keep their bytes', async () => {
    const templates = await loadSetupTemplates(fakeMattPlugin(temporary()));
    const repository = temporary(); mkdirSync(join(repository, 'docs', 'agents'), { recursive: true });
    writeFileSync(join(repository, 'docs', 'agents', 'triage-labels.md'), 'Rótulos do meu time.\n');
    writeFileSync(join(repository, 'CLAUDE.md'), '# Meu projeto\n');
    const { written } = await applyMattSetupToDirectory(repository, templates);
    expect(written.sort()).toEqual(['.github/workflows/check-ready-for-agent.yaml', 'CLAUDE.md', 'docs/agents/domain.md', 'docs/agents/issue-tracker.md']);
    expect(readFileSync(join(repository, 'docs', 'agents', 'triage-labels.md'), 'utf8')).toBe('Rótulos do meu time.\n');
    expect(readFileSync(join(repository, 'docs', 'agents', 'issue-tracker.md'), 'utf8')).toBe(mattTemplates['issue-tracker-github.md']);
    expect(existsSync(join(repository, 'AGENTS.md'))).toBe(false);
    expect((await applyMattSetupToDirectory(repository, templates)).written).toEqual([]);
  });

  it('AC-1: the setup adds the workflow that calls the format Action of the Fábrica, from the distributed template', async () => {
    const templates = await loadSetupTemplates(fakeMattPlugin(temporary()));
    const workflow = applyMattSetup([], templates).files.find(file => file.path === '.github/workflows/check-ready-for-agent.yaml');
    expect(workflow?.content).toBe(readFileSync(resolve('resources/templates/check-ready-for-agent.yaml'), 'utf8'));
    expect(workflow?.content).toContain('uses: vonderheidon/fabrica-de-software/.github/actions/check-ready-for-agent@main');
  });

  it('AC-2: running the setup again does not duplicate the workflow', async () => {
    const templates = await loadSetupTemplates(fakeMattPlugin(temporary()));
    const once = applyMattSetup([], templates).files;
    const twice = applyMattSetup(once, templates).files;
    expect(twice.filter(file => file.path.endsWith('check-ready-for-agent.yaml'))).toHaveLength(1);
    expect(twice).toEqual(once);
  });

  it('AC-3: an existing workflow, whatever it holds, is never overwritten', async () => {
    const templates = await loadSetupTemplates(fakeMattPlugin(temporary()));
    const edited = '# editado à mão\nname: meu\n';
    const { files } = applyMattSetup([{ path: '.github/workflows/check-ready-for-agent.yaml', content: edited }], templates);
    expect(files.find(file => file.path === '.github/workflows/check-ready-for-agent.yaml')!.content).toBe(edited);
    const repository = temporary(); mkdirSync(join(repository, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(repository, '.github', 'workflows', 'check-ready-for-agent.yaml'), '');
    await applyMattSetupToDirectory(repository, templates);
    expect(readFileSync(join(repository, '.github', 'workflows', 'check-ready-for-agent.yaml'), 'utf8')).toBe('');
  });

  it('AC-4: the labels to create are the five of triage and the five of the wayfinder', () => {
    expect([...setupLabels.map(label => label.name)].sort()).toEqual([
      'needs-info', 'needs-triage', 'ready-for-agent', 'ready-for-human', 'wayfinder:grilling', 'wayfinder:map', 'wayfinder:prototype', 'wayfinder:research', 'wayfinder:task', 'wontfix',
    ]);
  });

  it('every label the setup creates is one the Board reads: a state label puts the issue in its place, a wayfinder label in a map', () => {
    for (const { name } of setupLabels) {
      const place = placeOf([name]);
      expect(place, name).not.toEqual({ lane: 'triage', triage: { reason: 'unlabeled', labels: [] } });
    }
    expect(placeOf(['ready-for-agent'])).toEqual({ lane: 'pipeline', human: false });
    expect(placeOf(['wayfinder:map'])).toEqual({ lane: 'maps' });
    expect(placeOf(['wayfinder:task'])).toEqual({ lane: 'inmap' });
  });
});
