import type { FastifyInstance } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { BoardQuery, BoardRefreshed, BoardView, EmptyQuery, ErrorResponse, EsteiraCommand, EsteiraSaved, ProjectParams } from '#contracts';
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
}
