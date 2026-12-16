import type { BoardCard, BoardColumnKey, BoardMap, BoardSituation, BoardView, GuideSessionTarget, MapTicketType } from '#contracts';
import { buildHash } from '../../app/hash-route.js';

export type BadgeTone = 'run' | 'play' | 'queue' | 'rerun' | 'lock' | 'muted';
/** `href`: where the seal leads (the attempt in progress). */
export interface Badge { text: string; tone: BadgeTone; href?: string }

export const columnTitles: Record<Exclude<BoardColumnKey, 'done'>, string> = {
  backlog: 'Backlog', ready: 'Ready', in_progress: 'In Progress', in_review: 'In Review',
};
/** The lanes of the Quadro, left to right: Triagem and Mapas come before the columns of the Status. Done is the last, collapsed by default. */
export type LaneKey = 'triage' | 'maps' | BoardColumnKey;
const allLanes = ['triage', 'maps', 'backlog', 'ready', 'in_progress', 'in_review', 'done'] as const satisfies readonly LaneKey[];
export const laneTitles: Record<'triage' | 'maps', string> = { triage: 'Triagem', maps: 'Mapas' };

export type BoardTab = 'all' | 'discovery' | 'pipeline';
export const boardTabs: readonly { key: BoardTab; label: string; lanes: readonly LaneKey[] }[] = [
  { key: 'all', label: 'Tudo', lanes: allLanes },
  { key: 'discovery', label: 'Descoberta', lanes: ['triage', 'maps', 'backlog'] },
  { key: 'pipeline', label: 'Esteira', lanes: ['backlog', 'ready', 'in_progress', 'in_review', 'done'] },
];
export const lanesOfTab = (tab: BoardTab): readonly LaneKey[] => boardTabs.find(candidate => candidate.key === tab)!.lanes;
/** The tab kept in the URL (`view`); anything else is Tudo. */
export const parseBoardTab = (value: string | null): BoardTab => boardTabs.find(tab => tab.key === value)?.key ?? 'all';

export const columnOrder = ['backlog', 'ready', 'in_progress', 'in_review'] as const satisfies readonly Exclude<BoardColumnKey, 'done'>[];

const outcomeLabels: Record<NonNullable<BoardSituation['outcome']>, string> = {
  delivered: 'Entregue', rejected: 'Rejeitada', failed: 'Falhou', cancelled: 'Cancelada', interrupted: 'Interrompida',
};

