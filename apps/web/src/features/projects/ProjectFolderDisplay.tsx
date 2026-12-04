import { useEffect, useState } from 'react';
import { codeCommand, vscodeFileHref, vscodeHref } from './projects-folder.js';

export function CopyPathButton({ path, label = 'Copiar caminho', done = 'Caminho copiado.' }: { path: string; label?: string; done?: string }) {
  const [copied, setCopied] = useState<{ ok: boolean; text: string } | null>(null);
  // The confirmation of a copy fades on its own; a failed copy stays until the next attempt.
  useEffect(() => {
    if (!copied?.ok) return undefined;
    const timer = setTimeout(() => setCopied(null), 3000);
    return () => clearTimeout(timer);
  }, [copied]);
  async function copy(): Promise<void> {
    try { await navigator.clipboard.writeText(path); setCopied({ ok: true, text: done }); }
    catch { setCopied({ ok: false, text: 'Não foi possível copiar. Selecione o texto acima.' }); }
  }
  return <>
    <button type="button" aria-label={`${label}: ${path}`} onClick={() => void copy()}>{label}</button>
    {copied && <span className="muted" role="status">{copied.text}</span>}
  </>;
}

/** Opens the folder of the computer when its path is known (else the container folder), with a copyable `code` command that stays visible. */
export function OpenInVsCodeLink({ url, hostPath }: { url: string | null | undefined; hostPath?: string | null }) {
  const href = vscodeFileHref(hostPath) ?? vscodeHref(url);
  if (!href) return <span className="muted">Abrir no VS Code indisponível.</span>;
  return <>
    <a className="button-link" href={href}>Abrir no VS Code</a>
    {hostPath && <span className="muted vscode-fallback">Se nada abrir, copie e rode <code className="mono">{codeCommand(hostPath)}</code> <CopyPathButton path={codeCommand(hostPath)} label="Copiar comando" done="Comando copiado." /></span>}
  </>;
}
