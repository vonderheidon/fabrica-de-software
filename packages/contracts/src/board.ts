import { Type, type Static } from '@sinclair/typebox';
import { OperationId, OperationReceipt } from './base.js';

const closed = { additionalProperties: false } as const;
const text = (maxLength = 2048) => Type.String({ minLength: 1, maxLength });
const timestamp = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });

/** Hash of what the operator saw of an issue (title, body, assignees, Status and open blockers); Executar refuses when it no longer matches. */
export const IssueVersion = Type.String({ pattern: '^[0-9a-f]{64}$' });
export type IssueVersion = Static<typeof IssueVersion>;

export const BoardColumnKey = Type.Union((['backlog', 'ready', 'in_progress', 'in_review', 'done'] as const).map(key => Type.Literal(key)));
export type BoardColumnKey = Static<typeof BoardColumnKey>;

/** The seal of a card, computed by the controller with the rule of the automatic dispatch (`running`: an attempt of the issue is in progress, whatever the snapshot says). `outcome`, `queue_position` and `attempt_id` only appear with their codes. */
export const BoardSituation = Type.Object({
  code: Type.Union((['running', 'available', 'mine_available', 'queued', 'last_outcome', 'teammate', 'co_assigned', 'blocked', 'missing_criteria',
    'draft', 'pull_request', 'unreadable', 'unavailable', 'closed_outside_done', 'human', 'triage', 'map', 'spec'] as const).map(code => Type.Literal(code))),
  queue_position: Type.Optional(Type.Integer({ minimum: 1 })),
  attempt_id: Type.Optional(text(256)),
  outcome: Type.Optional(Type.Union((['delivered', 'rejected', 'failed', 'cancelled', 'interrupted'] as const).map(code => Type.Literal(code)))),
  login: Type.Optional(text(100)),
  blocked_by: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }), { maxItems: 20 })),
  /** `blocked` only: the card meets every condition of Disponível but the open blockers, so it can go to the Fila Ready. */
  queueable: Type.Optional(Type.Literal(true)),
  /** `blocked` only: the card is in Ready with its Fila Ready cycle open, waiting for the blockers to close. */
  in_queue: Type.Optional(Type.Literal(true)),
}, closed);
export type BoardSituation = Static<typeof BoardSituation>;

/** Why an open issue sits in the Triagem lane and the state labels behind it (all of them when they conflict). */
export const BoardTriage = Type.Object({
  reason: Type.Union((['new', 'unlabeled', 'awaiting_info', 'conflict'] as const).map(reason => Type.Literal(reason))),
  labels: Type.Array(text(100), { maxItems: 10 }),
}, closed);
export type BoardTriage = Static<typeof BoardTriage>;

/** The kind of a ticket of a map, from its `wayfinder:<type>` label; null when it carries none. */
export const MapTicketType = Type.Union((['research', 'prototype', 'grilling', 'task'] as const).map(type => Type.Literal(type)));
export type MapTicketType = Static<typeof MapTicketType>;
/** A ticket of a map still open: in the frontier (no open blocker, no assignee) or blocked (`blocked_by` lists the open blockers). */
export const BoardMapTicket = Type.Object({
  number: Type.Integer({ minimum: 1 }), title: text(65536), url: text(), type: Type.Union([MapTicketType, Type.Null()]),
  blocked_by: Type.Array(Type.Integer({ minimum: 1 }), { maxItems: 20 }),
}, closed);
/** A ticket of a map already closed, with the gist its line in the map's "Decisions so far" gives (null when the map has none). */
export const BoardMapDecision = Type.Object({ number: Type.Integer({ minimum: 1 }), title: text(65536), url: text(), summary: Type.Union([text(65536), Type.Null()]) }, closed);
/** What a map card shows: progress (decided of total), the frontier, the blocked tickets and the decisions. `complete` is false when the read of the sub-issues was capped. */
export const BoardMap = Type.Object({
  total: Type.Integer({ minimum: 0 }), decided: Type.Integer({ minimum: 0 }),
  frontier: Type.Array(BoardMapTicket, { maxItems: 50 }), blocked: Type.Array(BoardMapTicket, { maxItems: 50 }), decisions: Type.Array(BoardMapDecision, { maxItems: 50 }),
  complete: Type.Boolean(),
}, closed);
export type BoardMap = Static<typeof BoardMap>;
/** A Spec (issue with sub-issues) as a grouping card: the progress GitHub reports and the tickets the Board knows of, to expand under "Ver tickets". */
export const BoardSpec = Type.Object({
  closed: Type.Integer({ minimum: 0 }), total: Type.Integer({ minimum: 1 }),
  tickets: Type.Array(Type.Object({ number: Type.Integer({ minimum: 1 }), title: Type.Union([text(65536), Type.Null()]), url: Type.Union([text(), Type.Null()]), closed: Type.Boolean() }, closed), { maxItems: 200 }),
}, closed);
export type BoardSpec = Static<typeof BoardSpec>;

