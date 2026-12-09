import type { IssueSettingsInput, IssueSettingsSaved, IssueView } from '#contracts';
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
