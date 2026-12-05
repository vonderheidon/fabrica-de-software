import type { DeliveryMode } from '#contracts';

/** The delivery branch only matters when a commit is written to the Pasta do projeto (Commit and PR); ICR writes nothing there. */
export function showsDeliveryBranchOptions(mode: DeliveryMode): boolean {
  return mode !== 'icr';
}
