import { expect, it } from 'vitest';
import { boardSummary, configurationTabs, showsDeliveryBranchOptions } from './project-configuration-model.js';

const project = { id: 'PVT_1', title: 'Quadro', url: 'https://github.com/orgs/acme/projects/3', owner: { id: 'O_1', login: 'acme', kind: 'organization' as const } };

it('orders the tabs by use and keeps the deletion last', () => {
  expect(configurationTabs.map(tab => tab.label)).toEqual(['Resumo', 'Entrega', 'Perfis e automação', 'Avançado', 'Zona de perigo']);
});
it('hides the delivery branch options in ICR only', () => {
  expect(showsDeliveryBranchOptions('icr')).toBe(false);
  expect(showsDeliveryBranchOptions('commit')).toBe(true);
  expect(showsDeliveryBranchOptions('pr')).toBe(true);
});
it('summarizes the linked board with a GitHub link', () => {
  expect(boardSummary(null, [project])).toEqual({ state: 'none' });
  expect(boardSummary({ id: 'PVT_1' }, [project])).toEqual({ state: 'linked', title: 'Quadro', owner: 'acme', url: project.url });
});
it('keeps a linked board without name or link when the options are not loaded', () => {
  expect(boardSummary({ id: 'PVT_1' }, [])).toEqual({ state: 'linked', title: null, owner: null, url: null });
});
it('drops links that are not plain github.com pages', () => {
  expect(boardSummary({ id: 'PVT_1' }, [{ ...project, url: 'javascript:alert(1)' }])).toMatchObject({ url: null });
  expect(boardSummary({ id: 'PVT_1' }, [{ ...project, url: 'https://evil.example/x' }])).toMatchObject({ url: null });
});
