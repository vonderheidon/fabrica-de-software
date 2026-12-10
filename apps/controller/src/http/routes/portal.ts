import type { FastifyInstance } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { EmptyBody, EmptyQuery, ErrorResponse, PanelPortalOpened } from '#contracts';
import { PortalError, type PanelPortal, type PortalErrorCode } from '../../modules/execution/index.js';
import { OperationError } from '../../modules/storage/index.js';

const failures: Record<PortalErrorCode, { message: string; recovery: string }> = {
  PORTAL_CONTEXT_UNAVAILABLE: { message: 'O controlador não está no Terminal-âncora do Maestri.',
    recovery: 'Abra o terminal conectado ao contêiner "fabrica" no Maestri e digite fabrica ali.' },
  PORTAL_UNCERTAIN: { message: 'Não foi possível confirmar se o portal do painel existe no canvas.',
    recovery: 'Confira a conexão com o Maestri e o portal do painel no canvas; tente de novo depois.' },
  PORTAL_REJECTED: { message: 'O Maestri recusou a operação no portal do painel.',
    recovery: 'Confira o portal do painel no canvas e tente de novo.' },
  PORTAL_ADDRESS_INVALID: { message: 'O endereço do portal é inválido.', recovery: 'Use um endereço http ou https.' },
};

/** The refusal an HTTP client sees for a failed portal operation. */
export function portalOperationError(error: PortalError): OperationError {
  return new OperationError(503, error.code, failures[error.code].message, { recovery: failures[error.code].recovery });
}

export function installPortalRoutes(instance: FastifyInstance, portal: PanelPortal): void {
  const app = instance.withTypeProvider<TypeBoxTypeProvider>();
  app.post('/api/v1/portal/panel', { schema: { querystring: EmptyQuery, body: EmptyBody, response: { 200: PanelPortalOpened, '4xx': ErrorResponse, '5xx': ErrorResponse } } }, async () => {
    try { return await portal.openPanel(); }
    catch (error) {
      if (!(error instanceof PortalError)) throw error;
      throw portalOperationError(error);
    }
  });
}
