import type { BoardColumnKey, BoardQuery, BoardView, IssueSettingsInput, IssueSettingsSection, IssueView, OperationReceipt } from '#contracts';
import { OperationError } from '../storage/index.js';
import { assess } from './situation.js';
import { contentOf, settingsSection } from './issue-view.js';
import { hasActiveAttempt, ruleOf, type BoardContext } from './context.js';
import type { Cards } from './cards.js';
import type { Rotation } from './rotation.js';
import type { Sync } from './sync.js';

export interface CandidateSummary {
  nextCandidates: { projectId: string; projectName: string; issueId: string; number: number | null; title: string | null; observedAtMs: number }[];
  candidateObservation: { state: 'recorded' | 'not_observed' | 'no_snapshot'; requiresRevalidation: true; order: 'observed_queue_order'; hasMore: boolean; availableCount: number; retryAtMs: number | null };
}

/** What the screens read: the Board of a project, the modal of an issue, its Ajustes and the summary of the Fila Ready. Everything comes from memory and the Fábrica's records, never from GitHub. */
export function createView(ctx: BoardContext, { rotation, cards, sync }: { rotation: Rotation; cards: Cards; sync: Sync }) {
  const { storage, now, snapshots, run } = ctx;

  function view(projectId: string, query: BoardQuery = {}): BoardView {
    const project = storage.getProject(projectId).view.project;
    const configuration = storage.getConfiguration(projectId).view.configuration;
    const snapshot = snapshots.get(projectId);
    const expanded = query.done !== undefined;
    // Done is read only on demand; the answer comes from memory and `board.updated` announces the load. A request renews the interest in Done; it never withdraws it.
    const lapsed = expanded && sync.wantDone(projectId);
    if (snapshot && expanded && (lapsed || !snapshot.done) && !sync.isReading(projectId) && now() >= run.blockedUntilMs) {
      void sync.syncQuietly(projectId, { queue: false, done: true });
    }
    const queue = rotation.order();
    const positions = rotation.positionsOf(queue);
    const adjusted = storage.listAdjustedIssues(projectId);
    const all = snapshot ? cards.cards(snapshot.items, configuration, { projectId, queue: positions, adjusted }) : [];
    const columns: BoardView['columns'] = { triage: [], maps: [], backlog: [], ready: [], in_progress: [], in_review: [] };
    for (const card of all) {
      const column: Exclude<BoardColumnKey, 'done'> | 'triage' | 'maps' | null = card.triage ? 'triage' : card.situation.code === 'map' ? 'maps' : card.column === 'done' ? null : card.column;
      if (column) columns[column].push(card);
    }
    return {
      project_id: project.id, revision: snapshot?.revision ?? 0,
      // While GitHub rate limits, every project says so (the cards stay) and carries the one unblock time.
      sync: now() < run.blockedUntilMs ? { state: 'rate_limited', synced_at_ms: snapshot?.syncedAtMs ?? null, retry_at_ms: run.blockedUntilMs }
        : { state: snapshot?.state ?? 'never', synced_at_ms: snapshot?.syncedAtMs ?? null, retry_at_ms: snapshot?.retryAtMs ?? null },
      pipeline: { enabled: storage.getSettings().automation_enabled, busy: hasActiveAttempt(storage), project_automation: configuration.automation_enabled, queue_size: queue.length },
      columns,
      done: { expanded, loaded: snapshot?.done != null,
        cards: snapshot?.done ? cards.cards(snapshot.done, configuration, { projectId, queue: positions, adjusted }).slice(0, Number(query.done ?? '20')) : [] },
      ...(snapshot?.itemClosedWorkflow ? { item_closed_workflow: snapshot.itemClosedWorkflow } : {}),
      event_cursor: storage.getGlobalConfiguration().view.event_cursor,
    };
  }

  /** The modal of the issue: the card from the snapshot (or what the attempt history remembers), Objetivo and Critérios de aceite, and the Ajustes da issue. Never a GitHub call. */
  function issue(projectId: string, issueId: string): { view: IssueView; etag: string } {
    const project = storage.getProject(projectId).view.project;
    const item = cards.itemOf(projectId, issueId);
    const history = storage.getIssueHistory(projectId, issueId);
    const card = cards.cardFor(projectId, item);
    if (!card && !history) throw new OperationError(404, 'ISSUE_NOT_FOUND', 'A issue não está no Quadro nem no histórico deste projeto.', { recovery: 'Sincronize o Quadro e abra a issue de novo.' });
    const configuration = card ? storage.getConfiguration(projectId).view.configuration : null;
    const assessed = item && configuration?.github_project ? assess(item, ruleOf(ctx, configuration, configuration.github_project)) : null;
    const settings = settingsSection(storage, projectId, issueId, cards.lockFor(projectId, issueId, true, card));
    const attempt = history ? { id: history.id, active: history.active, outcome: history.result, updated_at_ms: history.updatedAtMs } : null;
    return {
      etag: settings.etag,
      view: {
        project: { id: project.id, name: project.name }, issue_id: issueId, known_from: card ? 'snapshot' : 'history',
        kind: card?.kind ?? 'issue', number: card?.number ?? history?.number ?? null, title: card?.title ?? history?.title ?? null, url: card?.url ?? history?.url ?? null,
        column: card?.column ?? null, situation: card?.situation ?? null, triage: card?.triage ?? null, adjusted: settings.saved !== null, issue_version: card?.issue_version ?? null,
        assignees: card?.assignees ?? [], open_blockers: assessed?.openBlockers.slice(0, 20) ?? [], pipeline_busy: hasActiveAttempt(storage), last_attempt: attempt,
        ...contentOf(item), settings, event_cursor: storage.getGlobalConfiguration().view.event_cursor,
      },
    };
  }

  /** Saves (`input`) or removes (`null`) the Ajustes da issue. Refused while an attempt of the issue runs, and for saving unless the card is one the operator can execute or queue. A replay of an accepted command skips the checks. */
  function changeIssueSettings(projectId: string, issueId: string, input: IssueSettingsInput | null, operationId: string, expectedRevision: string | undefined): { operationId: string; receipt: OperationReceipt; settings: IssueSettingsSection } {
    if (!storage.getOperation(operationId)) {
      const lock = cards.lockFor(projectId, issueId, true);
      if (lock === 'attempt_active' || (input !== null && lock !== null)) {
        throw new OperationError(409, lock === 'attempt_active' ? 'ISSUE_ATTEMPT_ACTIVE' : 'ISSUE_NOT_EXECUTABLE',
          lock === 'attempt_active' ? 'Esta issue tem uma tentativa em andamento: os ajustes ficam somente leitura até ela terminar.'
            : 'Os ajustes só podem ser editados em cards que podem ser executados ou enfileirados.', { recovery: 'Sincronize o Quadro e abra a issue de novo.' });
      }
    }
    const issueNumber = cards.itemOf(projectId, issueId)?.issue?.number ?? storage.getIssueHistory(projectId, issueId)?.number ?? undefined;
    const operation = storage.changeIssueSettings({ projectId, issueId, operationId, expectedRevision, ...(issueNumber === undefined ? {} : { issueNumber }),
      ...(input === null ? { kind: 'issue_settings.delete' as const } : { kind: 'issue_settings.save' as const, body: input }) });
    return { operationId: operation.operation_id, receipt: operation.receipt!, settings: settingsSection(storage, projectId, issueId, cards.lockFor(projectId, issueId, true)) };
  }

  /** `next_candidates` of the Principal: the rotation order read from the snapshots, never from GitHub. */
  function candidateSummary(projectId?: string): CandidateSummary {
    const scoped = rotation.projects().filter(project => !projectId || project.id === projectId);
    const order = rotation.interleave(scoped);
    const hasSnapshot = scoped.some(project => snapshots.get(project.id)?.syncedAtMs != null);
    const positions = rotation.positionsOf(rotation.order());
    let availableCount = 0;
    for (const project of scoped) {
      const snapshot = snapshots.get(project.id);
      if (!snapshot?.mappingValid) continue;
      const configuration = storage.getConfiguration(project.id).view.configuration;
      availableCount += cards.cards(snapshot.items, configuration, { projectId: project.id, queue: positions, lastOutcome: false })
        .filter(card => (card.column === 'backlog' || card.column === 'ready') && (card.situation.code === 'available' || card.situation.code === 'mine_available')).length;
    }
    return {
      nextCandidates: order.slice(0, 5).map(candidate => ({ projectId: candidate.projectId, projectName: candidate.projectName, issueId: candidate.issueId, number: candidate.number, title: candidate.title, observedAtMs: candidate.syncedAtMs })),
      candidateObservation: { state: order.length ? 'recorded' : hasSnapshot ? 'not_observed' : 'no_snapshot', requiresRevalidation: true, order: 'observed_queue_order', hasMore: order.length > 5,
        availableCount, retryAtMs: now() < run.blockedUntilMs ? run.blockedUntilMs : null },
    };
  }

  return { view, issue, changeIssueSettings, candidateSummary };
}
export type View = ReturnType<typeof createView>;
