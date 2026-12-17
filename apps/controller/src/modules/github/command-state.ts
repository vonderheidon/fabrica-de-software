import { Type, type Static } from '@sinclair/typebox';
import { GitHubAccount, IssueContext, IssueMembership } from '#contracts';
import { object } from './transport.js';
import { cappedConnection, checked, repository } from './client.js';

/**
 * The issue as an operator-command mutation returned it, in the shape of the observation (`IssueObservation['issue']`) without what only the read has
 * (Agent Brief, sub-issues, parent). `memberships` holds the Project items the answer carried: all of the issue's for an assignment, the touched one for a Status write.
 */
const CommandIssueState = Type.Pick(IssueContext, ['id', 'number', 'url', 'title', 'body', 'state', 'repository', 'assignees', 'labels', 'blockers', 'memberships']);
export type CommandIssueState = Static<typeof CommandIssueState>;

/** Where in the payload of a mutation the issue is: on `assignable` (assign, unassign) or inside the Project item (Status writes). */
export type CommandStateSource = 'assignable' | 'item';

interface Page { nodes: unknown[]; complete: boolean }
const connection = (value: unknown): Page => cappedConnection(value, node => node);
const status = (node: unknown) => {
  const raw = object(node);
  return checked(IssueMembership.properties.statusValues.items, { fieldId: object(raw.field).id, optionId: raw.optionId, name: raw.name });
};

function issueOf(raw: Record<string, unknown>, memberships: IssueMembership[]): CommandIssueState {
  const [assignees, labels, blockers] = ['assignees', 'labels', 'blockedBy'].map(key => connection(raw[key])) as [Page, Page, Page];
  // A connection GitHub did not return whole cannot decide anything: the caller reads the issue instead.
  if (!assignees.complete || !labels.complete || !blockers.complete) throw new Error('RESPONSE_INCOMPLETE');
  return checked(CommandIssueState, { id: raw.id, number: raw.number, url: raw.url, title: raw.title, body: raw.body, state: raw.state, repository: repository(raw.repository),
    assignees: assignees.nodes.map(node => checked(GitHubAccount, node)), labels: labels.nodes.map(node => object(node).name), blockers: blockers.nodes, memberships });
}

/** The ids of the items `updateProjectV2ItemPosition` answered with, in order (its first page), or null when the payload is not the one asked for or is malformed. */
export function positionOrderOf(data: Record<string, unknown>, operationId: string): readonly string[] | null {
  try {
    const payload = object(data.updateProjectV2ItemPosition);
    if (payload.clientMutationId !== operationId) return null;
    // The mutation asks its items without pageInfo (GitHub fails the answer otherwise), so the nodes are read as they come.
    const nodes = object(payload.items).nodes;
    if (!Array.isArray(nodes)) return null;
    const ids = nodes.map(node => object(node).id);
    return ids.every((id): id is string => typeof id === 'string' && id.length > 0) ? ids : null;
  } catch { return null; }
}

/** The state a mutation returned, validated, or null when the payload is not the one asked for, is incomplete or malformed (the caller then reads). */
export function commandStateOf(data: Record<string, unknown>, root: string, source: CommandStateSource, operationId: string): CommandIssueState | null {
  try {
    const payload = object(data[root]);
    if (payload.clientMutationId !== operationId) return null;
    if (source === 'assignable') {
      const issue = object(payload.assignable);
      if (issue.__typename !== 'Issue') return null;
      const items = connection(issue.projectItems);
      if (!items.complete) return null;
      const memberships = items.nodes.map(node => {
        const item = object(node);
        const values = connection(item.fieldValues);
        if (!values.complete) throw new Error('RESPONSE_INCOMPLETE');
        return checked(IssueMembership, { itemId: item.id, projectId: object(item.project).id, archived: item.isArchived,
          statusValues: values.nodes.filter(value => object(value).__typename === 'ProjectV2ItemFieldSingleSelectValue').map(status) });
      });
      return issueOf(issue, memberships);
    }
    const item = object(payload.projectV2Item);
    const content = object(item.content);
    if (content.__typename !== 'Issue') return null;
    const values = item.status === null || item.status === undefined ? [] : [status(item.status)];
    return issueOf(content, [checked(IssueMembership, { itemId: item.id, projectId: object(item.project).id, archived: item.isArchived, statusValues: values })]);
  } catch { return null; }
}
