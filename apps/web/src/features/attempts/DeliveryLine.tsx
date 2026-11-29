import type { ReactNode } from 'react';
import type { HttpDeliveryDetail as DeliveryDetail } from '#contracts';
import { operatorCodeLabel, operatorErrorMessage } from '../../app/operator-language.js';

export type DeliveryStepState = 'ok' | 'attention' | 'inactive';
const stateLabel: Record<DeliveryStepState, string> = { ok: 'ok', attention: 'atenção', inactive: 'inativo' };
type Commit = NonNullable<DeliveryDetail['publication']['commit']>;
export type CommitBlock = NonNullable<Commit['blocked']>;
interface Step { key: string; title: ReactNode; label?: string; state: DeliveryStepState; detail?: ReactNode; action?: ReactNode }
interface Action { label: string; onClick: () => void; disabled: boolean; primary?: boolean }

const branchName = (ref: string | null | undefined) => ref ? ref.replace(/^refs\/heads\//u, '') : null;
const button = (action: Action | null) => action && <button type="button" className={action.primary ? 'primary' : undefined} disabled={action.disabled} onClick={action.onClick}>{action.label}</button>;

/**
 * Linha da entrega: Versão aprovada → Commit em `<branch>` (sha · pasta) → PR aberta → Limpeza, each step with its state and the action
 * that resolves it in place.
 */
export function DeliveryLine({ delivery, blockedCommit, environmentKept, retry, publish, openPr, removeEnvironment }: {
  delivery: DeliveryDetail; blockedCommit: CommitBlock | null; environmentKept: boolean;
  retry: Action | null; publish: Action | null; openPr: Action | null; removeEnvironment: Action | null;
}) {
  const summary = delivery.delivery_summary;
  const publication = delivery.publication;
  const mode = delivery.authorizations.authorized_mode;
  const commit = publication.commit;
  const branch = branchName(commit?.branch_ref) ?? branchName(summary.branch_ref);
  const sha = summary.commit_sha ?? commit?.sha ?? null;
  const steps: Step[] = [];

  steps.push({ key: 'version', title: 'Versão aprovada',
    state: summary.review_state === 'approved' && summary.approved_ref ? 'ok' : summary.review_state === 'rejected' ? 'attention' : 'inactive',
    detail: summary.approved_ref ? <code title={summary.approved_ref}>{summary.approved_ref.replace(/^refs\/factory\/deliveries\//u, '').slice(0, 8)}</code>
      : summary.review_state === 'rejected' ? 'Reprovada pela revisão independente' : 'Aguardando a revisão independente' });

  if (mode === 'icr') {
    steps.push({ key: 'commit', title: 'Sem commit (ICR)', state: 'inactive',
      detail: 'O ICR não faz commit na Pasta do projeto. Publique a versão aprovada como Commit ou PR, sem nova revisão.', action: button(publish) });
  } else {
    const commitState: DeliveryStepState = blockedCommit || commit?.state === 'failed_known' || commit?.state === 'unknown' ? 'attention'
      : commit?.state === 'confirmed' || commit?.state === 'not_applicable' ? 'ok' : 'inactive';
    steps.push({ key: 'commit', title: branch ? <>Commit em <code>{branch}</code></> : 'Commit', label: branch ? `Commit em ${branch}` : 'Commit', state: commitState,
      detail: <>
        {commit?.state === 'not_applicable' ? 'Versão aprovada sem alterações; nenhum commit vazio foi criado.'
          : sha || summary.local_repository ? <>{sha && <code title={sha}>{sha.slice(0, 12)}</code>}{sha && summary.local_repository && ' · '}{summary.local_repository}</>
            : commitState === 'inactive' ? 'Aguardando a publicação da versão aprovada' : null}
        {commitState === 'attention' && <CommitBlockDetail commit={commit} block={blockedCommit} />}
      </>,
      action: commitState === 'attention' ? button(retry) : null });
  }

  const pr = publication.pull_request;
  if (mode === 'pr') {
    const prState: DeliveryStepState = pr?.state === 'confirmed' ? 'ok' : pr?.state === 'failed_known' || pr?.state === 'unknown' ? 'attention' : 'inactive';
    steps.push({ key: 'pr', title: 'PR aberta', state: prState,
      detail: summary.pull_request_url ? <a href={summary.pull_request_url} target="_blank" rel="noreferrer">{summary.pull_request_url.replace(/^https:\/\/github\.com\//u, '')}</a>
        : pr?.reason && prState === 'attention' ? operatorErrorMessage(pr.reason, '') : 'Aguardando o commit e o push da branch' });
  } else {
    steps.push({ key: 'pr', title: 'PR aberta', state: 'inactive', detail: mode === 'commit' ? 'Sem PR nesta entrega.' : 'Sem PR no ICR.', action: button(openPr) });
  }

  const cleanup = summary.workspace_cleanup;
  if (cleanup?.state === 'pending') {
    steps.push({ key: 'cleanup', title: 'Limpeza', state: 'attention',
      detail: <>Limpeza do ambiente pendente; a entrega continua concluída. {cleanup.reason ? `${operatorCodeLabel(cleanup.reason)}.` : ''} A fábrica não tenta de novo sozinha.</>,
      action: button(removeEnvironment) });
  } else if (cleanup?.state === 'completed' || !environmentKept) {
    steps.push({ key: 'cleanup', title: 'Limpeza', state: 'ok',
      detail: 'Pasta de trabalho da issue apagada; versões aprovadas, evidências, sessões e histórico continuam guardados.' });
  } else {
    steps.push({ key: 'cleanup', title: 'Limpeza', state: 'inactive',
      detail: cleanup?.state === 'scheduled' ? 'Agendada para depois da publicação bem-sucedida.' : 'Ambiente mantido.', action: button(removeEnvironment) });
  }

  return <section className="delivery-line" aria-label="Linha da entrega">
    <h4>Linha da entrega</h4>
    <ol>
      {steps.map(step => <li key={step.key} className="delivery-step" data-state={step.state} aria-label={`${step.label ?? (typeof step.title === 'string' ? step.title : step.key)}: ${stateLabel[step.state]}`}>
        <div className="delivery-step-heading"><b>{step.title}</b><span className="delivery-step-state">{stateLabel[step.state]}</span></div>
        {step.detail && <div className="delivery-step-detail">{step.detail}</div>}
        {step.action && <div className="delivery-step-action">{step.action}</div>}
      </li>)}
    </ol>
  </section>;
}

function CommitBlockDetail({ commit, block }: { commit: Commit | undefined; block: CommitBlock | null }) {
  if (!block) return commit?.reason ? <p>{operatorErrorMessage(commit.reason, '')}</p> : null;
  return <div className="publication-blocked" role="alert" aria-label="Commit bloqueado na Pasta do projeto">
    <b>Commit bloqueado na Pasta do projeto</b>
    <p>{operatorErrorMessage(commit?.reason ?? '', '')}</p>
    {block.expected_branch && (commit?.reason === 'PROJECT_FOLDER_BRANCH_CHANGED' && block.current_branch
      ? <p>A branch em checkout mudou: esperada {block.expected_branch}, atual {block.current_branch}.</p>
      : <p>Branch esperada: {block.expected_branch}. Branch atual: {block.current_branch ?? 'HEAD solto'}.</p>)}
    {block.paths.length > 0 && <>
      <p>{block.path_count > block.paths.length ? `Primeiros ${block.paths.length} de ${block.path_count} caminhos:` : 'Caminhos envolvidos:'}</p>
      <ul className="blocked-paths">{block.paths.map(path => <li key={path}><code>{path}</code></li>)}</ul>
    </>}
  </div>;
}
