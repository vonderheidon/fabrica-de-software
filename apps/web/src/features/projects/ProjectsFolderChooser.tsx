import { CopyPathButton } from './ProjectFolderDisplay.js';
import { useProjectsFolder } from './useProjectsFolder.js';

/** Registration list: the Git checkouts found directly inside the Pasta dos projetos. */
export function ProjectsFolderChooser({ value, onSelect, disabled, error }: { value: string; onSelect: (location: string) => void; disabled: boolean; error: string | null }) {
  const { load, reload } = useProjectsFolder();
  const folderLabel = load.status === 'ready' ? load.view.host_path ?? load.view.container_path : 'a Pasta dos projetos';
  return <fieldset className="form-field field-full registration-folder-field projects-folder-chooser" aria-describedby="registration-folder-help">
    <legend>Pasta local existente *</legend>
    <small id="registration-folder-help">Escolha um repositório Git que já esteja em {folderLabel}.</small>
    {load.status === 'loading' && <p className="muted" role="status">Consultando a Pasta dos projetos…</p>}
    {load.status === 'error' && <div className="notice" role="alert"><b>Não foi possível consultar a Pasta dos projetos</b><p>{load.message}</p><button type="button" onClick={reload}>Verificar de novo</button></div>}
    {load.status === 'ready' && <>
      {load.view.diagnostic && <div className="notice" role="alert"><b>{load.view.diagnostic.message}</b><p>{load.view.diagnostic.recovery}</p><button type="button" onClick={reload}>Verificar de novo</button></div>}
      {load.view.state === 'ready' && load.view.projects.length === 0 && <p className="notice compact-notice" role="status">Nenhum checkout Git encontrado em {folderLabel}. Clone ou crie um projeto dentro dela.</p>}
      {load.view.projects.length > 0 && <ul className="projects-folder-list" style={{ listStyle: 'none', padding: 0, margin: 0 }}>
        {load.view.projects.map((entry) => <li key={entry.container_path} className="row">
          <label className="form-check"><input type="radio" name="registration-folder" value={entry.container_path} checked={value === entry.container_path} disabled={disabled || entry.registered_as !== undefined} onChange={() => onSelect(entry.container_path)} /><span><b>{entry.name}</b> <code className="mono">{entry.host_path ?? entry.container_path}</code>{entry.registered_as !== undefined && <small className="muted"> · já cadastrada como {entry.registered_as}</small>}</span></label>
          {entry.host_path && <CopyPathButton path={entry.host_path} />}
        </li>)}
      </ul>}
    </>}
    {error && <p className="error" role="alert">{error}</p>}
  </fieldset>;
}
