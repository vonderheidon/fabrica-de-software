import { useCallback, useEffect, useRef, useState } from 'react';
import type { DeliveryMode, IssueSettingsSection, IssueView } from '#contracts';
import { HttpError } from '../../api/http.js';
import { readIssue, resetIssueSettings, saveIssueSettings } from '../../api/issues.js';
import { deliveryModeLabel } from '../../app/delivery-modes.js';
import { useToast } from '../../app/Toast.js';
import { badgeOf, cardReference, executeLabel } from '../board/board-model.js';
import { useExecute } from '../board/useExecute.js';
import { Markdown } from './Markdown.js';
import { draftOf, inputOf, isDirty, lastAttemptLabel, lockedMessage, statusLabel, type SettingsDraft } from './issue-model.js';

const EVENT_COALESCE_MS = 250;
const modes: DeliveryMode[] = ['icr', 'commit', 'pr'];
type Load = { status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; view: IssueView };

/** Reads the modal data of an issue and re-reads it when the Board or the settings change. */
function useIssue(projectId: string, issueId: string) {
  const [load, setLoad] = useState<Load>({ status: 'loading' });
  const [reloadKey, setReloadKey] = useState(0);
  const timer = useRef<number | undefined>();
  const reload = useCallback(() => setReloadKey(value => value + 1), []);
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    readIssue(projectId, issueId, controller.signal).then(view => { if (active) setLoad({ status: 'ready', view }); }).catch((failure: unknown) => {
      if (!active || (failure instanceof DOMException && failure.name === 'AbortError')) return;
      setLoad(current => current.status === 'ready' ? current : { status: 'error', message: failure instanceof HttpError ? failure.message : 'Não foi possível consultar a issue.' });
    });
    return () => { active = false; controller.abort(); };
  }, [projectId, issueId, reloadKey]);
  useEffect(() => {
    const onSignal = (event: Event): void => {
      const notice = (event as CustomEvent).detail as { event_type?: string; project_id?: string; entity?: { id?: string } } | undefined;
      if (event.type === 'factory-controller-event' && notice?.event_type && !/^(?:board\.updated|issue\.settings-updated|attempt\.|queue\.updated)/u.test(notice.event_type)) return;
      if (notice?.project_id && notice.project_id !== projectId && notice.entity?.id !== projectId) return;
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(reload, EVENT_COALESCE_MS);
    };
    window.addEventListener('factory-controller-event', onSignal);
    window.addEventListener('factory-controller-resync', onSignal);
    return () => { window.clearTimeout(timer.current); window.removeEventListener('factory-controller-event', onSignal); window.removeEventListener('factory-controller-resync', onSignal); };
  }, [projectId, reload]);
  return { load, reload };
}

/** The modal of the issue, the same on every screen: card facts, Objetivo, Critérios de aceite and Como executar. */
export function IssueDialog({ projectId, issueId, onOpenAttempt }: { projectId: string; issueId: string; onOpenAttempt: (attemptId: string) => void }) {
  const { load, reload } = useIssue(projectId, issueId);
  if (load.status === 'loading') return <p className="muted" role="status">Consultando a issue…</p>;
  if (load.status === 'error') return <div className="read-state" role="alert"><h3>Não foi possível abrir a issue</h3><p>{load.message}</p><button type="button" onClick={reload}>Tentar novamente</button></div>;
  return <IssueBody view={load.view} reload={reload} onOpenAttempt={onOpenAttempt} />;
}

