import type { BoardCard, BoardItem, IssueSettingsSection, ProjectConfiguration } from '#contracts';
import { assess, situationOf } from './situation.js';
import { mapOf } from './maps.js';
import { versionOfItem } from './issue-version.js';
import { lockOf } from './issue-view.js';
import { ruleOf, type BoardContext } from './context.js';
import type { ProjectRule } from './situation.js';
import type { Rotation } from './rotation.js';

/** What the cards of a project need besides the items: where each queued card stands, which issues have Ajustes, and whether the last attempt's outcome is wanted. */
interface CardOptions { projectId: string; queue: ReadonlyMap<string, number>; adjusted?: ReadonlySet<string>; lastOutcome?: boolean;
  /** Every card the Board knows, whichever its column: where the tickets of a Spec are found. Defaults to the items being built. */
  family?: readonly BoardItem[] }

/** The tickets of each Spec among the items, by the number of the Spec: its sub-issues the Board knows of, in issue order. */
function specTickets(family: readonly BoardItem[], rule: ProjectRule): (specNumber: number) => NonNullable<BoardCard['spec']>['tickets'] {
  const byParent = new Map<number, NonNullable<BoardCard['spec']>['tickets']>();
  for (const item of family) {
    const card = assess(item, rule);
    if (card.parentNumber === null || card.number === null) continue;
    const tickets = byParent.get(card.parentNumber) ?? [];
    tickets.push({ number: card.number, title: card.title, url: card.url, closed: card.closed });
    byParent.set(card.parentNumber, tickets);
  }
  for (const tickets of byParent.values()) tickets.sort((a, b) => a.number - b.number);
  return specNumber => byParent.get(specNumber) ?? [];
}

/** The cards of the Board as the operator sees them: situation, queue position, seal and lock, all from the snapshot and the Fábrica's records. */
export function createCards(ctx: BoardContext, rotation: Rotation) {
  const { storage } = ctx;

  function cards(items: readonly BoardItem[], configuration: ProjectConfiguration, { projectId, queue, adjusted = new Set(), lastOutcome: wantsLastOutcome = true, family = items }: CardOptions): BoardCard[] {
    const mapping = configuration.github_project;
    if (!mapping) return [];
    const rule = ruleOf(ctx, configuration, mapping);
    const repositoryId = rule.repositoryId;
    const ticketsOf = specTickets(family, rule);
    return items.flatMap((item): BoardCard[] => {
      const card = assess(item, rule);
      const position = queue.get(`${projectId}/${card.itemId}`) ?? null;
      let lastOutcome: NonNullable<BoardCard['situation']['outcome']> | null = null;
      let activeAttemptId: string | null = null;
      // The attempt in progress comes from the Fábrica's records, not from the snapshot: the Board is not read again while it runs.
      const latest = card.kind === 'issue' && card.issueId && repositoryId ? storage.getLatestProjectIssueAttempt(projectId, repositoryId, card.issueId) : null;
      if (latest?.active) activeAttemptId = latest.id;
      else if (latest && wantsLastOutcome && position === null) lastOutcome = storage.getAttempt(latest.id).result as typeof lastOutcome;
      const situation = situationOf(card, { accountId: rule.accountId, queuePosition: position, lastOutcome, activeAttemptId });
      // The issue the operator closed as `wontfix` leaves the Board, unless an attempt of it is still running.
      if ((card.place.lane === 'hidden' || card.place.lane === 'inmap') && situation.code !== 'running') return [];
      // The sub-issues of a map come with the sync; until they are read, the card of the map has no progress to show.
      const children = situation.code === 'map' && card.issueId ? ctx.snapshots.get(projectId)?.maps.get(card.issueId) : undefined;
      return [{ item_id: card.itemId, kind: card.kind, issue_id: card.issueId, number: card.number, title: card.title, url: card.url, column: card.column,
        assignees: card.assignees, situation, adjusted: card.issueId !== null && adjusted.has(card.issueId),
        triage: card.place.lane === 'triage' && situation.code !== 'running' ? card.place.triage : null,
        ...(situation.code === 'spec' && card.spec && card.number !== null ? { spec: { closed: card.spec.completed, total: card.spec.total, tickets: ticketsOf(card.number) } } : {}), issue_version: versionOfItem(item, mapping),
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
  /** Why the card of the issue cannot be executed or have its settings changed now, or null. `card` is the one already built, when the caller has it. */
  function lockFor(projectId: string, issueId: string, card: BoardCard | null = cardFor(projectId, itemOf(projectId, issueId))): IssueSettingsSection['locked_reason'] {
    return lockOf(card, storage.getIssueHistory(projectId, issueId)?.active === true);
  }

  return { cards, itemOf, cardFor, lockFor };
}
export type Cards = ReturnType<typeof createCards>;
