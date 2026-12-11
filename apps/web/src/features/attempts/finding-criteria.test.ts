import { expect, it } from 'vitest';
import { findingCriteriaLabel } from './finding-criteria.js';

it('lists the criteria a finding refers to', () => {
  expect(findingCriteriaLabel(['ac-1', 'ac-3'])).toBe('ac-1, ac-3');
});

it('labels a finding without criteria as Standards instead of an empty value', () => {
  expect(findingCriteriaLabel([])).toBe('Standards');
});
