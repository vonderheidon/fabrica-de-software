import type { ProjectsFolderStatus } from '#contracts';

/** Only Dev Containers links are handed to the browser; anything else is never used as an `href`. */
export function vscodeHref(url: string | null | undefined): string | null {
  return typeof url === 'string' && url.startsWith('vscode://') ? url : null;
}

/** Opens the folder of the computer (not the container) in VS Code: `vscode://file/<path>`, with the drive letter kept as is on Windows. */
export function vscodeFileHref(hostPath: string | null | undefined): string | null {
  if (!hostPath) return null;
  const segments = hostPath.replace(/\\/g, '/').split('/').filter((segment, index) => segment !== '' || index > 0);
  const encoded = segments.map((segment, index) => (index === 0 && /^[A-Za-z]:$/.test(segment) ? segment : encodeURIComponent(segment)));
  return `vscode://file/${encoded.join('/').replace(/^\/+/, '')}`;
}

/** Shell fallback shown next to the link, for when the portal swallows the `vscode://` scheme. */
export function codeCommand(hostPath: string): string {
  if (/^[\w@%+=:,./\\-]+$/.test(hostPath)) return `code ${hostPath}`;
  const windows = /^[A-Za-z]:|\\/.test(hostPath);
  return `code "${windows ? hostPath : hostPath.replace(/(["$`\\])/g, '\\$1')}"`;
}

/** The attempt link is live only when the controller says the folder can be opened and gave a usable `vscode://` URL. */
export function attemptVscodeHref(url: string | null | undefined, capability: { available: boolean }): string | null {
  return capability.available ? vscodeHref(url) : null;
}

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
