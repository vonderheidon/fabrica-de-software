import { Type, type Static } from '@sinclair/typebox';
import { DeliveryMode, OperationAccepted, OperationId, OperationReceipt } from './base.js';
import { GitHubId } from './github.js';
import { BoardColumnKey, BoardSituation, BoardTriage, IssueVersion } from './board.js';
import { DeliveryBranchOverride } from './preparations.js';

const closed = { additionalProperties: false } as const;
const text = (maxLength = 2048) => Type.String({ minLength: 1, maxLength });

export const IssueParams = Type.Object({ projectId: OperationId, issueId: GitHubId }, closed);
export type IssueParams = Static<typeof IssueParams>;

/** Ajustes da issue. `null` (or empty guidance) leaves that choice to the project default. Profiles are references: the latest version applies. */
export const IssueSettingsInput = Type.Object({
  delivery_mode: Type.Union([DeliveryMode, Type.Null()]),
  implementer_profile_id: Type.Union([OperationId, Type.Null()]),
  reviewer_profile_id: Type.Union([OperationId, Type.Null()]),
  delivery_branch: Type.Union([DeliveryBranchOverride, Type.Null()]),
  guidance: Type.String({ maxLength: 8192 }),
}, closed);
export type IssueSettingsInput = Static<typeof IssueSettingsInput>;

export const IssueSettingsRecord = Type.Object({
  ...IssueSettingsInput.properties,
  revision: Type.Integer({ minimum: 1 }),
  updated_at_ms: Type.Integer({ minimum: 0 }),
}, closed);
export type IssueSettingsRecord = Static<typeof IssueSettingsRecord>;

export const ProfileReference = Type.Object({ id: OperationId, name: text(256) }, closed);
export type ProfileReference = Static<typeof ProfileReference>;

/** A saved profile that is no longer usable: the operator picks another one or goes back to the project default. */
export const IssueSettingsWarning = Type.Object({
  code: Type.Literal('PROFILE_DELETED'),
  role: Type.Union([Type.Literal('implementer'), Type.Literal('reviewer')]),
  profile_id: OperationId,
  profile_name: text(256),
}, closed);
export type IssueSettingsWarning = Static<typeof IssueSettingsWarning>;

export const IssueLastAttempt = Type.Object({
  id: OperationId,
  active: Type.Boolean(),
  outcome: Type.Union([Type.Null(), ...(['delivered', 'rejected', 'failed', 'cancelled', 'interrupted'] as const).map(code => Type.Literal(code))]),
  updated_at_ms: Type.Integer({ minimum: 0 }),
}, closed);

export const IssueSettingsSection = Type.Object({
  /** Whether the operator may change the settings now. Read-only during an attempt and for cards that cannot be executed. */
  editable: Type.Boolean(),
  locked_reason: Type.Union([Type.Null(), ...(['attempt_active', 'not_executable', 'not_in_board'] as const).map(code => Type.Literal(code))]),
  saved: Type.Union([IssueSettingsRecord, Type.Null()]),
  etag: text(256),
  project_default: Type.Object({
    delivery_mode: DeliveryMode,
    delivery_branch: Type.Union([DeliveryBranchOverride, Type.Null()]),
    implementer_profile: Type.Union([ProfileReference, Type.Null()]),
    reviewer_profile: Type.Union([ProfileReference, Type.Null()]),
    guidance: Type.String({ maxLength: 16384 }),
  }, closed),
  profiles: Type.Object({
    implementer: Type.Array(ProfileReference, { maxItems: 100 }),
    reviewer: Type.Array(ProfileReference, { maxItems: 100 }),
  }, closed),
  warnings: Type.Array(IssueSettingsWarning, { maxItems: 2 }),
}, closed);
export type IssueSettingsSection = Static<typeof IssueSettingsSection>;

/** The data of the issue modal, read from the Board snapshot and the Fábrica's own records, never from GitHub. */
export const IssueView = Type.Object({
  project: Type.Object({ id: OperationId, name: text(256) }, closed),
  issue_id: GitHubId,
  /** `snapshot`: the card is in the Board snapshot. `history`: only the Fábrica's records know the issue (Done, left the Project, or the Board was not synchronized yet). */
  known_from: Type.Union([Type.Literal('snapshot'), Type.Literal('history')]),
  kind: Type.Union((['issue', 'draft', 'pull_request', 'inaccessible'] as const).map(kind => Type.Literal(kind))),
  number: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
  title: Type.Union([text(65536), Type.Null()]),
  url: Type.Union([text(4096), Type.Null()]),
  column: Type.Union([BoardColumnKey, Type.Null()]),
  situation: Type.Union([BoardSituation, Type.Null()]),
  triage: Type.Union([BoardTriage, Type.Null()]),
  adjusted: Type.Boolean(),
  issue_version: Type.Union([IssueVersion, Type.Null()]),
  assignees: Type.Array(Type.Object({ id: text(256), login: text(100) }, closed), { maxItems: 10 }),
  open_blockers: Type.Array(Type.Integer({ minimum: 1 }), { maxItems: 20 }),
  /** An attempt is in progress: a card already in the Fila Ready only waits, so the modal offers no start. */
  pipeline_busy: Type.Boolean(),
  last_attempt: Type.Union([IssueLastAttempt, Type.Null()]),
  objective: Type.Union([Type.String({ maxLength: 1_000_000 }), Type.Null()]),
  criteria: Type.Union([Type.Array(Type.Object({ id: text(128), text: text(65536) }, closed), { maxItems: 1000 }), Type.Null()]),
  criteria_valid: Type.Boolean(),
  settings: IssueSettingsSection,
  event_cursor: Type.String({ pattern: '^[0-9]+$', maxLength: 20 }),
}, closed);
export type IssueView = Static<typeof IssueView>;

