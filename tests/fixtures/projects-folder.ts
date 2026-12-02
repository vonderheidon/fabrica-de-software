import { createProjectsFolder, type ProjectsFolder } from '../../apps/controller/src/modules/projects/index.js';

/** A Pasta dos projetos backed by a temporary directory that counts as mounted; production is always `/projetos`. */
export function projectsFolderAt(path: string, options: { hostPath?: string; mounted?: boolean } = {}): ProjectsFolder {
  return createProjectsFolder({ path, hostPath: options.hostPath ?? null, containerName: 'fabrica', isMounted: async () => options.mounted ?? true });
}
