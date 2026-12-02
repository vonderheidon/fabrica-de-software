import type { ProjectsFolderStatus } from '#contracts';

/** Only Dev Containers links are handed to the browser; anything else is never used as an `href`. */
export function vscodeHref(url: string | null | undefined): string | null {
  return typeof url === 'string' && url.startsWith('vscode://') ? url : null;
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
