import type { ProjectFolder } from '#contracts';
import { CopyPathButton } from './ProjectFolderDisplay.js';
import { ProjectFolderBlock } from './ProjectFolderBlock.js';

/** Resumo: where the project lives (the one place the path appears). */
export function ProjectSummary({ folder, fallbackPath }: {
  folder: ProjectFolder | null;
  /** Path of a project that has no folder under /projetos (original local folder or managed root). */
  fallbackPath: string | null;
}) {
  return <dl className="project-summary">
    <div className="project-summary-item project-summary-folder">
      <dt>Pasta do projeto</dt>
      <dd>
        {folder
          ? <>
            <ProjectFolderBlock hostPath={folder.host_path} containerPath={folder.container_path}
              {...(folder.available ? {} : { status: { label: 'Indisponível', ok: false }, help: 'Restaure a pasta dentro de ./projetos.' })} />
            {folder.pending_push && <p className="notice compact-notice" role="status"><strong>Commit local pendente de push:</strong> execute <code>git push</code> na pasta do projeto para publicar os arquivos iniciais de engenharia no remoto.</p>}
          </>
          : fallbackPath
            ? <div className="folder-block"><div className="folder-block-path"><code className="mono folder-block-location">{fallbackPath}</code><div className="folder-block-copy"><CopyPathButton path={fallbackPath} /></div></div>
              <p className="folder-block-help">Este projeto ainda não tem uma pasta em /projetos.</p></div>
            : <p className="notice compact-notice" role="status">Este projeto ainda não tem uma pasta em /projetos.</p>}
      </dd>
    </div>
  </dl>;
}
