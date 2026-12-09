import { useState } from 'react';
import type { HttpOperationSummary, ProjectPage } from '#contracts';
import { HttpError, requestJson } from '../../api/http.js';
import { useToast } from '../../app/Toast.js';
import { unblockLabel } from '../board/board-model.js';
import { usePipelineSwitch } from '../board/usePipelineSwitch.js';
import { useActiveAttempt } from './useActiveAttempt.js';
import { useOperation } from './useOperation.js';
import type { OnboardingController } from '../onboarding/useOnboarding.js';
import { UnknownState } from '../../app/OperatorSupport.js';
import { dashboardConditions, conditionDestination } from './dashboard-conditions.js';
import { diagnosticCopyFor, operatorCodeLabel, operatorState } from '../../app/operator-language.js';
import { AttemptStageSummary } from '../attempts/AttemptStageSummary.js';

type Props = {
  projects: ProjectPage | null;
  projectsLoad: { loading: boolean; refreshing: boolean; error: { message: string; requestId: string | null } | null; stale: boolean; empty: boolean };
  onRefreshProjects: () => void;
  onboarding: OnboardingController;
  onOpenSetup: (trigger: HTMLElement) => void;
  onAttempt: (attemptId: string, projectId: string) => void;
  onAuthority: (attemptId: string, trigger: HTMLElement) => void;
  onOpenIssue: (projectId: string, issueId: string, trigger: HTMLElement) => void;
};

export function ProjectPrerequisiteStatus({ prerequisites }: { prerequisites: ProjectPage['items'][number]['prerequisites'] }) {
  const pending = prerequisites.filter((item) => item.code !== 'EXECUTION_REVALIDATION_REQUIRED').length;
  return <span className={pending ? 'project-pending' : 'success'}>{pending ? `${pending} ${pending === 1 ? 'pré-requisito pendente' : 'pré-requisitos pendentes'}` : 'Sem impedimentos registrados'}</span>;
}

/** Próximos candidatos: the rotation order read from the Quadro snapshots, never from GitHub. */
export function NextCandidates({ summary, onOpenIssue }: { summary: HttpOperationSummary; onOpenIssue: (projectId: string, issueId: string, trigger: HTMLElement) => void }) {
  const { candidate_observation: observation, next_candidates: candidates } = summary;
  if (observation.state === 'no_snapshot') return <p className="empty-inline" role="status">Sincronize para ver os candidatos. O Quadro ainda não leu o GitHub desde que o controlador iniciou.</p>;
  return <>
    {!summary.automation.enabled && <p className="notice compact-notice">Esteira pausada: nenhum início automático.</p>}
    {candidates.length === 0
      ? <p className="empty-inline" role="status">Fila Ready vazia nos projetos com automação habilitada.</p>
      : <ol className="dashboard-candidates">{candidates.map((candidate, index) => <li key={`${candidate.project_id}:${candidate.issue_id}`}><span className="dashboard-candidate-position">{index + 1}</span><div><button type="button" className="dashboard-candidate-title" onClick={event => onOpenIssue(candidate.project_id, candidate.issue_id, event.currentTarget)}>{candidate.number === null ? candidate.title ?? 'Issue sem número' : `#${candidate.number} · ${candidate.title ?? 'Título indisponível'}`}</button><small>{candidate.project_name} · Fila Ready</small></div></li>)}</ol>}
    {observation.has_more && <p className="muted">Há mais cards na Fila Ready além dos cinco primeiros.</p>}
    {observation.available_count > 0 && <p className="muted">{observation.available_count} {observation.available_count === 1 ? 'card disponível' : 'cards disponíveis'} no Quadro.</p>}
  </>;
}

function RequestNote({ loading, error, stale, empty, label }: {
  loading: boolean; refreshing: boolean; error: string | null; stale: boolean; empty?: string | undefined; label: string;
}) {
  if (error) return <div className="read-state read-state-inline" role="alert"><b>Falha nesta consulta</b><p>{error}</p><p className="muted"><strong>Próxima ação:</strong> Atualize esta seção; a leitura anterior continua identificada enquanto isso.</p>{stale && <p className="stale-note">Os dados abaixo são da consulta anterior.</p>}</div>;
  if (loading) return <p className="muted" role="status">Consultando {label}…</p>;
  if (empty) return <p className="empty-inline" role="status">{empty}</p>;
  return null;
}

