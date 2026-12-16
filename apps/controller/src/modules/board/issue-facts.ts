import { isSpecByTitle, type BoardItem } from '#contracts';
import { interpretIssue } from '../pipeline/index.js';
import type { CommandIssueState, IssueObservation } from '../github/index.js';
import type { Mapping } from './context.js';
import { isReadyForAgent } from './flow.js';

type Membership = IssueObservation['issue']['memberships'][number];
/** The membership of the issue in the project of the mapping, as GitHub says it now. */
export function membershipOf(observation: IssueObservation | null | undefined, mapping: Mapping): Membership | undefined {
  return observation?.issue.memberships.find(membership => membership.projectId === mapping.id && !membership.archived);
}
/** The Status option of a membership: null when the issue has none (the card then sits in Backlog). */
export function statusOf(membership: Membership | undefined, mapping: Mapping): string | null {
  return membership?.statusValues.find(value => value.fieldId === mapping.status_field_id)?.optionId ?? null;
}

/** What the Board judges of an issue, whichever way it was read: the card of the snapshot or a fresh observation. */
export interface IssueFacts {
  title: string | null;
  body: string;
  /** The Agent Brief in force (the whole comment), or null: the contract of the issue when present. */
  agentBrief: string | null;
  state: 'OPEN' | 'CLOSED';
  repositoryId: string;
  assignees: readonly { id: string; login: string }[];
  openBlockers: readonly number[];
  labels: readonly string[];
  /** Progress of its sub-issues, or null: an issue with sub-issues is a Spec, and the pipeline runs its tickets, never the Spec. */
  subIssues: { total: number; completed: number } | null;
  /** The number of its parent issue, when it is a sub-issue. */
  parentNumber: number | null;
  /** The title of its parent issue, when it is a sub-issue. */
  parentTitle: string | null;
  statusOptionId: string | null;
  /** False when the read capped a connection: the facts cannot be trusted. */
  complete: boolean;
}

const openBlockersOf = (blockers: readonly { number: number; state: string }[]): number[] => blockers.filter(blocker => blocker.state === 'OPEN').map(blocker => blocker.number);

/** The facts of a card of the snapshot; null for an item that is not an issue with its content read. */
export function factsOfItem(item: BoardItem, mapping: Mapping): IssueFacts | null {
  const issue = item.issue;
  if (item.kind !== 'issue' || !issue) return null;
  return { title: item.title, body: issue.body, agentBrief: issue.agentBrief ?? null, state: issue.state, repositoryId: issue.repository.id, assignees: issue.assignees, openBlockers: openBlockersOf(issue.blockers), labels: issue.labels, subIssues: issue.subIssues ?? null, parentNumber: issue.parentNumber ?? null, parentTitle: issue.parentTitle ?? null,
    statusOptionId: item.status?.fieldId === mapping.status_field_id ? item.status.optionId : null, complete: issue.assigneesComplete && issue.blockersComplete && issue.labelsComplete && issue.agentBriefComplete !== false };
}

/** The facts of the issue as GitHub says it now (the `beforeSend` of the writes and the readback). Whole by construction. */
export function factsOfObservation(observation: IssueObservation, mapping: Mapping): IssueFacts {
  const { issue } = observation;
  return { title: issue.title, body: issue.body, agentBrief: issue.agentBrief ?? null, state: issue.state, repositoryId: issue.repository.id, assignees: issue.assignees, openBlockers: openBlockersOf(issue.blockers), labels: issue.labels, subIssues: issue.subIssues ?? null, parentNumber: issue.parentNumber ?? null, parentTitle: issue.parentTitle ?? null,
    statusOptionId: statusOf(membershipOf(observation, mapping), mapping), complete: true };
}

/**
 * A Spec that has no tickets yet: an issue titled `Spec:`, with no sub-issues, that is not a ticket of a Spec (a `Spec:` parent makes it a ticket; a
 * wayfinder map as parent does not). Whatever its labels: the Action may take `ready-for-agent` off it and it is still a Spec.
 * It is never executable: the Guia turns it into tickets ("Gerar tickets").
 */
export const isSpecWithoutTickets = (facts: Pick<IssueFacts, 'title' | 'subIssues' | 'parentTitle'>): boolean =>
  facts.subIssues === null && isSpecByTitle(facts.title ?? '', facts.parentTitle);

/** Objetivo and Critérios de aceite as the attempt will read them from the issue: from the Agent Brief when it has one, else from the body. The one reading of the criteria rule. */
export const readCriteria = (facts: Pick<IssueFacts, 'title' | 'body' | 'agentBrief'>): ReturnType<typeof interpretIssue> => interpretIssue({ title: facts.title ?? '', body: facts.body, agentBrief: facts.agentBrief });

/**
 * Disponível except the open blockers, as the account may take it (free, or already solely its own): an open issue of the project repository, labeled
 * `ready-for-agent` (the flow's only state the pipeline runs), without sub-issues (a Spec runs through its tickets), with valid criteria and a complete read.
 * The condition to go to the Fila Ready: a card held back only by blockers waits there. `criteriaValid` is the reading of `readCriteria`, which the caller usually needs for itself.
 */
export function isQueueable(facts: IssueFacts, rule: { repositoryId: string | null; accountId: string | null }, criteriaValid: boolean): boolean {
  return facts.complete && facts.state === 'OPEN' && rule.repositoryId !== null && facts.repositoryId === rule.repositoryId && rule.accountId !== null
    && (facts.assignees.length === 0 || (facts.assignees.length === 1 && facts.assignees[0]!.id === rule.accountId)) && criteriaValid
    && facts.subIssues === null && !isSpecWithoutTickets(facts) && isReadyForAgent(facts.labels);
}

/** The rule of the automatic dispatch, independent of the Status: `isQueueable`, solely assigned to the account and with no open blocker. */
export function isEligible(facts: IssueFacts, rule: { repositoryId: string | null; accountId: string | null }, criteriaValid: boolean): boolean {
  return isQueueable(facts, rule, criteriaValid) && facts.assignees.length === 1 && facts.openBlockers.length === 0;
}

/** The observation after a write: what the write returned replaces what the issue showed; what only a read has (Agent Brief, sub-issues, parent) stays. Memberships are replaced project by project. */
export function observationAfterWrite(before: IssueObservation, state: CommandIssueState): IssueObservation {
  const { memberships, ...issue } = state;
  return { ...before, issue: { ...before.issue, ...issue,
    memberships: [...before.issue.memberships.filter(kept => !memberships.some(returned => returned.projectId === kept.projectId)), ...memberships] } };
}
