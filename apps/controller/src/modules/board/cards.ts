import type { BoardCard, BoardColumnKey, BoardItem, IssueSettingsSection, MapChildren, ProjectConfiguration } from '#contracts';
import { assess, situationOf } from './situation.js';
import { mapOf } from './maps.js';
import { versionOfItem } from './issue-version.js';
import { lockOf } from './issue-view.js';
import { ruleOf, type BoardContext } from './context.js';
import type { Rotation } from './rotation.js';

/** What the cards of a project need besides the items: where each queued card stands, which issues have Ajustes, and whether the last attempt's outcome is wanted. */
interface CardOptions { projectId: string; queue: ReadonlyMap<string, number>; adjusted?: ReadonlySet<string>; lastOutcome?: boolean }

/** The lane of the Quadro a card is shown in: Triagem and Mapas by what the card is, else the column of its Status; Done is not one of the open lanes (null). */
export function laneOf(card: Pick<BoardCard, 'triage' | 'situation' | 'column'>): Exclude<BoardColumnKey, 'done'> | 'triage' | 'maps' | null {
  return card.triage ? 'triage' : card.situation.code === 'map' ? 'maps' : card.column === 'done' ? null : card.column;
}

/** The tickets of a Spec as the sync read its sub-issues, closed and outside the Project included, in issue order; none until they are read. */
function ticketsOf(children: MapChildren | undefined): NonNullable<BoardCard['spec']>['tickets'] {
  return (children?.children ?? []).map(child => ({ number: child.number, title: child.title, url: child.url, closed: child.state === 'CLOSED' })).sort((a, b) => a.number - b.number);
}

/** The cards of the Board as the operator sees them: situation, queue position, seal and lock, all from the snapshot and the Fábrica's records. */
export function createCards(ctx: BoardContext, rotation: Rotation) {
  const { storage } = ctx;

  function cards(items: readonly BoardItem[], configuration: ProjectConfiguration, { projectId, queue, adjusted = new Set(), lastOutcome: wantsLastOutcome = true }: CardOptions): BoardCard[] {
    const mapping = configuration.github_project;
    if (!mapping) return [];
    const rule = ruleOf(ctx, configuration, mapping);
    const repositoryId = rule.repositoryId;
    return items.flatMap((item): BoardCard[] => {
      const card = assess(item, rule);
      const position = queue.get(`${projectId}/${card.itemId}`) ?? null;
      let lastOutcome: NonNullable<BoardCard['situation']['outcome']> | null = null;
      let activeAttemptId: string | null = null;
      // The attempt in progress comes from the Fábrica's records, not from the snapshot: the Board is not read again while it runs.
      const latest = card.kind === 'issue' && card.issueId && repositoryId ? storage.getLatestProjectIssueAttempt(projectId, repositoryId, card.issueId) : null;
      if (latest?.active) activeAttemptId = latest.id;
      else if (latest && wantsLastOutcome && position === null) lastOutcome = storage.getAttempt(latest.id).result as typeof lastOutcome;
      // A card held back by blockers has no position: it is in the Fila Ready when its cycle is open in Ready.
      const cycle = card.ready && card.openBlockers.length > 0 && rule.accountId && card.issueId ? storage.getQueueCycle(rule.accountId, projectId, card.issueId) : null;
      const queueOpen = cycle?.ready === true && cycle.consumedAttemptId === null;
      const situation = situationOf(card, { accountId: rule.accountId, queuePosition: position, lastOutcome, activeAttemptId, queueOpen });
      // The issue the operator closed as `wontfix` leaves the Board, unless an attempt of it is still running.
      if ((card.place.lane === 'hidden' || card.place.lane === 'inmap') && situation.code !== 'running') return [];
      // The sub-issues of a map come with the sync; until they are read, the card of the map has no progress to show.
      const children = situation.code === 'map' && card.issueId ? ctx.snapshots.get(projectId)?.maps.get(card.issueId) : undefined;
      return [{ item_id: card.itemId, kind: card.kind, issue_id: card.issueId, number: card.number, title: card.title, url: card.url, column: card.column,
        assignees: card.assignees, situation, adjusted: card.issueId !== null && adjusted.has(card.issueId),
        triage: card.place.lane === 'triage' && situation.code !== 'running' ? card.place.triage : null,
        ...(situation.code === 'spec' && card.spec && card.issueId ? { spec: { closed: card.spec.completed, total: card.spec.total, tickets: ticketsOf(ctx.snapshots.get(projectId)?.specs.get(card.issueId)) } } : {}), issue_version: versionOfItem(item, mapping),
        map: children && item.issue ? mapOf(item.issue.body, children) : null }];
    });
  }

  /** The Board knows an issue by its content id; the snapshot holds the open columns and, once expanded, Done. */
  function itemOf(projectId: string, issueId: string): BoardItem | undefined {
    const snapshot = ctx.snapshots.get(projectId);
    return snapshot?.items.find(item => item.contentId === issueId) ?? snapshot?.done?.find(item => item.contentId === issueId);
  }
  function cardFor(projectId: string, item: BoardItem | undefined): BoardCard | null {
    if (!item) return null;
    const configuration = storage.getConfiguration(projectId).view.configuration;
    return cards([item], configuration, { projectId, queue: rotation.positionsOf(rotation.order()), adjusted: storage.listAdjustedIssues(projectId) })[0] ?? null;
  }
  /**
   * Why the card of the issue cannot be executed or have its settings changed now, or null. `queueing`: the command is a move or a change of settings,
   * which a card held back only by blockers also takes (Executar does not). `card` is the one already built, when the caller has it.
   */
  function lockFor(projectId: string, issueId: string, queueing: boolean, card: BoardCard | null = cardFor(projectId, itemOf(projectId, issueId))): IssueSettingsSection['locked_reason'] {
    return lockOf(card, storage.getIssueHistory(projectId, issueId)?.active === true, queueing);
  }

  /** The item ids shown in a column of the Quadro (Backlog or Ready), in the order of the snapshot: the order the reorder is counted over. */
  function columnItemIds(projectId: string, column: 'backlog' | 'ready'): string[] {
    const snapshot = ctx.snapshots.get(projectId);
    const configuration = storage.getConfiguration(projectId).view.configuration;
    if (!snapshot) return [];
    return cards(snapshot.items, configuration, { projectId, queue: new Map(), lastOutcome: false }).filter(card => laneOf(card) === column).map(card => card.item_id);
  }

  return { cards, itemOf, cardFor, lockFor, columnItemIds };
}
export type Cards = ReturnType<typeof createCards>;
