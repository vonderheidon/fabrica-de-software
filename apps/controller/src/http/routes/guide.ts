import type { FastifyInstance } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { EmptyQuery, ErrorResponse, GuideSessionCommand, GuideSessionOpened, ProjectParams } from '#contracts';
import type { Guide, GuideTarget } from '../../modules/guide/index.js';

export function installGuideRoutes(instance: FastifyInstance, guide: Guide): void {
  const app = instance.withTypeProvider<TypeBoxTypeProvider>();
  const errors = { '4xx': ErrorResponse, '5xx': ErrorResponse };
  // "Conversar com o Guia" and card actions: no GitHub write and no operation record, since a session creates no attempt, passage or result.
  app.post('/api/v1/projects/:projectId/guide', { schema: { params: ProjectParams, querystring: EmptyQuery, body: GuideSessionCommand, response: { 200: GuideSessionOpened, ...errors } } }, async request => {
    const rawTarget = request.body.target;
    const target: GuideTarget | undefined = rawTarget
      ? rawTarget.kind === 'start_project' ? { kind: 'start_project' }
      : rawTarget.kind === 'generate_tickets' ? { kind: 'generate_tickets', issueNumber: rawTarget.issue_number }
      : rawTarget.kind === 'triage'
        ? { kind: 'triage', issueNumber: rawTarget.issue_number, ...(rawTarget.resume === undefined ? {} : { resume: rawTarget.resume }) }
        : { kind: 'next_ticket', mapNumber: rawTarget.map_number, ticketNumber: rawTarget.ticket_number }
      : undefined;
    const outcome = await guide.open(request.params.projectId, { newSession: request.body.new_session === true, ...(target ? { target } : {}) });
    return { action: outcome.action, session_id: outcome.sessionId, terminal_name: outcome.terminalName, ...(outcome.focused === undefined ? {} : { focused: outcome.focused }) };
  });
}
