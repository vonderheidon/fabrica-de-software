import type { HttpEventListQuery, HttpCreateScaffold, HttpScaffoldPlanned } from '#contracts';

export function eventListQuery(filters: { projectId: string; attemptId: string; operationId: string }, cursor: string | null, includeTechnical = true): string {
  const query: HttpEventListQuery = { limit: '25',
    include_technical: String(includeTechnical) as 'true' | 'false',
    ...(filters.projectId ? { project_id: filters.projectId } : {}),
    ...(filters.attemptId ? { attempt_id: filters.attemptId } : {}),
    ...(filters.operationId ? { operation_id: filters.operationId } : {}),
    ...(cursor ? { cursor } : {}),
  };
  return new URLSearchParams(query).toString();
}

export function createScaffoldRequest(planned: HttpScaffoldPlanned): HttpCreateScaffold {
  return { plan_hash: planned.plan_hash, plan: planned.plan, authorized: true };
}
