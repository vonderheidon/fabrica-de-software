import { describe, expect, it } from 'vitest';
import type { IssueObservation } from '../github/index.js';
import type { Mapping } from './context.js';
import { factsOfObservation, isEligible, isSpecWithoutTickets, readCriteria } from './issue-facts.js';

const mapping = { id: 'PVT_1', status_field_id: 'STATUS' } as Mapping;
const account = { id: 'U_1', login: 'operator' };
const repository = { id: 'R_1', name: 'repo', owner: account, url: 'https://github.com/operator/repo', defaultBranch: 'main', isPrivate: true, isArchived: false };
const observation = (subIssues?: { total: number; completed: number }): IssueObservation => ({ identity: account, project: null, issue: { id: 'I_1', number: 1, url: 'https://x/1', title: 'Spec',
  body: 'Sem critérios.', agentBrief: '## Agent Brief\n\n**Summary:** Fazer.\n\n**Acceptance criteria:**\n- [ ] Resultado observável', state: 'OPEN', repository, assignees: [account], labels: ['ready-for-agent'], blockers: [],
  memberships: [{ itemId: 'ITEM_1', projectId: 'PVT_1', archived: false, statusValues: [{ fieldId: 'STATUS', optionId: 'READY', name: 'Ready' }] }], ...(subIssues ? { subIssues } : {}) } });
const rule = { repositoryId: 'R_1', accountId: 'U_1' };

describe('Spec sem tickets', () => {
  it('AC-1: recognized by the Spec: title, with no sub-issues and not a ticket of a Spec, whatever its labels', () => {
    const facts = { subIssues: null, parentTitle: null };
    expect(isSpecWithoutTickets({ ...facts, title: 'Spec: Guia e Quadro' })).toBe(true);
    expect(isSpecWithoutTickets({ ...facts, title: '  SPEC : maiúsculas' })).toBe(true);
    expect(isSpecWithoutTickets({ ...facts, title: 'Especificação: outra coisa' })).toBe(false);
    expect(isSpecWithoutTickets({ ...facts, title: 'Corrigir a Spec: tela' })).toBe(false);
    expect(isSpecWithoutTickets({ ...facts, title: null })).toBe(false);
    expect(isSpecWithoutTickets({ title: 'Spec: filha de Spec', subIssues: null, parentTitle: 'Spec: principal' })).toBe(false);
    expect(isSpecWithoutTickets({ title: 'Spec: de um mapa', subIssues: null, parentTitle: 'Mapa: correções' })).toBe(true);
    expect(isSpecWithoutTickets({ title: 'Spec: com tickets', subIssues: { total: 2, completed: 0 }, parentTitle: null })).toBe(false);
  });

  it('AC-1: the fresh read of a Spec: issue without tickets refuses it, with ready-for-agent and valid criteria', () => {
    const titled = observation();
    titled.issue.title = 'Spec: ainda sem tickets';
    const facts = factsOfObservation(titled, mapping);
    expect(isEligible(facts, rule, true)).toBe(false);
  });

  it('AC-1: the fresh read of a Spec: issue that is a sub-issue of a Spec is a ticket and stays eligible', () => {
    const child = observation();
    child.issue.title = 'Spec: filha de outra issue';
    child.issue.parentNumber = 9;
    child.issue.parentTitle = 'Spec: principal';
    expect(isEligible(factsOfObservation(child, mapping), rule, true)).toBe(true);
  });
});

describe('a Spec is not eligible for the pipeline', () => {
  it('AC-2: the fresh read of an issue that gained sub-issues refuses it, with ready-for-agent and valid criteria', () => {
    const plain = factsOfObservation(observation(), mapping);
    expect(isEligible(plain, rule, readCriteria(plain).executable)).toBe(true);
    const spec = factsOfObservation(observation({ total: 3, completed: 0 }), mapping);
    expect(readCriteria(spec).executable).toBe(true);
    expect(isEligible(spec, rule, true)).toBe(false);
  });
});
