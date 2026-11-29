import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { HttpModeUpgradeSummary as ModeUpgradeSummary, HttpAuthorizeUpgrade } from '#contracts';
import { DeliveryBranchCards, deliveryPreview, type DeliveryBranchKind } from '../delivery/DeliveryBranchCards.js';
import { operatorCodeLabel } from '../../app/operator-language.js';

type Target = 'commit' | 'pr';
export type ElevationBranch = NonNullable<HttpAuthorizeUpgrade['delivery_branch']>;

/**
 * Elevation of an approved ICR: Commit or PR, with the Branch de entrega cards marked with the project default (PR forces a branch nova).
 * It publishes the approved version kept in the issue history, without a new review, even after the environment was removed.
 */
export function ElevationDialog({ upgrades, busy, onSubmit, onClose }: {
  upgrades: readonly ModeUpgradeSummary[]; busy: boolean;
  onSubmit: (targetMode: Target, branch: ElevationBranch) => void; onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const targets = upgrades.filter((upgrade): upgrade is ModeUpgradeSummary & { target_mode: Target } => upgrade.target_mode === 'commit' || upgrade.target_mode === 'pr');
  const [target, setTarget] = useState<Target>(targets.find(item => item.capability.available)?.target_mode ?? targets[0]?.target_mode ?? 'commit');
  const selected = targets.find(item => item.target_mode === target);
  const projectDefault: DeliveryBranchKind = targets.find(item => item.target_mode === 'commit')?.delivery_branch?.kind ?? 'new';
  const [kind, setKind] = useState<DeliveryBranchKind>(projectDefault);
  const [name, setName] = useState<string | null>(null);
  const effectiveKind: DeliveryBranchKind = target === 'pr' ? 'new' : kind;
  const suggested = selected?.suggested_branch ?? '';
  const branch = name ?? suggested;
  const base = selected?.base_branch ?? '';

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open && typeof dialog.showModal === 'function') dialog.showModal();
    return () => { if (dialog?.open) dialog.close(); };
  }, []);

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!selected?.capability.available || busy) return;
    const typed = name?.trim();
    onSubmit(target, effectiveKind === 'existing' ? { kind: 'existing' } : typed && typed !== suggested ? { kind: 'new', name: typed } : { kind: 'new' });
  }

  return <dialog ref={dialogRef} className="profile-delete-dialog elevation-dialog" aria-labelledby="elevation-title"
    onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}>
    <form onSubmit={submit}>
      <div><span className="eyebrow">Elevação do ICR</span><h2 id="elevation-title">Publicar a versão aprovada</h2>
        <p>Publica a versão aprovada guardada no histórico da issue, sem nova revisão, mesmo depois de remover o ambiente. Se a base avançou, a fábrica abre a rodada de integração.</p></div>
      <fieldset className="elevation-modes">
        <legend>Modo de entrega</legend>
        {targets.map(item => <label key={item.target_mode} className="form-check">
          <input type="radio" name="elevation-mode" value={item.target_mode} checked={target === item.target_mode} disabled={busy} onChange={() => setTarget(item.target_mode)} />
          <span>{item.target_mode === 'commit' ? 'Commit' : 'PR'}</span>
        </label>)}
      </fieldset>
      <DeliveryBranchCards value={effectiveKind} onChange={setKind} baseBranch={base} prLocked={target === 'pr'} disabled={busy}
        name={{ value: branch, onChange: setName }} />
      <div className="delivery-preview"><span className="eyebrow">Na Pasta do projeto</span>
        <span>{effectiveKind === 'new' ? deliveryPreview(target, 'new', branch || suggested, base) : 'Grava o commit na branch em checkout e atualiza os arquivos.'}</span></div>
      {selected && !selected.capability.available && <p className="muted" role="status">Publicação indisponível: {selected.capability.reason_code ? operatorCodeLabel(selected.capability.reason_code) : 'pré-requisitos pendentes'}. Atualize a tentativa antes de continuar.</p>}
      <div className="row">
        <button type="button" onClick={onClose} disabled={busy}>Cancelar</button>
        <button type="submit" className="primary" disabled={busy || !selected?.capability.available}>Publicar</button>
      </div>
    </form>
  </dialog>;
}
