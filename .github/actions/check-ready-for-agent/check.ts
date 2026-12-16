import { READY_FOR_AGENT_LABEL, isSpecByTitle } from '../../../packages/contracts/src/flow-labels.ts';
import { criteriaWithoutCheckbox, interpretIssue, issueContentPrerequisite } from '../../../apps/controller/src/modules/pipeline/criteria.ts';

/** `agentBrief`: the whole text of the issue's Agent Brief comment (from `agentBriefOf`), when it has one; it prevails over the body, as in the Fábrica. */
export interface CheckedIssue { number: number; title: string; body: string; labels: readonly string[]; subIssues: number; parentTitle: string | null; agentBrief?: string | null }
export interface GitHubClient {
  comment(issue: number, text: string): Promise<void>;
  removeLabel(issue: number, label: string): Promise<void>;
}
export type Outcome = { outcome: 'skipped' | 'passed' } | { outcome: 'failed'; problems: string[] };

const NOTICE = '_Comentário gerado por automação (Action `check-ready-for-agent`). Corrija o corpo da issue e aplique o rótulo `ready-for-agent` de novo._';

/** Problems of a text beyond what the criteria reader sees: broken line endings and mojibake. */
function formatProblems(text: string, what: string): string[] {
  const problems: string[] = [];
  if (/\r\r/.test(text)) problems.push(`${what} tem quebras de linha duplicadas (\`\\r\\r\`). Publique o texto a partir de arquivo UTF-8 com quebras LF (\`--body-file\`).`);
  if (/[ÃÂ][\u0080-\u00BF]|â€|\uFFFD/.test(text)) problems.push(`${what} tem texto com acentuação corrompida (por exemplo \`Ã§\`). Publique o texto em UTF-8 e leia de volta para conferir os acentos.`);
  return problems;
}

/**
 * The same rule the Fábrica applies when it reads the criteria: with an Agent Brief the brief is the contract (the body is not read for criteria, so plain lists in it are fine);
 * otherwise the body is, and its criteria must be a checklist.
 */
export function issueProblems(issue: Pick<CheckedIssue, 'title' | 'body' | 'agentBrief'>): string[] {
  const brief = issue.agentBrief || null;
  const problems = formatProblems(issue.body, 'O corpo');
  if (brief) problems.push(...formatProblems(brief, 'O Agent Brief'));
  for (const code of interpretIssue({ title: issue.title, body: issue.body, agentBrief: brief }).reasons) {
    const diagnostic = issueContentPrerequisite(code);
    problems.push(diagnostic ? `${diagnostic.message} ${diagnostic.recovery}` : code);
  }
  if (!brief) for (const item of criteriaWithoutCheckbox(issue.body)) problems.push(`Critério em lista simples (\`- ${item}\`): use checklist (\`- [ ] ${item}\`)`);
  return problems;
}

/**
 * A Spec is not a ticket: it has sub-issues, or it is titled `Spec:` and is not a ticket of a Spec (its parent is not titled `Spec:`), as the Board reads it.
 * A Spec just published by `/to-spec` has no tickets yet and is recognized by the title, even as a sub-issue of the wayfinder map it came from.
 */
export const isSpec = (issue: Pick<CheckedIssue, 'title' | 'subIssues' | 'parentTitle'>): boolean => issue.subIssues > 0 || isSpecByTitle(issue.title, issue.parentTitle);

/** Checks one issue and, when it fails, comments what is wrong and removes the label. Specs are skipped. */
export async function check(issue: CheckedIssue, client: GitHubClient): Promise<Outcome> {
  if (!issue.labels.includes(READY_FOR_AGENT_LABEL) || isSpec(issue)) return { outcome: 'skipped' };
  const problems = issueProblems(issue);
  if (!problems.length) return { outcome: 'passed' };
  await client.comment(issue.number, [`Esta issue não está pronta para o rótulo \`${READY_FOR_AGENT_LABEL}\`:`, '', ...problems.map(p => `- ${p}`), '', NOTICE].join('\n'));
  await client.removeLabel(issue.number, READY_FOR_AGENT_LABEL);
  return { outcome: 'failed', problems };
}
