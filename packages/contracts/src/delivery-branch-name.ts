/** Conventional commit type derived from an issue title, used for the delivery commit and the suggested branch nova. */
type TaskType = 'feat' | 'fix' | 'docs' | 'refactor' | 'test' | 'chore' | 'perf' | 'build' | 'ci' | 'revert';
const taskTypes: readonly TaskType[] = ['feat','fix','docs','refactor','test','chore','perf','build','ci','revert'];

/** Type, description and slug of the delivery task; the changed paths refine the type when the title says nothing. */
export function deliveryTaskIdentity(title: string,changedPaths: readonly string[] = []): { type: TaskType; description: string; slug: string } {
  const prefix = /^\s*(feat|fix|docs|refactor|test|chore|perf|build|ci|revert)\s*[:/-]\s*/iu.exec(title);
  const clean = title.normalize('NFC').replace(/[\u0000-\u001f\u007f]/g,' ').replace(/\s+/gu,' ').trim();
  const prefixed = prefix?.[1]?.toLowerCase();
  let type: TaskType = taskTypes.find(item => item === prefixed) ?? 'feat';
  if (!prefix && /\b(corrigir|corre[cç][aã]o|bug|erro|falha|fix)\b/iu.test(clean)) type = 'fix';
  else if (!prefix && /\b(documenta[cç][aã]o|documentar|docs?)\b/iu.test(clean)) type = 'docs';
  else if (!prefix && /\b(refatorar|refatora[cç][aã]o|refactor)\b/iu.test(clean)) type = 'refactor';
  else if (!prefix && /\b(testes?|tests?|specs?)\b/iu.test(clean)) type = 'test';
  else if (!prefix && /\b(desempenho|performance|perf)\b/iu.test(clean)) type = 'perf';
  else if (!prefix && /\b(build|compila[cç][aã]o)\b/iu.test(clean)) type = 'build';
  else if (!prefix && /\b(ci|integra[cç][aã]o cont[ií]nua|workflow)\b/iu.test(clean)) type = 'ci';
  else if (!prefix && /\b(depend[eê]ncia|configura[cç][aã]o|manuten[cç][aã]o)\b/iu.test(clean)) type = 'chore';
  else if (!prefix && changedPaths.length && changedPaths.every(path => path.startsWith('docs/') || /\.(?:md|mdx|rst|adoc)$/iu.test(path))) type = 'docs';
  else if (!prefix && changedPaths.length && changedPaths.every(path => /(?:^|\/)(?:tests?|__tests__)(?:\/|$)|\.(?:test|spec)\.[^.]+$/iu.test(path))) type = 'test';
  else if (!prefix && changedPaths.length && changedPaths.every(path => path.startsWith('.github/workflows/'))) type = 'ci';
  const description = (prefix ? clean.replace(/^\s*(?:feat|fix|docs|refactor|test|chore|perf|build|ci|revert)\s*[:/-]\s*/iu,'') : clean)
    .slice(0,256).trim().replace(/[.\s]+$/u,'');
  const slug = description.normalize('NFD').replace(/\p{Diacritic}/gu,'').replace(/ß/gu,'ss').replace(/æ/giu,'ae').replace(/œ/giu,'oe')
    .toLowerCase().replace(/[^a-z0-9]+/gu,'-').replace(/^-+|-+$/gu,'').slice(0,72).replace(/-+$/u,'') || `issue-${title.length}`;
  return { type,description: description || 'melhoria aprovada',slug };
}
/** Suggested name of a branch nova: `<tipo>/<N>-<slug>`, derived from the issue. */
export function suggestDeliveryBranch(issueNumber: number,issueTitle: string): string {
  const identity = deliveryTaskIdentity(issueTitle);
  return `${identity.type}/${issueNumber}-${identity.slug}`;
}
/** `name` when no local branch uses it, else the first free `-2`, `-3`…; refs compare case-insensitively, as on Windows. */
export function nextFreeBranch(name: string,existing: readonly string[]): string {
  const taken = new Set(existing.map(branch => branch.toLowerCase()));
  let candidate = name;
  for (let n = 2; taken.has(candidate.toLowerCase()); n++) candidate = `${name}-${n}`;
  return candidate;
}
