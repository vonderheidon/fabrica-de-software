import { createHash } from 'node:crypto';
import type { BoardItem, IssueVersion, ProjectConfiguration } from '#contracts';
import type { IssueObservation } from '../github/index.js';

type Mapping = NonNullable<ProjectConfiguration['github_project']>;
/** What the operator sees of an issue and what Executar must find unchanged: title, body, assignees, Status and open blockers. */
interface VersionFacts { title: string | null; body: string; assigneeIds: readonly string[]; statusOptionId: string | null; openBlockers: readonly number[] }

function hashOf(facts: VersionFacts): IssueVersion {
  return createHash('sha256').update(JSON.stringify([facts.title, facts.body, [...facts.assigneeIds].sort(), facts.statusOptionId, [...facts.openBlockers].sort((a, b) => a - b)])).digest('hex');
}

/** The version of a card in the Board snapshot; null for items that are not issues (or whose connections were read only partially). */
export function versionOfItem(item: BoardItem, mapping: Mapping): IssueVersion | null {
  const issue = item.issue;
  if (item.kind !== 'issue' || !issue || !issue.assigneesComplete || !issue.blockersComplete) return null;
  return hashOf({ title: item.title, body: issue.body, assigneeIds: issue.assignees.map(assignee => assignee.id),
    statusOptionId: item.status?.fieldId === mapping.status_field_id ? item.status.optionId : null,
    openBlockers: issue.blockers.filter(blocker => blocker.state === 'OPEN').map(blocker => blocker.number) });
}

/** The same version, from a fresh read of the issue (the `beforeSend` of the GitHub writes and the readback). */
export function versionOfObservation(observation: IssueObservation, mapping: Mapping): IssueVersion {
  const issue = observation.issue;
  const status = issue.memberships.find(membership => membership.projectId === mapping.id && !membership.archived)?.statusValues.find(value => value.fieldId === mapping.status_field_id);
  return hashOf({ title: issue.title, body: issue.body, assigneeIds: issue.assignees.map(assignee => assignee.id), statusOptionId: status?.optionId ?? null,
    openBlockers: issue.blockers.filter(blocker => blocker.state === 'OPEN').map(blocker => blocker.number) });
}
