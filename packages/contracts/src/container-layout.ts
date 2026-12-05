/** Pasta dos projetos in the container. Fixed: the compose mounts `./projetos` here. */
export const containerProjectsDirectory = '/projetos';
/** Directories of the container image (Dockerfile) that are never a deletion target, whatever the settings say. */
export const containerLayoutDirectories = ['/data', '/app', containerProjectsDirectory] as const;

/** Where a container path inside the Pasta dos projetos lives on the computer; null when outside it or when the
 * computer path is unknown. A Windows computer path (drive letter or backslash) is joined with backslashes. */
export function hostLocationOf(location: string, containerPath: string, hostPath: string | null): string | null {
  if (hostPath === null) return null;
  const root = containerPath.replace(/\/+$/, '');
  if (location !== root && !location.startsWith(`${root}/`)) return null;
  const windows = /^[A-Za-z]:[\\/]/.test(hostPath) || hostPath.includes('\\');
  const base = hostPath.replace(/[\\/]+$/, '');
  return [windows ? base.replaceAll('/', '\\') : base, ...location.slice(root.length).split('/').filter(Boolean)].join(windows ? '\\' : '/');
}
