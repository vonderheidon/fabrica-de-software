import type { FastifyInstance } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { AiApiKeySave, AiApiKeyView, AiLoginPaste, AiLoginStart, AiLoginView, EmptyBody, EmptyQuery, ErrorResponse } from '#contracts';
import { AiLoginError, PortalError, type AiLogin, type AiLoginErrorCode } from '../../modules/execution/index.js';
import { OperationError } from '../../modules/storage/index.js';
import { portalOperationError } from './portal.js';

const failures: Record<AiLoginErrorCode, { status: 400 | 409 | 503; message: string; recovery: string }> = {
  AI_LOGIN_NOT_RUNNING: { status: 409, message: 'Não há login da IA em andamento.', recovery: 'Inicie o login pelo painel e tente de novo.' },
  AI_LOGIN_INPUT_INVALID: { status: 400, message: 'O texto colado não é uma linha válida.', recovery: 'Cole o endereço da barra do navegador, o código ou a chave em uma única linha.' },
  AI_LOGIN_UNAVAILABLE: { status: 503, message: 'O login da IA não pôde ser iniciado.', recovery: 'Confira o OMP da imagem e tente de novo.' },
  AI_API_KEY_FORMAT: { status: 400, message: 'Esta não parece uma chave de API do provedor escolhido.', recovery: 'Chaves do Claude começam com sk-ant- e as do ChatGPT com sk-. Confira o provedor marcado e copie a chave de novo. A conta já conectada não foi alterada.' },
  AI_API_KEY_REJECTED: { status: 400, message: 'O OMP recusou a chave de API.', recovery: 'Confira a chave, copie de novo do painel do provedor e tente salvar outra vez. A conta já conectada não foi alterada.' },
  AI_LOGIN_NOT_READY: { status: 503, message: 'O login da IA ainda está iniciando.', recovery: 'Aguarde alguns segundos e use "Abrir o login no portal".' },
};

/** Login of the AI provider from the panel: start `omp login`, take the portal to the provider, paste the address, read the outcome. */
export function installAiLoginRoutes(instance: FastifyInstance, login: AiLogin): void {
  const app = instance.withTypeProvider<TypeBoxTypeProvider>();
  const response = { 200: AiLoginView, '4xx': ErrorResponse, '5xx': ErrorResponse };
  const translate = (error: unknown): never => {
    if (error instanceof AiLoginError) {
      const failure = failures[error.code];
      throw new OperationError(failure.status, error.code, failure.message, { recovery: failure.recovery });
    }
    if (error instanceof PortalError) throw portalOperationError(error);
    throw error;
  };
  app.get('/api/v1/ai-login', { schema: { querystring: EmptyQuery, response } }, async () => login.status());
  app.post('/api/v1/ai-login', { schema: { querystring: EmptyQuery, body: AiLoginStart, response } }, async request => login.start(request.body.provider).catch(translate));
  app.post('/api/v1/ai-login/portal', { schema: { querystring: EmptyQuery, body: EmptyBody, response } }, async () => login.openLaunchPage().catch(translate));
  // The key is only handed to `omp auth import` on stdin: never stored by the controller, logged nor echoed.
  app.post('/api/v1/ai-login/api-key', { schema: { querystring: EmptyQuery, body: AiApiKeySave, response: { 200: AiApiKeyView, '4xx': ErrorResponse, '5xx': ErrorResponse } } },
    async request => login.saveApiKey(request.body.provider, request.body.key).catch(translate));
  // The body is a credential or an authorization address: it is only handed to OMP, never stored nor logged.
  app.post('/api/v1/ai-login/paste', { schema: { querystring: EmptyQuery, body: AiLoginPaste, response } }, async request => {
    try { return login.paste(request.body.text); } catch (error) { return translate(error); }
  });
}
