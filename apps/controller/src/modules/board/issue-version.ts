import { createHash } from 'node:crypto';
import type { BoardItem, IssueVersion } from '#contracts';
import type { IssueObservation } from '../github/index.js';
import type { Mapping } from './context.js';
import { factsOfItem, factsOfObservation, type IssueFacts } from './issue-facts.js';

/** What the operator sees of an issue and what Executar must find unchanged: title, body, Agent Brief, assignees, Status and open blockers. */
function hashOf(facts: IssueFacts): IssueVersion {
  return createHash('sha256').update(JSON.stringify([facts.title, facts.body, facts.agentBrief, facts.assignees.map(assignee => assignee.id).sort(), facts.statusOptionId, [...facts.openBlockers].sort((a, b) => a - b)])).digest('hex');
}

/** The version of a card in the Board snapshot; null for items that are not issues (or whose connections were read only partially). */
export function versionOfItem(item: BoardItem, mapping: Mapping): IssueVersion | null {
  const facts = factsOfItem(item, mapping);
  return facts?.complete ? hashOf(facts) : null;
}

/** The same version, from a fresh read of the issue. */
export function versionOfObservation(observation: IssueObservation, mapping: Mapping): IssueVersion {
  return hashOf(factsOfObservation(observation, mapping));
}
