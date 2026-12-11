import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { ScaffoldEngineering, type ScaffoldInput } from '#contracts';
import { OperationError } from '../storage/index.js';
import { applyMattSetup, type InstructionFile, type SetupTemplates } from './matt-setup.js';

/** Stands in for the plugin templates when the catalog is validated: only the paths they add matter there. */
const probeTemplates: SetupTemplates = { issueTracker: 'x', triageLabels: 'x', domain: 'x', formatWorkflow: 'x' };

export function scaffoldDigest(value: unknown): string {
  const canonical = (v: unknown): string => Array.isArray(v) ? `[${v.map(canonical).join(',')}]` : v !== null && typeof v === 'object'
    ? `{${Object.entries(v).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`).join(',')}}` : JSON.stringify(v);
  return createHash('sha256').update(canonical(value)).digest('hex');
}
export const fileDigest = (content: string) => createHash('sha256').update(content, 'utf8').digest('hex');
export interface TemplateFile { path: string; content: string }
export function renderScaffoldReadme(files: readonly TemplateFile[], input: ScaffoldInput): TemplateFile[] {
  const name = input.name.trim().replace(/[\r\n]+/g, ' ');
  const remote = input.remote;
  const status = `Remoto GitHub \`${remote.name}\` associado como \`origin\`, com o commit inicial publicado na branch \`${input.baseBranch}\`.`;
  const content = `# ${name}\n\nProjeto ${name}, preparado com configuração de engenharia para desenvolvimento pela Nova Fábrica.\n\n## Estado inicial\n\n${status}\n\n## Próximos passos\n\n1. Defina o escopo do projeto e implemente a aplicação. Este scaffold fornece configuração de engenharia.\n2. Configure um GitHub Project e seu mapeamento de Status na fábrica, e vincule a issue ao quadro antes de iniciar uma tentativa.\n3. Consulte \`AGENTS.md\` e \`docs/agents/\` para as orientações de trabalho.\n`;
  return files.map(file => file.path === 'README.md' ? { ...file, content } : { ...file });
}
const closed = { additionalProperties: false } as const;
const manifest = Type.Object({ formatVersion: Type.Literal(1), id: Type.Literal('factory.engineering'), templates: Type.Array(Type.Object({
  id: Type.String({ pattern: '^[a-z0-9.-]{1,128}$' }), label: Type.String({ minLength: 1, maxLength: 256 }),
  files: Type.Array(Type.Object({ path: Type.String({ minLength: 1, maxLength: 1024 }), content: Type.String({ maxLength: 65536 }) }, closed), { maxItems: 40 }),
}, closed), { minItems: 1, maxItems: 20 }) }, closed);
function safeTemplatePath(path: string): boolean {
  return path.length <= 1024 && !/[\\:<>"|?*\x00-\x1f\x7f]/.test(path) && path.split('/').every(p => p.length > 0 && p !== '.' && p !== '..' &&
    !/[. ]$/.test(p) && !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(p) &&
    !/^(?:\.git|\.agents|\.claude|node_modules|dist|build|coverage|\.cache)$/i.test(p)) &&
    !/(?:^|\/)(?:\.env(?:\..*)?|.*\.(?:pem|key)|credentials(?:\..*)?|id_rsa)$/i.test(path.replace(/\.env(?:\.[^/]*)?\.example$/i, 'environment-example'));
}
function validateRenderedPaths(files: readonly TemplateFile[]): void {
  const paths = files.map(file => file.path.toLowerCase());
  if (files.some(file => !safeTemplatePath(file.path)) || new Set(paths).size !== paths.length ||
    paths.some(path => paths.some(other => other.startsWith(`${path}/`)))) {
    throw new OperationError(400, 'TEMPLATE_INVALID', 'Template files conflict with the generated engineering files.');
  }
}
async function resource(directory: string, name: string): Promise<string> {
  const path = resolve(directory, name); const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.size > 262144) throw new Error('RESOURCE_INVALID');
  const bytes = await readFile(path); if (bytes.length > 262144) throw new Error('RESOURCE_INVALID');
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}
export async function loadScaffoldCatalog(directory = fileURLToPath(new URL('../../../../../resources/templates/', import.meta.url))) {
  try {
    const root = await lstat(directory); if (!root.isDirectory() || root.isSymbolicLink()) throw new Error('RESOURCE_REDIRECTED');
    const catalogText = await resource(directory, 'catalog.v1.json'); const catalog: unknown = JSON.parse(catalogText);
    if (!Value.Check(manifest, catalog)) throw new Error('CATALOG_INVALID');
    const digest = scaffoldDigest([catalogText]);
    const templates = catalog.templates.map(template => {
      const keys = template.files.map(f => f.path.toLowerCase());
      if (new Set(keys).size !== keys.length || keys.some(k => keys.some(other => other.startsWith(`${k}/`))) || template.files.some(f => !safeTemplatePath(f.path) || Buffer.byteLength(f.content) > 65536) ||
        template.files.some(f => f.path.toLowerCase() === '.gitignore' && f.path !== '.gitignore') ||
        template.files.some(f => ['docs/agents/issue-tracker.md', 'docs/agents/domain.md', 'docs/agents/triage-labels.md', '.github/workflows/check-ready-for-agent.yaml'].includes(f.path.toLowerCase()))) throw new Error('TEMPLATE_INVALID');
      renderEngineering(template.files, probeTemplates);
      return { ...template, digest: scaffoldDigest([digest, template]) };
    });
    if (new Set(templates.map(t => t.id)).size !== templates.length) throw new Error('TEMPLATE_DUPLICATED');
    return { id: catalog.id, version: 1 as const, digest, templates };
  } catch { throw new OperationError(503, 'SCAFFOLD_RESOURCE_INVALID', 'Scaffold resources are missing or invalid. Restore the distributed resources.'); }
}
/** The files of a new project: the template, the `.gitignore` guarantees and the setup of the Matt Pocock skills (`docs/agents/*` and the `## Agent skills` block). */
export function renderEngineering(files: readonly TemplateFile[], templates: SetupTemplates): { files: TemplateFile[]; instructionFile: InstructionFile } {
  const { files: result, instructionFile } = applyMattSetup(files, templates);
  const ignore = result.find(f => f.path === '.gitignore');
  const exclusions = ['.env', '.env.*', '!.env.example', '!.env.*.example', 'credentials', 'credentials.*', 'id_rsa', 'node_modules/', 'dist/', 'build/', 'coverage/', '.cache/', '.playwright-mcp/', '*.log', '*.pem', '*.key'].join('\n');
  const previousIgnore = ignore?.content ?? '';
  const ignoreContent = previousIgnore.replace(/\r\n/g, '\n').trimEnd().endsWith(exclusions) ? previousIgnore
    : `${previousIgnore}${previousIgnore && !previousIgnore.endsWith('\n') ? '\n' : ''}\n${exclusions}\n`;
  if (ignore) ignore.content = ignoreContent; else result.push({ path: '.gitignore', content: ignoreContent });
  validateRenderedPaths(result);
  result.sort((a, b) => a.path < b.path ? -1 : 1);
  if (result.reduce((n, f) => n + Buffer.byteLength(f.content), 0) > 262144 || result.some(f => Buffer.byteLength(f.content) > 65536)) throw new OperationError(400, 'TEMPLATE_TOO_LARGE', 'Rendered scaffold exceeds its resource limits.');
  return { files: result, instructionFile };
}
export const engineeringSummary = (instructionFile: InstructionFile): Static<typeof ScaffoldEngineering> => ({ tracker: 'github', domain: 'single-context', instructionFile, triageEnabled: true, installsSkills: false, createsLabels: true });
