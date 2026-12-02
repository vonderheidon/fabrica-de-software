import { createHash, randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { Value } from '@sinclair/typebox/value';
import { QueueCommand, QueueQuery, QueueReason, type GitHubAccount, type GitHubQueryResult, type ProjectItem, type QueueItem, type QueueObservation, type QueueQuery as QueueQueryType } from '#contracts';
import type { Static } from '@sinclair/typebox';
import { OperationError, type Storage } from '../storage/index.js';
import { assessIssueReadiness, type GitHub, type GitHubRateLimitSnapshot, type IssueQueueContext } from '../github/index.js';
import { projectFolderBlocker, type Workspaces } from '../workspaces/index.js';
import { matchesObservedV3StatusMapping } from './status-mapping.js';
import { interpretIssue } from '../pipeline/index.js';

type QueueGitHub = Pick<GitHub, 'getIdentity' | 'getProject' | 'listProjectItems' | 'getIssueContextById'> & Partial<Pick<GitHub, 'getRateLimitSnapshot'>>;
type QueueDependencies = { storage: Storage; github: QueueGitHub; workspaces: Pick<Workspaces, 'inspectOrigin'> & Partial<Pick<Workspaces, 'inspectProjectFolder'>>; hostName?: string };
export interface QueueResult { observation: QueueObservation; etag: string; items: readonly QueueItem[] }
export class QueueSummaryChanged extends OperationError {
  constructor(readonly current: QueueResult) { super(409, 'QUEUE_SUMMARY_CHANGED', 'The queue observation changed. Review the updated summary before enabling.'); }
}
// Fechar um bloqueador não altera o updatedAt da issue bloqueada, então o cache expira por tempo mesmo sem mudança visível.
const OBSERVATION_CONTEXT_TTL_MS = 5 * 60_000;
const DISPATCH_CONTEXT_TTL_MS = 60_000;
const ISSUE_CONTEXT_CACHE_LIMIT = 2000;
const hash = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const problem = (status: 400 | 404 | 409 | 412 | 428 | 503, code: string, message: string): never => { throw new OperationError(status, code, message); };
function effectivePollingInterval(intervalMs: number, maximumMs: number, rateLimit: GitHubRateLimitSnapshot | null, nowMs: number): number {
  if (!rateLimit || rateLimit.limit < 1 || (rateLimit.resetAtMs !== null && rateLimit.resetAtMs <= nowMs)) return intervalMs;
  const ratio = rateLimit.remaining / rateLimit.limit;
  const pressure = Math.max(0, Math.min(1, (0.25 - ratio) / 0.15));
  if (pressure === 0) return intervalMs;
  const cap = Math.min(Math.max(intervalMs, maximumMs), intervalMs * 4);
  return Math.round(intervalMs + (cap - intervalMs) * pressure);
}
type QueueCommandBody = Static<typeof QueueCommand>;
type DispatchBoundary = { expectedItems: readonly QueueItem[]; candidate: Pick<QueueItem, 'projectId' | 'itemId'> };
const compareId = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
const compareNumber = (a: number | null, b: number | null): number => a === null ? (b === null ? 0 : 1) : b === null ? -1 : a - b;

function queueScope(query: QueueQueryType): QueueQueryType {
  if (!Value.Check(QueueQuery, query)) problem(400, 'QUEUE_QUERY_INVALID', 'Queue query is invalid.');
  if (query.projectId && query.projectIds) problem(400, 'QUEUE_SCOPE_INVALID', 'Select one project scope.');
  const ids = query.projectId ? [query.projectId] : query.projectIds?.split(',').sort();
  if (ids && (ids.length > 100 || new Set(ids).size !== ids.length)) problem(400, 'QUEUE_SCOPE_INVALID', 'Select up to 100 distinct projects.');
  return ids ? { projectIds: ids.join(',') } : {};
}

function queuePage(result: QueueResult, query: QueueQueryType): QueueResult {
  const { observation, items: rows } = result;
  const pageScope = hash([observation.summaryHash, observation.scope.kind === 'project' ? observation.scope.projectIds : null]);
  let offset = 0;
  if (query.cursor) {
    try {
      const decoded: unknown = JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8'));
      const candidate = decoded && typeof decoded === 'object' ? decoded as { scope?: unknown; offset?: unknown } : null;
      if (!candidate || candidate.scope !== pageScope || typeof candidate.offset !== 'number' || !Number.isSafeInteger(candidate.offset) || candidate.offset < 0 || candidate.offset >= rows.length) {
        throw new OperationError(409, 'QUEUE_CHANGED', 'The observed queue changed. Reload the first page.');
      }
      offset = candidate.offset;
    } catch (error) {
      if (error instanceof OperationError) throw error;
      problem(400, 'QUEUE_CURSOR_INVALID', 'Queue cursor is invalid.');
    }
  }
  const limit = Number(query.limit ?? '25');
  const hasMore = offset + limit < rows.length;
  return structuredClone({ ...result, observation: { ...observation, page: {
    ...observation.page, items: rows.slice(offset, offset + limit), has_more: hasMore,
    next_cursor: hasMore ? Buffer.from(JSON.stringify({ scope: pageScope, offset: offset + limit })).toString('base64url') : null,
  } } });
}

export function createQueue({ storage, github, workspaces, hostName = hostname() }: QueueDependencies) {
  // Only overlapping observations share work; completed display reads never grant authority.
  const observations = new Map<string, Promise<QueueResult>>();
  const displayReads = new Map<string, { expires: number; promise: Promise<QueueResult> }>();
  const issueContextCache = new Map<string, { key: string; at: number; result: GitHubQueryResult<IssueQueueContext | ProjectItem> }>();
  let retryAtMs = 0;
  let failureDelayMs = 0;
  const projectBackoff = new Map<string, { retryAtMs: number; delayMs: number; etag: string }>();
  function observeFresh(query: QueueQueryType): Promise<QueueResult>;
  function observeFresh(query: QueueQueryType, boundary: DispatchBoundary, issueReadLimit?: number, cacheTtlMs?: number): Promise<QueueResult | null>;
  function observeFresh(query: QueueQueryType, boundary: undefined, issueReadLimit: number, cacheTtlMs?: number): Promise<QueueResult>;
  async function observeFresh(query: QueueQueryType, boundary?: DispatchBoundary, issueReadLimit = 3, cacheTtlMs = 0): Promise<QueueResult | null> {
    if (!Value.Check(QueueQuery, query)) problem(400, 'QUEUE_QUERY_INVALID', 'Queue query is invalid.');
    if (query.projectId && query.projectIds) problem(400, 'QUEUE_SCOPE_INVALID', 'Select one project scope.');
    const selectedIds = query.projectId ? [query.projectId] : query.projectIds?.split(',').sort();
    if (selectedIds && (selectedIds.length > 100 || new Set(selectedIds).size !== selectedIds.length)) problem(400, 'QUEUE_SCOPE_INVALID', 'Select up to 100 distinct projects.');
    const catalog = selectedIds ? null : storage.listProjects({ limit: '100' });
    const allProjects = selectedIds ? selectedIds.map(id => storage.getProject(id).view.project) : [...(catalog?.items ?? [])];
    let catalogCursor = catalog?.next_cursor ?? null;
    while (catalogCursor) {
      const next = storage.listProjects({ limit: '100', cursor: catalogCursor });
      allProjects.push(...next.items);
      catalogCursor = next.next_cursor;
    }
    if (allProjects.length > 100) problem(503, 'QUEUE_SCOPE_LIMIT', 'Queue observation supports at most 100 configured projects. Select one project.');
    const settings = storage.getGlobalConfiguration();
    const configuredIntervalMs = settings.view.settings.time_defaults.polling_interval_ms;
    const configuredBackoffMaxMs = settings.view.settings.time_defaults.polling_backoff_max_ms ?? Math.max(configuredIntervalMs, 60_000);
    const pollingIntervalMs = () => effectivePollingInterval(configuredIntervalMs, configuredBackoffMaxMs, github.getRateLimitSnapshot?.() ?? null, Date.now());
    const configurations = new Map(allProjects.map((project) => [project.id, storage.getConfiguration(project.id)]));
    const scope = { kind: selectedIds ? 'project' as const : 'account' as const, projectIds: allProjects.map(project => project.id).sort() };
    const etag = storage.getQueueETag(scope);
    const now = Date.now();
    const deferred = now < retryAtMs;
    const identity: GitHubQueryResult<GitHubAccount> = deferred
      ? { state: 'unavailable', data: null, retryAtMs, diagnostics: [] }
      : await github.getIdentity();
    const queueEnabled = settings.view.settings.automation_enabled && (!selectedIds || selectedIds.every(id => configurations.get(id)!.view.configuration.automation_enabled));
    const activeAttempt = storage.listAttempts({ result: 'active', limit: '1' }).items[0] ?? null;
    const currentHost = hostName;
    const diagnostics: QueueObservation['diagnostics'] = identity.diagnostics.map(({ code, message, recovery }) => ({ code, message, recovery }));
    if (!settings.view.settings.automation_enabled) diagnostics.push({ code: 'GLOBAL_AUTOMATION_PAUSED', message: 'A fila global está pausada, mesmo nos projetos com automação habilitada.', recovery: 'Abra a fila global e use Habilitar fila para autorizar novos inícios automáticos.' });
    if (deferred) diagnostics.push({ code: 'QUEUE_READ_BACKOFF', message: 'Consulta adiada após falha de leitura.', recovery: 'Aguarde o próximo instante de consulta informado.' });
    let remoteRetryAtMs = identity.retryAtMs ?? 0;
    const modesByProject: QueueObservation['modesByProject'] = [];
    const rows: QueueItem[] = [];
    let complete = identity.state === 'complete' && Boolean(identity.data);
    let safeProjects = 0;
    const blockedProjects: string[] = [];
    const sortValues = new Map<QueueItem, { board: number | null; useBoardPosition: boolean }>();
    let boardAvailable = false;
    const boardReads = new Map<string, Promise<[Awaited<ReturnType<QueueGitHub['listProjectItems']>>, Awaited<ReturnType<QueueGitHub['getProject']>>]>>();
    const issueReads = new Map<string, Promise<GitHubQueryResult<IssueQueueContext | ProjectItem>>>();

    for (const projectSummary of allProjects) {
      const configured = configurations.get(projectSummary.id)!;
      const configuration = configured.view.configuration;
      if (configured.view.prerequisites.some(item => item.code === 'PROJECT_DELETION_PENDING')) {
        blockedProjects.push(projectSummary.id);
        diagnostics.push({ code: 'PROJECT_DELETION_PENDING', message: `${projectSummary.name}: exclusão pendente.`,
          recovery: 'Acompanhe a exclusão deste projeto e aguarde sua conclusão.' });
        continue;
      }
      if ((!selectedIds || boundary) && !configuration.automation_enabled) continue;
      modesByProject.push({ projectId: projectSummary.id, mode: configuration.default_delivery_mode });
      if (!configuration.github_project) {
        complete = false;
        blockedProjects.push(projectSummary.id);
        diagnostics.push({ code: 'PROJECT_REQUIRED', message: `${projectSummary.name}: não há quadro GitHub válido vinculado.`, recovery: 'Vincule o repositório a um quadro GitHub e configure as cinco opções de Status V3.' });
        continue;
      }
      if (!configuration.source.repository_id) {
        complete = false;
        blockedProjects.push(projectSummary.id);
        diagnostics.push({ code: 'REMOTE_UNCONFIRMED', message: `${projectSummary.name}: a origem GitHub ainda não foi confirmada.`, recovery: 'Configure e confirme um remoto GitHub para este projeto.' });
        continue;
      }
      const origin = await workspaces.inspectOrigin({ source: { kind: configuration.source.kind, location: configuration.source.location }, baseBranch: configuration.base_branch });
      const remoteConfirmed = origin.state === 'identified' && Boolean(origin.remote?.confirmed && origin.remote.repository &&
        origin.remote.repository.id === configuration.source.repository_id && !origin.remote.repository.isArchived);
      if (!remoteConfirmed) {
        complete = false;
        blockedProjects.push(projectSummary.id);
        diagnostics.push({ code: 'REMOTE_UNCONFIRMED', message: `${projectSummary.name}: o remoto GitHub não pôde ser confirmado para esta configuração.`, recovery: 'Confira a origem local, o remoto e o acesso ao repositório GitHub; depois consulte a fila novamente.' });
        continue;
      }
      const basePublished = Boolean(origin.base && (origin.base.observedFrom === 'local' || origin.remote?.branch && origin.base.branch === configuration.base_branch &&
        origin.remote.branch.name === configuration.base_branch && origin.remote.branch.repositoryId === configuration.source.repository_id &&
        origin.remote.branch.sha === origin.base.sha));
      if (!basePublished) {
        complete = false;
        blockedProjects.push(projectSummary.id);
        diagnostics.push({ code: 'CODE_NOT_PUBLISHED', message: `${projectSummary.name}: o commit da branch-base não está publicado e confirmado no GitHub.`, recovery: 'Publique a branch-base configurada e confira se o commit remoto corresponde ao commit observado na origem.' });
        continue;
      }
      // A Commit or PR delivery lands in the Pasta do projeto: an invalid or detached folder keeps the project out of dispatch, with the reason shown.
      const source = configuration.source;
      const folder = configuration.default_delivery_mode !== 'icr' && source.kind === 'local' && source.repository_id && source.repository_url && workspaces.inspectProjectFolder
        ? await workspaces.inspectProjectFolder(source.location, source.repository_id, source.repository_url) : null;
      const folderBlocker = folder && projectFolderBlocker(folder);
      if (folderBlocker) {
        complete = false;
        blockedProjects.push(projectSummary.id);
        diagnostics.push(folderBlocker === 'PROJECT_FOLDER_DETACHED_HEAD'
          ? { code: folderBlocker, message: `${projectSummary.name}: a Pasta do projeto está em detached HEAD, sem branch em checkout para receber a entrega.`, recovery: 'Faça checkout de uma branch local na Pasta do projeto; a fila consulta de novo no próximo ciclo.' }
          : { code: folderBlocker, message: `${projectSummary.name}: a Pasta do projeto não é um clone deste repositório ou não pôde ser lida.`, recovery: 'Em Configurar projeto, selecione a pasta que contém o clone deste repositório.' });
        continue;
      }
      if (deferred || identity.state !== 'complete' || !identity.data) continue;
      const pending = projectBackoff.get(projectSummary.id);
      if (pending && pending.etag === configured.etag && now < pending.retryAtMs) {
        complete = false;
        blockedProjects.push(projectSummary.id);
        diagnostics.push({ code: 'PROJECT_QUEUE_BLOCKED', message: `${projectSummary.name}: consulta adiada após falha de leitura; somente este projeto está bloqueado.`, recovery: 'Aguarde a próxima consulta automática ou confira a configuração e o acesso ao quadro deste projeto.' });
        continue;
      }
      const firstRow = rows.length;
      let projectComplete = true;
      let projectRetryAtMs = 0;
      const boardId = configuration.github_project.id;
      let boardRead = boardReads.get(boardId);
      if (!boardRead) {
        boardRead = Promise.all([github.listProjectItems(boardId), github.getProject(boardId)]);
        boardReads.set(boardId, boardRead);
      }
      const [items, projectDetails] = await boardRead;
      projectRetryAtMs = Math.max(items.retryAtMs ?? 0, projectDetails.retryAtMs ?? 0);
      diagnostics.push(...[...items.diagnostics, ...projectDetails.diagnostics].map(({ code, message, recovery }) => ({ code, message: `${projectSummary.name}: ${message}`, recovery })));
      if (items.state !== 'complete' || projectDetails.state !== 'complete' || !projectDetails.data) projectComplete = false;
      const details = projectDetails.data;
      const mappingValid = Boolean(details && matchesObservedV3StatusMapping(configuration.github_project, details));
      if (!mappingValid) {
        projectComplete = false;
        diagnostics.push({ code: 'PROJECT_MAPPING_INVALID', message: `${projectSummary.name}: o quadro, proprietário ou mapeamento de Status diverge da configuração.`, recovery: 'Abra a configuração deste projeto e confirme o quadro e os valores de Status.' });
      }
      let projectItems = items.data ?? [];
      const useBoardPosition = configuration.queue_order.use_board_position && items.state === 'complete' && items.data !== null &&
        projectItems.every((item) => typeof item.position === 'number');
      boardAvailable ||= useBoardPosition;
      if (configuration.queue_order.use_board_position && !useBoardPosition) diagnostics.push({ code: 'BOARD_POSITION_UNAVAILABLE', message: 'A leitura não fornece posição documentada dos itens.', recovery: 'A ordem usa número crescente e ID.' });
      if (activeAttempt) diagnostics.push({ code: 'QUEUE_OCCUPIED', message: 'Já existe uma tentativa ativa. Os demais candidatos permanecem visíveis e não serão descartados.', recovery: 'A fila pode consumir o próximo candidato quando a tentativa terminar.' });
      if (boundary?.candidate.projectId === projectSummary.id) {
        const expectedRows = boundary.expectedItems.filter((row) => row.projectId === projectSummary.id);
        const expectedIds = expectedRows.map((row) => row.itemId).sort(compareId);
        const currentIds = projectItems.map((item) => item.id).sort(compareId);
        if (expectedIds.length !== currentIds.length || expectedIds.some((id, index) => id !== currentIds[index])) return null;
        const expectedById = new Map(expectedRows.map((row) => [row.itemId, row]));
        projectItems = [...projectItems].sort((a, b) => {
          const boardOrder = useBoardPosition ? (a.position ?? 0) - (b.position ?? 0) : 0;
          const aRow = expectedById.get(a.id)!;
          const bRow = expectedById.get(b.id)!;
          return boardOrder || compareNumber(aRow.number, bRow.number) || compareId(aRow.issueId ?? a.id, bRow.issueId ?? b.id);
        });
        const candidateIndex = projectItems.findIndex((item) => item.id === boundary.candidate.itemId);
        if (candidateIndex < 0) return null;
        projectItems = projectItems.slice(0, candidateIndex + 1);
      }
      // Só issues em Ready podem virar candidatas; as demais dispensam as ~5 consultas GraphQL de contexto por issue.
      // Com o mapeamento inválido o projeto já está bloqueado e nenhuma issue pode ser elegível: nada é lido por issue.
      const statusFieldId = configuration.github_project.status_field_id;
      const readyOptionId = configuration.github_project.status_option_ids.ready;
      const statusOptions = details?.singleSelectFields.find((field) => field.id === statusFieldId)?.options ?? [];
      const outsideReady = (item: ProjectItem): boolean => mappingValid && item.status !== undefined && !(item.status.fieldId === statusFieldId && item.status.optionId === readyOptionId);
      const issueItems = mappingValid ? projectItems.filter(item => item.kind === 'issue' && item.contentId && !outsideReady(item)) : [];
      const issues = new Map<string, GitHubQueryResult<IssueQueueContext | ProjectItem>>();
      let nextIssue = 0;
      await Promise.all(Array.from({ length: Math.min(issueReadLimit, issueItems.length) }, async () => {
        while (nextIssue < issueItems.length) {
          const item = issueItems[nextIssue++]!;
          let issueRead = issueReads.get(item.contentId!);
          if (!issueRead) {
            // Reaproveita o contexto lido em ciclos anteriores enquanto a issue (updatedAt) e o Status no quadro não mudarem.
            // O candidato do despacho nunca usa o cache.
            const cacheKey = item.updatedAt === undefined ? null : `${item.updatedAt}|${item.status?.optionId ?? ''}`;
            const hit = cacheKey !== null && item.id !== boundary?.candidate.itemId ? issueContextCache.get(item.id) : undefined;
            if (hit && cacheKey !== null && hit.key === cacheKey && Date.now() - hit.at < cacheTtlMs) {
              issueRead = Promise.resolve(hit.result);
            } else {
              const read = github.getIssueContextById(item.contentId!, { purpose: 'queue' });
              issueRead = read;
              if (cacheKey !== null) void read.then((result) => {
                if (result.state !== 'complete' || !result.data || result.diagnostics.length > 0 || result.retryAtMs) { issueContextCache.delete(item.id); return; }
                if (issueContextCache.size >= ISSUE_CONTEXT_CACHE_LIMIT && !issueContextCache.has(item.id)) issueContextCache.delete(issueContextCache.keys().next().value!);
                issueContextCache.set(item.id, { key: cacheKey, at: Date.now(), result });
              }, () => undefined);
            }
            issueReads.set(item.contentId!, issueRead);
          }
          issues.set(item.id, await issueRead);
        }
      }));
      for (const item of projectItems) {
        const projectLabel = projectSummary.name;
        const cycle = item.contentId && settings.view.settings.account_id ? storage.getQueueCycle(settings.view.settings.account_id, projectSummary.id, item.contentId) : null;
        const prior = cycle?.consumedAttemptId ? { id: cycle.consumedAttemptId, active: storage.getAttempt(cycle.consumedAttemptId).result === null }
          : (!cycle || cycle.cycleNumber === 1) && item.contentId ? storage.getLatestIssueAttempt(configuration.source.repository_id, item.contentId) : null;
        const kind = item.kind;
        let eligible = false;
        let reasons: QueueItem['reasons'][number][] = [];
        let issueId: string | null = null;
        let number: number | null = null;
        let title = item.title;
        let url = item.url;
        let assignees: QueueItem['assignees'] = [];
        let status: string | null = null;
        let ready = false;

        if (kind !== 'issue') {
          reasons = [kind === 'draft' ? 'DRAFT_ITEM' : kind === 'pull_request' ? 'PULL_REQUEST' : 'READ_INCOMPLETE'];
          if (kind === 'inaccessible') projectComplete = false;
        } else if (item.contentId && outsideReady(item)) {
          issueId = item.contentId;
          number = Number(item.url?.match(/\/issues\/(\d+)$/)?.[1]) || null;
          status = statusOptions.find((option) => option.id === item.status?.optionId)?.name ?? null;
          reasons = ['STATUS_MISMATCH'];
        } else if (item.contentId && !mappingValid) {
          issueId = item.contentId;
          number = Number(item.url?.match(/\/issues\/(\d+)$/)?.[1]) || null;
          status = item.status?.fieldId === statusFieldId ? statusOptions.find((option) => option.id === item.status?.optionId)?.name ?? null : null;
          reasons = ['PROJECT_MEMBERSHIP_MISSING'];
        } else if (item.contentId) {
          const issue = issues.get(item.id)!;
          projectRetryAtMs = Math.max(projectRetryAtMs, issue.retryAtMs ?? 0);
          diagnostics.push(...issue.diagnostics.map(({ code, message, recovery }) => ({ code, message: `${projectSummary.name}: ${message}`, recovery })));
          if (issue.state !== 'complete' || !issue.data || !('repository' in issue.data) || !projectDetails.data) {
            projectComplete = false;
            reasons = ['READ_INCOMPLETE'];
          } else {
            const context = issue.data;
            const readiness = assessIssueReadiness({ identity, issue, project: projectDetails, expectedAccountId: settings.view.settings.account_id ?? '',
              repositoryId: configuration.source.repository_id, projectId: configuration.github_project.id,
              statusFieldId: configuration.github_project.status_field_id, readyOptionId: configuration.github_project.status_option_ids.ready });
            const contentReasons = interpretIssue(context).reasons.filter((code): code is QueueItem['reasons'][number] => Value.Check(QueueReason, code));
            reasons = [...readiness.reasons, ...contentReasons];
            eligible = readiness.eligible && contentReasons.length === 0;
            issueId = context.id;
            number = context.number;
            title = context.title;
            url = context.url;
            assignees = context.assignees.map(({ id, login }) => ({ id, login }));
            if (assignees.length === 0) reasons.push('ASSIGNEE_MISSING');
            else if (assignees.length > 1) reasons.push('MULTIPLE_ASSIGNEES');
            else if (assignees[0]?.id !== identity.data?.id) reasons.push('ASSIGNEE_OTHER');
            const membership = context.memberships.find((entry) => entry.itemId === item.id && entry.projectId === configuration.github_project?.id && !entry.archived);
            if (!membership || context.id !== item.contentId || !mappingValid) {
              eligible = false;
              reasons.push('PROJECT_MEMBERSHIP_MISSING');
            }
            const statusValue = membership?.statusValues.find((entry) => entry.fieldId === configuration.github_project?.status_field_id);
            status = statusValue?.name ?? null;
            ready = statusValue?.optionId === configuration.github_project?.status_option_ids.ready;
          }
        } else {
          projectComplete = false;
          reasons = ['READ_INCOMPLETE'];
        }
        if (item.archived) { eligible = false; reasons.push('ARCHIVED_ITEM'); }
        const readyEligible = ready && eligible;
        if (prior) {
          eligible = false;
          reasons = [...new Set([...reasons, 'ALREADY_CONSUMED' as const])];
        }
        if (!configuration.automation_enabled && !selectedIds) {
          eligible = false;
          reasons = [...new Set([...reasons, 'AUTOMATION_DISABLED' as const])];
        }
        if (eligible && activeAttempt) {
          eligible = false;
          reasons = [...new Set([...reasons, 'ATTEMPT_ACTIVE' as const])];
        }
        const row: QueueItem = { projectId: projectSummary.id, projectName: projectLabel, itemId: item.id, kind, issueId, number, title, url, assignees,
          status, ready, readyEligible, eligible, reasons: [...new Set(reasons)], consumption: prior ? prior.active ? 'active' : 'consumed' : projectComplete ? 'available' : 'unknown',
          attemptId: prior?.id ?? null, order: { position: 1,
            criterion: useBoardPosition ? 'Posição do quadro; número crescente e ID' : 'Número crescente e ID' } };
        rows.push(row);
        sortValues.set(row, { board: useBoardPosition ? item.position ?? null : null, useBoardPosition });
      }
      if (projectComplete) {
        safeProjects++;
        projectBackoff.delete(projectSummary.id);
      } else {
        complete = false;
        blockedProjects.push(projectSummary.id);
        const interval = pollingIntervalMs();
        const maximum = configuredBackoffMaxMs;
        const delayMs = Math.min(maximum, Math.max(interval, (pending?.delayMs ?? 0) * 2));
        projectBackoff.set(projectSummary.id, { retryAtMs: Math.max(Date.now() + delayMs, projectRetryAtMs), delayMs, etag: configured.etag });
        diagnostics.push({ code: 'PROJECT_QUEUE_BLOCKED', message: `${projectSummary.name}: leitura incompleta; somente este projeto está bloqueado.`, recovery: 'Confira o acesso ao quadro e o mapeamento de Status na configuração deste projeto. A consulta será repetida automaticamente.' });
        for (const row of rows.slice(firstRow)) {
          row.eligible = false;
          row.readyEligible = false;
          row.reasons = [...new Set([...row.reasons, 'READ_INCOMPLETE' as const])];
          if (row.consumption === 'available') row.consumption = 'unknown';
        }
      }
    }
    const configStamp = [settings.etag, ...allProjects.map((project) => configurations.get(project.id)!.etag)];
    let configurationChanged = settings.etag !== storage.getGlobalConfiguration().etag ||
      allProjects.some((project) => configurations.get(project.id)!.etag !== storage.getConfiguration(project.id).etag);
    // Account observations bracket the remote read. This is not a remote transaction.
    const lastIdentity = !deferred && identity.state === 'complete' ? await github.getIdentity() : identity;
    configurationChanged ||= settings.etag !== storage.getGlobalConfiguration().etag ||
      allProjects.some((project) => configurations.get(project.id)!.etag !== storage.getConfiguration(project.id).etag);
    if (!selectedIds) {
      const currentIds: string[] = [];
      let cursor: string | null = null;
      do {
        const page = storage.listProjects({ limit: '100', ...(cursor ? { cursor } : {}) });
        currentIds.push(...page.items.map((project) => project.id));
        cursor = page.next_cursor;
      } while (cursor);
      configurationChanged ||= hash(currentIds.sort()) !== hash(scope.projectIds);
    }
    remoteRetryAtMs = Math.max(remoteRetryAtMs, lastIdentity.retryAtMs ?? 0);
    const accountChanged = lastIdentity.state !== identity.state || lastIdentity.data?.id !== identity.data?.id;
    if (configurationChanged || accountChanged) {
      complete = false;
      diagnostics.push(...lastIdentity.diagnostics);
      diagnostics.push({ code: 'QUEUE_OBSERVATION_CHANGED', message: 'Configuração ou conta mudou durante a consulta.', recovery: 'Consulte novamente o resumo atual.' });
    }
    const order = { criterion: boardAvailable ? 'project-position' : 'issue-number',
      description: 'Projetos por ID; posição do quadro; número crescente e ID.' };
    rows.sort((a, b) => {
      const projectOrder = compareId(a.projectId, b.projectId);
      if (projectOrder) return projectOrder;
      const av = sortValues.get(a)!; const bv = sortValues.get(b)!;
      const boardOrder = av.useBoardPosition && bv.useBoardPosition && av.board !== null && bv.board !== null ? av.board - bv.board : 0;
      return boardOrder || compareNumber(a.number, b.number) || compareId(a.issueId ?? a.itemId, b.issueId ?? b.itemId);
    });
    rows.forEach((row, index) => { row.order.position = index + 1; });
    const sharedValid = !configurationChanged && !accountChanged && identity.state === 'complete' && Boolean(identity.data) && settings.view.settings.account_id !== null && settings.view.settings.account_id === identity.data?.id;
    const valid = sharedValid && (selectedIds && !boundary ? complete : safeProjects > 0);
    if (!sharedValid) for (const row of rows) {
      row.eligible = false;
      row.readyEligible = false;
      row.reasons = [...new Set([...row.reasons, 'READ_INCOMPLETE' as const])];
      if (row.consumption === 'available') row.consumption = 'unknown';
    }
    const eligibleTotal = complete ? rows.filter((row) => row.eligible).length : null;
    const summaryHash = hash({ scope, configStamp, modesByProject, blockedProjects: blockedProjects.sort(), accountId: identity.data?.id ?? null,
      expectedAccountId: settings.view.settings.account_id, host: currentHost, complete, valid, eligibleTotal,
      candidates: rows.map(({ projectId, itemId, kind, issueId, ready, readyEligible, eligible, reasons, status, assignees, order: itemOrder }) =>
        [projectId, itemId, kind, issueId, ready, readyEligible, eligible, reasons, status, assignees.map((assignee) => assignee.id).sort(), itemOrder]), order });
    const intervalMs = pollingIntervalMs();
    const backoffMaxMs = configuredBackoffMaxMs;
    if (!deferred) {
      failureDelayMs = sharedValid ? 0 : Math.min(backoffMaxMs, Math.max(intervalMs, failureDelayMs * 2));
      retryAtMs = sharedValid ? 0 : Math.max(Date.now() + failureDelayMs, remoteRetryAtMs);
    }
    const projectDeadlines = blockedProjects.flatMap(id => {
      const pending = projectBackoff.get(id);
      return pending ? [pending.retryAtMs] : [];
    });
    const observationRetryAtMs = retryAtMs || (safeProjects === 0 && projectDeadlines.length ? Math.min(...projectDeadlines) : 0);
    const observationId = randomUUID();
    const observation: QueueObservation = {
      scope, enabled: queueEnabled, valid, complete, observationId, summaryHash, observedAtMs: now,
      eligibleTotal,
      modesByProject, account: { id: identity.data?.id ?? null, login: identity.data?.login ?? null },
      host: { expected: currentHost, observed: currentHost, matches: true },
      order, page: { items: [], has_more: false, next_cursor: null, event_cursor: settings.view.event_cursor },
      diagnostics: [...new Map(diagnostics.map((entry) => [JSON.stringify(entry), entry])).values()].slice(0, 100), eventCursor: settings.view.event_cursor,
      polling: { intervalMs, backoffMaxMs, retryAtMs: observationRetryAtMs || null, nextPollAtMs: Math.max(Date.now() + intervalMs, observationRetryAtMs) },
    };
    return queuePage({ observation, etag, items: rows }, query);
  }

  async function revalidateForDispatch(scan: QueueResult, candidate: QueueItem, expectedEventCursor = scan.observation.eventCursor): Promise<QueueResult | null> {
    if (scan.observation.scope.kind !== 'account' || !scan.observation.valid || !scan.observation.enabled || !candidate.issueId) return null;
    const projectIds: string[] = [];
    let cursor: string | null = null;
    do {
      const page = storage.listProjects({ limit: '100', ...(cursor ? { cursor } : {}) });
      projectIds.push(...page.items.map((project) => project.id));
      cursor = page.next_cursor;
    } while (cursor);
    const expectedProjectIds = [...scan.observation.scope.projectIds].sort(compareId);
    if (projectIds.length !== expectedProjectIds.length || projectIds.sort(compareId).some((id, index) => id !== expectedProjectIds[index])) return null;
    if (storage.getGlobalConfiguration().view.event_cursor !== expectedEventCursor) return null;
    const prefixIds = expectedProjectIds.filter((id) => compareId(id, candidate.projectId) <= 0 &&
      storage.getConfiguration(id).view.configuration.automation_enabled);
    if (!prefixIds.includes(candidate.projectId)) return null;
    const current = await observeFresh({ projectIds: prefixIds.join(','), limit: '100' }, { expectedItems: scan.items, candidate }, 3, DISPATCH_CONTEXT_TTL_MS);
    if (!current?.observation.valid || !current.observation.enabled || current.observation.account.id !== scan.observation.account.id ||
        current.observation.eventCursor !== expectedEventCursor || storage.getGlobalConfiguration().view.event_cursor !== expectedEventCursor) return null;
    return current;
  }

  async function save(command: QueueCommandBody, context: { operationId: string; expectedRevision: string | undefined }) {
    if (!Value.Check(QueueCommand, command)) problem(400, 'QUEUE_COMMAND_INVALID', 'Queue command is invalid.');
    if (command.scope.kind === 'project' && !command.scope.projectIds.length) problem(400, 'QUEUE_SCOPE_INVALID', 'Select at least one project.');
    const query = { ...(command.scope.kind === 'project' ? { projectIds: [...command.scope.projectIds].sort().join(',') } : {}), limit: '100' };
    const change = { ...context, body: command };
    let operation = storage.recoverQueueChange(change);
    if (!operation) {
      if (context.expectedRevision === undefined) problem(428, 'PRECONDITION_REQUIRED', 'If-Match is required.');
      if (command.enabled) {
        const fresh = await observeFresh(query);
        if (!fresh.observation.valid || fresh.observation.summaryHash !== command.authorizedSummaryHash ||
          fresh.etag !== context.expectedRevision || hash(fresh.observation.scope.projectIds) !== hash([...command.scope.projectIds].sort()) ||
          (command.scope.kind === 'project' && !storage.getSettings().automation_enabled)) throw new QueueSummaryChanged(fresh);
      }
      try { operation = storage.saveQueueChange(change); }
      catch (error) {
        if (command.enabled && error instanceof OperationError && ['REVISION_CONFLICT', 'QUEUE_SCOPE_CHANGED', 'QUEUE_AUTHORITY_REQUIRED'].includes(error.code)) throw new QueueSummaryChanged(await observeFresh(query));
        throw error;
      }
    }
    const receipt = operation.receipt;
    if (!receipt) return problem(503, 'QUEUE_RECEIPT_UNAVAILABLE', 'The queue change was not confirmed.');
    const latest = await observeFresh({ ...query, limit: '25' });
    return { queue: latest.observation, operationId: operation.operation_id, receipt, etag: latest.etag };
  }

  function observeShared(scope: QueueQueryType, issueReadLimit: number): Promise<QueueResult> {
    const settings = storage.getGlobalConfiguration();
    const key = JSON.stringify([settings.etag, settings.view.event_cursor, scope]);
    let pending = observations.get(key);
    if (!pending) {
      if (observations.size >= 8) observations.delete(observations.keys().next().value!);
      pending = observeFresh({ ...scope, limit: '100' }, undefined, issueReadLimit, OBSERVATION_CONTEXT_TTL_MS);
      observations.set(key, pending);
      const current = pending;
      const release = () => { if (observations.get(key) === current) observations.delete(key); };
      void current.then(release, release);
    }
    return pending;
  }

  async function observe(query: QueueQueryType): Promise<QueueResult> {
    const scope = queueScope(query);
    return queuePage(await observeShared(scope, 3), query);
  }

  async function read(query: QueueQueryType): Promise<QueueResult> {
    const scope = queueScope(query);
    const settings = storage.getGlobalConfiguration();
    const key = JSON.stringify([settings.etag, settings.view.event_cursor, scope]);
    const now = Date.now();
    let entry = displayReads.get(key);
    if (!entry || entry.expires <= now) {
      if (displayReads.size >= 8) displayReads.delete(displayReads.keys().next().value!);
      entry = { expires: Infinity, promise: observeShared(scope, 2) };
      displayReads.set(key, entry);
      const current = entry;
      void current.promise.then(result => {
        current.expires = result.observation.complete ? Date.now() + Math.min(10_000, settings.view.settings.time_defaults.polling_interval_ms) : 0;
      }, () => { if (displayReads.get(key) === current) displayReads.delete(key); });
    }
    return queuePage(await entry.promise, query);
  }
  return { observe, read, save, revalidateForDispatch };
}
export type Queue = ReturnType<typeof createQueue>;
