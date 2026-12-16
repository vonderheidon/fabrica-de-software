import { Type, type Static } from '@sinclair/typebox';

/** The card, and where it went, that an operator command acts on: the Histórico says which issue the command touched. */
export const CommandDestination = Type.Union([Type.Literal('Backlog'), Type.Literal('Ready'), Type.Literal('Done')]);
export type CommandDestination = Static<typeof CommandDestination>;
export const CommandTarget = Type.Object({
  issue_id: Type.String({ minLength: 1, maxLength: 256 }),
  issue_number: Type.Integer({ minimum: 1 }),
  /** The column the command moved (or, in a reorder, reordered) the card in. */
  destination: Type.Optional(CommandDestination),
  /** The place in the column a reorder dropped the card at, from 1. */
  position: Type.Optional(Type.Integer({ minimum: 1 })),
}, { additionalProperties: false });
export type CommandTarget = Static<typeof CommandTarget>;

/**
 * Events that exist for the controller's own bookkeeping (and the SSE stream), not for the operator: the Histórico leaves them out unless the
 * operator asks for the technical ones.
 */
export const TECHNICAL_EVENT_TYPES = ['board.updated', 'cleanup-updated', 'attempt.authority-observed', 'effect.intended', 'effect.sent', 'effect.stage-superseded'] as const;

const boardOperationKinds = ['create_board', 'configure_status', 'link_repository', 'configure_view', 'verify_board'] as const;
const boardOperationStates = ['accepted', 'running', 'sent', 'confirmed', 'failed_known', 'unknown'] as const;
const importSteps = ['repository', 'reservation', 'clone', 'verification', 'registration', 'setup'] as const;
const creationSteps = ['directory', 'files', 'git', 'baseline', 'registration'] as const;
const creationStepStates = ['not_started', 'running', 'confirmed', 'unknown'] as const;
const effectStates = ['intended', 'sent', 'interrupted', 'confirmed', 'failed_known', 'unknown', 'not_applicable'] as const;
const recoveryKinds = ['resource.remove', 'folder.open', 'interaction.open'] as const;

const cross = (prefix: string, ...parts: readonly (readonly string[])[]): string[] =>
  parts.reduce<string[]>((types, part) => types.flatMap(type => part.map(value => `${type}.${value}`)), [prefix]);

/**
 * Every event type the controller records in `events`, one entry per concrete type. Each is either in `TECHNICAL_EVENT_TYPES` or has a label in the
 * web's operator language: a test walks this list, so a new type cannot reach the Histórico as "sem descrição".
 */
export const CONTROLLER_EVENT_TYPES: readonly string[] = [...new Set([
  ...TECHNICAL_EVENT_TYPES,
  // Configuration and settings
  'settings.updated', 'settings.onboarding.updated', 'settings.account.bound', 'settings.account.switched', 'settings.time-defaults.updated',
  'project.registered', 'project.configuration.updated', 'project.deletion.accepted', 'project.storage_transition.accepted',
  'issue.settings-updated', 'queue.updated', 'preparation.created',
  // Operator commands on a card
  'issue.execute.started', 'issue.execute.queued', 'issue.execute.lost_race', 'issue.execute.failed',
  'issue.status.moved', 'issue.status.lost_race', 'issue.status.failed',
  'issue.reorder.moved', 'issue.reorder.failed',
  // Configurar fluxo, the URL import and the project creation
  'project.flow_setup.completed', 'project.flow_setup.awaiting_choice', 'project.flow_setup.failed',
  ...cross('project.flow_board', boardOperationKinds, boardOperationStates),
  ...cross('project_import.board', boardOperationKinds, boardOperationStates),
  ...cross('creation.board', boardOperationKinds, boardOperationStates),
  'project_import.accepted', 'project_import.completed', 'project_import.failed',
  ...cross('project_import', importSteps, ['running']),
  'project_import.setup.committed', 'project_import.setup.files_preserved', 'project_import.setup.labels_done',
  'project_import.setup.awaiting_choice', 'project_import.setup.board_selected',
  'creation.accepted', 'creation.completed', 'creation.stopped', 'creation.reconcile.accepted', 'creation.reconciled',
  ...cross('creation', creationSteps, creationStepStates),
  'diagnostic.accepted', 'diagnostic.completed', 'diagnostic.interrupted',
  // The attempt
  'attempt.accepted', 'attempt.interrupted', 'attempt.cancelled', 'attempt.failed', 'attempt.blocked', 'attempt.decision.accepted',
  'attempt.cancel.accepted', 'attempt.revalidate.accepted', 'attempt.icr-completed', 'attempt.commit-completed', 'attempt.pr-completed',
  'attempt.workspace-cleanup-completed', 'attempt.workspace-cleanup-pending',
  'implementation.blocked', 'dispatch.failed', 'integration.planned', 'active-time.expired', 'correction.planned',
  'workspace.starting', 'workspace.ready', 'workspace.failed',
  'capture.running', 'capture.captured', 'capture.failed', 'capture.retry.accepted',
  'review.planned', 'review.workspace.ready', 'review.workspace.partial',
  'question.answer-recorded', 'question.answer-unknown', 'question.expired',
  'passage-ready', 'question-raised', 'question-answer-receipt', 'result-accepted', 'tracking-lost',
  'publication.complete.accepted', 'publication.reconcile.accepted', 'publication.authorize-upgrade.accepted',
  'publication.succeeded', 'publication.failed', 'publication.unknown',
  ...effectStates.map(state => `effect.${state}`), 'effect.stage-superseded',
  ...recoveryKinds.flatMap(kind => ['accepted', 'confirmed', 'failed', 'unknown'].map(outcome => `${kind}.${outcome}`)),
])];
