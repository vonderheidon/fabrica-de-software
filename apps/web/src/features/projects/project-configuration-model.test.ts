import { expect, it } from 'vitest';
import { showsDeliveryBranchOptions } from './project-configuration-model.js';

it('hides the delivery branch options in ICR only', () => {
  expect(showsDeliveryBranchOptions('icr')).toBe(false);
  expect(showsDeliveryBranchOptions('commit')).toBe(true);
  expect(showsDeliveryBranchOptions('pr')).toBe(true);
});
