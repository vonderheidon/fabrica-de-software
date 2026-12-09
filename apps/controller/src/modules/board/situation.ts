import type { BoardColumnKey, BoardItem, BoardSituation, ProjectConfiguration } from '#contracts';
import { interpretIssue } from '../pipeline/index.js';

type Mapping = NonNullable<ProjectConfiguration['github_project']>;
const columnByKey = { backlog: 'backlog', ready: 'ready', in_progress: 'in_progress', in_review: 'in_review', delivered: 'done' } as const satisfies Record<keyof Mapping['status_option_ids'], BoardColumnKey>;

/** What the controller knows about a card from the snapshot alone. Eligibility is the rule of the automatic dispatch (the Status is judged separately, by `ready`). */
export interface Assessment {
  itemId: string;
  kind: BoardItem['kind'];
  issueId: string | null;
  number: number | null;
  title: string | null;
  url: string | null;
  column: BoardColumnKey | null;
  assignees: { id: string; login: string }[];
  ready: boolean;
  /** Ready-independent: open issue of the project repository, solely assigned to the account, no open blocker, valid criteria, complete read. */
  eligible: boolean;
  closed: boolean;
  openBlockers: number[];
  criteriaInvalid: boolean;
  incomplete: boolean;
  position: number | null;
}

export interface ProjectRule { mapping: Mapping; repositoryId: string | null; accountId: string | null }

export function columnOf(item: Pick<BoardItem, 'status'>, mapping: Mapping): BoardColumnKey | null {
  if (!item.status) return 'backlog';
  if (item.status.fieldId !== mapping.status_field_id) return null;
  const key = (Object.keys(columnByKey) as (keyof typeof columnByKey)[]).find(candidate => mapping.status_option_ids[candidate] === item.status!.optionId);
  return key ? columnByKey[key] : item.status.optionId === null ? 'backlog' : null;
}

export function assess(item: BoardItem, rule: ProjectRule): Assessment {
  const column = columnOf(item, rule.mapping);
  const base = { itemId: item.id, kind: item.kind, issueId: item.contentId, title: item.title, url: item.url, column, ready: column === 'ready', position: item.position ?? null };
  const issue = item.issue;
  if (item.kind !== 'issue' || !issue) {
    return { ...base, number: null, assignees: [], eligible: false, closed: false, openBlockers: [], criteriaInvalid: false, incomplete: item.kind === 'inaccessible' || (item.kind === 'issue' && !issue) };
  }
  const openBlockers = issue.blockers.filter(blocker => blocker.state === 'OPEN').map(blocker => blocker.number);
  const criteriaInvalid = interpretIssue({ title: item.title ?? '', body: issue.body }).reasons.length > 0;
  const incomplete = !issue.assigneesComplete || !issue.blockersComplete;
  const assignees = issue.assignees.map(({ id, login }) => ({ id, login }));
  const eligible = !incomplete && issue.state === 'OPEN' && rule.repositoryId !== null && issue.repository.id === rule.repositoryId &&
    rule.accountId !== null && assignees.length === 1 && assignees[0]!.id === rule.accountId && openBlockers.length === 0 && !criteriaInvalid;
  return { ...base, number: issue.number, assignees, eligible, closed: issue.state !== 'OPEN', openBlockers, criteriaInvalid, incomplete };
}

const compareText = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
/** Order inside a project: Board position (when enabled and every item has one), then issue number, then ID. */
export function orderWithinProject<T extends Pick<Assessment, 'position' | 'number' | 'issueId' | 'itemId'>>(items: readonly T[], useBoardPosition: boolean): T[] {
  const byPosition = useBoardPosition && items.every(item => item.position !== null);
  return [...items].sort((a, b) => (byPosition ? a.position! - b.position! : 0) ||
    (a.number === null ? (b.number === null ? 0 : 1) : b.number === null ? -1 : a.number - b.number) ||
    compareText(a.issueId ?? a.itemId, b.issueId ?? b.itemId));
}

export interface SituationFacts {
  accountId: string | null;
  /** Position in the Fila Ready (1-based), when the card is a candidate of a project in the rotation. */
  queuePosition: number | null;
  /** Result of the last finished attempt of the issue, when the cycle was consumed or the issue ran before. */
  lastOutcome: NonNullable<BoardSituation['outcome']> | null;
}

export function situationOf(a: Assessment, facts: SituationFacts): BoardSituation {
  if (a.kind === 'draft') return { code: 'draft' };
  if (a.kind === 'pull_request') return { code: 'pull_request' };
  if (a.kind !== 'issue' || a.incomplete) return { code: 'unreadable' };
  if (a.closed) return { code: 'unavailable' };
  if (a.assignees.length > 1) return { code: 'co_assigned' };
  const other = a.assignees.length === 1 && a.assignees[0]!.id !== facts.accountId ? a.assignees[0]! : null;
  if (other) return { code: 'teammate', login: other.login };
  if (a.openBlockers.length > 0) return { code: 'blocked', blocked_by: a.openBlockers.slice(0, 20) };
  if (a.criteriaInvalid) return { code: 'missing_criteria' };
  if (facts.queuePosition !== null) return { code: 'queued', queue_position: facts.queuePosition };
  if (facts.lastOutcome) return { code: 'last_outcome', outcome: facts.lastOutcome };
  return { code: a.assignees.length === 1 ? 'mine_available' : 'available' };
}
