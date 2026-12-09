import { useEffect, useState, type ReactNode } from 'react';
import type { BoardCard, BoardView } from '#contracts';
import { announceScreen } from '../../app/presence.js';
import { buildHash } from '../../app/hash-route.js';
import { useProjects } from '../projects/useProjects.js';
import { assigneesLabel, badgeOf, cardReference, columnOrder, executeLabel, columnTitles, esteiraLabel, rateLimitedUntil, unblockLabel } from './board-model.js';
import { useBoard } from './useBoard.js';
import { useEsteira } from './useEsteira.js';
import { useExecute, type ExecuteTarget } from './useExecute.js';

export function BoardScreen({ projectId: routeProjectId, onOpenIssue }: { projectId: string | null; onOpenIssue: (projectId: string, issueId: string, trigger: HTMLElement) => void }) {
  const catalog = useProjects('', true);
  const projects = catalog.page?.items ?? [];
  const projectId = routeProjectId && projects.some(project => project.id === routeProjectId) ? routeProjectId : projects[0]?.id ?? null;
  const [doneExpanded, setDoneExpanded] = useState(false);
  const board = useBoard(projectId, doneExpanded);
  const esteira = useEsteira(board.reload);
  const execution = useExecute(board.reload);
  useEffect(() => setDoneExpanded(false), [projectId]);
  // The controller syncs the Board only while a tab looks at it: this screen announces itself and its project.
  useEffect(() => {
    if (!projectId) return;
    announceScreen('board', projectId);
    return () => announceScreen('other');
  }, [projectId]);

  if (catalog.error && !catalog.page) return <section className="card read-state" role="alert"><h2>Falha ao consultar projetos</h2><p>{catalog.error.message}</p><button type="button" onClick={catalog.retry}>Tentar novamente</button></section>;
  if (!catalog.page) return <section className="card read-state" role="status"><p>Consultando projetos…</p></section>;
  if (!projects.length) return <section className="card empty" role="status"><h2>Nenhum projeto cadastrado</h2><p>Cadastre um projeto para ver o Quadro. <a href="#principal/projetos">Abrir projetos</a></p></section>;

  const view = board.view;
  const blockedUntil = view ? rateLimitedUntil(view.sync) ?? (board.blockedUntilMs !== null && board.blockedUntilMs > Date.now() ? board.blockedUntilMs : null) : board.blockedUntilMs;
  const done = view?.done;
  return <section className="board" aria-labelledby="board-title" aria-busy={board.loading}>
    <div className="card board-head">
      <div className="line">
        <div><span className="eyebrow">GitHub Project · espelho</span><h2 id="board-title">Quadro</h2></div>
        <div className="row">
          <label className="board-select">Projeto <select value={projectId ?? ''} onChange={event => { window.location.hash = buildHash('quadro', new URLSearchParams({ projectId: event.currentTarget.value })); }}>
            {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
          </select></label>
          <button type="button" onClick={() => void board.sync()} disabled={board.syncing || blockedUntil !== null || !projectId}>{board.syncing ? 'Sincronizando…' : 'Sincronizar'}</button>
        </div>
      </div>
      {view && <div className="row board-facts">
        <span className={`pill ${view.esteira.ocupada ? 'warn' : view.esteira.ligada ? '' : 'neutral'}`}>Esteira: {esteiraLabel(view.esteira)}</span>
        <span className={`pill ${view.esteira.project_automation ? '' : 'neutral'}`}>Automação do projeto: {view.esteira.project_automation ? 'habilitada' : 'desabilitada'}</span>
        <span className="pill neutral">Fila Ready: {view.esteira.queue_size} no rodízio</span>
        <button type="button" className={view.esteira.ligada ? 'danger-button' : 'primary'} disabled={esteira.pending} onClick={() => void esteira.set(!view.esteira.ligada)}>{view.esteira.ligada ? 'Pausar novos inícios' : 'Ligar esteira'}</button>
      </div>}
      {blockedUntil !== null && <div className="notice board-rate" role="status"><b>GitHub bloqueou consultas temporariamente</b><p>Os cards abaixo continuam visíveis para consulta. A sincronização volta às <time dateTime={new Date(blockedUntil).toISOString()}>{unblockLabel(blockedUntil)}</time>.</p></div>}
      {view && <SyncNote sync={view.sync} blocked={blockedUntil !== null} />}
    </div>
    {board.error && !view && <section className="card read-state" role="alert"><h2>Não foi possível carregar o Quadro</h2><p>{board.error}</p><button type="button" onClick={board.reload}>Tentar novamente</button></section>}
    {view && <div className={`board-columns${done?.expanded ? ' board-columns-done-open' : ''}`}>
      {columnOrder.map(key => <Column key={key} title={columnTitles[key]} cards={view.columns[key]} onOpen={onOpenIssue} projectId={view.project_id} execution={execution} />)}
      {done?.expanded
        ? <Column title="Done" cards={done.cards} onOpen={onOpenIssue} projectId={view.project_id} execution={execution} action={<button type="button" className="board-link" onClick={() => setDoneExpanded(false)}>Recolher</button>}
          empty={done.loaded ? 'Nenhum card concluído.' : blockedUntil !== null ? `Done indisponível até ${unblockLabel(blockedUntil)}.` : 'Consultando Done…'} status={!done.loaded && blockedUntil === null} />
        : <section className="board-column board-done" aria-label="Done recolhida">
          <header className="line"><b>Done</b><button type="button" className="board-link" onClick={() => setDoneExpanded(true)} disabled={blockedUntil !== null}>Mostrar</button></header>
          <p className="muted board-done-note">Recolhida. Mostra as 20 mais recentes sob demanda.</p>
        </section>}
    </div>}
  </section>;
}

function SyncNote({ sync, blocked }: { sync: BoardView['sync']; blocked: boolean }) {
  if (blocked) return null;
  if (sync.state === 'never') return <p className="muted board-sync-note" role="status">Lendo o Project no GitHub pela primeira vez…</p>;
  if (sync.state === 'partial') return <p className="notice board-sync-note" role="status">A última leitura veio incompleta; os cards podem estar desatualizados. Use Sincronizar para ler de novo.</p>;
  if (sync.state === 'unavailable') return <p className="notice board-sync-note" role="alert">Não foi possível ler o Project no GitHub. Confira o vínculo do projeto e use Sincronizar para tentar de novo.</p>;
  return null;
}

type Execution = ReturnType<typeof useExecute>;
function Column({ title, cards, action, empty, status, onOpen, projectId, execution }: { title: string; cards: readonly BoardCard[]; action?: ReactNode; empty?: string; status?: boolean; onOpen: (projectId: string, issueId: string, trigger: HTMLElement) => void; projectId: string; execution: Execution }) {
  return <section className="board-column" aria-label={title}>
    <header className="line"><b>{title}</b>{action ?? <span className="muted">{cards.length}</span>}</header>
    {cards.length === 0 && empty && <p className="muted" role={status ? 'status' : undefined}>{empty}</p>}
    {cards.map(card => <Card key={card.item_id} card={card} onOpen={trigger => card.issue_id && onOpen(projectId, card.issue_id, trigger)} projectId={projectId} execution={execution} />)}
  </section>;
}

function Card({ card, onOpen, projectId, execution }: { card: BoardCard; onOpen: (trigger: HTMLElement) => void; projectId: string; execution: Execution }) {
  const badge = badgeOf(card);
  const action = executeLabel(card);
  const label = card.title ?? 'Título indisponível';
  return <article className={`board-card board-k-${card.situation.code}`}>
    <div className="board-card-top">
      <span className="muted">{card.url ? <a href={card.url} target="_blank" rel="noreferrer">{cardReference(card)}</a> : cardReference(card)}{card.adjusted && <span className="board-adjusted" title="Esta issue tem ajustes guardados na Fábrica"> · ⚙ ajustada</span>}</span>
      {badge && <span className={`board-badge board-b-${badge.tone}`}>{badge.text}</span>}
    </div>
    {card.kind === 'issue' && card.issue_id
      ? <button type="button" className="board-card-title board-card-link" onClick={event => onOpen(event.currentTarget)}>{label}</button>
      : <b className="board-card-title">{label}</b>}
    <small>{assigneesLabel(card)}</small>
    {action && card.issue_id && card.issue_version && <button type="button" className="board-card-action" disabled={execution.pending.has(card.issue_id)}
      aria-label={`${action} ${cardReference(card)}`}
      onClick={() => void execution.run({ projectId, issueId: card.issue_id!, issueVersion: card.issue_version!, reference: cardReference(card), rerun: action === 'Reexecutar' } satisfies ExecuteTarget)}>
      {execution.pending.has(card.issue_id) ? 'Executando…' : action}</button>}
  </article>;
}
