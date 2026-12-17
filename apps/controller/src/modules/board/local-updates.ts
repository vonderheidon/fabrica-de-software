import type { BoardItem } from '#contracts';
import type { IssueObservation } from '../github/index.js';
import { fingerprintOf, stampLocal, type BoardContext, type Mapping, type Snapshot } from './context.js';
import { membershipOf, statusOf } from './issue-facts.js';

const ASSIGNEES_READ = 10;

/**
 * What the Fábrica itself learns about a card while an attempt runs, applied to the snapshot without reading GitHub: the Board is not scanned during an
 * attempt (rate limit), so the attempt's own writes and its watch read are the only news. Each change that alters the snapshot is announced as `board.updated`.
 */
export function createLocalUpdates(ctx: BoardContext) {
  const { storage, snapshots } = ctx;

  /** The snapshot changed under the same read: a new revision and `board.updated`, and a fingerprint a later read compares against. */
  function announce(projectId: string, snapshot: Snapshot): void {
    snapshot.fingerprint = fingerprintOf([snapshot.items, snapshot.done, snapshot.mappingValid]);
    snapshot.revision += 1;
    storage.recordBoardUpdate(projectId);
  }

  /** Rewrites one open card; nothing is announced when the rewrite leaves it as it was. */
  function patch(projectId: string, issueId: string, rewrite: (item: BoardItem, mapping: Mapping) => BoardItem): void {
    const snapshot = snapshots.get(projectId);
    const mapping = storage.getConfiguration(projectId).view.configuration.github_project;
    if (!snapshot || !mapping) return;
    const index = snapshot.items.findIndex(item => item.contentId === issueId);
    if (index < 0) return;
    const before = snapshot.items[index]!;
    const after = rewrite(before, mapping);
    if (fingerprintOf(after) === fingerprintOf(before)) return;
    snapshot.items[index] = after;
    stampLocal(snapshot, [after.id]);
    announce(projectId, snapshot);
  }

  const withStatus = (item: BoardItem, mapping: Mapping, optionId: string | null): BoardItem => ({ ...item, status: { fieldId: mapping.status_field_id, optionId } });

  /** The blockers of the card that are this issue stop being open. */
  const unblocked = (item: BoardItem, issueId: string): BoardItem => {
    const issue = item.issue;
    if (!issue?.blockers.some(blocker => blocker.id === issueId && blocker.state === 'OPEN')) return item;
    return { ...item, issue: { ...issue, blockers: issue.blockers.map(blocker => blocker.id === issueId ? { ...blocker, state: 'CLOSED' as const } : blocker) } };
  };

  /**
   * The issue is closed (the attempt's publication moved it to Done, or its observation says so): `own` rewrites its card in its own project, and it no
   * longer blocks any card of any project, so the cards it held back are available at once. GitHub's own read of the closed issue lags; the next reads of
   * the Board only confirm this.
   */
  function closed(projectId: string, issueId: string, own: (item: BoardItem, mapping: Mapping) => BoardItem): void {
    for (const [id, snapshot] of snapshots) {
      const mapping = storage.getConfiguration(id).view.configuration.github_project;
      const rewrite = (item: BoardItem): BoardItem => {
        const after = unblocked(id === projectId && mapping && item.contentId === issueId ? own(item, mapping) : item, issueId);
        return fingerprintOf(after) === fingerprintOf(item) ? item : after;
      };
      const before = snapshot.items;
      let items = before.map(rewrite);
      let done = snapshot.done?.map(rewrite) ?? null;
      const changed = items.filter((item, index) => item !== before[index]).map(item => item.id);
      // A Done already read follows the card that just got there (the drag of a closed issue to Done): the open columns no longer hold it.
      const arrived = done && mapping && id === projectId ? items.find(item => item.contentId === issueId && item.status?.optionId === mapping.status_option_ids.delivered) : undefined;
      if (arrived && done) { items = items.filter(item => item !== arrived); done = [arrived, ...done]; }
      if (!arrived && items.every((item, index) => item === snapshot.items[index]) && (done?.every((item, index) => item === snapshot.done![index]) ?? true)) continue;
      snapshot.items = items; snapshot.done = done;
      stampLocal(snapshot, arrived ? [...changed, arrived.id] : changed);
      announce(id, snapshot);
    }
  }

  /** What an observation of the issue says replaces what its card shows. */
  const observedCard = (observation: IssueObservation) => (item: BoardItem, mapping: Mapping): BoardItem => {
    const { issue } = observation;
    const membership = membershipOf(observation, mapping);
    const status = membership ? withStatus(item, mapping, statusOf(membership, mapping)) : item;
    if (!status.issue) return status;
    const kept = { ...status.issue }; delete kept.agentBrief; delete kept.agentBriefComplete;
    return { ...status, issue: { ...kept, ...(issue.agentBrief !== undefined ? { agentBrief: issue.agentBrief } : {}), state: issue.state, assignees: issue.assignees.slice(0, ASSIGNEES_READ), assigneesComplete: issue.assignees.length <= ASSIGNEES_READ } };
  };

  /**
   * The card of `itemId` was placed right after `afterItemId` (null: first) on GitHub. `order` is the order the write answered with (the ids of the Project's
   * items); when it covers every open card of the snapshot it is the new order, else the card is moved after `afterItemId` by hand. The positions are renumbered
   * as a sync numbers them, so the Fila Ready and the next automatic start follow the new order with no read of the Board.
   */
  function placed(projectId: string, itemId: string, afterItemId: string | null, order: readonly string[] | null): void {
    const snapshot = snapshots.get(projectId);
    if (!snapshot) return;
    let items: BoardItem[];
    if (order && snapshot.items.every(item => order.includes(item.id))) {
      const rank = new Map(order.map((id, index) => [id, index]));
      items = [...snapshot.items].sort((a, b) => rank.get(a.id)! - rank.get(b.id)!);
    } else {
      // The write's answer is only the first 100 items of the Project (`items(first:100)` in the position mutation), so it may not cover every card of a larger Quadro.
      // Then the card is placed locally right after `afterItemId`, which is where GitHub put it; the order of the others stays as the last sync read it until the next sync.
      const moved = snapshot.items.find(item => item.id === itemId);
      const rest = snapshot.items.filter(item => item !== moved);
      const at = afterItemId === null ? 0 : rest.findIndex(item => item.id === afterItemId) + 1;
      if (!moved || at === 0 && afterItemId !== null) return;
      items = [...rest.slice(0, at), moved, ...rest.slice(at)];
    }
    items = items.map((item, index) => item.position === index + 1 ? item : { ...item, position: index + 1 });
    if (items.every((item, index) => item === snapshot.items[index])) return;
    snapshot.items = items;
    stampLocal(snapshot, [itemId], true);
    announce(projectId, snapshot);
  }

  return {
    /** The reorder GitHub accepted: the snapshot follows the new order. */
    placed,
    /** An attempt started: the cards of the project answer `running` from the Fábrica's records, so every tab only has to ask again. */
    attemptStarted(projectId: string): void {
      const snapshot = snapshots.get(projectId);
      if (snapshot) announce(projectId, snapshot);
    },
    /** The attempt's publication wrote this Status on the issue: the card moves to its column. */
    statusProjected(projectId: string, issueId: string, optionId: string | null): void {
      const mapping = storage.getConfiguration(projectId).view.configuration.github_project;
      if (mapping && optionId !== null && optionId === mapping.status_option_ids.delivered) {
        closed(projectId, issueId, item => ({ ...withStatus(item, mapping, optionId), ...(item.issue ? { issue: { ...item.issue, state: 'CLOSED' as const } } : {}) }));
      } else patch(projectId, issueId, (item, current) => withStatus(item, current, optionId));
    },
    /** The attempt's watch (or the readback of a command) read the issue: its Status, assignees and state replace what the card shows. */
    issueObserved(projectId: string, observation: IssueObservation): void {
      const { issue } = observation;
      if (issue.state === 'CLOSED') closed(projectId, issue.id, observedCard(observation));
      else patch(projectId, issue.id, observedCard(observation));
    },
  };
}
export type LocalUpdates = ReturnType<typeof createLocalUpdates>;
