import type { IssueExecuteAccepted, IssueReorder, IssueReorderAccepted, IssueSettingsInput, IssueSettingsSaved, IssueStatusAccepted, IssueStatusTarget, IssueView } from '#contracts';
import { requestJsonWithMetadata } from './http.js';

const base = (projectId: string, issueId: string): `/api/v1/${string}` => `/api/v1/projects/${encodeURIComponent(projectId)}/issues/${encodeURIComponent(issueId)}`;

/** `GET /api/v1/projects/:p/issues/:i`: the modal data, read from the controller's memory. The ETag goes back as `If-Match` when saving. */
export async function readIssue(projectId: string, issueId: string, signal?: AbortSignal): Promise<IssueView> {
  return (await requestJsonWithMetadata<IssueView>(base(projectId, issueId), signal ? { signal } : {})).data;
}

/** `PUT …/settings`: saves the Ajustes da issue. Each call is its own operation (Idempotency-Key), conditional on the ETag the modal read. */
export async function saveIssueSettings(projectId: string, issueId: string, etag: string, input: IssueSettingsInput): Promise<IssueSettingsSaved> {
  return (await requestJsonWithMetadata<IssueSettingsSaved>(`${base(projectId, issueId)}/settings`,
    { method: 'PUT', headers: { 'Idempotency-Key': crypto.randomUUID(), 'If-Match': etag }, body: JSON.stringify(input) })).data;
}

/** `DELETE …/settings`: back to the project default. */
export async function resetIssueSettings(projectId: string, issueId: string, etag: string): Promise<IssueSettingsSaved> {
  return (await requestJsonWithMetadata<IssueSettingsSaved>(`${base(projectId, issueId)}/settings`,
    { method: 'DELETE', headers: { 'Idempotency-Key': crypto.randomUUID(), 'If-Match': etag }, body: '{}' })).data;
}

/**
 * `POST …/execute`: Executar / Reexecutar. `operationId` is the Idempotency-Key of this click: repeating the call with it returns the first answer.
 * `issueVersion` is what the operator saw; the controller refuses when the issue is no longer that.
 */
export async function executeIssue(projectId: string, issueId: string, issueVersion: string, operationId: string): Promise<IssueExecuteAccepted> {
  return (await requestJsonWithMetadata<IssueExecuteAccepted>(`${base(projectId, issueId)}/execute`,
    { method: 'POST', headers: { 'Idempotency-Key': operationId }, body: JSON.stringify({ issue_version: issueVersion }) })).data;
}

/** `POST …/status`: the card dragged between Backlog and Ready, dropped at `position` (from 1) of the destination when given. Answers `moved` only after the controller confirmed the new Status with what GitHub returned. */
export async function moveIssue(projectId: string, issueId: string, to: IssueStatusTarget, issueVersion: string, operationId: string, position?: number): Promise<IssueStatusAccepted> {
  return (await requestJsonWithMetadata<IssueStatusAccepted>(`${base(projectId, issueId)}/status`,
    { method: 'POST', headers: { 'Idempotency-Key': operationId }, body: JSON.stringify({ to, issue_version: issueVersion, ...(position === undefined ? {} : { position }) }) })).data;
}

/** `POST …/reorder`: the card dropped at `position` (from 1) of its own column, Backlog or Ready. Answers `moved` only after GitHub answered with the new order. */
export async function reorderIssue(projectId: string, issueId: string, column: IssueReorder['column'], position: number, issueVersion: string, operationId: string): Promise<IssueReorderAccepted> {
  return (await requestJsonWithMetadata<IssueReorderAccepted>(`${base(projectId, issueId)}/reorder`,
    { method: 'POST', headers: { 'Idempotency-Key': operationId }, body: JSON.stringify({ column, position, issue_version: issueVersion }) })).data;
}
