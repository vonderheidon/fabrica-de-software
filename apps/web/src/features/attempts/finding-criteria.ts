/** A finding tied to no acceptance criterion comes from the Standards assessment of the review. */
export function findingCriteriaLabel(criterionIds: readonly string[]): string {
  return criterionIds.length ? criterionIds.join(', ') : 'Standards';
}
