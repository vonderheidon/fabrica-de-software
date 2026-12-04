import { CopyPathButton, OpenInVsCodeLink } from './ProjectFolderDisplay.js';
import { useProjectsFolder } from './useProjectsFolder.js';

/** Registration list: the Git checkouts found directly inside the Pasta dos projetos. */
export function ProjectsFolderChooser({ value, onSelect, disabled, error }: { value: string; onSelect: (location: string) => void; disabled: boolean; error: string | null }) {
  const { load, reload } = useProjectsFolder();
  return <fieldset className="form-field field-full registration-folder-field projects-folder-chooser" aria-describedby="registration-folder-help">
    <legend>Pasta local existente *</legend>
    <small id="registration-folder-help">Escolha um repositório Git que já esteja em /projetos.</small>
    {load.status === 'loading' && <p className="muted" role="status">Consultando /projetos…</p>}
    {load.status === 'error' && <div className="notice" role="alert"><b>Não foi possível consultar a Pasta dos projetos</b><p>{load.message}</p><button type="button" onClick={reload}>Verificar de novo</button></div>}
    {load.status === 'ready' && <>
      {load.view.diagnostic && <div className="notice" role="alert"><b>{load.view.diagnostic.message}</b><p>{load.view.diagnostic.recovery}</p><button type="button" onClick={reload}>Verificar de novo</button></div>}
      {load.view.state === 'ready' && load.view.projects.length === 0 && <p className="notice compact-notice" role="status">Nenhum checkout Git encontrado em /projetos. Clone ou crie um projeto dentro de ./projetos.</p>}
      {load.view.projects.length > 0 && <ul className="projects-folder-list" style={{ listStyle: 'none', padding: 0, margin: 0 }}>
        {load.view.projects.map((entry) => <li key={entry.container_path} className="row">
          <label className="form-check"><input type="radio" name="registration-folder" value={entry.container_path} checked={value === entry.container_path} disabled={disabled} onChange={() => onSelect(entry.container_path)} /><span><b>{entry.name}</b> <code className="mono">{entry.container_path}</code></span></label>
          <OpenInVsCodeLink url={entry.vscode_url} hostPath={entry.host_path} />
          {entry.host_path && <CopyPathButton path={entry.host_path} />}
        </li>)}
      </ul>}
    </>}
    {error && <p className="error" role="alert">{error}</p>}
  </fieldset>;
}
