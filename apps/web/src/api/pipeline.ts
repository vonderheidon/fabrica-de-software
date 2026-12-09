import type { PipelineSaved } from '#contracts';
import { requestJson } from './http.js';

/** `PUT /api/v1/esteira`: turns new automatic starts on or off. The command is the desired state, so repeating it is harmless. */
export function savePipelineEnabled(enabled: boolean): Promise<PipelineSaved> {
  return requestJson<PipelineSaved>('/api/v1/esteira', { method: 'PUT', headers: { 'Idempotency-Key': crypto.randomUUID() }, body: JSON.stringify({ enabled }) });
}
