import type { ProjectsFolderStatus } from '#contracts';
import { CopyPathButton } from './ProjectFolderDisplay.js';
import { projectsFolderStep } from './projects-folder.js';

const stateLabels: Record<ProjectsFolderStatus['state'], string> = { ready: 'Pronta', not_mounted: 'Não montada', not_writable: 'Sem permissão de escrita' };

/** The Pasta dos projetos is fixed: shows where it is, what was observed and, when ready, lets the operator confirm it. */
export function ProjectsFolderPanel({ folder, persistedRoot, onConfirm, onRecheck, saveError, disabled = false }: {
  folder: ProjectsFolderStatus;
  persistedRoot: string | null;
  onConfirm: () => void;
  onRecheck: () => void;
  saveError: { message: string; requestId: string | null } | null;
  disabled?: boolean;
}) {
  const step = projectsFolderStep(folder, persistedRoot);
  return <div className="form-field field-full projects-folder-field">
    <span className="eyebrow">Pasta dos projetos</span>
    <p><span className="muted">No contêiner</span> <code className="mono">{folder.container_path}</code> <span className={`pill ${folder.state === 'ready' ? '' : 'warn'}`}>{stateLabels[folder.state]}</span></p>
    {folder.host_path && <p><span className="muted">No computador</span> <code className="mono">{folder.host_path}</code> <CopyPathButton path={folder.host_path} /></p>}
    <p className="field-guidance">Pasta fixa montada pelo compose em ./projetos. Novos projetos são criados dentro dela e os existentes precisam estar nela.</p>
    {folder.diagnostic && <div className="notice" role="alert"><b>{folder.diagnostic.message}</b><p>{folder.diagnostic.recovery}</p></div>}
    {step.confirmed && !step.blocked && <p className="save-success" role="status">Pasta dos projetos confirmada.</p>}
    {saveError && <div className="notice" role="alert"><b>A pasta não foi confirmada</b><p>{saveError.message}</p></div>}
    <div className="row">
      {step.canConfirm && <button type="button" className="primary" onClick={onConfirm} disabled={disabled}>Confirmar pasta dos projetos</button>}
      {(step.blocked || saveError) && <button type="button" onClick={onRecheck} disabled={disabled}>Verificar de novo</button>}
    </div>
  </div>;
}
