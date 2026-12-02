export type ExecutionCode = 'CONTEXT_MISSING' | 'CONTEXT_STALE' | 'CLI_UNAVAILABLE' | 'CLI_UNSUPPORTED' |
  'INPUT_INVALID' | 'RESOURCE_INVALID' | 'PROFILE_MISMATCH' | 'HANDSHAKE_TIMEOUT' | 'TRACKING_LOST' |
  'FRAME_INVALID' | 'FRAME_OVERSIZE' | 'CHANNEL_EOF' | 'CHANNEL_TIMEOUT' | 'STORAGE_FAILED' |
  'RESULT_INVALID' | 'RESULT_CONFLICT' | 'ANSWER_CONFLICT' | 'CANCELLED' | 'LAUNCH_UNCERTAIN' | 'INTERACTION_UNAVAILABLE' |
  'ATTEMPT_SUSPENDED' | 'SCOPE_DECISION_PENDING' | 'SCOPE_OBSERVATION_UNAVAILABLE';
/** Diagnostic facts about why an operation failed; never shown to the agent, only logged. */
export type ExecutionFacts = Readonly<Record<string, string | number | boolean | null>>;
export class ExecutionError extends Error {
  constructor(readonly code: ExecutionCode, readonly facts?: ExecutionFacts) { super(code); this.name = 'ExecutionError'; }
}
export interface ResultValidationIssue { path: string; rule: string }
export class ResultValidationError extends ExecutionError {
  constructor(readonly issues: readonly ResultValidationIssue[]) { super('RESULT_INVALID'); }
}