export const BoardCard = Type.Object({
  item_id: text(256),
  kind: Type.Union((['issue', 'draft', 'pull_request', 'inaccessible'] as const).map(kind => Type.Literal(kind))),
  issue_id: Type.Union([text(256), Type.Null()]),
  number: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
  title: Type.Union([text(65536), Type.Null()]),
  url: Type.Union([text(), Type.Null()]),
  column: Type.Union([BoardColumnKey, Type.Null()]),
  assignees: Type.Array(Type.Object({ id: text(256), login: text(100) }, closed), { maxItems: 10 }),
  situation: BoardSituation,
  /** The issue has Ajustes da issue saved (`⚙ ajustada`). */
  adjusted: Type.Boolean(),
  /** Set when the issue belongs to the Triagem lane instead of the column of its Status. */
  triage: Type.Union([BoardTriage, Type.Null()]),
  /** Set on the card of a `wayfinder:map` issue, which sits in the Mapas lane. */
  map: Type.Union([BoardMap, Type.Null()]),
  /** Set on a Spec: its progress and tickets. */
  spec: Type.Optional(BoardSpec),
  /** What `POST …/execute` must echo; null for cards that are not issues. */
  issue_version: Type.Union([IssueVersion, Type.Null()]),
}, closed);
export type BoardCard = Static<typeof BoardCard>;

export const BoardSync = Type.Object({
  state: Type.Union((['never', 'synced', 'partial', 'rate_limited', 'unavailable'] as const).map(state => Type.Literal(state))),
  synced_at_ms: Type.Union([timestamp, Type.Null()]),
  retry_at_ms: Type.Union([timestamp, Type.Null()]),
}, closed);

export const BoardView = Type.Object({
  project_id: OperationId,
  revision: Type.Integer({ minimum: 0 }),
  sync: BoardSync,
  pipeline: Type.Object({ enabled: Type.Boolean(), busy: Type.Boolean(), project_automation: Type.Boolean(), queue_size: Type.Integer({ minimum: 0 }) }, closed),
  columns: Type.Object({
    triage: Type.Array(BoardCard), maps: Type.Array(BoardCard), backlog: Type.Array(BoardCard), ready: Type.Array(BoardCard), in_progress: Type.Array(BoardCard), in_review: Type.Array(BoardCard),
  }, closed),
  done: Type.Object({ expanded: Type.Boolean(), loaded: Type.Boolean(), cards: Type.Array(BoardCard) }, closed),
  /** The "Item closed" workflow of the GitHub Project, as the last read the operator asked for (Configurar fluxo, Sincronizar) found it. Absent until one was made: the Board then says nothing. `off`: issues closed outside the Fábrica do not go to Done by themselves. */
  item_closed_workflow: Type.Optional(Type.Union([Type.Literal('on'), Type.Literal('off')])),
  event_cursor: Type.String({ pattern: '^[0-9]+$', maxLength: 20 }),
}, closed);
export type BoardView = Static<typeof BoardView>;

export const BoardQuery = Type.Object({ done: Type.Optional(Type.String({ pattern: '^(?:[1-9]|1[0-9]|20)$' })) }, closed);
export type BoardQuery = Static<typeof BoardQuery>;

/** `POST /api/v1/board/sync`: how many projects with automation on were synchronized. */
export const BoardRefreshed = Type.Object({ synced: Type.Integer({ minimum: 0 }) }, closed);
export type BoardRefreshed = Static<typeof BoardRefreshed>;

export const PipelineCommand = Type.Object({ enabled: Type.Boolean() }, closed);
export type PipelineCommand = Static<typeof PipelineCommand>;
export const PipelineSaved = Type.Object({ enabled: Type.Boolean(), operation_id: OperationId, receipt: OperationReceipt }, closed);
export type PipelineSaved = Static<typeof PipelineSaved>;
