import { readFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RequiredSkills as RequiredSkillsReport } from '#contracts';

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

export interface RequiredSkills {
  /** Never rejects. Reads the disk on every call, so a plugin updated or reinstalled by the operator is seen without restarting the controller. */
  check(): Promise<RequiredSkillsReport>;
}

/** The install folders of the required plugin that the OMP registry in `pluginsDirectory` lists; empty when the registry is missing or unreadable. */
export async function installedPluginPaths(pluginsDirectory: string): Promise<string[]> {
  try {
    const registry = JSON.parse(await readFile(join(pluginsDirectory, 'installed_plugins.json'), 'utf8')) as { plugins?: Record<string, { installPath?: unknown }[]> };
    const entries = Object.entries(registry.plugins ?? {}).filter(([id]) => id.startsWith(`${list.plugin}@`)).flatMap(([, installs]) => installs);
    return entries.flatMap(entry => typeof entry.installPath === 'string' ? [entry.installPath] : []);
  } catch { return []; }
}

/** Names of the folders holding a `SKILL.md` under `<install>/skills`, at any depth. */
async function presentSkills(installPath: string): Promise<Set<string>> {
  const found = new Set<string>();
  const walk = async (directory: string): Promise<void> => {
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); } catch { return; }
    if (entries.some(entry => entry.isFile() && entry.name === 'SKILL.md')) found.add(directory.replaceAll('\\', '/').split('/').pop()!);
    await Promise.all(entries.filter(entry => entry.isDirectory()).map(entry => walk(join(directory, entry.name))));
  };
  await walk(join(installPath, 'skills'));
  return found;
}

export function createRequiredSkills({ pluginsDirectory }: RequiredSkillsDependencies): RequiredSkills {
  return {
    async check() {
      const present = new Set<string>();
      for (const installPath of await installedPluginPaths(pluginsDirectory)) for (const name of await presentSkills(installPath)) present.add(name);
      const missing = list.skills.filter(name => !present.has(name));
      if (missing.length === 0) return { state: 'complete', list_version: list.version, missing: [], recovery: null };
      return { state: 'missing', list_version: list.version, missing,
        recovery: `Faltam skills do plugin ${list.plugin}: ${missing.join(', ')}. Reinicie a Fábrica digitando fabrica no Terminal-âncora (ele reinstala o plugin ausente); se o plugin já estiver instalado, atualize-o com omp plugin marketplace update ${list.marketplace} e omp plugin upgrade ${list.plugin}@${list.marketplace}, descritos no manual de operação.` };
    },
  };
}
