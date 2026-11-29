import { useState } from 'react';
import type { DeliverySummaryView } from '#contracts';
import { deliveryModeLabel } from '../../app/delivery-modes.js';
import { operatorCodeLabel, operatorErrorMessage } from '../../app/operator-language.js';

const outcomeLabel: Record<DeliverySummaryView['outcome'], string> = {
  pending:'Entrega pendente',blocked:'Entrega impedida',icr_approved:'ICR aprovado',partial:'Entrega parcial',complete:'Entrega concluída',unavailable:'Versão indisponível',
};

export function DeliverySummary({ value, stale = false }: { value: DeliverySummaryView; stale?: boolean }) {
  const [copyState, setCopyState] = useState<string | null>(null);
  const complete = !stale && ['icr_approved','complete'].includes(value.outcome);
  async function copy(text: string) {
    try { await navigator.clipboard.writeText(text); setCopyState('Referência copiada.'); }
    catch { setCopyState('Não foi possível copiar; selecione o texto da referência.'); }
  }
  return <section className={`delivery-result ${complete ? 'delivery-result-complete' : ''}`} aria-labelledby="publication-panel-title">
    <div className="delivery-result-heading"><div><span className="eyebrow">Resultado da versão selecionada</span>
      <h3 id="publication-panel-title">{outcomeLabel[value.outcome]}</h3></div>
      {value.pull_request_url && <a className="delivery-result-link" href={value.pull_request_url} target="_blank" rel="noreferrer">Ver PR</a>}
    </div>
    {stale && <p className="stale-note" role="status">Última consulta desta versão. Atualize os dados antes de continuar a entrega.</p>}
    {value.publication_failure && <div className="queue-error" role="alert"><p><strong>A última tentativa de publicação falhou:</strong> {operatorErrorMessage(value.publication_failure, '')}</p></div>}
    <dl className="delivery-result-facts">
      <div><dt>Modo autorizado</dt><dd>{deliveryModeLabel[value.authorized_mode]}</dd></div>
      <div><dt>Critérios comprovados</dt><dd>{value.criteria_satisfied} de {value.criteria_total}</dd></div>
      <div><dt>Revisão independente</dt><dd>{value.review_state === 'approved' ? 'Aprovada nesta versão' : value.review_state === 'rejected' ? 'Reprovada nesta versão' : 'Não comprovada'}</dd></div>
      <div><dt>Achados resolvidos</dt><dd>{value.resolved_findings}</dd></div>
      <div><dt>Modo original</dt><dd>{deliveryModeLabel[value.original_mode]}</dd></div>
      {value.local_repository && <div className="delivery-fact-wide"><dt>Repositório local da entrega</dt><dd>{value.local_repository}</dd></div>}
      {value.branch_ref && <div className="delivery-fact-wide"><dt>Branch da entrega</dt><dd>{value.branch_ref.replace(/^refs\/heads\//,'')}</dd></div>}
      {value.commit_sha && <div><dt>Commit confirmado</dt><dd><code title={value.commit_sha}>{value.commit_sha.slice(0,12)}</code></dd></div>}
      {value.approved_ref && <div className="delivery-fact-wide"><dt>Referência fixa aprovada</dt><dd className="delivery-reference"><code>{value.approved_ref}</code><button type="button" onClick={() => void copy(value.approved_ref!)}>Copiar referência</button></dd></div>}
    </dl>
    {value.workspace_cleanup && value.workspace_cleanup.state !== 'not_requested' && <WorkspaceCleanupNotice value={value.workspace_cleanup} />}
    {copyState && <p role="status">{copyState}</p>}
  </section>;
}

/** Limpeza do ambiente of the attempt: a pending cleanup keeps the delivery and points to Remover ambiente. */
function WorkspaceCleanupNotice({ value }: { value: NonNullable<DeliverySummaryView['workspace_cleanup']> }) {
  if (value.state === 'pending') return <div className="notice" role="status"><b>Limpeza do ambiente pendente</b>
    <p>A entrega continua concluída. {value.reason ? `${operatorCodeLabel(value.reason)}.` : ''} Resolva o motivo e use <b>Remover ambiente</b> em Ambiente e terminais; a fábrica não tenta de novo sozinha.</p></div>;
  return <p className="muted" role="status">{value.state === 'completed'
    ? 'Limpeza do ambiente concluída: a pasta de trabalho da issue foi apagada; versões aprovadas, evidências, sessões e histórico continuam guardados.'
    : 'Limpeza do ambiente agendada para depois da publicação bem-sucedida.'}</p>;
}
