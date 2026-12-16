import type { BoardColumnKey, BoardItem, BoardSituation } from '#contracts';
import { compareText, type Mapping } from './context.js';
import { placeOf, type FlowPlace } from './flow.js';
import { factsOfItem, isEligible, isQueueable, isSpecWithoutTickets, readCriteria } from './issue-facts.js';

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
  /** Disponível except blockers: what a card needs to wait for them in the Fila Ready. */
  queueable: boolean;
  closed: boolean;
  openBlockers: number[];
  criteriaInvalid: boolean;
  /** Where the labels put the issue: Triagem, Mapas, inside a map, out of the Board, or the column of its Status. */
  place: FlowPlace;
  /** Progress of its sub-issues when the issue is a Spec, else null. */
  spec: { total: number; completed: number } | null;
  /** An open `Spec:` issue with no sub-issues yet: the card is a Spec that offers "Gerar tickets", never Executar. */
  specWithoutTickets: boolean;
  /** The number of its parent issue, when it is a sub-issue. */
  parentNumber: number | null;
  incomplete: boolean;
  position: number | null;
}

const pipeline: FlowPlace = { lane: 'pipeline', human: false };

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
  const facts = factsOfItem(item, rule.mapping);
  if (!facts) {
    return { ...base, number: null, assignees: [], eligible: false, queueable: false, closed: false, openBlockers: [], criteriaInvalid: false, place: pipeline, spec: null, specWithoutTickets: false, parentNumber: null, incomplete: item.kind === 'inaccessible' || item.kind === 'issue' };
  }
  const closed = facts.state !== 'OPEN';
  // Done and closed issues keep their column: only open issues still on the way are sorted by label.
  const labeled = placeOf(facts.labels);
  const place = (labeled.lane === 'triage' || labeled.lane === 'maps') && (closed || column === 'done') ? pipeline : labeled;
  const criteriaInvalid = !readCriteria(facts).executable;
  const assignees = facts.assignees.map(({ id, login }) => ({ id, login }));
  return { ...base, number: item.issue?.number ?? null, assignees, eligible: isEligible(facts, rule, !criteriaInvalid), queueable: isQueueable(facts, rule, !criteriaInvalid), closed,
    openBlockers: [...facts.openBlockers], criteriaInvalid, place, spec: facts.subIssues, specWithoutTickets: isSpecWithoutTickets(facts), parentNumber: facts.parentNumber, incomplete: !facts.complete };
}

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
  /** The attempt in progress on the issue, from the Fábrica's records: it holds whatever the snapshot says. */
  activeAttemptId: string | null;
  /** A card held back by blockers is in Ready with its Fila Ready cycle open (unconsumed). */
  queueOpen: boolean;
}

export function situationOf(a: Assessment, facts: SituationFacts): BoardSituation {
  if (a.kind === 'draft') return { code: 'draft' };
  if (a.kind === 'pull_request') return { code: 'pull_request' };
  if (a.kind === 'issue' && facts.activeAttemptId !== null) return { code: 'running', attempt_id: facts.activeAttemptId };
  if (a.kind !== 'issue' || a.incomplete) return { code: 'unreadable' };
  // A closed issue that stayed outside Done (the Project's "Item closed" automation is off, or it was closed before joining): the operator can take it to Done.
  if (a.closed) return { code: a.column !== null && a.column !== 'done' && a.place.lane === 'pipeline' ? 'closed_outside_done' : 'unavailable' };
  if (a.place.lane === 'hidden' || a.place.lane === 'inmap') return { code: 'unavailable' };
  if (a.place.lane === 'maps') return { code: 'map' };
  if (a.place.lane === 'triage') return { code: 'triage' };
  if (a.spec || a.specWithoutTickets) return { code: 'spec' };
  if (a.place.lane === 'pipeline' && a.place.human) return { code: 'human' };
  if (a.assignees.length > 1) return { code: 'co_assigned' };
  const other = a.assignees.length === 1 && a.assignees[0]!.id !== facts.accountId ? a.assignees[0]! : null;
  if (other) return { code: 'teammate', login: other.login };
  if (a.openBlockers.length > 0) return { code: 'blocked', blocked_by: a.openBlockers.slice(0, 20), ...(a.queueable ? { queueable: true as const } : {}), ...(facts.queueOpen ? { in_queue: true as const } : {}) };
  if (a.criteriaInvalid) return { code: 'missing_criteria' };
  if (facts.queuePosition !== null) return { code: 'queued', queue_position: facts.queuePosition };
  if (facts.lastOutcome) return { code: 'last_outcome', outcome: facts.lastOutcome };
  return { code: a.assignees.length === 1 ? 'mine_available' : 'available' };
}
