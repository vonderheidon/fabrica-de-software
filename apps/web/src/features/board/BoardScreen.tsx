import { useEffect, useState, type CSSProperties, type DragEvent, type ReactNode } from 'react';
import type { BoardCard, BoardColumnKey, BoardView, IssueStatusTarget } from '#contracts';
import { useAnnounceScreen } from '../../app/presence.js';
import { buildHash } from '../../app/hash-route.js';
import { CustomSelect } from '../../app/CustomSelect.js';
import { useProjects } from '../projects/useProjects.js';
import { assigneesLabel, badgeOf, canDrag, canReorder, cardReference, closedOutsideDone, dragKind, dropIndex, dropTarget, itemClosedOffNotice, executeLabel, guideActionOf, columnTitles, boardTabs, laneTitles, lanesOfTab, mapFactsLabel, mapTicketTypeLabel, type BoardTab, type GuideCardAction, type LaneKey, pipelineLabel, rateLimitedUntil, unblockLabel, withPendingDone, withPendingMoves, type PendingMove } from './board-model.js';
import { useBoard } from './useBoard.js';
import { usePipelineSwitch } from './usePipelineSwitch.js';
import { useExecute, type ExecuteTarget } from './useExecute.js';
import { useMove } from './useMove.js';
import { useGuide } from './useGuide.js';

