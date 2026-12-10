import type { BoardItem } from '#contracts';
import type { IssueObservation } from '../github/index.js';
import { fingerprintOf, type BoardContext, type Mapping, type Snapshot } from './context.js';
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
    announce(projectId, snapshot);
  }

  const withStatus = (item: BoardItem, mapping: Mapping, optionId: string | null): BoardItem => ({ ...item, status: { fieldId: mapping.status_field_id, optionId } });

  return {
    /** An attempt started: the cards of the project answer `running` from the Fábrica's records, so every tab only has to ask again. */
    attemptStarted(projectId: string): void {
      const snapshot = snapshots.get(projectId);
      if (snapshot) announce(projectId, snapshot);
    },
    /** The attempt's publication wrote this Status on the issue: the card moves to its column. */
    statusProjected(projectId: string, issueId: string, optionId: string | null): void {
      patch(projectId, issueId, (item, mapping) => withStatus(item, mapping, optionId));
    },
    /** The attempt's watch (or the readback of a command) read the issue: its Status, assignees and state replace what the card shows. */
    issueObserved(projectId: string, observation: IssueObservation): void {
      const { issue } = observation;
      patch(projectId, issue.id, (item, mapping) => {
        const membership = membershipOf(observation, mapping);
        const status = membership ? withStatus(item, mapping, statusOf(membership, mapping)) : item;
        if (!status.issue) return status;
        return { ...status, issue: { ...status.issue, state: issue.state, assignees: issue.assignees.slice(0, ASSIGNEES_READ), assigneesComplete: issue.assignees.length <= ASSIGNEES_READ } };
      });
    },
  };
}
export type LocalUpdates = ReturnType<typeof createLocalUpdates>;
