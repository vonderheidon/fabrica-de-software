import { hostLocationOf } from '#contracts';

/** Where a container path of the Pasta dos projetos lives on the computer; otherwise the path itself. */
export function hostLocation(path: string, folder: { container_path: string; host_path: string | null } | null): string {
  return (folder && hostLocationOf(path, folder.container_path, folder.host_path)) ?? path;
}