function IssueBody({ view, reload, onOpenAttempt }: { view: IssueView; reload: () => void; onOpenAttempt: (attemptId: string) => void }) {
  const execution = useExecute(reload);
  const [dirty, setDirty] = useState(false);
  const action = view.known_from === 'snapshot' && view.situation ? executeLabel({ kind: view.kind, column: view.column, situation: view.situation, issue_version: view.issue_version }) : null;
  const running = execution.pending.has(view.issue_id);
  const badge = view.situation ? badgeOf({ column: view.column, situation: view.situation, assignees: view.assignees }) : null;
  const reference = view.number !== null ? `#${view.number}` : cardReference({ kind: view.kind, number: null });
  return <section className="issue-dialog" aria-labelledby="issue-title">
    <div className="line">
      <span className="eyebrow">{view.project.name} · {reference}</span>
      <span className="row">{view.adjusted && <span className="issue-adjusted" title="Esta issue tem ajustes guardados na Fábrica">⚙ ajustada</span>}{badge && <span className={`board-badge board-b-${badge.tone}`}>{badge.text}</span>}</span>
    </div>
    <h3 id="issue-title">{view.title ?? 'Título indisponível'}</h3>
    {view.known_from === 'history' && <p className="notice compact-notice" role="status">Esta issue não está no Quadro lido: os dados abaixo vêm do histórico da Fábrica. Sincronize o Quadro para ver o estado atual.</p>}
    <dl className="issue-facts">
      <div><dt>Status no Quadro</dt><dd>{statusLabel(view.column)}</dd></div>
      <div><dt>Responsável</dt><dd>{view.assignees.length ? view.assignees.map(person => `@${person.login}`).join(', ') : 'Sem responsável'}</dd></div>
      <div><dt>Bloqueadores abertos</dt><dd>{view.open_blockers.length ? view.open_blockers.map(number => `#${number}`).join(', ') : 'Nenhum'}</dd></div>
      <div><dt>Última tentativa</dt><dd>{view.last_attempt
        ? <>{lastAttemptLabel(view.last_attempt)} · <button type="button" className="board-link issue-attempt-link" onClick={() => onOpenAttempt(view.last_attempt!.id)}>abrir tentativa</button></>
        : 'Nenhuma'}</dd></div>
    </dl>
    {view.kind === 'issue' && view.known_from === 'snapshot' && <>
      <section className="issue-section" aria-labelledby="issue-objective"><h4 id="issue-objective">Objetivo</h4>{view.objective ? <Markdown source={view.objective} /> : <p className="muted">A issue não traz um objetivo.</p>}</section>
      <section className="issue-section" aria-labelledby="issue-criteria"><h4 id="issue-criteria">Critérios de aceite</h4>
        {view.criteria_valid && view.criteria?.length
          ? <ol className="issue-criteria">{view.criteria.map(criterion => <li key={criterion.id}><code>{criterion.id}</code> <Markdown source={criterion.text} /></li>)}</ol>
          : <p className="notice compact-notice">Faltam critérios de aceite em lista Markdown. Edite a issue no GitHub para liberar a execução.</p>}</section>
    </>}
    {view.kind === 'draft' && <p className="notice compact-notice">Rascunho do Project: converta em issue no GitHub para poder executar.</p>}
    {view.kind === 'issue' && <ExecutionSettings key={view.settings.etag} view={view} onChanged={reload} onDirty={setDirty} />}
    <div className="issue-actions">{action && view.issue_version && <button type="button" className="primary issue-execute" disabled={running || dirty}
      title={dirty ? 'Salve ou descarte os ajustes antes de executar.' : undefined}
      onClick={() => void execution.run({ projectId: view.project.id, issueId: view.issue_id, issueVersion: view.issue_version!, reference: reference, rerun: action === 'Reexecutar' })}>
      {running ? 'Executando…' : action}</button>}{view.url && <a className="issue-link" href={view.url} target="_blank" rel="noreferrer">Abrir no GitHub ↗</a>}</div>
  </section>;
}

function summaryOf(section: IssueSettingsSection): string {
  const d = section.project_default;
  return `${deliveryModeLabel[d.delivery_mode]} · Implementador: ${d.implementer_profile?.name ?? 'não definido'} · Revisor: ${d.reviewer_profile?.name ?? 'não definido'}`;
}