export function DashboardPanel({ projects, projectsLoad, onRefreshProjects, onboarding, onOpenSetup, onAttempt, onAuthority, onOpenIssue }: Props) {
  const operation = useOperation(true);
  const active = useActiveAttempt(true);
  const toast = useToast();
  const pipelineSwitch = usePipelineSwitch(operation.refresh);
  const [syncing, setSyncing] = useState(false);
  const summary = operation.data;
  const blockedUntilMs = summary?.candidate_observation.retry_at_ms ?? null;
  const blocked = blockedUntilMs !== null && blockedUntilMs > Date.now();
  const refreshing = operation.loading || operation.refreshing || active.loading || active.refreshing || projectsLoad.loading || syncing;

  /** `Atualizar painel`: the projects with automation on read GitHub again; the rest of the panel reads the controller. */
  async function refreshPanel(): Promise<void> {
    if (refreshing || blocked) return;
    setSyncing(true);
    try {
      await requestJson('/api/v1/board/sync', { method: 'POST', body: '{}' });
    } catch (error: unknown) {
      toast.show({ tone: 'attention', title: 'Não foi possível sincronizar os projetos', detail: error instanceof HttpError ? error.message : 'O controlador não respondeu. Tente de novo.' });
    } finally {
      setSyncing(false);
    }
    operation.refresh(); active.refresh(); onRefreshProjects();
  }

  const onboardingView = onboarding.load.snapshot?.settings.onboarding;

  const conditions = dashboardConditions([
    ...(summary?.impediments.filter(item => item.state !== 'passed').map(item => ({ ...item, previous: Boolean(operation.error) })) ?? []),
    ...(onboardingView?.prerequisites.map(item => ({ code: item.code, cause: item.message, recovery: item.recovery, previous: Boolean(onboarding.load.error) })) ?? []),
  ]);

  return <div className="dashboard-panels" aria-label="Resumo operacional">
    <section className="card dashboard-context-card">
      <div className="line panel-title"><div><span className="eyebrow">Visão geral</span><h2>Operação</h2></div><div className="row"><button type="button" onClick={() => void refreshPanel()} aria-disabled={refreshing} disabled={blocked} title={blocked ? `GitHub bloqueado até ${unblockLabel(blockedUntilMs!)}` : undefined}>{syncing ? 'Sincronizando…' : 'Atualizar painel'}</button></div></div>
      <RequestNote loading={operation.loading} refreshing={operation.refreshing} error={operation.error} stale={operation.stale} label="conta e operação" />
{summary && <dl className="dashboard-facts"><div><dt>Conta GitHub</dt><dd>{summary.account.login ?? (summary.account.id ? 'Login ainda não consultado' : 'Sem vínculo confirmado')}</dd></div><div><dt>Automação</dt><dd>{summary.automation.dispatch_paused ? 'Pausada' : summary.automation.enabled ? 'Habilitada' : 'Desabilitada'}{!summary.automation.dispatch_paused && <button type="button" className={summary.automation.enabled ? 'danger-button dashboard-pipeline-switch' : 'primary dashboard-pipeline-switch'} disabled={pipelineSwitch.pending} onClick={() => void pipelineSwitch.set(!summary.automation.enabled)}>{summary.automation.enabled ? 'Pausar novos inícios' : 'Ligar esteira'}</button>}</dd></div><div><dt>Última observação Maestri</dt><dd>{summary.integration_status.state === 'observed' ? operatorState(summary.integration_status.observation?.state).label : 'Ainda não consultada'}{summary.integration_status.state === 'observed' && summary.integration_status.observation && !operatorState(summary.integration_status.observation.state).known && <UnknownState value={summary.integration_status.observation.state} />}</dd></div></dl>}
    </section>

    {!onboardingView && onboarding.load.loading && <section className="card onboarding-dashboard-card" role="status"><div><span className="eyebrow">Configuração inicial</span><h2>Consultando o progresso salvo…</h2></div></section>}
    {!onboardingView && onboarding.load.error && <section className="card onboarding-dashboard-card" aria-labelledby="onboarding-dashboard-title">
      <div><span className="eyebrow">Configuração inicial</span><h2 id="onboarding-dashboard-title">Não foi possível consultar o progresso</h2><p>{onboarding.load.error.message}</p><p><strong>Próxima ação:</strong> tente consultar novamente antes de salvar outra etapa.</p></div>
      <button type="button" onClick={() => void onboarding.refresh()}>Tentar novamente</button>
    </section>}
    {onboardingView && onboardingView.completed_at_ms === null && <section className="card onboarding-dashboard-card" aria-labelledby="onboarding-dashboard-title">
      <div><span className="eyebrow">Primeiros passos</span><h2 id="onboarding-dashboard-title">Configuração inicial</h2>
        <p>{onboardingView.first_incomplete_step ? `Próxima etapa: ${({ github: 'Conectar GitHub', projects_root: 'Escolher a pasta dos projetos', profiles: 'Configurar os perfis' } as const)[onboardingView.first_incomplete_step]}.` : 'As etapas estão prontas para conclusão.'}</p>
        {onboarding.load.error && <><small role="alert">A atualização falhou; consulte novamente antes de salvar. {onboarding.load.error.message}</small></>}
      </div>
      <button type="button" className="primary" data-initial-setup-trigger onClick={(event) => onOpenSetup(event.currentTarget)}>Continuar configuração</button>
    </section>}
    <div className="dashboard-grid">
      <section className="card dashboard-active">
        <div className="line panel-title"><div><span className="eyebrow">Agora</span><h2>Tentativa ativa</h2></div></div>
        <RequestNote loading={active.loading && !active.valid} refreshing={active.refreshing} error={active.error} stale={active.stale} empty={active.valid && !active.data ? 'Nenhuma tentativa ativa.' : undefined} label="a tentativa ativa" />
        {active.data && <AttemptStageSummary activity={summary?.active_attempt?.id === active.data.id ? summary.stage_activity : null} stale={Boolean(active.error || operation.error)} />}
        {active.data && <div className="dashboard-record"><b>Issue #{active.data.issue_number}</b><p>Resultado: {operatorState(active.data.result ?? 'running').label}{active.data.suspension && !['HUMAN_DECISION', 'TRACKING_LOST'].includes(active.data.suspension) ? ` · ${operatorCodeLabel(active.data.suspension)}` : ''}</p>{[active.data.phase, ...(active.data.result ? [active.data.result] : [])].filter((value) => !operatorState(value).known).map((value) => <UnknownState key={value} value={value} />)}<div className="row"><button type="button" onClick={() => onAttempt(active.data!.id, active.data!.project_id)}>Abrir detalhe e ações disponíveis</button><button type="button" onClick={(event) => onAuthority(active.data!.id, event.currentTarget)}>Ver autoridade</button></div></div>}
      </section>

      <section className="card dashboard-blockers">
        <div className="line panel-title"><div><span className="eyebrow">Bloqueios</span><h2>Impedimentos atuais</h2></div><a href="#principal/configuracao">Configuração</a></div>
        <RequestNote loading={operation.loading} refreshing={operation.refreshing} error={operation.error} stale={operation.stale} empty={summary && conditions.length === 0 ? 'Nenhum impedimento observado nesta consulta.' : undefined} label="impedimentos" />
        {conditions.map((item, index) => { const destination = conditionDestination(item); const copy = diagnosticCopyFor(item.code, 'blocked', item.cause, item.recovery); return <div className="dashboard-record" key={index}><p>{item.previous && <strong>Leitura anterior · </strong>}{copy.cause}</p><a href={destination.href}>{destination.label}</a></div>; })}
      </section>

      <section className="card dashboard-queue">
        <div className="line panel-title"><div><span className="eyebrow">A seguir</span><h2>Próximos candidatos</h2></div><a href="#principal/quadro">Abrir quadro</a></div>
        <RequestNote loading={operation.loading && !summary} refreshing={operation.refreshing} error={operation.error} stale={operation.stale} label="candidatos" />
        {summary && <NextCandidates summary={summary} onOpenIssue={onOpenIssue} />}
      </section>

      <section className="card dashboard-results">
        <div className="line panel-title"><div><span className="eyebrow">Histórico</span><h2>Resultados recentes</h2></div><a href="#principal/tentativas">Ver histórico</a></div>
        <RequestNote loading={operation.loading} refreshing={operation.refreshing} error={operation.error} stale={operation.stale} empty={summary && summary.recent_results.length === 0 ? 'Nenhum resultado registrado.' : undefined} label="resultados" />
        {summary?.recent_results.map((result) => <article className="dashboard-record dashboard-result" key={result.id}><div><button type="button" className="result-link" onClick={() => onAttempt(result.id, result.project_id)}><b>Issue #{result.issue_number}</b>{result.issue_title ? ` - ${result.issue_title}` : ''}</button><small>{projects?.items.find(project => project.id === result.project_id)?.name ?? 'Projeto fora desta lista'}</small></div><div className="result-meta"><span className={`pill result-${result.result ?? 'running'}`}>{operatorState(result.result ?? result.phase).label}</span><time dateTime={new Date(result.updated_at_ms).toISOString()}>{new Date(result.updated_at_ms).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}</time></div>{!operatorState(result.result ?? result.phase).known && <UnknownState value={result.result ?? result.phase} />}</article>)}
      </section>



      <section className="card dashboard-projects">
        <div className="line panel-title"><h2>Projetos recentes</h2><a href="#principal/projetos">Ver projetos</a></div>
        <RequestNote loading={projectsLoad.loading && !projects} refreshing={projectsLoad.refreshing} error={projectsLoad.error?.message ?? null} stale={projectsLoad.stale} empty={projectsLoad.empty ? 'Nenhum projeto cadastrado.' : undefined} label="projetos" />
        {projects?.items.slice(0, 4).map((project) => <div className="event" key={project.id}><div><b>{project.name}</b><p>{project.base_branch}</p></div><ProjectPrerequisiteStatus prerequisites={project.prerequisites} /></div>)}
      </section>
    </div>
  </div>;
}
