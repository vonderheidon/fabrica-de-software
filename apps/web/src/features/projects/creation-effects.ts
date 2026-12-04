import type { HttpCreationView } from '#contracts';

// A remote projection and its journal record represent one operation. Distinct
// operation identities remain separate even when their kinds happen to match.
export function visibleCreationEffects(view: HttpCreationView) {
  return [
    ...view.effects.map((effect) => ({ kind: effect.kind, state: effect.state, reason: effect.reason, operation_id: effect.operation_id, source: 'Registro da operação' })),
    ...view.remote_effects.filter((remote) => !view.effects.some((effect) => effect.kind === remote.kind &&
      (remote.operation_id === null || effect.operation_id === remote.operation_id)))
      .map((effect) => ({ ...effect, source: 'Projeção da criação' })),
  ];
}

const boardKinds = ['create_board', 'configure_status', 'link_repository', 'configure_view', 'verify_board'] as const;
export type BoardStage = { kind: (typeof boardKinds)[number]; state: string; reason: string | null; operation_id: string | null };

/**
 * The Kanban board stages, planned from the start: the controller only records an operation once it begins the board,
 * so a stage without one is shown as not started instead of being missing from the list (and from the count).
 */
export function boardStages(view: HttpCreationView): BoardStage[] {
  const planned: readonly string[] = view.creation.plan.effects;
  return boardKinds
    .filter((kind) => planned.includes(kind) || view.board_operations.some((operation) => operation.kind === kind))
    .map((kind) => {
      const operation = view.board_operations.find((item) => item.kind === kind);
      return { kind, state: operation?.state ?? 'not_started', reason: operation?.reason ?? null, operation_id: operation?.operation_id ?? null };
    });
}
