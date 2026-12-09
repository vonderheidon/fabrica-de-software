import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { HttpOperationSummary } from '#contracts';
import { NextCandidates, ProjectPrerequisiteStatus } from './DashboardPanel.js';

it('does not count execution revalidation as a pending project prerequisite', () => {
  const html = renderToStaticMarkup(createElement(ProjectPrerequisiteStatus, { prerequisites: [{ code: 'EXECUTION_REVALIDATION_REQUIRED', message: 'Revise antes de iniciar.', recovery: 'Prepare a execução.' }] }));
  expect(html).toContain('Sem impedimentos registrados');
  expect(html).not.toContain('project-pending');
});

it.each([1, 2])('counts %i real project impediments alongside execution revalidation', (count) => {
  const prerequisites = [{ code: 'EXECUTION_REVALIDATION_REQUIRED', message: 'Revise antes de iniciar.', recovery: 'Prepare a execução.' },
    ...Array.from({ length: count }, (_, i) => ({ code: `PROFILE_REQUIRED_${i}`, message: 'Perfil ausente.', recovery: 'Selecione um perfil.' }))];
  const html = renderToStaticMarkup(createElement(ProjectPrerequisiteStatus, { prerequisites }));
  expect(html).toContain(count === 1 ? '1 pré-requisito pendente' : '2 pré-requisitos pendentes');
  expect(html).toContain('project-pending');
});

const base: HttpOperationSummary = {
  stage_activity: null, account: { id: 'a', login: 'operator', observed_id: 'a', observed_at_ms: 1 }, host: { designated: null, current: 'host', matches: true },
  automation: { enabled: true, dispatch_paused: false, project_enabled: null }, active_attempt: null, active_attempt_count: 0,
  next_candidates: [], candidate_observation: { state: 'recorded', requires_revalidation: true, order: 'observed_queue_order', has_more: false, available_count: 0, retry_at_ms: null },
  recent_results: [], impediments: [], integration_status: { kind: 'maestri_native', observation: null, state: 'not_checked', proves_provider_execution: false },
  event_cursor: '0',
};
const candidate = (number: number, title: string, project = 'Fábrica Web') => ({ project_id: '11111111-1111-4111-8111-111111111111', project_name: project, issue_id: `I_${number}`, number, title, observed_at_ms: 1 });
const render = (summary: HttpOperationSummary) => renderToStaticMarkup(createElement(NextCandidates, { summary, onOpenIssue: () => undefined }));

describe('Próximos candidatos', () => {
  it('asks for a sync while the Quadro has no snapshot, instead of claiming an empty queue', () => {
    const html = render({ ...base, candidate_observation: { ...base.candidate_observation, state: 'no_snapshot' } });
    expect(html).toContain('Sincronize para ver os candidatos');
    expect(html).not.toContain('Fila Ready vazia');
  });
  it('lists the rotation order and counts the available cards', () => {
    const html = render({ ...base, next_candidates: [candidate(8, 'Segunda do rodízio', 'Loja'), candidate(3, 'Primeira')],
      candidate_observation: { ...base.candidate_observation, available_count: 2 } });
    expect(html.indexOf('#8 · Segunda do rodízio')).toBeLessThan(html.indexOf('#3 · Primeira'));
    expect(html).toContain('Loja · Fila Ready');
    expect(html).toContain('2 cards disponíveis');
  });
  it('says that nothing starts by itself while the esteira is paused', () => {
    const html = render({ ...base, automation: { ...base.automation, enabled: false }, next_candidates: [candidate(1, 'Pronta')] });
    expect(html).toContain('nenhum início automático');
    expect(html).toContain('#1 · Pronta');
  });
  it('says that the queue is empty when the snapshot has no candidate', () => {
    expect(render({ ...base, candidate_observation: { ...base.candidate_observation, state: 'not_observed' } })).toContain('Fila Ready vazia');
  });
});
