import { useCallback, useEffect, useRef, useState } from 'react';
import { ToolOptions } from '#contracts';
import { Value } from '@sinclair/typebox/value';
import { requestJson } from '../../api/http.js';
import { AiLoginPanel } from './AiLoginPanel.js';
import { toolLabels as labels, unavailableTools } from './setup-steps.js';

const tools = ['git', 'gh', 'omp', 'maestri'] as const;
const connectionLabels: Record<ToolOptions['maestri_connection']['state'], string> = { connected: 'Conectado', unavailable: 'Sem conexão', not_checked: 'Não verificada' };
type Props = { compactHeading?: boolean; disabled?: boolean };

/** Reads the tools observed in this installation; a failed read leaves the observation empty and sets `error`. */
export function useToolObservation() {
  const [observation, setObservation] = useState<ToolOptions | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const generation = useRef(0);
  const controller = useRef<AbortController | null>(null);

  const refresh = useCallback(async () => {
    const current = ++generation.current;
    controller.current?.abort();
    const abort = new AbortController();
    controller.current = abort;
    setLoading(true);
    setError(null);
    try {
      const data = await requestJson<ToolOptions>('/api/v1/settings/tool-options', { signal: abort.signal });
      if (!Value.Check(ToolOptions, data)) throw new Error('Invalid tool observation');
      if (current === generation.current) setObservation(data);
    } catch {
      if (current === generation.current) setError('Não foi possível ler as ferramentas desta instalação. Tente atualizar novamente.');
    } finally {
      if (current === generation.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    return () => { generation.current += 1; controller.current?.abort(); };
  }, [refresh]);

  return { observation, loading, error, refresh };
}

export function ToolsSetupPanel({ compactHeading = false, disabled = false }: Props) {
  const { observation, loading, error, refresh } = useToolObservation();
  const connection = observation?.maestri_connection;
  return <section className="card form-section tools-setup" aria-label="Ferramentas desta instalação">
    <div className={compactHeading ? 'tools-detection-action' : 'settings-section-heading'}>{!compactHeading && <div><span className="eyebrow">Instalação</span><h3>Ferramentas desta instalação</h3></div>}<button type="button" onClick={() => void refresh()} disabled={loading || disabled}>Atualizar</button></div>
    {!compactHeading && <p>As ferramentas ficam em locais fixos do ambiente. Esta tela apenas mostra o que foi observado.</p>}
    {loading && !observation && <p role="status">Lendo as ferramentas instaladas…</p>}
    {error && <p role="alert" className="error">{error}</p>}
    <div className="tools-summary">{tools.map(tool => {
      const item = observation?.tools[tool];
      return <article key={tool} className="tool-summary" data-state={item?.state}>
        <div><b>{labels[tool]}</b><span className="tool-status">{!item ? 'Aguardando leitura' : item.state === 'observed' ? 'Disponível' : 'Não disponível'}</span></div>
        {item?.version && <p className="tool-path">Versão <small>{item.version}</small></p>}
        {item?.diagnostic && <p className="tool-hint">{item.state === 'observed' && item.diagnostic === 'OMP_UPDATE_FAILED' ? `A atualização do OMP ao iniciar falhou; a versão acima continua em uso (${item.diagnostic}).` : item.diagnostic}</p>}
      </article>;
    })}</div>
    {connection && <p className="tool-hint" data-state={connection.state}>Conexão com o Maestri: <b>{connectionLabels[connection.state]}</b>{connection.state === 'unavailable' && connection.diagnostic ? ` (${connection.diagnostic})` : ''}</p>}
  </section>;
}

export function ToolsConfigurationPanel({ disabled = false }: { disabled?: boolean }) {
  return <><ToolsSetupPanel disabled={disabled} /><AiLoginPanel disabled={disabled} summaryLine /></>;
}

/** In the setup wizard tools are not a step: only a missing tool is shown, as a blocking warning. */
export function ToolsUnavailableNotice({ observation }: { observation: ToolOptions | null }) {
  const missing = unavailableTools(observation);
  if (missing.length === 0) return null;
  return <div className="notice onboarding-error" role="alert"><b>Ferramenta indisponível</b><p>Não foi possível encontrar: {missing.join(', ')}. Resolva isso em Configuração antes de concluir a configuração inicial.</p></div>;
}
