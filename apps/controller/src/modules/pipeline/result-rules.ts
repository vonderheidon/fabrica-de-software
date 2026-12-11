import { hasCodeChanges, type ImplementerResult, type PassageBinding, type ReviewerResult } from '#contracts';
import { ExecutionError, ResultValidationError } from '../execution/index.js';
import type { Storage } from '../storage/index.js';
import { CaptureError, type Workspaces } from '../workspaces/index.js';

export interface ResultRulesDependencies {
  storage: Pick<Storage, 'getReview' | 'getDelivery' | 'getRoundBaseSha' | 'getProducerResult' | 'recordReviewIntegrity'>;
  workspaces: Pick<Workspaces, 'observeAttemptChangedFiles' | 'validateReview' | 'getDeliveryDiff'>;
}

/** The TDD rules an official result must satisfy before the passage accepts it: documentation-only changes (`non_code`, `not_applicable`) may not hide code changes. */
export function createResultRules({ storage, workspaces }: ResultRulesDependencies) {
  return {
    async validateImplementerResult(binding: PassageBinding, result: ImplementerResult): Promise<void> {
      if (!result.tddProofs?.some(proof => proof.kind === 'non_code')) return;
      const observed = await workspaces.observeAttemptChangedFiles(binding.attemptId, storage.getRoundBaseSha(binding.attemptId, binding.round));
      if (hasCodeChanges(observed ?? result.declaredFiles ?? [])) {
        throw new ResultValidationError([{ path: '/tddProofs', rule: 'tdd_proof_required_for_code_changes' }]);
      }
    },
    async validateReviewerResult(binding: PassageBinding, result?: ReviewerResult): Promise<void> {
      const review = storage.getReview(binding.deliveryVersion);
      if (!review || review.passageId !== binding.passageId) throw new ExecutionError('RESOURCE_INVALID');
      const delivery = storage.getDelivery(binding.deliveryVersion).delivery;
      const valid = await workspaces.validateReview(delivery, review.id);
      storage.recordReviewIntegrity(binding, valid);
      if (result?.tddProofReview?.verdict !== 'not_applicable') return;
      let changedPaths: string[] | null = null;
      try {
        const collected: string[] = [];
        let cursor: string | undefined;
        do {
          const page = await workspaces.getDeliveryDiff(delivery, { limit: '100', ...(cursor ? { cursor } : {}) });
          for (const entry of page.entries) {
            collected.push(entry.path);
            if (entry.oldPath) collected.push(entry.oldPath);
          }
          cursor = page.hasMore && page.nextCursor ? page.nextCursor : undefined;
        } while (cursor);
        changedPaths = collected;
      } catch (error) {
        if (!(error instanceof CaptureError) || error.code !== 'CONTEXT_UNAVAILABLE') throw error;
      }
      changedPaths ??= storage.getProducerResult(binding.deliveryVersion)?.result?.declaredFiles ?? [];
      if (hasCodeChanges(changedPaths)) {
        throw new ResultValidationError([{ path: '/tddProofReview/verdict', rule: 'tdd_proof_review_not_applicable_forbidden_for_code_changes' }]);
      }
    },
  };
}
export type ResultRules = ReturnType<typeof createResultRules>;
