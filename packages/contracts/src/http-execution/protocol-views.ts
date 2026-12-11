// HTTP DTOs only. Private captures and native executor protocols retain their versioned representation.
import { Type, type Static } from "@sinclair/typebox";
import { OperationId } from "../base.js";
import { ReviewCommandRepetition } from '../execution.js';

const closed = { additionalProperties: false } as const;
const text = (maxLength = 4096) => Type.String({ minLength: 1, maxLength, pattern: '.*\\S.*' });
export const PassageRole = Type.Union([Type.Literal('implementer'), Type.Literal('reviewer')]);
export type PassageRole = Static<typeof PassageRole>;
export const PassageBinding = Type.Object({
    attempt_id: OperationId, passage_id: OperationId, role: PassageRole,
    round: Type.Integer({ minimum: 1, maximum: 6 }), delivery_version: OperationId,
}, closed);
export type PassageBinding = Static<typeof PassageBinding>;
export const ExecutionQuestion = Type.Object({
    format_version: Type.Literal(1), decision: text(2048), context: text(8192),
    alternatives: Type.Array(text(2048), { minItems: 2, maxItems: 10, uniqueItems: true }),
}, closed);
export type ExecutionQuestion = Static<typeof ExecutionQuestion>;
export const CriterionOutcome = Type.Object({
    criterion_id: Type.String({ pattern: '^ac-[1-9][0-9]*$', maxLength: 128 }),
    verdict: Type.Union([Type.Literal('passed'), Type.Literal('failed'), Type.Literal('not_verified')]),
    evidence: Type.Array(text(4096), { minItems: 1, maxItems: 20 }),
}, closed);
export const HttpTddProof = Type.Union([
    Type.Object({
        criterion_id: CriterionOutcome.properties.criterion_id,
        kind: Type.Literal('tdd'),
        test_command: text(1024),
        red_output: text(4096),
        green_output: text(4096),
    }, closed),
    Type.Object({
        criterion_id: CriterionOutcome.properties.criterion_id,
        kind: Type.Literal('non_code'),
        justification: text(4096),
    }, closed),
]);
export const ImplementerResult = Type.Object({
    format_version: Type.Literal(1), summary: text(8192), writes_stopped: Type.Literal(true),
    declared_files: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 4096 }), { maxItems: 1000, uniqueItems: true })),
    finding_responses: Type.Optional(Type.Array(Type.Object({ finding_id: OperationId, response_type: Type.Union([Type.Literal('corrected'), Type.Literal('disputed'), Type.Null()]), response: text(4096), evidence: Type.Array(text(4096), { minItems: 1, maxItems: 20 }) }, closed), { maxItems: 1000 })),
    criteria: Type.Array(CriterionOutcome, { minItems: 1, maxItems: 1000 }),
    checks: Type.Array(Type.Object({ id: text(128), outcome: text(1024), evidence: text(4096) }, closed), { maxItems: 50 }),
    tdd_proofs: Type.Optional(Type.Array(HttpTddProof, { minItems: 1, maxItems: 1000 })),
    additional_changes_justification: Type.Union([text(8192), Type.Null()]),
}, closed);
export type ImplementerResult = Static<typeof ImplementerResult>;
export const HttpStandardsAssessment = Type.Object({
    checked_rules: Type.Array(text(1024), { minItems: 1, maxItems: 100 }),
    findings: Type.Array(text(4096), { maxItems: 1000 }),
}, closed);
export const HttpTddProofReview = Type.Object({
    verdict: Type.Union([Type.Literal('verified'), Type.Literal('insufficient'), Type.Literal('not_applicable')]),
    notes: text(4096),
}, closed);
export const ReviewerResult = Type.Object({
    dispute_responses: Type.Optional(Type.Array(Type.Object({ dispute_id: OperationId, verdict: Type.Union([Type.Literal('maintained'), Type.Literal('resolved')]), justification: text(8192), evidence: Type.Array(text(4096), { minItems: 1, maxItems: 20 }) }, closed), { maxItems: 1000 })),
    assessments: Type.Optional(Type.Array(Type.Object({ finding_id: OperationId, progress: Type.Union(['proven', 'partial', 'none', 'not_assessable'].map(v => Type.Literal(v))), evidence: Type.Array(Type.String({ minLength: 1, maxLength: 4096 }), { maxItems: 20 }), justification: Type.String({ minLength: 1, maxLength: 8192, pattern: '.*\\S.*' }) }, closed), { maxItems: 1000 })),
    command_repetitions: Type.Optional(Type.Array(ReviewCommandRepetition, { maxItems: 100 })),
    standards_assessment: Type.Optional(HttpStandardsAssessment),
    tdd_proof_review: Type.Optional(HttpTddProofReview),
    format_version: Type.Literal(1), summary: text(8192), verdict: Type.Union([Type.Literal('approved'), Type.Literal('rejected')]),
    criteria: Type.Array(CriterionOutcome, { minItems: 1, maxItems: 1000 }),
    findings: Type.Array(Type.Object({
        key: text(128), criterion_ids: Type.Array(CriterionOutcome.properties.criterion_id, { maxItems: 1000, uniqueItems: true }),
        category: text(128), problem: text(4096), evidence: Type.Array(text(4096), { minItems: 1, maxItems: 20 }),
        expected_result: text(4096), blocking: Type.Boolean(),
        priority: Type.Optional(Type.Union(['critical', 'high', 'medium', 'low'].map(v => Type.Literal(v)))),
        origin_finding_id: Type.Optional(Type.Union([OperationId, Type.Null()])),
    }, closed), { maxItems: 1000 }),
    resolutions: Type.Array(Type.Object({
        finding_key: text(128), verdict: Type.Union([Type.Literal('resolved'), Type.Literal('unresolved')]),
        evidence: Type.Array(text(4096), { minItems: 1, maxItems: 20 }),
    }, closed), { maxItems: 1000 }),
}, closed);
export type ReviewerResult = Static<typeof ReviewerResult>;
