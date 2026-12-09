import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { Writable } from 'node:stream';
import Fastify, { LogController } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { EmptyQuery, ErrorResponse, HealthResponse, OperationParams, OperationViewWithDeletion } from '#contracts';
import type { Composition } from '../composition.js';
import { installErrors, HttpError } from './errors.js';
import { installAssets } from './assets.js';
import { httpLimits, installSecurity } from './security/index.js';
import { installEventRoutes } from './routes/events.js';
import { installNotificationRoutes } from './routes/notifications.js';
import { installShutdownRoutes } from './routes/shutdown.js';
import { installProjectDeletionRoutes } from './routes/project-deletions.js';
import { installProjectRoutes } from './routes/projects.js';
import { installProjectImportRoutes } from './routes/project-imports.js';
import { installPreparationRoutes } from './routes/preparations.js';
import { installAttemptRoutes } from './routes/attempts.js';
import { installQueueRoutes } from './routes/queue.js';
import { installBoardRoutes } from './routes/board.js';
import { installDeliveryRoutes } from './routes/deliveries.js';
import { installScaffoldRoutes } from './routes/scaffold.js';
import { installOperationRoutes } from './routes/operation.js';
import { installPortalRoutes } from './routes/portal.js';
import { installGitHubLoginRoutes } from './routes/github-login.js';
import { installAiLoginRoutes } from './routes/ai-login.js';
import { installFirstUseRoutes } from './routes/first-use.js';
import { installUpdateNoticeRoutes } from './routes/update-notice.js';

/** HTTP surface only: it mounts routes, hooks and security over a ready `Composition`; it composes nothing and owns no module. */
export function createApp(composition: Composition, options: { logDestination?: Writable } = {}) {
  const { configuration, storage, modules } = composition;
  const app = Fastify({
    logController: new LogController({ disableRequestLogging: true }),
    logger: {
      level: configuration.logLevel,
      hooks: {
        logMethod(args, method, level) {
          if (level < 40) return;
          method.apply(this, args);
        },
      },
      ...(options.logDestination ? { stream: options.logDestination } : {}),
      redact: ['req.headers.authorization', 'req.headers.cookie', 'req.headers["x-csrf-token"]', 'res.headers["set-cookie"]'],
      // Do not log URL/query strings, headers, bodies or arbitrary error messages.
      serializers: {
        req: (request: { method: string }) => ({ method: request.method }),
        res: (reply: { statusCode: number }) => ({ statusCode: reply.statusCode }),
        err: () => ({ type: 'Error', code: 'INTERNAL_ERROR', message: 'Request failed', stack: '' }),
      },
    },
    requestIdHeader: false,
    genReqId: () => randomUUID(),
    clientErrorHandler: (error, socket) => {
      if (!socket.writable) return;
      const status = error.code === 'HPE_HEADER_OVERFLOW' ? 431 : error.code === 'ERR_HTTP_REQUEST_TIMEOUT' ? 408 : 400;
      const body = JSON.stringify({ code: 'REQUEST_REJECTED', message: 'The request format is invalid.', request_id: randomUUID() });
      socket.end(`HTTP/1.1 ${status} Request Rejected\r\nConnection: close\r\nContent-Type: application/json\r\nCache-Control: no-store\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    },
    bodyLimit: httpLimits.bodyBytes,
    http: { maxHeaderSize: httpLimits.headerBytes },
    connectionTimeout: httpLimits.connectionTimeoutMs,
    requestTimeout: httpLimits.requestTimeoutMs,
    keepAliveTimeout: httpLimits.keepAliveTimeoutMs,
    maxRequestsPerSocket: httpLimits.requestsPerSocket,
    forceCloseConnections: 'idle',
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } },
  }).withTypeProvider<TypeBoxTypeProvider>();

  app.addHook('onRoute', (route) => { route.handlerTimeout ??= httpLimits.handlerTimeoutMs; });

  // Shutdown belongs to the composition: revoke every module first (requests still in flight), then release storage and lock.
  app.addHook('preClose', async () => {
    const { clean } = await composition.revoke();
    if (!clean) {
      app.log.error({ code: 'COORDINATION_SHUTDOWN_FAILED' }, 'Controller coordination did not close cleanly');
      // Report failure while allowing Fastify to finish HTTP/storage/lock cleanup.
      process.exitCode = 1;
    }
  });
  app.addHook('onClose', async () => { await composition.close(); });
  const webRoot = resolve(import.meta.dirname, '../../../../web');
  installAssets(app, webRoot);
  app.server.maxHeadersCount = httpLimits.headerCount;
  app.server.maxConnections = httpLimits.connections;
  app.server.headersTimeout = httpLimits.headersTimeoutMs;
  installErrors(app);
  const security = installSecurity(app, configuration, storage.getSettings().installation_id, storage.controllerInstanceId);
  installEventRoutes(app, storage, security, modules.board);
  installNotificationRoutes(app, storage);
  installShutdownRoutes(app);
  if (modules.panelPortal) installPortalRoutes(app, modules.panelPortal);
  const { aiLogin } = modules;
  installFirstUseRoutes(app, { githubLinked: () => storage.getLinkedGitHubAccount() !== null, aiConnected: () => aiLogin ? aiLogin.connected() : null });
  if (modules.updates) installUpdateNoticeRoutes(app, modules.updates);
  if (modules.githubLogin) installGitHubLoginRoutes(app, modules.githubLogin);
  if (aiLogin) installAiLoginRoutes(app, aiLogin);
  installProjectRoutes(app, modules.projects);
  installProjectImportRoutes(app, modules.projectImports, storage);
  installProjectDeletionRoutes(app, storage, modules.projectDeletions, modules.deletionCoordinator);
  installQueueRoutes(app, modules.projects);
  installBoardRoutes(app, modules.board);
  installPreparationRoutes(app, modules.preparations);
  installScaffoldRoutes(app, modules.scaffold, storage);
  installOperationRoutes(app, storage, modules.diagnostics, modules.board);
  installAttemptRoutes(app, modules.pipeline, storage);
  installDeliveryRoutes(app, modules.pipeline, storage);

  app.get('/api/v1/operations/:operationId', {
    schema: { params: OperationParams, querystring: EmptyQuery, response: { 200: OperationViewWithDeletion, 400: ErrorResponse, 401: ErrorResponse, 404: ErrorResponse, 503: ErrorResponse } },
  }, async (request) => {
    const completed = storage.getCompletedProjectDeletion(request.params.operationId);
    if (completed) return completed;
    const operation = storage.getOperation(request.params.operationId);
    if (!operation) throw new HttpError(404, 'OPERATION_NOT_FOUND', 'Operation not found in the current scope.');
    const { error, ...view } = operation;
    return { ...view, ...(error ? { error: { ...error,request_id: request.id } } : {}), request_id: request.id };
  });

  // Technical liveness only; no settings, operational data or authority exposed.
  app.get('/api/v1/health', {
    schema: { querystring: EmptyQuery, response: { 200: HealthResponse, 403: ErrorResponse, 400: ErrorResponse, 503: ErrorResponse } },
  }, async (request, reply) => {
    try {
      storage.checkHealth();
      return { status: 'ok' as const };
    } catch {
      request.log.error({ code: 'STORAGE_UNAVAILABLE' }, 'Health check failed');
      return reply.code(503).send({ code: 'STORAGE_UNAVAILABLE', message: 'Storage is unavailable.', request_id: request.id });
    }
  });
  return app;
}
