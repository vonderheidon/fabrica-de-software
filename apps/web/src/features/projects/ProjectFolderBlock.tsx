import type { ReactNode } from 'react';
import { CopyPathButton } from './ProjectFolderDisplay.js';

/**
 * One block for any folder: the path on the student's computer leads, with its copy action and a status badge.
 * The container path is a technical detail kept collapsed; the block is reused by the setup step, project creation and configuration.
 */
export function ProjectFolderBlock({ hostPath, containerPath, status, help, children }: {
  hostPath: string | null;
  containerPath: string;
  status?: { label: string; ok: boolean };
  help?: ReactNode;
  children?: ReactNode;
}) {
  return <div className="folder-block">
    <div className="folder-block-path">
      {hostPath
        ? <><code className="mono folder-block-location">{hostPath}</code><div className="folder-block-copy"><CopyPathButton path={hostPath} /></div></>
        : <span className="muted folder-block-location">Caminho no computador indisponível.</span>}
      {status && <span className={`pill ${status.ok ? '' : 'warn'}`}>{status.label}</span>}
    </div>
    {help && <p className="folder-block-help">{help}</p>}
    {children}
    <details className="folder-block-details">
      <summary>Detalhes técnicos</summary>
      <p><span className="muted">Dentro do contêiner</span> <code className="mono">{containerPath}</code></p>
    </details>
  </div>;
}
