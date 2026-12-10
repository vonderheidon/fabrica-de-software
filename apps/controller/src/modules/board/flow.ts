import type { BoardCard } from '#contracts';

/** The state labels of the triage flow (ADR-0004): an issue has at most one of them. */
const STATE_LABELS = ['needs-triage', 'needs-info', 'ready-for-agent', 'ready-for-human', 'wontfix'] as const;
export type StateLabel = typeof STATE_LABELS[number];

export type TriageMark = NonNullable<BoardCard['triage']>;

/** Where the labels of an open issue put it: Triagem (with the reason), out of the Board, or the column of its Status (`human`: Implementação humana). */
export type FlowPlace = { lane: 'triage'; triage: TriageMark } | { lane: 'hidden' } | { lane: 'pipeline'; human: boolean };

/** The state labels among the labels of an issue, in the order GitHub gave them. Category labels (`bug`, `enhancement`) are not state. */
export const stateLabelsOf = (labels: readonly string[]): StateLabel[] => labels.filter((label): label is StateLabel => (STATE_LABELS as readonly string[]).includes(label));

const placeByState: Record<StateLabel, FlowPlace> = {
  'needs-triage': { lane: 'triage', triage: { reason: 'new', labels: ['needs-triage'] } },
  'needs-info': { lane: 'triage', triage: { reason: 'awaiting_info', labels: ['needs-info'] } },
  'ready-for-agent': { lane: 'pipeline', human: false },
  'ready-for-human': { lane: 'pipeline', human: true },
  wontfix: { lane: 'hidden' },
};

export function placeOf(labels: readonly string[]): FlowPlace {
  const states = stateLabelsOf(labels);
  if (states.length > 1) return { lane: 'triage', triage: { reason: 'conflict', labels: states } };
  return states[0] === undefined ? { lane: 'triage', triage: { reason: 'unlabeled', labels: [] } } : placeByState[states[0]];
}

/** Exactly `ready-for-agent` among the state labels: the one state the pipeline runs. */
export function isReadyForAgent(labels: readonly string[]): boolean {
  const states = stateLabelsOf(labels);
  return states.length === 1 && states[0] === 'ready-for-agent';
}
