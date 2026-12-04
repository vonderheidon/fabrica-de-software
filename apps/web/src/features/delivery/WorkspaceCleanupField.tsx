import { useId } from 'react';

/** Limpeza do ambiente: the option, what it removes and what it keeps. In ICR it is unavailable, with the note on manual removal. */
export function WorkspaceCleanupField({ checked, onChange, icr = false, disabled = false, compact = false }: {
  checked: boolean; onChange: (value: boolean) => void; icr?: boolean; disabled?: boolean;
  /** One short line under the option; the full explanation moves to the help icon. */
  compact?: boolean;
}) {
  const id = useId();
  const full = icr
    ? 'No ICR a limpeza automática fica desligada: os arquivos alterados ainda não foram entregues na Pasta do projeto. Use Remover ambiente no detalhe da tentativa para apagá-los quando quiser.'
    : 'Só depois de commit confirmado (Commit) ou PR aberta (PR). Apaga a pasta de trabalho da issue. Guarda as versões aprovadas, as evidências, as sessões e o histórico.';
  return <div className="workspace-cleanup-field">
    <label className="check form-check" htmlFor={id}>
      <input id={id} type="checkbox" checked={!icr && checked} disabled={disabled || icr} aria-describedby={`${id}-effect`} onChange={event => onChange(event.currentTarget.checked)} />
      Limpar o ambiente depois da entrega
    </label>
    {compact && <span className="field-help-icon" role="img" tabIndex={0} title={full} aria-label={`Ajuda: ${full}`}>?</span>}
    {compact ? <small id={`${id}-effect`} className="field-guidance muted">{icr ? 'Desligada no ICR: nada foi entregue ainda.' : 'Depois da entrega, apaga a pasta de trabalho da issue e guarda o histórico.'}</small> : <div id={`${id}-effect`} className="muted">
      {icr
        ? <p>No ICR a limpeza automática fica desligada: os arquivos alterados ainda não foram entregues na Pasta do projeto. Use Remover ambiente no detalhe da tentativa para apagá-los quando quiser.</p>
        : <p>Só depois de commit confirmado (Commit) ou PR aberta (PR). <b>Apaga</b> a pasta de trabalho da issue. <b>Guarda</b> as versões aprovadas, as evidências, as sessões e o histórico.</p>}
    </div>}
  </div>;
}
