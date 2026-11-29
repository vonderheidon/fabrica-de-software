import { useId } from 'react';

/** Limpeza do ambiente: the option, what it removes and what it keeps. In ICR it is unavailable, with the note on manual removal. */
export function WorkspaceCleanupField({ checked, onChange, icr = false, disabled = false }: {
  checked: boolean; onChange: (value: boolean) => void; icr?: boolean; disabled?: boolean;
}) {
  const id = useId();
  return <div className="workspace-cleanup-field">
    <label className="check form-check" htmlFor={id}>
      <input id={id} type="checkbox" checked={!icr && checked} disabled={disabled || icr} aria-describedby={`${id}-effect`} onChange={event => onChange(event.currentTarget.checked)} />
      Limpar o ambiente depois da entrega
    </label>
    <div id={`${id}-effect`} className="muted">
      {icr
        ? <p>No ICR a limpeza automática fica desligada: os arquivos alterados ainda não foram entregues na Pasta do projeto. Use Remover ambiente no detalhe da tentativa para apagá-los quando quiser.</p>
        : <p>Só depois de commit confirmado (Commit) ou PR aberta (PR). <b>Apaga</b> a pasta de trabalho da issue. <b>Guarda</b> as versões aprovadas, as evidências, as sessões e o histórico.</p>}
    </div>
  </div>;
}
