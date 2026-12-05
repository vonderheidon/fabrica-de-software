/** Where a container path of the Pasta dos projetos lives on the computer (same rule as the controller); otherwise the path itself. */
export function hostLocation(path: string, folder: { container_path: string; host_path: string | null } | null): string {
  if (!folder?.host_path) return path;
  const root = folder.container_path.replace(/\/+$/, '');
  if (path !== root && !path.startsWith(`${root}/`)) return path;
  const windows = /^[A-Za-z]:[\\/]/.test(folder.host_path) || folder.host_path.includes('\\');
  const separator = windows ? '\\' : '/';
  const base = folder.host_path.replace(/[\\/]+$/, '');
  return [windows ? base.replaceAll('/', '\\') : base, ...path.slice(root.length).split('/').filter(Boolean)].join(separator);
}
