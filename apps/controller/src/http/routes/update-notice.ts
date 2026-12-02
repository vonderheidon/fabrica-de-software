import type { FastifyInstance } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { EmptyQuery, ErrorResponse, UpdateNoticeView } from '#contracts';
import type { Updates } from '../../modules/updates/index.js';

/** The panel's update notice. The lookup never fails the request: a failure reads as "no update" and is only logged. */
export function installUpdateNoticeRoutes(instance: FastifyInstance, updates: Pick<Updates, 'notice'>): void {
  const app = instance.withTypeProvider<TypeBoxTypeProvider>();
  app.get('/api/v1/update-notice', { schema: { querystring: EmptyQuery, response: { 200: UpdateNoticeView, '4xx': ErrorResponse, '5xx': ErrorResponse } } },
    async (): Promise<UpdateNoticeView> => updates.notice());
}
