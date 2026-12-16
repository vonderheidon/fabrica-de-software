/**
 * The label vocabulary of the triage flow (ADR-0004) and of the wayfinder: the single source for the Board, the setup that creates the labels in a
 * repository, Configurar fluxo and the ticket-format Action. No imports, so the Action can load it straight from the repository.
 */
export const TRIAGE_STATE_LABELS = ['needs-triage', 'needs-info', 'ready-for-agent', 'ready-for-human', 'wontfix'] as const;
export type TriageStateLabel = typeof TRIAGE_STATE_LABELS[number];

/** The one state label the pipeline runs. */
export const READY_FOR_AGENT_LABEL: TriageStateLabel = 'ready-for-agent';

export const WAYFINDER_LABEL_PREFIX = 'wayfinder:';
export const WAYFINDER_MAP_LABEL = 'wayfinder:map';
export const WAYFINDER_TICKET_TYPES = ['research', 'prototype', 'grilling', 'task'] as const;
export type WayfinderTicketType = typeof WAYFINDER_TICKET_TYPES[number];
export type WayfinderLabel = typeof WAYFINDER_MAP_LABEL | `${typeof WAYFINDER_LABEL_PREFIX}${WayfinderTicketType}`;
export const WAYFINDER_LABELS: readonly WayfinderLabel[] = [WAYFINDER_MAP_LABEL, ...WAYFINDER_TICKET_TYPES.map((type): WayfinderLabel => `${WAYFINDER_LABEL_PREFIX}${type}`)];

export const isTriageStateLabel = (label: string): label is TriageStateLabel => (TRIAGE_STATE_LABELS as readonly string[]).includes(label);

/** The Spec the `/to-spec` publishes carries `Spec:` in its title: the Board and the ticket-format Action recognize it by this alone, before it has tickets. */
export const isSpecTitle = (title: string): boolean => /^\s*spec\s*:/i.test(title);
/**
 * A `Spec:` issue is a Spec unless it is a ticket of a Spec (its parent is itself titled `Spec:`). Any other parent, such as the wayfinder map the Spec
 * came from, does not make it a ticket. `parentTitle` is null when the issue has no parent.
 */
export const isSpecByTitle = (title: string, parentTitle: string | null): boolean => isSpecTitle(title) && !(parentTitle !== null && isSpecTitle(parentTitle));
