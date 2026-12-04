import { expect, it } from 'vitest';
import { boardSummary, showsDeliveryBranchOptions } from './project-configuration-model.js';

const project = { id: 'PVT_1', title: 'Quadro', url: 'https://github.com/orgs/acme/projects/3', owner: { id: 'O_1', login: 'acme', kind: 'organization' as const } };

it('hides the delivery branch options in ICR only', () => {
  expect(showsDeliveryBranchOptions('icr')).toBe(false);
  expect(showsDeliveryBranchOptions('commit')).toBe(true);
  expect(showsDeliveryBranchOptions('pr')).toBe(true);
});
it('summarizes the linked board by name and owner', () => {
  expect(boardSummary(null, [project])).toEqual({ state: 'none' });
  expect(boardSummary({ id: 'PVT_1' }, [project])).toEqual({ state: 'linked', title: 'Quadro', owner: 'acme' });
});
it('keeps a linked board without name when the options are not loaded', () => {
  expect(boardSummary({ id: 'PVT_1' }, [])).toEqual({ state: 'linked', title: null, owner: null });
});