export function BoardScreen({ projectId: routeProjectId, tab, onOpenIssue }: { projectId: string | null; tab: BoardTab; onOpenIssue: (projectId: string, issueId: string, trigger: HTMLElement) => void }) {
  const catalog = useProjects('', true);
  const projects = catalog.page?.items ?? [];
  const projectId = routeProjectId && projects.some(project => project.id === routeProjectId) ? routeProjectId : projects[0]?.id ?? null;
  const [doneExpanded, setDoneExpanded] = useState(false);
  const lanes = lanesOfTab(tab);
  const board = useBoard(projectId, doneExpanded && lanes.includes('done'));
  const pipelineSwitch = usePipelineSwitch(board.reload);
  const execution = useExecute(board.reload);
  const movement = useMove(board.reload, board.view);
  const guide = useGuide(projectId);
  const [drag, setDrag] = useState<{ card: BoardCard; from: BoardColumnKey } | null>(null);
  const [over, setOver] = useState<LaneKey | null>(null);
  useEffect(() => { setDoneExpanded(false); setDrag(null); setOver(null); }, [projectId]);
  // The controller syncs the Board only while a tab looks at it: this screen announces itself and its project.
  useAnnounceScreen(projectId ? 'board' : null, projectId);

  if (catalog.error && !catalog.page) return <section className="card read-state" role="alert"><h2>Falha ao consultar projetos</h2><p>{catalog.error.message}</p><button type="button" onClick={catalog.retry}>Tentar novamente</button></section>;
  if (!catalog.page) return <section className="card read-state" role="status"><p>Consultando projetos…</p></section>;
  if (!projects.length) return <section className="card empty" role="status"><h2>Nenhum projeto cadastrado</h2><p>Cadastre um projeto para ver o Quadro. <a href="#principal/projetos">Abrir projetos</a></p></section>;

  const view = board.view && { ...board.view, columns: withPendingMoves(board.view.columns, movement.moves, board.view.project_id), done: withPendingDone(board.view.columns, board.view.done, movement.moves, board.view.project_id) };
  const blockedUntil = view ? rateLimitedUntil(view.sync) ?? (board.blockedUntilMs !== null && board.blockedUntilMs > Date.now() ? board.blockedUntilMs : null) : board.blockedUntilMs;
  const done = view?.done;
  const dnd: Dnd = {
    drag, over, rateLimited: blockedUntil !== null,
    busy: issueId => execution.pending.has(issueId) || movement.moving(issueId),
    moving: movement.moving,
    start: (card, from) => { setDrag({ card, from }); },
    end: () => { setDrag(null); setOver(null); },
    enter: column => setOver(column),
    leave: column => setOver(current => (current === column ? null : current)),
    // `index`: where the card was dropped among the cards of the column, without the dragged one.
    drop: (column, index) => {
      const moved = drag; setDrag(null); setOver(null);
      if (!moved || !view || !moved.card.issue_id || !moved.card.issue_version || dropTarget(column, moved.from, dragKind(moved.card)) !== 'allowed') return;
      const from = moved.from as PendingMove['from'];
      // Dropped where it already is: nothing to send.
      if (column === from && index === view.columns[from].findIndex(candidate => candidate.item_id === moved.card.item_id)) return;
      const to: IssueStatusTarget = column === 'done' ? 'Done' : column === 'ready' ? 'Ready' : 'Backlog';
      void movement.run({ projectId: view.project_id, issueId: moved.card.issue_id, issueVersion: moved.card.issue_version, reference: cardReference(moved.card), from, to, ...(to === 'Done' ? {} : { position: index }) });
    },
  };
  return <section className="board" aria-labelledby="board-title" aria-busy={board.loading}>
    <div className="card board-head">
      <div className="line">
        <div><span className="eyebrow">GitHub Project · espelho</span><h2 id="board-title">Quadro</h2></div>
        <div className="row">
          <span className="board-select"><label htmlFor="board-project">Projeto</label><CustomSelect id="board-project" searchable={false} value={projectId ?? ''} onChange={event => { window.location.hash = buildHash('quadro', new URLSearchParams({ projectId: event.currentTarget.value, view: tab })); }}>
            {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
          </CustomSelect></span>
          <button type="button" onClick={() => void board.sync()} disabled={board.syncing || blockedUntil !== null || !projectId}>{board.syncing ? 'Sincronizando…' : 'Sincronizar'}</button>
          <button type="button" className="primary" onClick={() => void guide.open(false)} disabled={guide.pending || !projectId}>Conversar com o Guia</button>
          <button type="button" onClick={() => void guide.open(true)} disabled={guide.pending || !projectId} title="Abre outro terminal do Guia, mesmo com uma sessão aberta">Nova sessão</button>
        </div>
      </div>
      {view && <div className="row board-facts">
        <span className={`pill ${view.pipeline.busy ? 'warn' : view.pipeline.enabled ? '' : 'neutral'}`}>Esteira: {pipelineLabel(view.pipeline)}</span>
        <span className={`pill ${view.pipeline.project_automation ? '' : 'neutral'}`}>Automação do projeto: {view.pipeline.project_automation ? 'habilitada' : 'desabilitada'}</span>
        <span className="pill neutral">Fila Ready: {view.pipeline.queue_size} no rodízio</span>
        <button type="button" className={view.pipeline.enabled ? 'danger-button' : 'primary'} disabled={pipelineSwitch.pending} onClick={() => void pipelineSwitch.set(!view.pipeline.enabled)}>{view.pipeline.enabled ? 'Pausar novos inícios' : 'Ligar esteira'}</button>
      </div>}
      {blockedUntil !== null && <div className="notice board-rate" role="status"><b>GitHub bloqueou consultas temporariamente</b><p>Os cards abaixo continuam visíveis para consulta. A sincronização volta às <time dateTime={new Date(blockedUntil).toISOString()}>{unblockLabel(blockedUntil)}</time>.</p></div>}
      {view && <SyncNote sync={view.sync} blocked={blockedUntil !== null} />}
      {view?.item_closed_workflow === 'off' && <p className="notice board-sync-note" role="status">{itemClosedOffNotice}</p>}
    </div>
    {board.error && !view && <section className="card read-state" role="alert"><h2>Não foi possível carregar o Quadro</h2><p>{board.error}</p><button type="button" onClick={board.reload}>Tentar novamente</button></section>}
    {view && <div className="board-tabs" role="tablist" aria-label="Raias do Quadro">
      {boardTabs.map(candidate => <button key={candidate.key} type="button" role="tab" id={`board-tab-${candidate.key}`} aria-selected={candidate.key === tab} className={candidate.key === tab ? 'board-tab board-tab-on' : 'board-tab'}
        onClick={() => { window.location.hash = buildHash('quadro', new URLSearchParams({ ...(projectId ? { projectId } : {}), view: candidate.key })); }}>{candidate.label}</button>)}
    </div>}
    {view && <div className="board-columns" role="tabpanel" aria-labelledby={`board-tab-${tab}`} style={{ '--lanes': lanes.length } as CSSProperties}>
      {lanes.map(lane => {
        if (lane === 'maps') return <Lane key={lane} laneKey={lane} title={laneTitles.maps} marker="maps" cards={view.columns.maps} empty="Nenhum mapa." onOpen={onOpenIssue} projectId={view.project_id} execution={execution} guide={guide} dnd={dnd} pipelineBusy={view.pipeline.busy} />;
        if (lane === 'triage') return <Lane key={lane} laneKey={lane} title={laneTitles.triage} marker="triage" cards={view.columns.triage} onOpen={onOpenIssue} projectId={view.project_id} execution={execution} guide={guide} dnd={dnd} pipelineBusy={view.pipeline.busy} />;
        if (lane !== 'done') return <Lane key={lane} laneKey={lane} title={columnTitles[lane]} cards={view.columns[lane]} onOpen={onOpenIssue} projectId={view.project_id} execution={execution} guide={guide} dnd={dnd} pipelineBusy={view.pipeline.busy} />;
        return done?.expanded
          ? <Lane key={lane} laneKey="done" title="Done" cards={done.cards} onOpen={onOpenIssue} projectId={view.project_id} execution={execution} guide={guide} dnd={dnd} pipelineBusy={view.pipeline.busy} action={<button type="button" className="board-link" onClick={() => setDoneExpanded(false)}>Recolher</button>}
            empty={done.loaded ? 'Nenhum card concluído.' : blockedUntil !== null ? `Done indisponível até ${unblockLabel(blockedUntil)}.` : 'Consultando Done…'} status={!done.loaded && blockedUntil === null} />
          : <section key={lane} className={`board-column board-done${dropClassOf(dnd, 'done')}`} aria-label="Done recolhida" {...dropHandlersOf(dnd, 'done')}>
            <header className="line"><b>Done</b><button type="button" className="board-link" onClick={() => setDoneExpanded(true)} disabled={blockedUntil !== null}>Mostrar</button></header>
            <p className="muted board-done-note">Recolhida. Mostra as 20 mais recentes sob demanda.</p>
          </section>;
      })}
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
type Guide = ReturnType<typeof useGuide>;
/** The drag of a card between Backlog and Ready, or inside one of them, shared by the columns and the cards. */
interface Dnd {
  drag: { card: BoardCard; from: BoardColumnKey } | null; over: LaneKey | null; rateLimited: boolean;
  busy: (issueId: string) => boolean; moving: (issueId: string) => boolean;
  start: (card: BoardCard, from: BoardColumnKey) => void; end: () => void;
  enter: (column: LaneKey) => void; leave: (column: LaneKey) => void; drop: (column: LaneKey, index: number) => void;
}
/** What a column is while a card is dragged, from the card being dragged (only the closed issue outside Done goes to Done): the class that outlines it and the handlers that take the drop. */
function dropClassOf(dnd: Dnd, column: LaneKey): string {
  const target = dnd.drag ? dropTarget(column, dnd.drag.from, dragKind(dnd.drag.card)) : null;
  return target === 'allowed' ? ` board-drop-ok${dnd.over === column ? ' board-drop-over' : ''}` : target === 'forbidden' ? ' board-drop-no' : '';
}
function dropHandlersOf(dnd: Dnd, column: LaneKey) {
  const allowed = !!dnd.drag && dropTarget(column, dnd.drag.from, dragKind(dnd.drag.card)) === 'allowed';
  return {
    onDragOver: (event: DragEvent<HTMLElement>) => { if (allowed) { event.preventDefault(); event.dataTransfer.dropEffect = 'move'; dnd.enter(column); } },
    onDragLeave: (event: DragEvent<HTMLElement>) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) dnd.leave(column); },
    onDrop: (event: DragEvent<HTMLElement>) => {
      if (!allowed) return;
      event.preventDefault();
      // Anywhere in the column's height is a drop: the position comes from the height, against the middle of each card but the dragged one.
      const middles = [...event.currentTarget.querySelectorAll<HTMLElement>('article.board-card:not(.board-dragged)')].map(element => { const box = element.getBoundingClientRect(); return box.top + box.height / 2; });
      dnd.drop(column, dropIndex(middles, event.clientY));
    },
  };
}
function Lane({ laneKey: columnKey, title, marker, cards, action, empty, status, onOpen, projectId, execution, guide, dnd, pipelineBusy }: { laneKey: LaneKey; title: string; marker?: 'triage' | 'maps'; cards: readonly BoardCard[]; action?: ReactNode; empty?: string; status?: boolean; onOpen: (projectId: string, issueId: string, trigger: HTMLElement) => void; projectId: string; execution: Execution; guide: Guide; dnd: Dnd; pipelineBusy: boolean }) {
  return <section className={`board-column${dropClassOf(dnd, columnKey)}`} aria-label={title} {...dropHandlersOf(dnd, columnKey)}>
    <header className="line"><b>{marker && <span className={`board-lane-marker board-lane-${marker}`} aria-hidden="true" />}{title}</b>{action ?? <span className="muted">{cards.length}</span>}</header>
    {cards.length === 0 && empty && <p className="muted" role={status ? 'status' : undefined}>{empty}</p>}
    {cards.map(card => card.map
      ? <MapCard key={card.item_id} card={card} map={card.map} onOpen={trigger => card.issue_id && onOpen(projectId, card.issue_id, trigger)} guide={guide} />
      : <Card key={card.item_id} card={card} onOpen={trigger => card.issue_id && onOpen(projectId, card.issue_id, trigger)} projectId={projectId} execution={execution} guide={guide} dnd={dnd} pipelineBusy={pipelineBusy} />)}
  </section>;
}

function GuideCardActions({ card, action, fallbackLabel, disabledReason, guide }: { card: BoardCard; action: GuideCardAction | null; fallbackLabel?: string; disabledReason?: string; guide: Guide }) {
  if (!action && !fallbackLabel) return null;
  const reference = cardReference(card);
  const label = action?.label ?? fallbackLabel!;
  return <div className="board-card-guide-actions">
    <button type="button" className="board-card-action" disabled={guide.pending || !action} title={!action ? disabledReason : undefined}
      aria-label={`${label} ${reference}`} onClick={() => action && void guide.open(false, action.target)}>{label}</button>
    {action && <button type="button" className="board-link board-card-new-session" disabled={guide.pending}
      aria-label={`${label} ${reference} em nova sessão`} title="Abre outro terminal do Guia e envia esta instrução para ele"
      onClick={() => void guide.open(true, action.target)}>em nova sessão</button>}
  </div>;
}

/** A map of the wayfinder: progress, the counts of the frontier and of the blocked, and its tickets and decisions expanded inside the card. */
function MapCard({ card, map, onOpen, guide }: { card: BoardCard; map: NonNullable<BoardCard['map']>; onOpen: (trigger: HTMLElement) => void; guide: Guide }) {
  const [frontierOpen, setFrontierOpen] = useState(false);
  const [decisionsOpen, setDecisionsOpen] = useState(false);
  const badge = badgeOf(card);
  const guideAction = guideActionOf(card);
  return <article className="board-card board-map">
    <div className="board-card-top">
      <span className="muted">{card.url ? <a href={card.url} target="_blank" rel="noreferrer">{cardReference(card)}</a> : cardReference(card)}</span>
      {badge && <span className={`board-badge board-b-${badge.tone}`}>{badge.text}</span>}
    </div>
    <button type="button" className="board-card-title board-card-link" onClick={event => onOpen(event.currentTarget)}>{card.title ?? 'Título indisponível'}</button>
    <div className="board-map-bar" role="progressbar" aria-label="Tickets decididos" aria-valuemin={0} aria-valuenow={map.decided} aria-valuemax={map.total}>
      <i style={{ width: `${map.total === 0 ? 0 : Math.round(map.decided / map.total * 100)}%` }} />
    </div>
    <small>{mapFactsLabel(map)}</small>
    {frontierOpen && <ul className="board-map-list" aria-label="Fronteira">
      {map.frontier.map(ticket => <li key={ticket.number}><span className="board-map-type">{mapTicketTypeLabel(ticket.type)}</span><a href={ticket.url} target="_blank" rel="noreferrer">#{ticket.number}</a> <span>{ticket.title}</span></li>)}
      {map.blocked.map(ticket => <li key={ticket.number}><span className="board-map-type">{mapTicketTypeLabel(ticket.type)}</span><a href={ticket.url} target="_blank" rel="noreferrer">#{ticket.number}</a> <span>{ticket.title}</span>
        <small>Bloqueado por {ticket.blocked_by.map(number => `#${number}`).join(', ')}</small></li>)}
      {map.frontier.length + map.blocked.length === 0 && <li className="muted">Nada livre agora.</li>}
    </ul>}
    {decisionsOpen && <ul className="board-map-list" aria-label="Decisões">
      {map.decisions.map(decision => <li key={decision.number}><a href={decision.url} target="_blank" rel="noreferrer">#{decision.number}</a> <b>{decision.title}</b>{decision.summary && <small>{decision.summary}</small>}</li>)}
      {map.decisions.length === 0 && <li className="muted">Nenhum ticket decidido ainda.</li>}
    </ul>}
    <GuideCardActions card={card} action={guideAction} fallbackLabel="Próximo ticket" disabledReason="Nenhum ticket livre na fronteira" guide={guide} />
    <div className="row board-map-links">
      <button type="button" className="board-link" aria-expanded={frontierOpen} onClick={() => setFrontierOpen(open => !open)}>{frontierOpen ? 'Ocultar fronteira' : 'Ver fronteira'}</button>
      <button type="button" className="board-link" aria-expanded={decisionsOpen} onClick={() => setDecisionsOpen(open => !open)}>{decisionsOpen ? 'Ocultar decisões' : `Decisões (${map.decisions.length})`}</button>
    </div>
  </article>;
}

/** The progress of a Spec and, on demand, the tickets the Board knows of. */
function SpecTickets({ spec }: { spec: NonNullable<BoardCard['spec']> }) {
  const [open, setOpen] = useState(false);
  return <div className="board-spec">
    <small>{spec.closed} de {spec.total} fechados</small>
    <button type="button" className="board-link" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? 'Ocultar tickets' : 'Ver tickets'}</button>
    {open && <ul className="board-spec-tickets">
      {spec.tickets.map(ticket => <li key={ticket.number} className={ticket.closed ? 'board-spec-closed' : undefined}>{ticket.url ? <a href={ticket.url} target="_blank" rel="noreferrer">#{ticket.number}</a> : `#${ticket.number}`} {ticket.title ?? 'Título indisponível'}{ticket.closed ? ' · fechado' : ''}</li>)}
    </ul>}
  </div>;
}

function Card({ card, onOpen, projectId, execution, guide, dnd, pipelineBusy }: { card: BoardCard; onOpen: (trigger: HTMLElement) => void; projectId: string; execution: Execution; guide: Guide; dnd: Dnd; pipelineBusy: boolean }) {
  const badge = badgeOf(card);
  const action = executeLabel(card, pipelineBusy);
  const guideAction = guideActionOf(card);
  const label = card.title ?? 'Título indisponível';
  const busy = card.issue_id !== null && dnd.busy(card.issue_id);
  const draggable = (canDrag(card, dnd.rateLimited) || canReorder(card, dnd.rateLimited)) && !busy;
  return <article className={`board-card board-k-${card.situation.code}${draggable ? ' board-draggable' : ''}${dnd.drag?.card.item_id === card.item_id ? ' board-dragged' : ''}`}
    draggable={draggable} title={draggable ? (closedOutsideDone(card) ? 'Arraste para Done' : 'Arraste para reordenar ou entre Backlog e Ready') : undefined} aria-busy={busy || undefined}
    onDragStart={event => { if (!draggable) return; event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', card.issue_id ?? ''); dnd.start(card, card.column ?? 'backlog'); }}
    onDragEnd={dnd.end}>
    <div className="board-card-top">
      <span className="muted">{card.url ? <a href={card.url} target="_blank" rel="noreferrer">{cardReference(card)}</a> : cardReference(card)}{card.adjusted && <span className="board-adjusted" title="Esta issue tem ajustes guardados na Fábrica"> · ⚙ ajustada</span>}</span>
      {badge && (badge.href ? <a className={`board-badge board-b-${badge.tone}`} href={badge.href}>{badge.text}</a> : <span className={`board-badge board-b-${badge.tone}`}>{badge.text}</span>)}
    </div>
    {card.kind === 'issue' && card.issue_id
      ? <button type="button" className="board-card-title board-card-link" onClick={event => onOpen(event.currentTarget)}>{label}</button>
      : <b className="board-card-title">{label}</b>}
    <small>{assigneesLabel(card)}</small>
    {card.spec && <SpecTickets spec={card.spec} />}
    {card.issue_id && dnd.moving(card.issue_id) && <small className="board-card-checking" role="status">Conferindo no GitHub…</small>}
    {action && card.issue_id && card.issue_version && <button type="button" className="board-card-action" disabled={busy}
      aria-label={`${action} ${cardReference(card)}`}
      onClick={() => void execution.run({ projectId, issueId: card.issue_id!, issueVersion: card.issue_version!, reference: cardReference(card), rerun: action === 'Reexecutar' } satisfies ExecuteTarget)}>
      {card.issue_id && execution.pending.has(card.issue_id) ? (action === 'Iniciar agora' ? 'Iniciando…' : 'Executando…') : action}</button>}
    <GuideCardActions card={card} action={guideAction} guide={guide} />
  </article>;
}
