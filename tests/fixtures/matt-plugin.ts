import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** The three seed templates of `/setup-matt-pocock-skills`, by their file names in the plugin. Distinct from any file of this repository, so a copy from anywhere else is caught. */
export const mattTemplates = {
  'issue-tracker-github.md': '# Issue tracker: GitHub (fixture)\n\nIssues live in GitHub Issues.\n\n## Wayfinding operations\n\nUse `gh issue view`.\n',
  'triage-labels.md': '# Triage labels (fixture)\n\n| Label | Role |\n| --- | --- |\n| `needs-triage` | new |\n',
  'domain.md': '# Domain docs (fixture)\n\nSingle-context: one `GLOSSARY.md` and `docs/adr/` at the root.\n',
} as const;

/**
 * A plugins directory of the OMP user scope with `mattpocock-skills` installed and the setup skill folder holding `templates`.
 * `registered: false` leaves the plugin out of `installed_plugins.json`.
 */
export function fakeMattPlugin(parent: string, options: { templates?: Partial<Record<keyof typeof mattTemplates, string>>; registered?: boolean } = {}): string {
  const root = mkdtempSync(join(parent, 'plugins-'));
  const installPath = join(root, 'cache', 'plugins', 'mattpocock___mattpocock-skills___1.3.2');
  const folder = join(installPath, 'skills', 'engineering', 'setup-matt-pocock-skills');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'SKILL.md'), '---\nname: setup-matt-pocock-skills\n---\n');
  for (const [name, content] of Object.entries({ ...mattTemplates, ...options.templates })) writeFileSync(join(folder, name), content);
  if (options.registered !== false) {
    writeFileSync(join(root, 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'mattpocock-skills@mattpocock': [{ scope: 'user', installPath, version: '1.3.2' }] } }));
  }
  return root;
}

/** Where `fakeMattPlugin` put the seed template `name`, for tests that change or remove it. */
export function mattTemplatePath(pluginsDirectory: string, name: keyof typeof mattTemplates): string {
  return join(pluginsDirectory, 'cache', 'plugins', 'mattpocock___mattpocock-skills___1.3.2', 'skills', 'engineering', 'setup-matt-pocock-skills', name);
}
