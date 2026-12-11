import {
  READY_FOR_AGENT_LABEL, WAYFINDER_LABEL_PREFIX, WAYFINDER_MAP_LABEL, WAYFINDER_TICKET_TYPES, isTriageStateLabel,
  type BoardCard, type TriageStateLabel, type WayfinderTicketType,
} from '#contracts';

/** The state labels of the triage flow (ADR-0004): an issue has at most one of them. */
export type StateLabel = TriageStateLabel;

export type TriageMark = NonNullable<BoardCard['triage']>;

/**
 * Where the labels of an open issue put it: Triagem (with the reason), the Mapas lane (a `wayfinder:map`), inside its map (the other
 * `wayfinder:*` tickets, never a card of their own), out of the Board, or the column of its Status (`human`: Implementação humana).
 */
export type FlowPlace = { lane: 'triage'; triage: TriageMark } | { lane: 'maps' } | { lane: 'inmap' } | { lane: 'hidden' } | { lane: 'pipeline'; human: boolean };

/** The `wayfinder:<type>` of a ticket of a map (`research`, `prototype`, `grilling`, `task`), or null when it carries none. */
export function ticketTypeOf(labels: readonly string[]): WayfinderTicketType | null {
  const type = labels.find(label => label.startsWith(WAYFINDER_LABEL_PREFIX) && label !== WAYFINDER_MAP_LABEL)?.slice(WAYFINDER_LABEL_PREFIX.length);
  return WAYFINDER_TICKET_TYPES.find(known => known === type) ?? null;
}
export const isMap = (labels: readonly string[]): boolean => labels.includes(WAYFINDER_MAP_LABEL);

/** The state labels among the labels of an issue, in the order GitHub gave them. Category labels (`bug`, `enhancement`) are not state. */
export const stateLabelsOf = (labels: readonly string[]): StateLabel[] => labels.filter(isTriageStateLabel);

const placeByState: Record<StateLabel, FlowPlace> = {
  'needs-triage': { lane: 'triage', triage: { reason: 'new', labels: ['needs-triage'] } },
  'needs-info': { lane: 'triage', triage: { reason: 'awaiting_info', labels: ['needs-info'] } },
  'ready-for-agent': { lane: 'pipeline', human: false },
  'ready-for-human': { lane: 'pipeline', human: true },
  wontfix: { lane: 'hidden' },
};

export function placeOf(labels: readonly string[]): FlowPlace {
  // The wayfinder labels come before the state ones: a map and its tickets are decisions, never implementation work.
  if (isMap(labels)) return { lane: 'maps' };
  if (labels.some(label => label.startsWith(WAYFINDER_LABEL_PREFIX))) return { lane: 'inmap' };
  const states = stateLabelsOf(labels);
  if (states.length > 1) return { lane: 'triage', triage: { reason: 'conflict', labels: states } };
  return states[0] === undefined ? { lane: 'triage', triage: { reason: 'unlabeled', labels: [] } } : placeByState[states[0]];
}

/** Exactly `ready-for-agent` among the state labels: the one state the pipeline runs. */
export function isReadyForAgent(labels: readonly string[]): boolean {
  const states = stateLabelsOf(labels);
  return states.length === 1 && states[0] === READY_FOR_AGENT_LABEL;
}
