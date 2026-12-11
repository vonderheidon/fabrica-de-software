import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { OperationError } from '../storage/index.js';
import { installedPluginPaths } from '../tools/index.js';

/**
 * What `/setup-matt-pocock-skills` does with its default answers (GitHub, default labels, single-context), as one deterministic routine
 * (ADR-0003): the seed templates are copied from the installed plugin, never from the Fábrica.
 */
export interface SetupFile { path: string; content: string }
export interface SetupTemplates { issueTracker: string; triageLabels: string; domain: string }
export type InstructionFile = 'CLAUDE.md' | 'AGENTS.md';
export interface SetupLabel { name: string; color: string; description: string }

/** The five triage labels (the skill's default vocabulary) and the five of the wayfinder, which the Board and the Guia read. */
export const setupLabels: readonly SetupLabel[] = [
  { name: 'needs-triage', color: 'fbca04', description: 'Maintainer needs to evaluate this issue' },
  { name: 'needs-info', color: 'd876e3', description: 'Waiting on the reporter for more information' },
  { name: 'ready-for-agent', color: '0e8a16', description: 'Fully specified, ready for an AFK agent' },
  { name: 'ready-for-human', color: '1d76db', description: 'Requires human implementation' },
  { name: 'wontfix', color: 'ffffff', description: 'Will not be actioned' },
  { name: 'wayfinder:map', color: '5319e7', description: 'Wayfinder: map of the exploration' },
  { name: 'wayfinder:research', color: '5319e7', description: 'Wayfinder: research ticket' },
  { name: 'wayfinder:prototype', color: '5319e7', description: 'Wayfinder: prototype ticket' },
  { name: 'wayfinder:grilling', color: '5319e7', description: 'Wayfinder: decision to be grilled' },
  { name: 'wayfinder:task', color: '5319e7', description: 'Wayfinder: task ticket' },
];

const pluginFolder = ['skills', 'engineering', 'setup-matt-pocock-skills'];
const seeds = { issueTracker: 'issue-tracker-github.md', triageLabels: 'triage-labels.md', domain: 'domain.md' } as const;
const docPaths = { issueTracker: 'docs/agents/issue-tracker.md', triageLabels: 'docs/agents/triage-labels.md', domain: 'docs/agents/domain.md' } as const;
export const setupDocPaths = docPaths;
const unavailable = () => new OperationError(503, 'SETUP_TEMPLATES_UNAVAILABLE', 'The setup templates of the mattpocock-skills plugin are not installed. Restart the Fábrica with `fabrica` so it reinstalls the plugin.');

/** Reads the three seed templates from the installed `mattpocock-skills` plugin (the user plugins directory of OMP). */
export async function loadSetupTemplates(pluginsDirectory: string): Promise<SetupTemplates> {
  for (const installPath of await installedPluginPaths(pluginsDirectory)) {
    try {
      const read = async (name: string) => readFile(join(installPath, ...pluginFolder, name), 'utf8');
      const [issueTracker, triageLabels, domain] = await Promise.all([read(seeds.issueTracker), read(seeds.triageLabels), read(seeds.domain)]);
      if ([issueTracker, triageLabels, domain].every(content => content.trim())) return { issueTracker, triageLabels, domain };
    } catch { /* try the next install of the plugin */ }
  }
  throw unavailable();
}
export const setupTemplatesDigest = (templates: SetupTemplates): string =>
  createHash('sha256').update(JSON.stringify([templates.issueTracker, templates.triageLabels, templates.domain])).digest('hex');

