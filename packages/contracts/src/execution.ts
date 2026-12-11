import { Type, type Static } from '@sinclair/typebox';
import { DisputeResponse } from './disputes.js';
import { ProgressAssessment } from './progress.js';
import { OperationId } from './base.js';
import { ExecutionProfileValue } from './projects.js';

const closed = { additionalProperties: false } as const;
const text = (maxLength = 4096) => Type.String({ minLength: 1, maxLength, pattern: '.*\\S.*' });
const declaredPathSegment = String.raw`(?!(?:\.{1,2}|[.][gG][iI][tT])(?:/|$))[^/\u0000\\:]+`;
export const DeclaredFilePath = Type.String({ minLength: 1, maxLength: 4096,
  pattern: `^${declaredPathSegment}(?:/${declaredPathSegment})*/?$`,
  description: 'Checkout-relative file or directory path using /. A directory may end in one /. Absolute paths, empty segments, ., .. and .git segments are forbidden.',
});
export const PassageRole = Type.Union([Type.Literal('implementer'), Type.Literal('reviewer')]);
export type PassageRole = Static<typeof PassageRole>;
export const PassageBinding = Type.Object({
  attemptId: OperationId, passageId: OperationId, role: PassageRole,
  round: Type.Integer({ minimum: 1, maximum: 6 }), deliveryVersion: OperationId,
}, closed);
export type PassageBinding = Static<typeof PassageBinding>;
// Version 2 is the only distributed role contract; version 1 stays readable in attempts captured before the cutover.
export const RoleResourceReference = Type.Object({
  id: Type.Union([Type.Literal('factory.implementer'), Type.Literal('factory.reviewer')]),
  role: PassageRole, version: Type.Union([Type.Literal(1), Type.Literal(2)]), path: text(256), sha256: Type.String({ pattern: '^[a-f0-9]{64}$' }),
}, closed);
export type RoleResourceReference = Static<typeof RoleResourceReference>;
export const PassageSkillName = Type.Union([Type.Literal('tdd'), Type.Literal('code-review')]);
export type PassageSkillName = Static<typeof PassageSkillName>;
export const SkillResourceReference = Type.Object({
  name: PassageSkillName,
  plugin: Type.Literal('mattpocock-skills'),
  path: text(1024),
  sha256: Type.String({ pattern: '^[a-f0-9]{64}$' }),
}, closed);
export type SkillResourceReference = Static<typeof SkillResourceReference>;
export function isDocumentationPath(path: string): boolean {
  const normalized = path.replaceAll('\\', '/').replace(/^\.\//u, '');
  if (!normalized) return false;
  return normalized.startsWith('docs/') || /\.(?:md|mdx|txt|rst)$/iu.test(normalized);
}
export function hasCodeChanges(paths: readonly string[]): boolean {
  return paths.some(path => !isDocumentationPath(path));
}
export const ExecutionQuestion = Type.Object({
  formatVersion: Type.Literal(1), decision: text(2048), context: text(8192),
  alternatives: Type.Array(text(2048), { minItems: 2, maxItems: 10, uniqueItems: true }),
}, closed);
export type ExecutionQuestion = Static<typeof ExecutionQuestion>;
export const CriterionOutcome = Type.Object({
  criterionId: Type.String({ pattern: '^ac-[1-9][0-9]*$', maxLength: 128 }),
  verdict: Type.Union([Type.Literal('passed'), Type.Literal('failed'), Type.Literal('not_verified')]),
  evidence: Type.Array(text(4096), { minItems: 1, maxItems: 20 }),
}, closed);
export const TddProof = Type.Union([
  Type.Object({
    criterionId: CriterionOutcome.properties.criterionId,
    kind: Type.Literal('tdd'),
    testCommand: text(1024),
    redOutput: text(4096),
    greenOutput: text(4096),
  }, closed),
  Type.Object({
    criterionId: CriterionOutcome.properties.criterionId,
    kind: Type.Literal('non_code'),
    justification: text(4096),
  }, closed),
]);
export type TddProof = Static<typeof TddProof>;
export const ImplementerResult = Type.Object({
  formatVersion: Type.Literal(1), summary: text(8192), writesStopped: Type.Literal(true),
  additionalChangesJustification: Type.Optional(Type.Union([text(8192), Type.Null()])),
  declaredFiles: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 4096 }), { maxItems: 1000, uniqueItems: true })),
  findingResponses: Type.Optional(Type.Array(Type.Object({ findingId: OperationId,
    responseType: Type.Optional(Type.Union([Type.Literal('corrected'), Type.Literal('disputed')])),
    response: text(4096), evidence: Type.Array(text(4096), { minItems: 1, maxItems: 20 }) }, closed), { maxItems: 1000 })),
  criteria: Type.Array(CriterionOutcome, { minItems: 1, maxItems: 1000 }),
  checks: Type.Array(Type.Object({ id: text(128), outcome: text(1024), evidence: text(4096) }, closed), { maxItems: 50 }),
  tddProofs: Type.Optional(Type.Array(TddProof, { minItems: 1, maxItems: 1000 })),
}, closed);
export type ImplementerResult = Static<typeof ImplementerResult>;
export const ReviewCommandRepetition = Type.Object({
  command: text(4096),
  prior_evidence: Type.Array(text(4096), { maxItems: 20 }), reason: text(8192),
}, closed);
export const StandardsAssessment = Type.Object({
  checkedRules: Type.Array(text(1024), { minItems: 1, maxItems: 100 }),
  findings: Type.Array(text(4096), { maxItems: 1000 }),
}, closed);
export type StandardsAssessment = Static<typeof StandardsAssessment>;
export const TddProofReview = Type.Object({
  verdict: Type.Union([Type.Literal('verified'), Type.Literal('insufficient'), Type.Literal('not_applicable')]),
  notes: text(4096),
}, closed);
export type TddProofReview = Static<typeof TddProofReview>;
export const ReviewerResult = Type.Object({
  disputeResponses: Type.Optional(Type.Array(DisputeResponse, { maxItems: 1000 })),
  formatVersion: Type.Literal(1), summary: text(8192), verdict: Type.Union([Type.Literal('approved'), Type.Literal('rejected')]),
  assessments: Type.Optional(Type.Array(ProgressAssessment, { maxItems: 1000 })),
  commandRepetitions: Type.Optional(Type.Array(ReviewCommandRepetition, { maxItems: 100 })),
  standardsAssessment: Type.Optional(StandardsAssessment),
  tddProofReview: Type.Optional(TddProofReview),
  criteria: Type.Array(CriterionOutcome, { minItems: 1, maxItems: 1000 }),
  findings: Type.Array(Type.Object({
    key: text(128), criterionIds: Type.Array(CriterionOutcome.properties.criterionId, { maxItems: 1000, uniqueItems: true }),
    category: text(128), problem: text(4096), evidence: Type.Array(text(4096), { minItems: 1, maxItems: 20 }),
    expectedResult: text(4096), blocking: Type.Boolean(),
    priority: Type.Optional(Type.Union(['critical', 'high', 'medium', 'low'].map(v => Type.Literal(v)))),
    originFindingId: Type.Optional(Type.Union([OperationId, Type.Null()])),
  }, closed), { maxItems: 1000 }),
  resolutions: Type.Array(Type.Object({
    findingKey: text(128), verdict: Type.Union([Type.Literal('resolved'), Type.Literal('unresolved')]),
    evidence: Type.Array(text(4096), { minItems: 1, maxItems: 20 }),
  }, closed), { maxItems: 1000 }),
}, closed);
export type ReviewerResult = Static<typeof ReviewerResult>;
export type PassageResult = ImplementerResult | ReviewerResult;
export const PassageRequest = Type.Object({
  binding: PassageBinding, profile: ExecutionProfileValue, cwd: text(8192), task: text(1_000_000),
  criterionIds: Type.Array(CriterionOutcome.properties.criterionId, { minItems: 1, maxItems: 1000, uniqueItems: true }),
  previousFindingKeys: Type.Array(text(128), { maxItems: 1000, uniqueItems: true }),
  previousBlockingFindingKeys: Type.Optional(Type.Array(text(128), { maxItems: 1000, uniqueItems: true })),
  gitNexusRequired: Type.Boolean(), roleResource: RoleResourceReference,
  skillResource: Type.Optional(SkillResourceReference),
}, closed);
export type PassageRequest = Static<typeof PassageRequest>;
