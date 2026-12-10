import type { FastifyInstance } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { EmptyQuery, ErrorResponse, GuideSessionCommand, GuideSessionOpened, ProjectParams } from '#contracts';
import type { Guide } from '../../modules/guide/index.js';

export function installGuideRoutes(instance: FastifyInstance, guide: Guide): void {
  const app = instance.withTypeProvider<TypeBoxTypeProvider>();
  const errors = { '4xx': ErrorResponse, '5xx': ErrorResponse };
  // "Conversar com o Guia": no GitHub write and no operation record, since a session creates no attempt, passage or result.
  app.post('/api/v1/projects/:projectId/guide', { schema: { params: ProjectParams, querystring: EmptyQuery, body: GuideSessionCommand, response: { 200: GuideSessionOpened, ...errors } } }, async request => {
    const outcome = await guide.open(request.params.projectId, { newSession: request.body.new_session === true });
    return { action: outcome.action, session_id: outcome.sessionId, terminal_name: outcome.terminalName, ...(outcome.focused === undefined ? {} : { focused: outcome.focused }) };
  });
}
