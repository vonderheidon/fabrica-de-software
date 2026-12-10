import { criteriaWithoutCheckbox, interpretIssue, issueContentPrerequisite } from '../../../apps/controller/src/modules/pipeline/criteria.ts';

export const LABEL = 'ready-for-agent';

export interface CheckedIssue { number: number; title: string; body: string; labels: readonly string[]; subIssues: number }
export interface GitHubClient {
  comment(issue: number, text: string): Promise<void>;
  removeLabel(issue: number, label: string): Promise<void>;
}
export type Outcome = { outcome: 'skipped' | 'passed' } | { outcome: 'failed'; problems: string[] };

const NOTICE = '_Comentário gerado por automação (Action `check-ready-for-agent`). Corrija o corpo da issue e aplique o rótulo `ready-for-agent` de novo._';

/** Problems of a body beyond what the criteria reader sees: broken line endings and mojibake. */
function formatProblems(body: string): string[] {
  const problems: string[] = [];
  if (/\r\r/.test(body)) problems.push('O corpo tem quebras de linha duplicadas (`\\r\\r`). Publique o corpo a partir de arquivo UTF-8 com quebras LF (`--body-file`).');
  if (/[ÃÂ][\u0080-\u00BF]|â€|\uFFFD/.test(body)) problems.push('O corpo tem texto com acentuação corrompida (por exemplo `Ã§`). Publique o corpo em UTF-8 e leia de volta para conferir os acentos.');
  return problems;
}

export function issueProblems(issue: Pick<CheckedIssue, 'title' | 'body'>): string[] {
  const problems = formatProblems(issue.body);
  for (const code of interpretIssue(issue).reasons) {
    const diagnostic = issueContentPrerequisite(code);
    problems.push(diagnostic ? `${diagnostic.message} ${diagnostic.recovery}` : code);
  }
  for (const item of criteriaWithoutCheckbox(issue.body)) problems.push(`Critério em lista simples: \`- ${item}\`. Use checklist: \`- [ ] ${item}\`.`);
  return problems;
}

/** Checks one issue and, when it fails, comments what is wrong and removes the label. Specs (with sub-issues) are skipped. */
export async function check(issue: CheckedIssue, client: GitHubClient): Promise<Outcome> {
  if (!issue.labels.includes(LABEL) || issue.subIssues > 0) return { outcome: 'skipped' };
  const problems = issueProblems(issue);
  if (!problems.length) return { outcome: 'passed' };
  await client.comment(issue.number, [`Esta issue não está pronta para o rótulo \`${LABEL}\`:`, '', ...problems.map(p => `- ${p}`), '', NOTICE].join('\n'));
  await client.removeLabel(issue.number, LABEL);
  return { outcome: 'failed', problems };
}
