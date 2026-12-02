import type { FastifyInstance } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { EmptyBody, EmptyQuery, ErrorResponse, GitHubLoginView } from '#contracts';
import { GitHubLoginError, type GitHubLogin } from '../../modules/github/index.js';
import { PortalError } from '../../modules/execution/index.js';
import { OperationError } from '../../modules/storage/index.js';
import { portalOperationError } from './portal.js';

const failures: Record<'GITHUB_LOGIN_NOT_PENDING' | 'GITHUB_LOGIN_UNAVAILABLE', { status: 409 | 503; message: string; recovery: string }> = {
  GITHUB_LOGIN_NOT_PENDING: { status: 409, message: 'Não há login do GitHub aguardando autorização.', recovery: 'Inicie o login pelo painel e tente de novo.' },
  GITHUB_LOGIN_UNAVAILABLE: { status: 503, message: 'O login do GitHub não pôde ser iniciado.', recovery: 'Confira o GitHub CLI da imagem e tente de novo.' },
};

/** Login of the GitHub CLI from the panel: start (returns the one-time code), take the portal to the device page, read the outcome. */
export function installGitHubLoginRoutes(instance: FastifyInstance, login: GitHubLogin): void {
  const app = instance.withTypeProvider<TypeBoxTypeProvider>();
  const schema = { querystring: EmptyQuery, response: { 200: GitHubLoginView, '4xx': ErrorResponse, '5xx': ErrorResponse } };
  const translate = (error: unknown): never => {
    if (error instanceof GitHubLoginError) {
      const failure = failures[error.code];
      throw new OperationError(failure.status, error.code, failure.message, { recovery: failure.recovery });
    }
    if (error instanceof PortalError) throw portalOperationError(error);
    throw error;
  };
  app.get('/api/v1/github/login', { schema }, async () => login.status());
  app.post('/api/v1/github/login', { schema: { ...schema, body: EmptyBody } }, async () => login.start().catch(translate));
  app.post('/api/v1/github/login/device-page', { schema: { ...schema, body: EmptyBody } }, async () => login.openDevicePage().catch(translate));
}