interface Heading { level: number; title: string; start: number; end: number }
function headingsOf(content: string): Heading[] {
  const lines = content.split(/(?<=\n)/); const headings: Heading[] = [];
  let offset = 0; let fence: { marker: string; length: number } | undefined;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!; const text = line.replace(/\r?\n$/, '');
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(text);
    if (fence) {
      if (delimiter && delimiter[1]![0] === fence.marker && delimiter[1]!.length >= fence.length && !delimiter[2]!.trim()) fence = undefined;
    } else if (delimiter) fence = { marker: delimiter[1]![0]!, length: delimiter[1]!.length };
    else {
      const atx = /^ {0,3}(#{1,6})[ \t]+(.+?)\s*$/.exec(text);
      const underline = lines[index + 1]?.replace(/\r?\n$/, '');
      if (atx) headings.push({ level: atx[1]!.length, title: atx[2]!.replace(/[ \t]+#+[ \t]*$/, '').trim().toLowerCase(), start: offset, end: offset + line.length });
      else if (/^ {0,3}\S/.test(text) && underline !== undefined && /^ {0,3}(?:=+|-+)[ \t]*$/.test(underline)) {
        const next = lines[++index]!;
        headings.push({ level: underline.trim()[0] === '=' ? 1 : 2, title: text.trim().toLowerCase(), start: offset, end: offset + line.length + next.length });
        offset += next.length;
      }
    }
    offset += line.length;
  }
  return headings;
}

const subsections = [
  { heading: 'Issue tracker', doc: docPaths.issueTracker, summary: 'Issues no GitHub, via `gh`.' },
  { heading: 'Triage labels', doc: docPaths.triageLabels, summary: 'Rótulos padrão: needs-triage, needs-info, ready-for-agent, ready-for-human, wontfix.' },
  { heading: 'Domain docs', doc: docPaths.domain, summary: 'Single-context: `GLOSSARY.md` + `docs/adr/` na raiz.' },
] as const;

/** Inserts or updates the `## Agent skills` block: what is already in it, and everything around it, stays as the user left it. */
function withAgentSkillsBlock(content: string): string {
  const found = headingsOf(content).filter(heading => heading.level === 2 && heading.title === 'agent skills');
  if (found.length > 1) throw new OperationError(400, 'TEMPLATE_INVALID', 'Agent skills sections must be unique.');
  if (found.length === 0) content = `${content ? `${content.trimEnd()}\n\n` : ''}## Agent skills\n`;
  const all = headingsOf(content);
  const start = all.find(heading => heading.level === 2 && heading.title === 'agent skills')!.start;
  const end = all.find(heading => heading.start > start && heading.level <= 2)?.start ?? content.length;
  let section = content.slice(start, end);
  for (const { heading, doc, summary } of subsections) {
    const inside = headingsOf(section);
    const matches = inside.filter(candidate => candidate.level === 3 && candidate.title === heading.toLowerCase());
    if (matches.length > 1) throw new OperationError(400, 'TEMPLATE_INVALID', 'Engineering instruction subsections must be unique.');
    const existing = matches[0];
    const pointer = `${summary} See \`${doc}\`.`;
    if (!existing) { section += `${section.endsWith('\n') ? '' : '\n'}\n### ${heading}\n\n${pointer}\n`; continue; }
    const bodyEnd = inside.find(candidate => candidate.start > existing.start && candidate.level <= 3)?.start ?? section.length;
    if (section.slice(existing.end, bodyEnd).includes(`\`${doc}\``)) continue;
    section = `${section.slice(0, existing.end)}\n${pointer}\n${section.slice(existing.end)}`;
  }
  return content.slice(0, start) + section + content.slice(end);
}

/**
 * The complete set of files after the setup: `files` plus the `docs/agents/*.md` still missing (an existing one is never overwritten) and the
 * `## Agent skills` block in `CLAUDE.md` when it exists, otherwise in `AGENTS.md`, which is created when neither exists.
 * Sorted by path; `files` itself is not changed.
 */
export function applyMattSetup(files: readonly SetupFile[], templates: SetupTemplates): { files: SetupFile[]; instructionFile: InstructionFile } {
  const result = files.map(file => ({ ...file }));
  for (const wanted of ['CLAUDE.md', 'AGENTS.md']) {
    if (result.some(file => file.path.toLowerCase() === wanted.toLowerCase() && file.path !== wanted)) throw new OperationError(400, 'TEMPLATE_INVALID', `The instructions filename must be ${wanted}.`);
  }
  const instructionFile: InstructionFile = result.some(file => file.path === 'CLAUDE.md') ? 'CLAUDE.md' : 'AGENTS.md';
  const instructions = result.find(file => file.path === instructionFile);
  if (instructions) instructions.content = withAgentSkillsBlock(instructions.content); else result.push({ path: instructionFile, content: withAgentSkillsBlock('') });
  for (const key of ['issueTracker', 'triageLabels', 'domain'] as const) {
    if (!result.some(file => file.path.toLowerCase() === docPaths[key])) result.push({ path: docPaths[key], content: templates[key] });
  }
  return { files: result.sort((a, b) => a.path < b.path ? -1 : 1), instructionFile };
}

/** Applies the setup to a repository on disk and returns the paths it wrote. Files it has nothing to change are not touched. */
export async function applyMattSetupToDirectory(directory: string, templates: SetupTemplates): Promise<{ written: string[] }> {
  const read = async (path: string): Promise<SetupFile | null> => {
    try { return { path, content: await readFile(join(directory, path), 'utf8') }; } catch (error) { if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null; throw error; }
  };
  const existing = (await Promise.all(['CLAUDE.md', 'AGENTS.md', ...Object.values(docPaths)].map(read))).filter((file): file is SetupFile => file !== null);
  const before = new Map(existing.map(file => [file.path, file.content]));
  const written: string[] = [];
  for (const file of applyMattSetup(existing, templates).files) {
    if (before.get(file.path) === file.content) continue;
    await mkdir(dirname(join(directory, file.path)), { recursive: true });
    await writeFile(join(directory, file.path), file.content, 'utf8');
    written.push(file.path);
  }
  return { written };
}
