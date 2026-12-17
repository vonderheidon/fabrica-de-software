import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { BoardQuery, BoardRefreshed, BoardView, EmptyBody, EmptyQuery, ErrorResponse, PipelineCommand, PipelineSaved, IssueExecute, IssueExecuteAccepted, IssueParams, IssueSettingsInput, IssueSettingsSaved, IssueReorder, IssueReorderAccepted, IssueStatus, IssueStatusAccepted, IssueView, ProjectParams } from '#contracts';
import type { Board } from '../../modules/board/index.js';
import { commandHeaders } from '../security/index.js';
import { HttpError } from '../errors.js';
import type { Storage } from '../../modules/storage/index.js';

export function installBoardRoutes(instance: FastifyInstance, board: Board, storage: Storage): void {
  const app = instance.withTypeProvider<TypeBoxTypeProvider>();
  const errors = { '4xx': ErrorResponse, '5xx': ErrorResponse };
  /** The 202 of an operator command: its registered operation and receipt (read back, never assumed), and what the command concluded. */
  const accepted = (request: FastifyRequest, reply: FastifyReply, operationId: string, concluded: Record<string, unknown>) => {
    const operation = storage.getOperation(operationId);
    if (!operation?.receipt) throw new HttpError(503, 'OPERATION_NOT_DURABLE', 'Operation acceptance could not be confirmed.');
    const statusUrl = `/api/v1/operations/${operationId}`;
    return reply.code(202).header('Location', statusUrl).send({ operation_id: operationId, resource: operation.resource, status_url: statusUrl, receipt: operation.receipt, request_id: request.id, ...concluded });
  };
  // Served from the snapshot in memory: never a GitHub call. `?done=N` expands Done, which the Board loads in the background.
  app.get('/api/v1/projects/:projectId/board', { schema: { params: ProjectParams, querystring: BoardQuery, response: { 200: BoardView, ...errors } } },
    async request => board.view(request.params.projectId, request.query));
  // `Sincronizar`: reads GitHub again (`?done=N` when the screen shows Done). During the rate limit it is refused with `retry_at_ms`.
  app.post('/api/v1/projects/:projectId/board/sync', { schema: { params: ProjectParams, querystring: BoardQuery, response: { 200: BoardView, ...errors } } },
    async request => board.sync(request.params.projectId, request.query));
  // `Atualizar painel` of the Principal: the same sync, for every project with automation on.
  app.post('/api/v1/board/sync', { schema: { querystring: EmptyQuery, response: { 200: BoardRefreshed, ...errors } } },
    async () => ({ synced: await board.syncAutomated() }));
  app.put('/api/v1/esteira', { schema: { querystring: EmptyQuery, body: PipelineCommand, response: { 200: PipelineSaved, ...errors } } }, async request => {
    const saved = board.setPipelineEnabled(request.body.enabled, commandHeaders(request).operationId);
    return { enabled: saved.enabled, operation_id: saved.operationId, receipt: saved.receipt };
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
    const outcome = await board.execute({ projectId: request.params.projectId, issueId: request.params.issueId, issueVersion: request.body.issue_version, operationId });
    return accepted(request, reply, operationId, { result: outcome.result, ...(outcome.attemptId ? { attempt_id: outcome.attemptId } : {}), ...(outcome.alreadyQueued ? { already_queued: true } : {}), ...(outcome.pipelinePaused ? { pipeline_paused: true } : {}),
      ...(outcome.teammate ? { teammate: outcome.teammate } : {}), ...(outcome.code ? { code: outcome.code } : {}), ...(outcome.message ? { message: outcome.message } : {}) });
  });
  // Backlog ↔ Ready by dragging: the same operator command pipeline as Executar (to Ready it also assigns the account and queues the card; back to Backlog it removes the own assignment). `moved` only after GitHub confirmed.
  app.post('/api/v1/projects/:projectId/issues/:issueId/status', { schema: { params: IssueParams, querystring: EmptyQuery, body: IssueStatus, response: { 202: IssueStatusAccepted, ...errors } } }, async (request, reply) => {
    const { operationId } = commandHeaders(request);
    const outcome = await board.move({ projectId: request.params.projectId, issueId: request.params.issueId, issueVersion: request.body.issue_version, operationId }, request.body.to, request.body.position);
    return accepted(request, reply, operationId, { result: outcome.result, ...(outcome.partial ? { partial: true } : {}), ...(outcome.pipelinePaused ? { pipeline_paused: true } : {}), ...(outcome.teammate ? { teammate: outcome.teammate } : {}),
      ...(outcome.code ? { code: outcome.code } : {}), ...(outcome.message ? { message: outcome.message } : {}) });
  });
  // Reordenar dentro de Backlog ou Ready: the same pipeline, one write of the position (no assignment). `moved` only after GitHub answered with the new order.
  app.post('/api/v1/projects/:projectId/issues/:issueId/reorder', { schema: { params: IssueParams, querystring: EmptyQuery, body: IssueReorder, response: { 202: IssueReorderAccepted, ...errors } } }, async (request, reply) => {
    const { operationId } = commandHeaders(request);
    const outcome = await board.reorder({ projectId: request.params.projectId, issueId: request.params.issueId, issueVersion: request.body.issue_version, operationId }, request.body.column, request.body.position);
    return accepted(request, reply, operationId, { result: outcome.result, ...(outcome.code ? { code: outcome.code } : {}), ...(outcome.message ? { message: outcome.message } : {}) });
  });
  // Back to the project default. Idempotent: removing settings that do not exist succeeds.
  app.delete('/api/v1/projects/:projectId/issues/:issueId/settings', { schema: { params: IssueParams, querystring: EmptyQuery, body: EmptyBody, response: { 200: IssueSettingsSaved, ...errors } } }, async (request, reply) => {
    const { operationId, expectedRevision } = commandHeaders(request);
    const saved = board.changeIssueSettings(request.params.projectId, request.params.issueId, null, operationId, expectedRevision);
    return reply.header('ETag', saved.settings.etag).send({ operation_id: saved.operationId, receipt: saved.receipt, settings: saved.settings });
  });
}
