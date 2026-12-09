import type { FastifyInstance } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { BoardQuery, BoardRefreshed, BoardView, EmptyBody, EmptyQuery, ErrorResponse, EsteiraCommand, EsteiraSaved, IssueParams, IssueSettingsInput, IssueSettingsSaved, IssueView, ProjectParams } from '#contracts';
import type { Board } from '../../modules/board/index.js';
import { commandHeaders } from '../security/index.js';

export function installBoardRoutes(instance: FastifyInstance, board: Board): void {
  const app = instance.withTypeProvider<TypeBoxTypeProvider>();
  const errors = { '4xx': ErrorResponse, '5xx': ErrorResponse };
  // Served from the snapshot in memory: never a GitHub call. `?done=N` expands Done, which the Board loads in the background.
  app.get('/api/v1/projects/:projectId/board', { schema: { params: ProjectParams, querystring: BoardQuery, response: { 200: BoardView, ...errors } } },
    async request => board.view(request.params.projectId, request.query));
  // `Sincronizar`: reads GitHub again. During the rate limit it is refused with `retry_at_ms`.
  app.post('/api/v1/projects/:projectId/board/sync', { schema: { params: ProjectParams, querystring: EmptyQuery, response: { 200: BoardView, ...errors } } },
    async request => board.sync(request.params.projectId));
  // `Atualizar painel` of the Principal: the same sync, for every project with automation on.
  app.post('/api/v1/board/sync', { schema: { querystring: EmptyQuery, response: { 200: BoardRefreshed, ...errors } } },
    async () => ({ synced: await board.syncAutomated() }));
  app.put('/api/v1/esteira', { schema: { querystring: EmptyQuery, body: EsteiraCommand, response: { 200: EsteiraSaved, ...errors } } }, async request => {
    const saved = board.setEsteira(request.body.ligada, commandHeaders(request).operationId);
    return { ligada: saved.ligada, operation_id: saved.operationId, receipt: saved.receipt };
  });
  // The modal of the issue: served from the snapshot in memory and the Fábrica's records. The ETag is the one `If-Match` of the settings expects.
  app.get('/api/v1/projects/:projectId/issues/:issueId', { schema: { params: IssueParams, querystring: EmptyQuery, response: { 200: IssueView, ...errors } } }, async (request, reply) => {
    const { view, etag } = board.issue(request.params.projectId, request.params.issueId);
    return reply.header('ETag', etag).send(view);
  });
  app.put('/api/v1/projects/:projectId/issues/:issueId/settings', { schema: { params: IssueParams, querystring: EmptyQuery, body: IssueSettingsInput, response: { 200: IssueSettingsSaved, ...errors } } }, async (request, reply) => {
    const { operationId, expectedRevision } = commandHeaders(request);
    const saved = board.changeIssueSettings(request.params.projectId, request.params.issueId, request.body, operationId, expectedRevision);
    return reply.header('ETag', saved.settings.etag).send({ operation_id: saved.operationId, receipt: saved.receipt, settings: saved.settings });
  });
  // Back to the project default. Idempotent: removing settings that do not exist succeeds.
  app.delete('/api/v1/projects/:projectId/issues/:issueId/settings', { schema: { params: IssueParams, querystring: EmptyQuery, body: EmptyBody, response: { 200: IssueSettingsSaved, ...errors } } }, async (request, reply) => {
    const { operationId, expectedRevision } = commandHeaders(request);
    const saved = board.changeIssueSettings(request.params.projectId, request.params.issueId, null, operationId, expectedRevision);
    return reply.header('ETag', saved.settings.etag).send({ operation_id: saved.operationId, receipt: saved.receipt, settings: saved.settings });
  });
}
