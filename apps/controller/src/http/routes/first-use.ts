import type { FastifyInstance } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { EmptyQuery, ErrorResponse, FirstUseView } from '#contracts';

/** What the first-use assistant reads: GitHub account linked and AI connected, both kept by the controller. */
export interface FirstUseSources {
  githubLinked(): boolean;
  /** `null` when this controller offers no AI login (outside the image): the step is then not required. */
  aiConnected(): boolean | null;
}

/**
 * The assistant is a function of what the controller keeps, so a reload, a new session or a restarted container resumes at the right step.
 * GitHub comes first; once both are done `step` is `null` and stays so.
 */
export function installFirstUseRoutes(instance: FastifyInstance, sources: FirstUseSources): void {
  const app = instance.withTypeProvider<TypeBoxTypeProvider>();
  app.get('/api/v1/first-use', { schema: { querystring: EmptyQuery, response: { 200: FirstUseView, '4xx': ErrorResponse, '5xx': ErrorResponse } } }, async (): Promise<FirstUseView> => {
    const githubLinked = sources.githubLinked();
    const ai = sources.aiConnected();
    return {
      step: !githubLinked ? 'github' : ai === false ? 'ai' : null,
      github_linked: githubLinked,
      ai_connected: ai === true,
    };
  });
}
