import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { PassageBinding } from '#contracts';
import type { ExecutionCode, ExecutionFacts, ResultValidationIssue } from './errors.js';

/** One official tool call (execution_complete/execution_question) the controller refused. */
export interface ToolRejection {
  atMs: number;
  tool: 'execution_complete' | 'execution_question';
  code: ExecutionCode;
  binding: PassageBinding;
  /** sha256 of the canonical payload: identical resends share it. */
  payloadSha256: string;
  validationIssues?: readonly ResultValidationIssue[];
  facts?: ExecutionFacts;
  /** Only for failures that are not an ExecutionError, which otherwise collapse into STORAGE_FAILED. */
  error?: { name: string; code: string | null; message: string };
}
export type ToolRejectionLog = (rejection: ToolRejection) => void;

const maxBytes = 5 * 1024 * 1024;

/**
 * Append-only JSON Lines log under `<dataDirectory>/logs`, one file generation kept on rotation.
 * Analyze with e.g. `jq -r '[.code, .facts.reason // ""] | @tsv' execution-rejections.jsonl | sort | uniq -c`.
 */
export function createToolRejectionLog(dataDirectory: string): ToolRejectionLog {
  const directory = join(dataDirectory, 'logs');
  const path = join(directory, 'execution-rejections.jsonl');
  return (rejection) => {
    const line = JSON.stringify({ at: new Date(rejection.atMs).toISOString(), ...rejection });
    console.error(line);
    // Logging is diagnostic only: a full disk or locked file must not change the reply sent to the agent.
    try {
      mkdirSync(directory, { recursive: true });
      try { if (statSync(path).size > maxBytes) renameSync(path, `${path}.1`); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      appendFileSync(path, `${line}\n`, 'utf8');
    } catch { /* already printed to the controller console above */ }
  };
}
