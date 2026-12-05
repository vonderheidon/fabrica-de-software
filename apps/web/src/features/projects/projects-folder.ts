import type { ProjectsFolderStatus } from '#contracts';

export type ProjectsFolderStep = { blocked: boolean; confirmed: boolean; canConfirm: boolean };

/** The initial-setup step is completable only while the fixed folder is ready, and is done once it is persisted. */
export function projectsFolderStep(folder: ProjectsFolderStatus, persistedRoot: string | null): ProjectsFolderStep {
  const blocked = folder.state !== 'ready';
  const confirmed = persistedRoot === folder.container_path;
  return { blocked, confirmed, canConfirm: !blocked && !confirmed };
}

/** The folder as the student sees it in the file explorer: the host path, plus an optional project name using the host's own separator. */
export function hostFolderPath(hostPath: string | null, name: string | null): string | null {
  if (hostPath === null || !name) return hostPath;
  const separator = hostPath.includes('\\') && !hostPath.includes('/') ? '\\' : '/';
  return `${hostPath.replace(/[\\/]+$/, '')}${separator}${name}`;
}
