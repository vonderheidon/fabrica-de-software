import { useEffect, useState } from 'react';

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
