import type { ReactNode } from 'react';

/**
 * Uma linha de estado de conta ("GitHub: @conta ✓", "IA: Claude ✓ (assinatura)") com uma ação discreta "Trocar".
 * A linha só mostra o estado; os controles completos de conexão ficam no corpo que o `onToggle` abre.
 */
export function AccountStatusLine({ label, value, detail, ok, switchLabel, expanded, onToggle, controlsId, disabled = false, onRefresh, refreshLabel = 'Verificar status', refreshing = false, children }: {
  label: string;
  /** O que está conectado (login ou nome do provedor), ou o motivo de não estar. */
  value: string;
  /** Complemento entre parênteses, como o método de conexão. */
  detail?: string | null;
  /** A conta está confirmada: mostra o ✓. */
  ok: boolean;
  switchLabel: string;
  expanded: boolean;
  /** Abre/fecha os controles completos. Ausente quando eles precisam ficar abertos (conta ainda não conectada). */
  onToggle?: () => void;
  /** Id do corpo que a ação abre (aria-controls). */
  controlsId: string;
  disabled?: boolean;
  /** Ação opcional de reler o estado, mostrada como ícone de atualizar. */
  onRefresh?: () => void;
  refreshLabel?: string;
  refreshing?: boolean;
  children?: ReactNode;
}) {
  return <div className="account-status-line" data-state={ok ? 'ok' : 'pending'}>
    <span className="account-status-text" aria-live="polite">
      <b>{label}:</b> <span className="account-status-value">{value}</span>
      {ok && <span className="account-status-check" role="img" aria-label="conectada"> ✓</span>}
      {detail && <span className="account-status-detail"> ({detail})</span>}
    </span>
    <span className="account-status-actions">
      {onToggle && <button type="button" className="account-switch" onClick={onToggle} disabled={disabled} aria-expanded={expanded} aria-controls={controlsId}>
        {expanded ? 'Fechar' : switchLabel}
      </button>}
      {onRefresh && <button type="button" className="account-refresh" onClick={onRefresh} disabled={disabled || refreshing} aria-busy={refreshing} aria-label={refreshLabel} title={refreshLabel}>
        <span aria-hidden="true">{refreshing ? '…' : '↻'}</span>
      </button>}
    </span>
    {children}
  </div>;
}
