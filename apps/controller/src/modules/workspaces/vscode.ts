/** Link that opens a folder of the container in VS Code attached through Dev Containers; the container name goes in hex. */
export function vscodeAttachUrl(containerName: string, folder: string): string {
  const hex = Buffer.from(JSON.stringify({ containerName: `/${containerName}` }), 'utf8').toString('hex');
  return `vscode://vscode-remote/attached-container+${hex}${folder.split('/').map(encodeURIComponent).join('/')}`;
}
