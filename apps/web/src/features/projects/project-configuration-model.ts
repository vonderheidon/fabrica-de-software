import type { DeliveryMode, GitHubProject } from '#contracts';

export type ConfigurationTabId = 'summary' | 'delivery' | 'profiles' | 'advanced' | 'danger';

/** Sections of the project configuration, in the order of use; the deletion stays last and apart from the others. */
export const configurationTabs: readonly { id: ConfigurationTabId; label: string }[] = [
  { id: 'summary', label: 'Resumo' },
  { id: 'delivery', label: 'Entrega' },
  { id: 'profiles', label: 'Perfis e automação' },
  { id: 'advanced', label: 'Avançado' },
  { id: 'danger', label: 'Zona de perigo' },
];

/** The delivery branch only matters when a commit is written to the Pasta do projeto (Commit and PR); ICR writes nothing there. */
export function showsDeliveryBranchOptions(mode: DeliveryMode): boolean {
  return mode !== 'icr';
}

export type BoardSummary = { state: 'none' } | { state: 'linked'; title: string | null; owner: string | null; url: string | null };

function githubPageUrl(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'github.com' && !url.username && !url.password ? url.toString() : null;
  } catch { return null; }
}

/** What the Resumo shows about the linked board; the name and link come from the loaded options and may be absent. */
export function boardSummary(mapping: { id: string } | null, options: readonly Pick<GitHubProject, 'id' | 'title' | 'url' | 'owner'>[]): BoardSummary {
  if (!mapping) return { state: 'none' };
  const found = options.find(item => item.id === mapping.id);
  return { state: 'linked', title: found?.title ?? null, owner: found?.owner.login ?? null, url: found ? githubPageUrl(found.url) : null };
}
