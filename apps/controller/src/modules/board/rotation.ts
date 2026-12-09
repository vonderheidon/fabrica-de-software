import type { DeliveryMode, ProjectConfiguration } from '#contracts';
import { assess, orderWithinProject } from './situation.js';
import { compareNames, compareText, projectList, ruleOf, type BoardContext, type Mapping, type Snapshot } from './context.js';

/** The first card of the Fila Ready that the automatic dispatch may start. The pipeline prepares it and consumes the cycle. */
export interface DispatchCandidate {
  projectId: string; projectName: string; itemId: string; issueId: string; number: number | null; title: string | null;
  mode: DeliveryMode; accountId: string; cycleNumber: number; syncedAtMs: number;
}
type ProjectKey = { name: string; id: string };
/** Projects A–Z by name; the project id breaks ties between names that read the same. */
const compareProjects = (a: ProjectKey, b: ProjectKey): number => compareNames(a.name, b.name) || compareText(a.id, b.id);
interface RotationProject { id: string; name: string; candidates: DispatchCandidate[] }

/** The round-robin between projects: who goes next, and in which order the Fila Ready will be consumed. */
export function createRotation(ctx: BoardContext) {
  const { storage } = ctx;
  let pointer: ProjectKey | null = null;

  /** The cards of the project that the automatic dispatch may take, in dispatch order: Ready, eligible, with an open and unconsumed cycle. */
  function candidatesOf(project: { id: string; name: string }, configuration: ProjectConfiguration, snapshot: Snapshot | undefined): DispatchCandidate[] {
    const mapping: Mapping | null | undefined = configuration.github_project;
    const accountId = storage.getSettings().account_id;
    if (!snapshot || snapshot.stale || !snapshot.mappingValid || !mapping || !accountId || !configuration.source.repository_id) return [];
    const mode = configuration.default_delivery_mode;
    if (configuration.source.kind === 'github' && mode !== 'icr') return [];
    const rule = ruleOf(ctx, configuration, mapping);
    const ready = snapshot.items.map(item => assess(item, rule)).filter(card => card.ready && card.eligible && card.issueId !== null);
    return orderWithinProject(ready, configuration.queue_order.use_board_position).flatMap(card => {
      const cycle = storage.getQueueCycle(accountId, project.id, card.issueId!);
      if (!cycle?.ready || cycle.consumedAttemptId !== null) return [];
      if (storage.getLatestProjectIssueAttempt(project.id, configuration.source.repository_id!, card.issueId!)?.active) return [];
      return [{ projectId: project.id, projectName: project.name, itemId: card.itemId, issueId: card.issueId!, number: card.number, title: card.title, mode, accountId,
        cycleNumber: cycle.cycleNumber, syncedAtMs: snapshot.syncedAtMs ?? 0 }];
    });
  }

  /** Projects with automation on, A–Z by name (projectId breaks ties), starting after the last project consumed by the automatic dispatch. */
  function projects(): RotationProject[] {
    const ordered = projectList(storage).sort(compareProjects).flatMap(project => {
      const view = storage.getConfiguration(project.id).view;
      if (!view.configuration.automation_enabled || view.prerequisites.some(item => item.code === 'PROJECT_DELETION_PENDING')) return [];
      return [{ ...project, candidates: candidatesOf(project, view.configuration, ctx.snapshots.get(project.id)) }];
    });
    const start = pointer ? ordered.findIndex(project => compareProjects(project, pointer!) > 0) : 0;
    return start <= 0 ? ordered : [...ordered.slice(start), ...ordered.slice(0, start)];
  }
  /** One card per project per round: the order in which consecutive automatic starts will consume them. */
  function interleave(scoped: readonly RotationProject[]): DispatchCandidate[] {
    const order: DispatchCandidate[] = [];
    for (let round = 0; scoped.some(project => round < project.candidates.length); round++) {
      for (const project of scoped) if (project.candidates[round]) order.push(project.candidates[round]!);
    }
    return order;
  }
  /** The position (1-based) of each queued card, keyed by `projectId/itemId`. */
  const positionsOf = (order: readonly DispatchCandidate[]): Map<string, number> => new Map(order.map((candidate, index) => [`${candidate.projectId}/${candidate.itemId}`, index + 1]));

  return {
    projects,
    interleave,
    positionsOf,
    /** The whole Fila Ready, in consumption order. */
    order: (): DispatchCandidate[] => interleave(projects()),
    /** The first candidate of a project that is not in `skip`, or null. */
    next: (skip: ReadonlySet<string>): DispatchCandidate | null => projects().find(project => !skip.has(project.id) && project.candidates.length > 0)?.candidates[0] ?? null,
    /** An automatic start consumed a card of the project: the round-robin moves on to the next project. */
    consumed(projectId: string): void {
      const project = projectList(storage).find(entry => entry.id === projectId);
      if (project) pointer = { name: project.name, id: project.id };
    },
  };
}
export type Rotation = ReturnType<typeof createRotation>;
