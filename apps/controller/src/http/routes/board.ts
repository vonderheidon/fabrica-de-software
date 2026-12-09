import type { FastifyInstance } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { BoardQuery, BoardRefreshed, BoardView, EmptyBody, EmptyQuery, ErrorResponse, EsteiraCommand, EsteiraSaved, IssueExecute, IssueExecuteAccepted, IssueParams, IssueSettingsInput, IssueSettingsSaved, IssueStatus, IssueStatusAccepted, IssueView, ProjectParams } from '#contracts';
import type { Board } from '../../modules/board/index.js';
import { commandHeaders } from '../security/index.js';
import { HttpError } from '../errors.js';
import type { Storage } from '../../modules/storage/index.js';

export function installBoardRoutes(instance: FastifyInstance, board: Board, storage: Storage): void {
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
  // Executar / Reexecutar: an operator command, registered as an operation before any write to GitHub. The answer says what happened.
  app.post('/api/v1/projects/:projectId/issues/:issueId/execute', { schema: { params: IssueParams, querystring: EmptyQuery, body: IssueExecute, response: { 202: IssueExecuteAccepted, ...errors } } }, async (request, reply) => {
    const { operationId } = commandHeaders(request);
    const outcome = await board.execute(request.params.projectId, request.params.issueId, request.body.issue_version, operationId);
    const operation = storage.getOperation(operationId);
    if (!operation?.receipt) throw new HttpError(503, 'OPERATION_NOT_DURABLE', 'Operation acceptance could not be confirmed.');
    const statusUrl = `/api/v1/operations/${operationId}`;
    return reply.code(202).header('Location', statusUrl).send({ operation_id: operationId, resource: operation.resource, status_url: statusUrl, receipt: operation.receipt, request_id: request.id,
      result: outcome.result, ...(outcome.attemptId ? { attempt_id: outcome.attemptId } : {}), ...(outcome.alreadyQueued ? { already_queued: true } : {}), ...(outcome.esteiraPausada ? { esteira_pausada: true } : {}),
      ...(outcome.teammate ? { teammate: outcome.teammate } : {}), ...(outcome.code ? { code: outcome.code } : {}), ...(outcome.message ? { message: outcome.message } : {}) });
  });
  // Backlog ↔ Ready by dragging: the same operator command pipeline as Executar. `moved` only after GitHub confirmed the new Status.
  app.post('/api/v1/projects/:projectId/issues/:issueId/status', { schema: { params: IssueParams, querystring: EmptyQuery, body: IssueStatus, response: { 202: IssueStatusAccepted, ...errors } } }, async (request, reply) => {
    const { operationId } = commandHeaders(request);
    const outcome = await board.move(request.params.projectId, request.params.issueId, request.body.to, request.body.issue_version, operationId);
    const operation = storage.getOperation(operationId);
    if (!operation?.receipt) throw new HttpError(503, 'OPERATION_NOT_DURABLE', 'Operation acceptance could not be confirmed.');
    const statusUrl = `/api/v1/operations/${operationId}`;
    return reply.code(202).header('Location', statusUrl).send({ operation_id: operationId, resource: operation.resource, status_url: statusUrl, receipt: operation.receipt, request_id: request.id,
      result: outcome.result, ...(outcome.code ? { code: outcome.code } : {}), ...(outcome.message ? { message: outcome.message } : {}) });
  });
  // Back to the project default. Idempotent: removing settings that do not exist succeeds.
  app.delete('/api/v1/projects/:projectId/issues/:issueId/settings', { schema: { params: IssueParams, querystring: EmptyQuery, body: EmptyBody, response: { 200: IssueSettingsSaved, ...errors } } }, async (request, reply) => {
    const { operationId, expectedRevision } = commandHeaders(request);
    const saved = board.changeIssueSettings(request.params.projectId, request.params.issueId, null, operationId, expectedRevision);
    return reply.header('ETag', saved.settings.etag).send({ operation_id: saved.operationId, receipt: saved.receipt, settings: saved.settings });
  });
}
