import type { ProjectFolder } from '#contracts';
import type { BoardSummary } from './project-configuration-model.js';
import { CopyPathButton, OpenInVsCodeLink } from './ProjectFolderDisplay.js';
import { ProjectFolderBlock } from './ProjectFolderBlock.js';

/** Resumo: where the project lives (the one place the path appears), the linked board and the chosen profiles. */
export function ProjectSummary({ folder, fallbackPath, board, implementerName, reviewerName, onOpenTab }: {
  folder: ProjectFolder | null;
  /** Path of a project that has no folder under /projetos (original local folder or managed root). */
  fallbackPath: string | null;
  board: BoardSummary;
  implementerName: string | null;
  reviewerName: string | null;
  onOpenTab: (tab: 'profiles' | 'advanced') => void;
}) {
  return <dl className="project-summary">
    <div className="project-summary-item project-summary-folder">
      <dt>Pasta do projeto</dt>
      <dd>
        {folder
          ? <ProjectFolderBlock hostPath={folder.host_path} containerPath={folder.container_path}
            {...(folder.available ? {} : { status: { label: 'Indisponível', ok: false }, help: 'Restaure a pasta dentro de ./projetos.' })}>
            {folder.available && <div className="row"><OpenInVsCodeLink url={folder.vscode_url} hostPath={folder.host_path} /></div>}
          </ProjectFolderBlock>
          : fallbackPath
            ? <div className="folder-block"><div className="folder-block-path"><code className="mono folder-block-location">{fallbackPath}</code><div className="folder-block-copy"><CopyPathButton path={fallbackPath} /></div></div>
              <p className="folder-block-help">Este projeto ainda não tem uma pasta em /projetos.</p></div>
            : <p className="notice compact-notice" role="status">Este projeto ainda não tem uma pasta em /projetos.</p>}
      </dd>
    </div>
    <div className="project-summary-item">
      <dt>Quadro do GitHub</dt>
      <dd>
        {board.state === 'none'
          ? <>Nenhum quadro vinculado. <button type="button" className="link-button" onClick={() => onOpenTab('advanced')}>Vincular em Avançado</button></>
          : <>{board.title ? <>{board.title}{board.owner ? <span className="muted"> · {board.owner}</span> : null}</> : 'Quadro vinculado'}
            {board.url && <> <a href={board.url} target="_blank" rel="noreferrer">Abrir quadro</a></>}</>}
      </dd>
    </div>
    <div className="project-summary-item">
      <dt>Perfis</dt>
      <dd>
        <span>Implementador: {implementerName ?? <span className="muted">não escolhido</span>}</span>
        <span>Revisor: {reviewerName ?? <span className="muted">não escolhido</span>}</span>
        <button type="button" className="link-button" onClick={() => onOpenTab('profiles')}>Alterar perfis</button>
      </dd>
    </div>
  </dl>;
}
