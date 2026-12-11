import { useCallback, useEffect, useRef, useState } from 'react';
import type { FlowSetupPreview, FlowSetupResult } from '#contracts';
import { HttpError, requestJson } from '../../api/http.js';
import { boardSetupSummary, buildFlowSetupRequest, hasPendingFlowSetupWork } from './flow-setup-model.js';

export function FlowSetupDialog({
  projectId,
  onClose,
  onOpenBoard,
}: {
  projectId: string;
  onClose: () => void;
  onOpenBoard: (projectId: string) => void;
}) {
  const [preview, setPreview] = useState<FlowSetupPreview | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [confirmedLegacy, setConfirmedLegacy] = useState<Set<string>>(() => new Set());
  const [confirmedIssues, setConfirmedIssues] = useState<Set<string>>(() => new Set());
  const [selectedBoardId, setSelectedBoardId] = useState('');
  const [busy, setBusy] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [result, setResult] = useState<FlowSetupResult | null>(null);
  const commandKeyRef = useRef<{ signature: string; key: string } | null>(null);

  const loadPreview = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const data = await requestJson<FlowSetupPreview>(`/api/v1/projects/${encodeURIComponent(projectId)}/flow-setup`);
      setPreview(data);
      setConfirmedLegacy(new Set());
      setConfirmedIssues(new Set());
      setSelectedBoardId(data.board_mode === 'awaiting_choice' ? (data.board_candidates[0]?.id ?? '') : '');
    } catch (error: unknown) {
      setLoadError(error instanceof HttpError ? error.message : 'Não foi possível consultar o estado do fluxo deste projeto.');
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    void loadPreview();
  }, [loadPreview]);

  function toggleSet(setter: React.Dispatch<React.SetStateAction<Set<string>>>, value: string): void {
    setter(current => {
      const next = new Set(current);
      if (next.has(value)) next.delete(value);
      else next.add(value);
      return next;
    });
  }

  async function applySetup(): Promise<void> {
    if (!preview || busy) return;
    setBusy(true);
    setSubmitError(null);
    const body = buildFlowSetupRequest({
      preview,
      confirmedLegacyFiles: [...confirmedLegacy],
      selectedBoardId,
      confirmedIssueIds: [...confirmedIssues],
    });
    const signature = JSON.stringify([projectId, body]);
    const key = commandKeyRef.current?.signature === signature ? commandKeyRef.current.key : crypto.randomUUID();
    commandKeyRef.current = { signature, key };
    try {
      const response = await requestJson<FlowSetupResult>(`/api/v1/projects/${encodeURIComponent(projectId)}/flow-setup`, {
        method: 'POST',
        headers: { 'Idempotency-Key': key },
        body: JSON.stringify(body),
      });
      commandKeyRef.current = null;
      setResult(response);
      window.dispatchEvent(new Event('factory-controller-resync'));
    } catch (error: unknown) {
      // An answer from the controller closes the attempt (a failed one is not replayed); only a lost response or a run still in progress keeps the key.
      if (error instanceof HttpError && error.code !== 'OPERATION_IN_PROGRESS') commandKeyRef.current = null;
      setSubmitError(error instanceof HttpError ? error.message : 'Não foi possível concluir Configurar fluxo. Tente novamente.');
    } finally {
      setBusy(false);
    }
  }

  if (loading) {
    return <section className="creation-flow" aria-busy="true"><p role="status">Consultando arquivos, rótulos, Project e issues do projeto…</p></section>;
  }

  if (loadError || !preview) {
    return <section className="creation-flow" role="alert">
      <div className="read-state">
        <b>Não foi possível inspecionar o fluxo</b>
        <p>{loadError ?? 'Consulta indisponível.'}</p>
      </div>
      <div className="form-actions">
        <button type="button" onClick={() => void loadPreview()}>Tentar novamente</button>
        <button type="button" onClick={onClose}>Fechar</button>
      </div>
    </section>;
  }

  if (result) {
    return <section className="creation-flow" aria-live="polite">
      <div className={`creation-result-banner ${result.state === 'completed' ? 'is-complete' : ''}`}>
        <span className="eyebrow">Configurar fluxo</span>
        <h3>{result.state === 'completed' ? 'Fluxo configurado' : 'Escolha o GitHub Project'}</h3>
        <p>{result.state === 'completed'
          ? 'As etapas confirmadas foram aplicadas. Você pode repetir esta ação a qualquer momento sem sobrescrever arquivos editados.'
          : 'Selecione o GitHub Project para concluir a associação.'}</p>
      </div>
      <dl className="creation-result-grid">
        <div><dt>Arquivos gravados</dt><dd>{result.files_written.length ? result.files_written.join(', ') : 'Nenhum arquivo alterado'}</dd></div>
        <div><dt>Rótulos criados</dt><dd>{result.labels_created.length ? result.labels_created.join(', ') : 'Nenhum rótulo faltando'}</dd></div>
        <div><dt>GitHub Project</dt><dd>{result.board_id ? `${result.board_mode} (${result.board_id})` : result.board_mode}</dd></div>
        <div><dt>Issues marcadas com ready-for-agent</dt><dd>{result.ready_for_agent_applied.length ? result.ready_for_agent_applied.map(i => `#${i.number}`).join(', ') : 'Nenhuma aplicada'}</dd></div>
      </dl>
      {result.pending_push && (
        <div className="notice" role="status">
          <b>Commit local pendente de push</b>
          <p>As alterações nos arquivos de engenharia ficaram em um commit local na pasta do projeto, sem push automático. Execute <code>git push</code> quando quiser publicar.</p>
        </div>
      )}
      {(result.legacy_files_remaining.length > 0 || result.ready_for_agent_remaining.length > 0) && (
        <div className="notice" role="status">
          <b>Itens preservados sem alteração</b>
          <p>Itens não confirmados permaneceram intactos ({result.legacy_files_remaining.length} arquivo(s) antigo(s) e {result.ready_for_agent_remaining.length} issue(s) elegível(is)).</p>
        </div>
      )}
      <div className="form-actions">
        <button type="button" onClick={onClose}>Fechar</button>
        <button type="button" className="primary" onClick={() => { onClose(); onOpenBoard(projectId); }}>Abrir Quadro</button>
      </div>
    </section>;
  }

  const allLegacyChecked = preview.legacy_files.length > 0 && preview.legacy_files.every(path => confirmedLegacy.has(path));
  const allIssuesChecked = preview.ready_for_agent_candidates.length > 0 && preview.ready_for_agent_candidates.every(issue => confirmedIssues.has(issue.id));
  const needsBoardSelection = preview.board_mode === 'awaiting_choice' && !selectedBoardId;

  return <section className="creation-flow">
    <p className="creation-intro">
      Aplica o mesmo setup determinístico do clone na branch <code>{preview.base_branch}</code>, cria os rótulos ausentes, associa ou cria o GitHub Project e oferece migrar arquivos antigos e issues elegíveis mediante confirmação.
    </p>

    {!hasPendingFlowSetupWork(preview) && (
      <div className="notice" role="status">
        <b>Tudo já está configurado</b>
        <p>Os arquivos do plugin, os rótulos e o GitHub Project já estão em ordem e não há issues elegíveis aguardando <code>ready-for-agent</code>.</p>
      </div>
    )}

    <div className="creation-resource-list">
      <h4>Arquivos de engenharia (<code>docs/agents/</code> e instruções)</h4>
      <p className="muted">
        {preview.pending_files.length > 0
          ? `Serão adicionados ou atualizados no commit local: ${preview.pending_files.join(', ')}.`
          : 'Nenhum arquivo ausente precisa ser adicionado.'}
      </p>
      <p className="muted">Arquivos editados à mão nunca são alterados.</p>
      {preview.legacy_files.length > 0 && (
        <fieldset className="notice">
          <legend><b>Substituir modelos antigos da Fábrica ({preview.legacy_files.length})</b></legend>
          <p>Os arquivos abaixo são idênticos aos modelos antigos da Fábrica. Marque os que deseja substituir pelos modelos atuais do plugin:</p>
          <div className="row">
            <button type="button" onClick={() => setConfirmedLegacy(allLegacyChecked ? new Set() : new Set(preview.legacy_files))}>
              {allLegacyChecked ? 'Desmarcar todos' : 'Selecionar todos'}
            </button>
          </div>
          {preview.legacy_files.map(path => (
            <label key={path} className="check form-check">
              <input type="checkbox" checked={confirmedLegacy.has(path)} onChange={() => toggleSet(setConfirmedLegacy, path)} />
              <code>{path}</code>
            </label>
          ))}
        </fieldset>
      )}
    </div>

    <div className="creation-resource-list">
      <h4>Rótulos do repositório</h4>
      <p className="muted">
        {preview.missing_labels.length > 0
          ? `Serão criados no GitHub: ${preview.missing_labels.join(', ')}.`
          : 'Todos os 10 rótulos de triagem e wayfinder já existem no repositório.'}
      </p>
    </div>

    <div className="creation-resource-list">
      <h4>GitHub Project</h4>
      <p className="muted">{boardSetupSummary(preview)}</p>
      {preview.board_mode === 'awaiting_choice' && preview.board_candidates.length > 0 && (
        <fieldset role="radiogroup" aria-label="GitHub Projects vinculados ao repositório">
          <legend><b>Selecione um GitHub Project</b></legend>
          {preview.board_candidates.map(candidate => (
            <label key={candidate.id} className="import-board-option">
              <input
                type="radio"
                name="flow-setup-project"
                value={candidate.id}
                checked={selectedBoardId === candidate.id}
                onChange={() => setSelectedBoardId(candidate.id)}
              />
              <span>#{candidate.number} · {candidate.title}</span> <small className="muted">(@{candidate.owner_login})</small>
            </label>
          ))}
        </fieldset>
      )}
    </div>

    <div className="creation-resource-list">
      <h4>Aplicar <code>ready-for-agent</code> em lote</h4>
      {preview.ready_for_agent_candidates.length === 0 ? (
        <p className="muted">Nenhuma issue aberta com critérios válidos está sem o rótulo <code>ready-for-agent</code>.</p>
      ) : (
        <fieldset>
          <legend>Issues abertas elegíveis ({preview.ready_for_agent_candidates.length})</legend>
          <p className="muted">Nada é aplicado no GitHub sem confirmação. Marque as issues que devem receber <code>ready-for-agent</code>:</p>
          <div className="row">
            <button type="button" onClick={() => setConfirmedIssues(allIssuesChecked ? new Set() : new Set(preview.ready_for_agent_candidates.map(i => i.id)))}>
              {allIssuesChecked ? 'Desmarcar todas' : 'Selecionar todas'}
            </button>
          </div>
          {preview.ready_for_agent_candidates.map(issue => (
            <label key={issue.id} className="check form-check">
              <input type="checkbox" checked={confirmedIssues.has(issue.id)} onChange={() => toggleSet(setConfirmedIssues, issue.id)} />
              <span>#{issue.number} · {issue.title}</span>
            </label>
          ))}
        </fieldset>
      )}
    </div>

    {submitError && <div className="read-state" role="alert"><b>Falha ao configurar fluxo</b><p>{submitError}</p></div>}

    <div className="form-actions">
      <button type="button" onClick={onClose} disabled={busy}>Cancelar</button>
      <button type="button" className="primary" disabled={busy || needsBoardSelection} onClick={() => void applySetup()}>
        {busy ? 'Configurando…' : 'Configurar fluxo'}
      </button>
    </div>
  </section>;
}