/** The seal of a card. "Available" says nothing once the card has left Backlog and Ready: the Status already tells where it is. */
export function badgeOf(card: Pick<BoardCard, 'column' | 'situation' | 'assignees' | 'triage'> & Partial<Pick<BoardCard, 'map'>>): Badge | null {
  const { situation } = card;
  const open = card.column === 'backlog' || card.column === 'ready' || card.column === null;
  switch (situation.code) {
    case 'running': return { text: 'Em execução', tone: 'run', ...(situation.attempt_id ? { href: buildHash('tentativas', new URLSearchParams({ attemptId: situation.attempt_id, dialog: 'detail' })) } : {}) };
    case 'available': return open ? { text: 'Disponível', tone: 'play' } : null;
    case 'mine_available': return open ? { text: 'Sua · Disponível', tone: 'play' } : null;
    case 'queued': return { text: `Fila Ready · ${situation.queue_position ?? 1}º`, tone: 'queue' };
    case 'last_outcome': return { text: `Último: ${outcomeLabels[situation.outcome ?? 'failed']}`, tone: 'rerun' };
    case 'teammate': return { text: `@${situation.login ?? 'colega'}`, tone: 'lock' };
    case 'co_assigned': return { text: `Co-atribuída: ${card.assignees.map(person => `@${person.login}`).join(', ')}`, tone: 'lock' };
    case 'blocked': return situation.in_queue ? { text: `Na Fila Ready · aguarda ${blockersLabel(situation.blocked_by ?? [])}`, tone: 'queue' } : { text: `Bloqueada por ${(situation.blocked_by ?? []).map(number => `#${number}`).join(', ')}`, tone: 'lock' };
    case 'missing_criteria': return { text: 'Faltam critérios de aceite', tone: 'lock' };
    case 'draft': return { text: 'Rascunho', tone: 'muted' };
    case 'pull_request': return { text: 'Pull request', tone: 'muted' };
    case 'unreadable': return { text: 'Leitura incompleta', tone: 'muted' };
    case 'human': return { text: 'Implementação humana', tone: 'lock' };
    case 'triage': return triageBadge(card.triage);
    case 'map': return card.map ? { text: mapProgressLabel(card.map), tone: 'queue' } : null;
    case 'spec': return { text: 'Spec', tone: 'muted' };
    case 'unavailable': return open ? { text: 'Indisponível', tone: 'muted' } : null;
    case 'closed_outside_done': return { text: 'Fechada · fora de Done', tone: 'lock' };
  }
}

/** What the Quadro says while the "Item closed" workflow of the GitHub Project is off: a notice only, with no link (the Fábrica cannot turn the workflow on). */
export const itemClosedOffNotice = "Issues fechadas fora da Fábrica não vão para Done sozinhas. Ligue a automação 'Item closed' do Project no GitHub.";

/** The blockers a card in the Fila Ready waits for: the first two, then how many more. */
const blockersLabel = (blockers: readonly number[]): string => `${blockers.slice(0, 2).map(number => `#${number}`).join(', ')}${blockers.length > 2 ? ` +${blockers.length - 2}` : ''}`;

/** The progress seal of a map: the tickets decided (closed) of its total. */
export const mapProgressLabel = (map: Pick<BoardMap, 'decided' | 'total'>): string => `${map.decided} de ${map.total}`;
/** The line under the progress bar of a map card; the count is flagged when the read of the sub-issues was capped. */
export const mapFactsLabel = (map: Pick<BoardMap, 'frontier' | 'blocked' | 'complete'>): string =>
  `Fronteira: ${map.frontier.length} · Bloqueados: ${map.blocked.length}${map.complete ? '' : ' (leitura parcial)'}`;
const mapTicketTypeLabels: Record<MapTicketType, string> = { research: 'Pesquisa', prototype: 'Protótipo', grilling: 'Conversa', task: 'Tarefa' };
/** How the card of a map names the `wayfinder:<type>` of a ticket. */
export const mapTicketTypeLabel = (type: MapTicketType | null): string => type ? mapTicketTypeLabels[type] : 'Ticket';

const triageTexts = { new: 'Nova', unlabeled: 'Sem rótulo do fluxo', awaiting_info: 'Aguardando informação' } as const;
function triageBadge(triage: BoardCard['triage']): Badge | null {
  if (!triage) return null;
  return triage.reason === 'conflict' ? { text: `Rótulos em conflito: ${triage.labels.join(', ')}`, tone: 'lock' } : { text: triageTexts[triage.reason], tone: triage.reason === 'new' ? 'queue' : 'muted' };
}

export function cardReference(card: Pick<BoardCard, 'kind' | 'number'>): string {
  if (card.number !== null) return `#${card.number}`;
  return card.kind === 'draft' ? 'Rascunho' : card.kind === 'pull_request' ? 'PR' : 'Item';
}

export function assigneesLabel(card: Pick<BoardCard, 'assignees'>): string {
  return card.assignees.length ? card.assignees.map(person => `@${person.login}`).join(', ') : 'Sem responsável';
}

export function pipelineLabel(pipeline: BoardView['pipeline']): string {
  return pipeline.busy ? 'Ocupada' : pipeline.enabled ? 'Ligada · livre' : 'Pausada · livre';
}

/** The exact moment GitHub unblocks the reads; the date appears only when it is not today. */
export function unblockLabel(retryAtMs: number, now = Date.now()): string {
  const at = new Date(retryAtMs);
  const sameDay = at.toDateString() === new Date(now).toDateString();
  return sameDay ? at.toLocaleTimeString('pt-BR') : at.toLocaleString('pt-BR');
}

/** The moment until which reads are blocked, or null when GitHub is answering. */
export function rateLimitedUntil(sync: Pick<BoardView['sync'], 'state' | 'retry_at_ms'>, now = Date.now()): number | null {
  return sync.state === 'rate_limited' && sync.retry_at_ms !== null && sync.retry_at_ms > now ? sync.retry_at_ms : null;
}

type Runnable = Pick<BoardCard, 'kind' | 'column' | 'situation' | 'issue_version'>;

/** A card Executar could run, whether or not the esteira lets it start now: free or the account's, in Backlog or Ready, with no attempt in progress. */
function runnable(card: Runnable): boolean {
  if (card.kind !== 'issue' || card.issue_version === null || (card.column !== 'backlog' && card.column !== 'ready')) return false;
  return ['available', 'mine_available', 'queued', 'last_outcome'].includes(card.situation.code);
}

/**
 * The one action of a card: Executar, Reexecutar when its last attempt ended without closing the issue, or Iniciar agora for a card already in the
 * Fila Ready while the esteira is free. A queued card with the esteira busy has none: it is already waiting, and Executar would change nothing.
 */
export function executeLabel(card: Runnable, pipelineBusy: boolean): 'Executar' | 'Reexecutar' | 'Iniciar agora' | null {
  if (!runnable(card)) return null;
  switch (card.situation.code) {
    case 'queued': return pipelineBusy ? null : 'Iniciar agora';
    case 'last_outcome': return 'Reexecutar';
    default: return 'Executar';
  }
}

export interface GuideCardAction {
  label: 'Triar com o Guia' | 'Retomar triagem' | 'Próximo ticket' | 'Gerar tickets';
  target: GuideSessionTarget;
}

/** Guide action of a card in Triagem, a `ready-for-agent` card missing criteria/brief, a map with a frontier ticket, or a Spec that has no tickets yet. */
export function guideActionOf(card: Pick<BoardCard, 'kind' | 'number' | 'situation' | 'triage' | 'map' | 'spec'>): GuideCardAction | null {
  if (card.kind !== 'issue' || card.number === null) return null;
  if (card.situation.code === 'triage') {
    if (card.triage?.reason === 'awaiting_info') {
      return { label: 'Retomar triagem', target: { kind: 'triage', issue_number: card.number, resume: true } };
    }
    return { label: 'Triar com o Guia', target: { kind: 'triage', issue_number: card.number } };
  }
  if (card.situation.code === 'missing_criteria') {
    return { label: 'Triar com o Guia', target: { kind: 'triage', issue_number: card.number } };
  }
  // A Spec with tickets carries its progress (`card.spec`); without it the Spec still has none to show.
  if (card.situation.code === 'spec' && !card.spec) {
    return { label: 'Gerar tickets', target: { kind: 'generate_tickets', issue_number: card.number } };
  }
  if (card.situation.code === 'map') {
    const first = card.map?.frontier[0];
    if (!first) return null;
    return { label: 'Próximo ticket', target: { kind: 'next_ticket', map_number: card.number, ticket_number: first.number } };
  }
  return null;
}

/** A closed issue that stayed outside Done: the one card that is dragged to Done. */
export const closedOutsideDone = (card: Pick<BoardCard, 'kind' | 'column' | 'situation' | 'issue_version'>): boolean =>
  card.kind === 'issue' && card.issue_version !== null && card.situation.code === 'closed_outside_done' && card.column !== null && card.column !== 'done';

/** A card held back only by blockers (Disponível except blockers): it goes to the Fila Ready and back, though Executar does not run it. */
const queueable = (card: Runnable): boolean => card.kind === 'issue' && card.issue_version !== null && (card.column === 'backlog' || card.column === 'ready') && card.situation.code === 'blocked' && card.situation.queueable === true;

/** Only the cards Executar can run (free or the account's, no active attempt), those held back only by blockers (queued ones included) and the closed issue left outside Done (to Done) are dragged, and never while GitHub rate limits. */
export function canDrag(card: Runnable, rateLimited: boolean): boolean {
  return !rateLimited && (runnable(card) || queueable(card) || closedOutsideDone(card));
}

/**
 * Any issue card shown in Backlog or Ready is reordered inside its column, blocked or a colleague's too (the position is priority, not ownership), except
 * the one whose attempt is running and the closed one. Never while GitHub rate limits.
 */
export function canReorder(card: Pick<BoardCard, 'kind' | 'column' | 'situation' | 'issue_version'>, rateLimited: boolean): boolean {
  return !rateLimited && card.kind === 'issue' && card.issue_version !== null && (card.column === 'backlog' || card.column === 'ready')
    && card.situation.code !== 'running' && card.situation.code !== 'closed_outside_done';
}

/** What a dragged card does: the closed issue only goes to Done; a card that can move goes between Backlog and Ready (or inside its column); any other issue card of Backlog or Ready only reorders. */
export type DragKind = 'done' | 'move' | 'reorder';
export function dragKind(card: Pick<BoardCard, 'kind' | 'column' | 'situation' | 'issue_version'> & Runnable): DragKind {
  return closedOutsideDone(card) ? 'done' : canDrag(card, false) ? 'move' : 'reorder';
}

/**
 * What a column is while a card is dragged: a card that moves is accepted by Backlog and Ready (its own column to reorder it); the closed issue left outside Done
 * accepts only Done; a card that only reorders accepts only its own column; every other column is dimmed.
 */
export function dropTarget(column: LaneKey, from: BoardColumnKey | null, kind: DragKind = 'move'): 'allowed' | 'forbidden' | 'origin' {
  const open = column === 'backlog' || column === 'ready';
  if (column === from) return kind !== 'done' && open ? 'allowed' : 'origin';
  if (kind === 'done') return column === 'done' ? 'allowed' : 'forbidden';
  return kind === 'move' && open ? 'allowed' : 'forbidden';
}

/** Where a card dropped at height `y` goes among the cards of a column: the number of cards whose middle is above `y` (`midpoints` of the cards without the dragged one). Without a height it goes last. */
export function dropIndex(midpoints: readonly number[], y: number | undefined): number {
  return y === undefined || !Number.isFinite(y) ? midpoints.length : midpoints.filter(middle => middle < y).length;
}

/**
 * A move the operator made that the Board has not caught up with. `checking`: the controller has not answered ("Conferindo no GitHub…", not draggable);
 * `settled`: answered and kept, shown until the Board snapshot `settledOn` is replaced. `position` is the index in the destination (absent: the end);
 * a reorder is a move whose `from` and `to` are the same column; `to` is the destination column: Backlog or Ready, or Done for a closed issue left outside it.
 */
export interface PendingMove {
  projectId: string; issueId: string; from: Exclude<BoardColumnKey, 'done'>; to: BoardColumnKey; position?: number;
  phase: 'checking' | 'settled'; settledOn?: BoardView | null;
}

/** The columns of the Board with each pending move applied: the card leaves its origin and enters the destination (at `position`, else the end). A card the Board no longer shows in its origin is left alone. */
export function withPendingMoves(columns: BoardView['columns'], moves: readonly PendingMove[], projectId: string): BoardView['columns'] {
  const result = { ...columns };
  for (const move of moves) {
    if (move.projectId !== projectId) continue;
    const card = result[move.from].find(candidate => candidate.issue_id === move.issueId);
    if (!card) continue;
    result[move.from] = result[move.from].filter(candidate => candidate !== card);
    // Done is not one of these columns: the card only leaves its origin here (the Done lane shows it with `withPendingDone`).
    if (move.to === 'done') continue;
    const destination = [...result[move.to]];
    destination.splice(move.position ?? destination.length, 0, { ...card, column: move.to });
    result[move.to] = destination;
  }
  return result;
}

/** The Done lane with the cards moved to it (`columns` are the ones of the Board before the moves are applied), newest first: only when the lane is loaded (a collapsed or unread Done shows what GitHub tells it later). */
export function withPendingDone(columns: BoardView['columns'], done: BoardView['done'], moves: readonly PendingMove[], projectId: string): BoardView['done'] {
  if (!done.loaded) return done;
  const arrived = moves.filter(move => move.projectId === projectId && move.to === 'done').flatMap(move => {
    const card = columns[move.from].find(candidate => candidate.issue_id === move.issueId);
    return card && !done.cards.some(candidate => candidate.issue_id === move.issueId) ? [{ ...card, column: 'done' as const }] : [];
  });
  return arrived.length ? { ...done, cards: [...arrived, ...done.cards] } : done;
}
