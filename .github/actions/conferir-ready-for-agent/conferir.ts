import { criteriaWithoutCheckbox, interpretIssue, issueContentPrerequisite } from '../../../apps/controller/src/modules/pipeline/criteria.ts';

export const ROTULO = 'ready-for-agent';

export interface IssueConferida { number: number; title: string; body: string; labels: readonly string[]; subIssues: number }
export interface ClienteGitHub {
  comentar(issue: number, texto: string): Promise<void>;
  removerRotulo(issue: number, rotulo: string): Promise<void>;
}
export type Resultado = { resultado: 'ignorada' | 'aprovada' } | { resultado: 'reprovada'; problemas: string[] };

const AVISO = '_Comentário gerado por automação (Action `conferir-ready-for-agent`). Corrija o corpo da issue e aplique o rótulo `ready-for-agent` de novo._';

/** Problems of a body beyond what the criteria reader sees: broken line endings and mojibake. */
function problemasDeFormato(body: string): string[] {
  const problemas: string[] = [];
  if (/\r\r/.test(body)) problemas.push('O corpo tem quebras de linha duplicadas (`\\r\\r`). Publique o corpo a partir de arquivo UTF-8 com quebras LF (`--body-file`).');
  if (/[ÃÂ][\u0080-\u00BF]|â€|\uFFFD/.test(body)) problemas.push('O corpo tem texto com acentuação corrompida (por exemplo `Ã§`). Publique o corpo em UTF-8 e leia de volta para conferir os acentos.');
  return problemas;
}

export function problemasDaIssue(issue: Pick<IssueConferida, 'title' | 'body'>): string[] {
  const problemas = problemasDeFormato(issue.body);
  for (const code of interpretIssue(issue).reasons) {
    const diagnostico = issueContentPrerequisite(code);
    problemas.push(diagnostico ? `${diagnostico.message} ${diagnostico.recovery}` : code);
  }
  for (const item of criteriaWithoutCheckbox(issue.body)) problemas.push(`Critério em lista simples: \`- ${item}\`. Use checklist: \`- [ ] ${item}\`.`);
  return problemas;
}

/** Checks one issue and, when it fails, comments what is wrong and removes the label. Specs (with sub-issues) are skipped. */
export async function conferir(issue: IssueConferida, cliente: ClienteGitHub): Promise<Resultado> {
  if (!issue.labels.includes(ROTULO) || issue.subIssues > 0) return { resultado: 'ignorada' };
  const problemas = problemasDaIssue(issue);
  if (!problemas.length) return { resultado: 'aprovada' };
  await cliente.comentar(issue.number, [`Esta issue não está pronta para o rótulo \`${ROTULO}\`:`, '', ...problemas.map(p => `- ${p}`), '', AVISO].join('\n'));
  await cliente.removerRotulo(issue.number, ROTULO);
  return { resultado: 'reprovada', problemas };
}
