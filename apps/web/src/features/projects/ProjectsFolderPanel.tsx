import type { ProjectsFolderStatus } from '#contracts';
import { ProjectFolderBlock } from './ProjectFolderBlock.js';
import { projectsFolderStep } from './projects-folder.js';

const stateLabels: Record<ProjectsFolderStatus['state'], string> = { ready: 'Pronta', not_mounted: 'Não montada', not_writable: 'Sem permissão de escrita' };

/**
 * The Pasta dos projetos is fixed: shows where it is on the computer, what was observed and, when ready, lets the operator confirm it.
 * `showConfirm` is off where a footer action owns the confirmation (the initial setup).
 */
export function ProjectsFolderPanel({ folder, persistedRoot, onConfirm, onRecheck, saveError, disabled = false, showConfirm = true, compact = false }: {
  folder: ProjectsFolderStatus;
  persistedRoot: string | null;
  onConfirm: () => void;
  onRecheck: () => void;
  saveError: { message: string; requestId: string | null } | null;
  disabled?: boolean;
  showConfirm?: boolean;
  /** Uma linha só: o caminho no computador, o botão de copiar e o estado; sem texto de ajuda nem confirmação repetida. */
  compact?: boolean;
}) {
  const step = projectsFolderStep(folder, persistedRoot);
  const recheck = step.blocked || saveError !== null;
  const confirm = showConfirm && step.canConfirm;
  return <div className="form-field field-full projects-folder-field">
    <ProjectFolderBlock
      hostPath={folder.host_path}
      containerPath={folder.container_path}
      status={{ label: stateLabels[folder.state], ok: folder.state === 'ready' }}
      {...(compact ? {} : { help: 'Seus projetos ficam nesta pasta do computador. Novos projetos são criados dentro dela e os existentes precisam estar nela.' })}
    />
    {folder.diagnostic && <div className="notice" role="alert"><b>{folder.diagnostic.message}</b><p>{folder.diagnostic.recovery}</p></div>}
    {!compact && step.confirmed && !step.blocked && <p className="save-success" role="status">Pasta dos projetos confirmada.</p>}
    {saveError && <div className="notice" role="alert"><b>A pasta não foi confirmada</b><p>{saveError.message}</p></div>}
    {(confirm || recheck) && <div className="row">
      {confirm && <button type="button" className="primary" onClick={onConfirm} disabled={disabled}>Confirmar pasta dos projetos</button>}
      {recheck && <button type="button" onClick={onRecheck} disabled={disabled}>Verificar de novo</button>}
    </div>}
  </div>;
}
