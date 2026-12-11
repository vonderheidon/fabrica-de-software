import { Type, type Static, type TSchema } from '@sinclair/typebox';
import { OperationId, OperationReceipt } from './base.js';
import { ProjectImportSetupCandidate } from './project-imports.js';

const closed = { additionalProperties: false } as const;
const text = (maxLength = 2048) => Type.String({ minLength: 1, maxLength });
const nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()]);

export const FlowSetupIssueCandidate = Type.Object({
  id: text(256),
  number: Type.Integer({ minimum: 1 }),
  title: text(65536),
  url: text(2048),
}, closed);
export type FlowSetupIssueCandidate = Static<typeof FlowSetupIssueCandidate>;

export const FlowSetupBoardMode = Type.Union([
  Type.Literal('configured'),
  Type.Literal('create'),
  Type.Literal('associate'),
  Type.Literal('awaiting_choice'),
]);
export type FlowSetupBoardMode = Static<typeof FlowSetupBoardMode>;

/** Read-only inspection of what Configurar fluxo will do or ask confirmation for on an existing project. */
export const FlowSetupPreview = Type.Object({
  project_id: OperationId,
  base_branch: text(1024),
  pending_files: Type.Array(text(256), { maxItems: 10 }),
  legacy_files: Type.Array(text(256), { maxItems: 10 }),
  missing_labels: Type.Array(text(128), { maxItems: 20 }),
  board_mode: FlowSetupBoardMode,
  board_id: nullable(text(256)),
  board_candidates: Type.Array(ProjectImportSetupCandidate, { maxItems: 100 }),
  ready_for_agent_candidates: Type.Array(FlowSetupIssueCandidate, { maxItems: 500 }),
}, closed);
export type FlowSetupPreview = Static<typeof FlowSetupPreview>;

export const FlowSetupRequest = Type.Object({
  replace_legacy_files: Type.Optional(Type.Union([Type.Boolean(), Type.Array(text(256), { maxItems: 10 })])),
  github_project_id: Type.Optional(text(256)),
  ready_for_agent_issue_ids: Type.Optional(Type.Array(text(256), { maxItems: 500 })),
}, closed);
export type FlowSetupRequest = Static<typeof FlowSetupRequest>;

export const FlowSetupResult = Type.Object({
  operation_id: OperationId,
  receipt: OperationReceipt,
  state: Type.Union([Type.Literal('completed'), Type.Literal('awaiting_choice')]),
  project_id: OperationId,
  files_written: Type.Array(text(256), { maxItems: 10 }),
  commit_sha: nullable(Type.String({ pattern: '^(?:[a-f0-9]{40}|[a-f0-9]{64})$' })),
  pending_push: Type.Boolean(),
  labels_created: Type.Array(text(128), { maxItems: 20 }),
  board_mode: FlowSetupBoardMode,
  board_id: nullable(text(256)),
  board_candidates: Type.Array(ProjectImportSetupCandidate, { maxItems: 100 }),
  legacy_files_remaining: Type.Array(text(256), { maxItems: 10 }),
  ready_for_agent_applied: Type.Array(FlowSetupIssueCandidate, { maxItems: 500 }),
  ready_for_agent_remaining: Type.Array(FlowSetupIssueCandidate, { maxItems: 500 }),
}, closed);
export type FlowSetupResult = Static<typeof FlowSetupResult>;
