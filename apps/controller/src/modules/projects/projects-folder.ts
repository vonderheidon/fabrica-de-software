import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, open, readdir, readFile, unlink } from 'node:fs/promises';
import { posix } from 'node:path';
import type { ProjectFolder, ProjectsFolderEntry, ProjectsFolderStatus, ProjectsFolderView } from '#contracts';
import { vscodeAttachUrl } from '../workspaces/index.js';

const controlCharacters = /[\x00-\x1f\x7f]/;
const compose = './projetos:/projetos';

/** Mount points of this process, decoded from `/proc/self/mountinfo` (octal escapes such as `\040`). */
export async function mountedPaths(): Promise<readonly string[]> {
  const table = await readFile('/proc/self/mountinfo', 'utf8');
  return table.split('\n').flatMap(line => {
    const mountPoint = line.split(' ')[4];
    return mountPoint === undefined ? [] : [mountPoint.replace(/\\([0-7]{3})/g, (_match, octal: string) => String.fromCharCode(parseInt(octal, 8)))];
  });
}

export interface ProjectsFolderOptions {
  /** Absolute POSIX path of the folder in the container; production always passes `/projetos`. */
  path: string;
  /** Where the compose mounts the folder on the computer; only displayed and copied, never used to read or write. */
  hostPath?: string | null;
  /** `container_name` of the compose service, for the Dev Containers attach link. */
  containerName: string;
  /** Test seam: whether `path` is a mount point. Defaults to a lookup in `/proc/self/mountinfo`. */
  isMounted?: (path: string) => Promise<boolean>;
}

async function proveWritable(directory: string): Promise<boolean> {
  const probe = posix.join(directory, `.nova-fabrica-write-probe-${randomUUID()}`);
  let created = false;
  try {
    await access(directory, constants.R_OK | constants.W_OK | constants.X_OK);
    const handle = await open(probe, 'wx', 0o600);
    created = true;
    try { await handle.writeFile('Nova Fabrica write access probe', 'utf8'); await handle.sync(); }
    finally { await handle.close(); }
    return true;
  } catch { return false; }
  finally { if (created) await unlink(probe).catch(() => undefined); }
}

const isDirectory = async (path: string) => (await lstat(path).catch(() => null))?.isDirectory() === true;
const isCheckout = async (path: string) => {
  const metadata = await lstat(posix.join(path, '.git')).catch(() => null);
  return metadata !== null && (metadata.isDirectory() || metadata.isFile());
};

export interface ProjectsFolder {
  readonly path: string;
  readonly hostPath: string | null;
  status(): Promise<ProjectsFolderStatus>;
  /** Exact POSIX comparison: a direct child of the folder, already normalized, with no case folding or aliasing. */
  isDirectChild(location: string): boolean;
  /** Where a container path lives on the computer, for display and copy only. Null outside the folder or without a host path. */
  hostLocation(location: string): string | null;
  vscodeUrl(location: string): string;
  /** The registered folder still exists in the Pasta dos projetos. */
  describe(location: string): Promise<ProjectFolder>;
  /** True only for a direct child that is a real directory (no symlink) holding a Git checkout. */
  isProjectCheckout(location: string): Promise<boolean>;
  /** Direct subfolders that are Git checkouts, by exact name order. Empty while the folder is not ready. */
  view(): Promise<ProjectsFolderView>;
}

export function createProjectsFolder({ path, hostPath = null, containerName, isMounted }: ProjectsFolderOptions): ProjectsFolder {
  const mounted = isMounted ?? (async (candidate: string) => (await mountedPaths()).includes(candidate));
  const hostSeparator = hostPath !== null && hostPath.includes('\\') ? '\\' : '/';
  function isDirectChild(location: string): boolean {
    if (controlCharacters.test(location) || location.endsWith('/') || posix.normalize(location) !== location || posix.dirname(location) !== path) return false;
    const name = posix.basename(location);
    return name !== '' && name !== '.' && name !== '..';
  }
  function hostLocation(location: string): string | null {
    if (hostPath === null || (location !== path && !location.startsWith(`${path}/`))) return null;
    const rest = location.slice(path.length).split('/').filter(Boolean);
    const base = hostPath.replace(/[\\/]+$/, '');
    return [hostSeparator === '\\' ? base.replaceAll('/', '\\') : base, ...rest].join(hostSeparator);
  }
  async function status(): Promise<ProjectsFolderStatus> {
    const base = { container_path: path, host_path: hostPath };
    if (!await isDirectory(path) || !await mounted(path).catch(() => false)) {
      return { ...base, state: 'not_mounted', diagnostic: { code: 'PROJECTS_FOLDER_NOT_MOUNTED',
        message: `A Pasta dos projetos (${path}) não está montada no contêiner.`,
        recovery: `Suba a fábrica pelo compose.yaml do repositório, que monta ${compose}, e confira a pasta ao lado dele.` } };
    }
    if (!await proveWritable(path)) {
      return { ...base, state: 'not_writable', diagnostic: { code: 'PROJECTS_FOLDER_NOT_WRITABLE',
        message: `A Pasta dos projetos (${path}) está montada, mas a fábrica não consegue gravar nela.`,
        recovery: 'Dê permissão de escrita à pasta projetos no computador e verifique de novo.' } };
    }
    return { ...base, state: 'ready', diagnostic: null };
  }
  const vscodeUrl = (location: string) => vscodeAttachUrl(containerName, location);
  return {
    path, hostPath, status, isDirectChild, hostLocation, vscodeUrl,
    async describe(location: string): Promise<ProjectFolder> {
      const available = isDirectChild(location) && await isDirectory(location);
      return { container_path: location, host_path: hostLocation(location), available, vscode_url: vscodeUrl(location) };
    },
    async isProjectCheckout(location: string): Promise<boolean> {
      return isDirectChild(location) && await isDirectory(location) && await isCheckout(location);
    },
    async view(): Promise<ProjectsFolderView> {
      const current = await status();
      if (current.state !== 'ready') return { ...current, projects: [] };
      const names = (await readdir(path, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name);
      const found = await Promise.all(names.map(async (name): Promise<ProjectsFolderEntry | null> => {
        const location = posix.join(path, name);
        return isDirectChild(location) && await isCheckout(location)
          ? { name, container_path: location, host_path: hostLocation(location), vscode_url: vscodeUrl(location) } : null;
      }));
      const projects = found.filter((entry): entry is ProjectsFolderEntry => entry !== null)
        .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0).slice(0, 1000);
      return { ...current, projects };
    },
  };
}