function ExecutionSettings({ view, onChanged, onDirty }: { view: IssueView; onChanged: () => void; onDirty: (dirty: boolean) => void }) {
  const section = view.settings;
  const toast = useToast();
  const [draft, setDraft] = useState<SettingsDraft>(() => draftOf(section));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dirty = isDirty(section, draft);
  useEffect(() => { onDirty(dirty); return () => onDirty(false); }, [dirty, onDirty]);
  const set = (change: Partial<SettingsDraft>): void => setDraft(current => ({ ...current, ...change }));
  const label = view.number !== null ? `#${view.number}` : 'a issue';

  async function save(): Promise<void> {
    setBusy(true); setError(null);
    try {
      if (draft.mode === 'project') await resetIssueSettings(view.project.id, view.issue_id, section.etag);
      else await saveIssueSettings(view.project.id, view.issue_id, section.etag, inputOf(draft));
      toast.show({ tone: 'success', title: draft.mode === 'project' ? `${label} volta ao padrão do projeto` : `Ajustes salvos para ${label}`,
        detail: 'Valem em toda execução até você voltar ao padrão. Ficam guardados na Fábrica, não no GitHub.' });
      window.dispatchEvent(new Event('factory-controller-resync'));
      onChanged();
    } catch (failure: unknown) {
      setError(failure instanceof HttpError ? failure.message : 'Não foi possível salvar os ajustes.');
      if (failure instanceof HttpError && (failure.status === 409 || failure.status === 404)) onChanged();
    } finally { setBusy(false); }
  }

  return <section className="issue-section issue-exec" aria-labelledby="issue-exec-title">
    <h4 id="issue-exec-title">Como executar</h4>
    {section.warnings.map(warning => <p key={warning.role} className="notice compact-notice" role="alert">
      O perfil {warning.role === 'implementer' ? 'do Implementador' : 'do Revisor'} desta issue, <b>{warning.profile_name}</b>, foi excluído. Escolha outro perfil ou volte ao padrão do projeto para poder executar.</p>)}
    {!section.editable
      ? <ReadOnlySettings section={section} />
      : <>
        <label className="issue-radio"><input type="radio" name="issue-exec-mode" checked={draft.mode === 'project'} disabled={busy} onChange={() => set({ mode: 'project' })} /> Padrão do projeto <small>({summaryOf(section)})</small></label>
        <label className="issue-radio"><input type="radio" name="issue-exec-mode" checked={draft.mode === 'custom'} disabled={busy} onChange={() => set({ mode: 'custom' })} /> Ajustes só para esta issue</label>
        {draft.mode === 'custom' && <fieldset className="issue-fields" disabled={busy}>
          <label>Modo de entrega <select value={draft.deliveryMode} onChange={event => set({ deliveryMode: event.currentTarget.value as DeliveryMode | '' })}>
            <option value="">Padrão do projeto ({deliveryModeLabel[section.project_default.delivery_mode]})</option>
            {modes.map(mode => <option key={mode} value={mode}>{deliveryModeLabel[mode]}</option>)}</select></label>
          <label>Perfil do Implementador <select value={draft.implementer} onChange={event => set({ implementer: event.currentTarget.value })}>
            <option value="">Padrão do projeto ({section.project_default.implementer_profile?.name ?? 'não definido'})</option>
            {section.profiles.implementer.map(profile => <option key={profile.id} value={profile.id}>{profile.name}</option>)}</select></label>
          <label>Perfil do Revisor <select value={draft.reviewer} onChange={event => set({ reviewer: event.currentTarget.value })}>
            <option value="">Padrão do projeto ({section.project_default.reviewer_profile?.name ?? 'não definido'})</option>
            {section.profiles.reviewer.map(profile => <option key={profile.id} value={profile.id}>{profile.name}</option>)}</select></label>
          <label>Branch de entrega <select value={draft.branch} onChange={event => set({ branch: event.currentTarget.value as SettingsDraft['branch'] })}>
            <option value="">Padrão do projeto</option><option value="new">Branch nova</option><option value="existing">Branch em checkout</option></select></label>
          {draft.branch === 'new' && <label>Nome da branch nova <input value={draft.branchName} maxLength={1024} placeholder="Sugerido a partir da issue" onChange={event => set({ branchName: event.currentTarget.value })} /></label>}
          <label>Orientação adicional <textarea rows={3} maxLength={8192} value={draft.guidance} placeholder="Opcional" onChange={event => set({ guidance: event.currentTarget.value })} /></label>
        </fieldset>}
        <p className="muted issue-exec-note">Vale para o Executar de agora ou da Fila Ready, até você voltar ao padrão. Fica guardado na Fábrica; não altera a issue no GitHub. A branch de entrega vale só nos modos com commit.</p>
        {error && <p className="notice compact-notice" role="alert">{error}</p>}
        <div className="row"><button type="button" disabled={!dirty || busy} onClick={() => void save()}>{busy ? 'Salvando…' : 'Salvar ajustes'}</button></div>
      </>}
  </section>;
}

function ReadOnlySettings({ section }: { section: IssueSettingsSection }) {
  const saved = section.saved;
  const profile = (role: 'implementer' | 'reviewer'): string => {
    const id = saved?.[`${role}_profile_id`] ?? null;
    if (id === null) return `Padrão do projeto (${section.project_default[`${role}_profile`]?.name ?? 'não definido'})`;
    return section.profiles[role].find(item => item.id === id)?.name ?? section.warnings.find(item => item.profile_id === id)?.profile_name ?? 'Perfil indisponível';
  };
  return <>
    {section.locked_reason && <p className="notice compact-notice" role="status">{lockedMessage(section.locked_reason)}</p>}
    {saved ? <dl className="issue-facts">
      <div><dt>Modo de entrega</dt><dd>{saved.delivery_mode ? deliveryModeLabel[saved.delivery_mode] : 'Padrão do projeto'}</dd></div>
      <div><dt>Perfil do Implementador</dt><dd>{profile('implementer')}</dd></div>
      <div><dt>Perfil do Revisor</dt><dd>{profile('reviewer')}</dd></div>
      <div><dt>Branch de entrega</dt><dd>{saved.delivery_branch ? (saved.delivery_branch.kind === 'existing' ? 'Branch em checkout' : `Branch nova${saved.delivery_branch.name ? ` · ${saved.delivery_branch.name}` : ''}`) : 'Padrão do projeto'}</dd></div>
      {saved.guidance && <div><dt>Orientação adicional</dt><dd>{saved.guidance}</dd></div>}
    </dl> : <p>Padrão do projeto: {summaryOf(section)}.</p>}
  </>;
}