export const IssueSettingsSaved = Type.Object({
  operation_id: OperationId,
  receipt: OperationReceipt,
  settings: IssueSettingsSection,
}, closed);
export type IssueSettingsSaved = Static<typeof IssueSettingsSaved>;

/** `POST …/execute`: the operator ran (or reran) the issue as it was when they saw it. */
export const IssueExecute = Type.Object({ issue_version: IssueVersion }, closed);
export type IssueExecute = Static<typeof IssueExecute>;
export const IssueExecuteResult = Type.Union((['started', 'queued', 'lost_race', 'failed'] as const).map(result => Type.Literal(result)));
export type IssueExecuteResult = Static<typeof IssueExecuteResult>;
/**
 * `started`: the attempt began (`attempt_id`). `queued`: the issue is assigned and waits in the Fila Ready (`already_queued` when it already did).
 * `lost_race`: a teammate took the card at the same moment; only the account's own assignment was undone (`teammate`).
 * `failed`: nothing was started; `code` and `message` say why, and the issue may be left assigned and stopped.
 */
export const IssueExecuteAccepted = Type.Object({
  ...OperationAccepted.properties,
  result: IssueExecuteResult,
  attempt_id: Type.Optional(OperationId),
  already_queued: Type.Optional(Type.Boolean()),
  /** With `queued`: the esteira (or the automation of the project) is off, so the Fila Ready waits until it is turned on. */
  pipeline_paused: Type.Optional(Type.Boolean()),
  teammate: Type.Optional(text(100)),
  code: Type.Optional(text(128)),
  message: Type.Optional(text(512)),
}, closed);
export type IssueExecuteAccepted = Static<typeof IssueExecuteAccepted>;

/** `POST …/status`: the operator dragged the card between Backlog and Ready, or a closed issue left outside Done into Done, as it was when they saw it. */
export const IssueStatusTarget = Type.Union([Type.Literal('Backlog'), Type.Literal('Ready'), Type.Literal('Done')]);
export type IssueStatusTarget = Static<typeof IssueStatusTarget>;
/** `position`: where the card was dropped in the destination, counted from 1 over the cards the column shows without the dragged card; absent, the end of the column. */
export const IssueStatus = Type.Object({ to: IssueStatusTarget, issue_version: IssueVersion, position: Type.Optional(Type.Integer({ minimum: 1, maximum: 100_000 })) }, closed);
export type IssueStatus = Static<typeof IssueStatus>;
/**
 * `moved`: GitHub confirmed the new Status by readback; dragged to Ready it also assigned the account and queued the card in the Fila Ready (`pipeline_paused` when the esteira is off, so the queue waits),
 * dragged back to Backlog it removed the account's own assignment, dragged to Done (only a closed issue) it set the Status Done.
 * `lost_race`: a teammate took the card at the same moment; only the account's own assignment was undone and the Status was left alone (`teammate`).
 * `failed`: nothing was confirmed; `code` and `message` say why. With `partial`, the Status write WAS confirmed and a later step failed (the Fila Ready, the removal of the assignment, the position):
 * the card is in the destination on GitHub, and `message` says what is left to do.
 */
export const IssueStatusAccepted = Type.Object({
  ...OperationAccepted.properties,
  result: Type.Union([Type.Literal('moved'), Type.Literal('lost_race'), Type.Literal('failed')]),
  partial: Type.Optional(Type.Boolean()),
  pipeline_paused: Type.Optional(Type.Boolean()),
  teammate: Type.Optional(text(100)),
  code: Type.Optional(text(128)),
  message: Type.Optional(text(512)),
}, closed);
export type IssueStatusAccepted = Static<typeof IssueStatusAccepted>;

/** `POST …/reorder`: the operator dropped the card at `position` of its own column (Backlog or Ready), counted from 1 as the column shows it after the card is placed. */
export const IssueReorder = Type.Object({ column: Type.Union([Type.Literal('Backlog'), Type.Literal('Ready')]), position: Type.Integer({ minimum: 1, maximum: 100_000 }), issue_version: IssueVersion }, closed);
export type IssueReorder = Static<typeof IssueReorder>;
/** `moved`: GitHub accepted the position and answered with the new order of the Project, which the Quadro already shows. `failed`: nothing changed; `code` and `message` say why. */
export const IssueReorderAccepted = Type.Object({
  ...OperationAccepted.properties,
  result: Type.Union([Type.Literal('moved'), Type.Literal('failed')]),
  code: Type.Optional(text(128)),
  message: Type.Optional(text(512)),
}, closed);
export type IssueReorderAccepted = Static<typeof IssueReorderAccepted>;
