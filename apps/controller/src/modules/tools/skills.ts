import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RequiredSkills as RequiredSkillsReport } from '#contracts';
import { OperationError } from '../storage/index.js';

interface RequiredSkillsList { version: number; plugin: string; marketplace: string; skills: readonly string[] }

function loadList(): RequiredSkillsList {
  const path = fileURLToPath(new URL('../../../../../resources/skills/required-skills.v1.json', import.meta.url));
  const list = JSON.parse(readFileSync(path, 'utf8')) as RequiredSkillsList;
  if (!Number.isInteger(list.version) || !list.plugin || !list.marketplace || !Array.isArray(list.skills) || list.skills.length === 0) throw new Error('REQUIRED_SKILLS_LIST_INVALID');
  return list;
}
const list = loadList();

/** The skills the roles call by name, from the versioned list in the resources. */
export function requiredSkillNames(): string[] { return [...list.skills]; }

/** Where OMP keeps the user scope: `~/.omp/plugins`, which the `fabrica` command links to the volume (`/data/omp/plugins`). */
export function resolvePluginsDirectory(environment: Readonly<Record<string, string | undefined>> = process.env, home: string = homedir()): string {
  return environment.FABRICA_OMP_PLUGINS_DIR || join(environment.HOME || home, '.omp', 'plugins');
}

export interface RequiredSkillsDependencies {
  /** The user plugins directory of OMP, the one holding `installed_plugins.json`. */
  pluginsDirectory: string;
}

export interface LoadedSkill {
  name: string;
  plugin: string;
  path: string;
  content: string;
  sha256: string;
}

export interface RequiredSkills {
  /** Never rejects. Reads the disk on every call, so a plugin updated or reinstalled by the operator is seen without restarting the controller. */
  check(): Promise<RequiredSkillsReport>;
  /** Reads the SKILL.md of a required skill from the installed plugin on disk, returning null when absent or unreadable. */
  readSkill(name: string): Promise<LoadedSkill | null>;
}

/** Builds the canonical 409 error when one or more required skills are missing or unreadable. */
export function requiredSkillsMissingError(missing: readonly string[], recovery?: string | null): OperationError {
  const names = missing.length > 0 ? missing : [...list.skills];
  const fallbackRecovery = `Faltam skills do plugin ${list.plugin}: ${names.join(', ')}. Reinicie a Fábrica digitando fabrica no Terminal-âncora (ele reinstala o plugin ausente); se o plugin já estiver instalado, atualize-o com omp plugin marketplace update ${list.marketplace} e omp plugin upgrade ${list.plugin}@${list.marketplace}, descritos no manual de operação.`;
  return new OperationError(409, 'REQUIRED_SKILLS_MISSING', `Faltam skills obrigatórias do plugin ${list.plugin}: ${names.join(', ')}.`, {
    facts: { missing_skills: names.join(',') },
    recovery: recovery ?? fallbackRecovery,
  });
}

/** The install folders of the required plugin that the OMP registry in `pluginsDirectory` lists; empty when the registry is missing or unreadable. */
export async function installedPluginPaths(pluginsDirectory: string): Promise<string[]> {
  try {
    const registry = JSON.parse(await readFile(join(pluginsDirectory, 'installed_plugins.json'), 'utf8')) as { plugins?: Record<string, { installPath?: unknown }[]> };
    const entries = Object.entries(registry.plugins ?? {}).filter(([id]) => id.startsWith(`${list.plugin}@`)).flatMap(([, installs]) => installs);
    return entries.flatMap(entry => typeof entry.installPath === 'string' ? [entry.installPath] : []);
  } catch { return []; }
}

/** Names and SKILL.md paths of the folders holding a `SKILL.md` under `<install>/skills`, at any depth. */
async function presentSkillFiles(installPath: string): Promise<Map<string, { fullPath: string; relativePath: string }>> {
  const found = new Map<string, { fullPath: string; relativePath: string }>();
  const walk = async (directory: string): Promise<void> => {
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    if (entries.some(entry => entry.isFile() && entry.name === 'SKILL.md')) {
      const name = directory.replaceAll('\\', '/').split('/').pop()!;
      if (!found.has(name)) {
        const fullPath = join(directory, 'SKILL.md');
        found.set(name, { fullPath, relativePath: relative(installPath, fullPath).replaceAll('\\', '/') });
      }
    }
    await Promise.all(entries.filter(entry => entry.isDirectory()).map(entry => walk(join(directory, entry.name))));
  };
  await walk(join(installPath, 'skills'));
  return found;
}

export function createRequiredSkills({ pluginsDirectory }: RequiredSkillsDependencies): RequiredSkills {
  return {
    async check() {
      const present = new Set<string>();
      for (const installPath of await installedPluginPaths(pluginsDirectory)) {
        for (const name of (await presentSkillFiles(installPath)).keys()) present.add(name);
      }
      const missing = list.skills.filter(name => !present.has(name));
      if (missing.length === 0) return { state: 'complete', list_version: list.version, missing: [], recovery: null };
      return { state: 'missing', list_version: list.version, missing,
        recovery: `Faltam skills do plugin ${list.plugin}: ${missing.join(', ')}. Reinicie a Fábrica digitando fabrica no Terminal-âncora (ele reinstala o plugin ausente); se o plugin já estiver instalado, atualize-o com omp plugin marketplace update ${list.marketplace} e omp plugin upgrade ${list.plugin}@${list.marketplace}, descritos no manual de operação.` };
    },
    async readSkill(name: string): Promise<LoadedSkill | null> {
      if (!list.skills.includes(name)) return null;
      for (const installPath of await installedPluginPaths(pluginsDirectory)) {
        const located = (await presentSkillFiles(installPath)).get(name);
        if (!located) continue;
        try {
          const bytes = await readFile(located.fullPath);
          const content = bytes.toString('utf8');
          if (!content.trim()) continue;
          return {
            name,
            plugin: list.plugin,
            path: located.relativePath,
            content,
            sha256: createHash('sha256').update(bytes).digest('hex'),
          };
        } catch { /* try next install path or treat as missing */ }
      }
      return null;
    },
  };
}
