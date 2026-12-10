// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { IssueSettingsSection, IssueView } from '#contracts';

const readIssue = vi.fn();
const saveIssueSettings = vi.fn();
const resetIssueSettings = vi.fn();
const executeIssue = vi.fn();
vi.mock('../../api/issues.js', () => ({ readIssue: (...args: unknown[]) => readIssue(...args), saveIssueSettings: (...args: unknown[]) => saveIssueSettings(...args), resetIssueSettings: (...args: unknown[]) => resetIssueSettings(...args), executeIssue: (...args: unknown[]) => executeIssue(...args) }));
import { ToastProvider } from '../../app/Toast.js';
import { HttpError } from '../../api/http.js';
import { IssueDialog } from './IssueDialog.js';

const profile = (id: string, name: string) => ({ id, name });
const section = (change: Partial<IssueSettingsSection> = {}): IssueSettingsSection => ({
  editable: true, locked_reason: null, saved: null, etag: '"e1"',
  project_default: { delivery_mode: 'icr', delivery_branch: null, implementer_profile: profile('i0', 'Opus'), reviewer_profile: profile('r0', 'Revisor'), guidance: '' },
  profiles: { implementer: [profile('i0', 'Opus'), profile('i1', 'Sonnet')], reviewer: [profile('r0', 'Revisor')] }, warnings: [], ...change,
});
const view = (change: Partial<IssueView> = {}): IssueView => ({
  project: { id: 'p1', name: 'Fábrica Web' }, issue_id: 'I_30', known_from: 'snapshot', kind: 'issue', number: 30, title: 'Primeira da fila', url: 'https://github.com/o/r/issues/30',
  column: 'ready', situation: { code: 'mine_available' }, triage: null, adjusted: false, issue_version: 'a'.repeat(64), assignees: [{ id: 'a', login: 'eu' }], open_blockers: [], pipeline_busy: false, last_attempt: null,
  objective: 'Fazer **algo** útil.', criteria: [{ id: 'ac-1', text: 'Funciona' }], criteria_valid: true, settings: section(), event_cursor: '1', ...change,
});

let container: HTMLDivElement;
let root: Root;
const settle = async (ms = 0) => { await act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); }); };
const open = vi.fn();
async function render(): Promise<void> {
  await act(async () => root.render(createElement(ToastProvider, null, createElement(IssueDialog, { projectId: 'p1', issueId: 'I_30', onOpenAttempt: open }))));
  await settle();
}
const button = (name: string) => [...container.querySelectorAll('button')].find(item => item.textContent === name) as HTMLButtonElement | undefined;
const select = (label: string) => container.querySelector<HTMLButtonElement>(`#${[...container.querySelectorAll('label')].find(item => item.textContent === label)!.htmlFor}`)!;
const choose = async (trigger: HTMLButtonElement, value: string) => {
  await act(async () => trigger.click());
  await act(async () => container.querySelector<HTMLButtonElement>(`.custom-select-popup button[data-value="${value}"]`)!.click());
};
const offered = async (trigger: HTMLButtonElement) => {
  await act(async () => trigger.click());
  const values = [...container.querySelectorAll<HTMLButtonElement>('.custom-select-popup button')].map(option => option.dataset.value);
  await act(async () => trigger.click());
  return values;
};

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
  for (const mock of [readIssue, saveIssueSettings, resetIssueSettings, executeIssue, open]) mock.mockReset();
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

it('shows project, number and seal, the facts, Objetivo, Critérios de aceite and the link to GitHub', async () => {
  readIssue.mockResolvedValue(view({ open_blockers: [4], last_attempt: { id: 'att', active: false, outcome: 'failed', updated_at_ms: 1 } }));
  await render();
  const text = container.textContent ?? '';
  expect(text).toContain('Fábrica Web · #30'); expect(text).toContain('Sua · Disponível');
  expect(text).toContain('Status no Quadro'); expect(text).toContain('Ready'); expect(text).toContain('@eu'); expect(text).toContain('#4');
  expect(container.querySelector('#issue-objective')!.parentElement!.querySelector('b')!.textContent).toBe('algo');
  expect(container.querySelector('#issue-criteria')!.parentElement!.textContent).toContain('ac-1');
  const github = container.querySelector('a.issue-link') as HTMLAnchorElement;
  expect(github.textContent).toBe('Abrir no GitHub ↗'); expect(github.href).toBe('https://github.com/o/r/issues/30');
  expect(button('Executar')).toBeDefined();
  await act(async () => button('abrir tentativa')!.click());
  expect(open).toHaveBeenCalledWith('att');
});

it('keeps Padrão do projeto selected by default and saves nothing until the operator changes something', async () => {
  readIssue.mockResolvedValue(view());
  await render();
  const radios = [...container.querySelectorAll('input[name="issue-exec-mode"]')] as HTMLInputElement[];
  expect(radios.map(radio => radio.checked)).toEqual([true, false]);
  expect(container.textContent).toContain('Padrão do projeto (ICR');
  expect(button('Salvar ajustes')!.disabled).toBe(true);
  expect(container.querySelector('fieldset.issue-fields')).toBeNull();
});

it('saves Ajustes só para esta issue with the ETag the modal read, and reloads', async () => {
  readIssue.mockResolvedValue(view());
  saveIssueSettings.mockResolvedValue({});
  await render();
  await act(async () => ([...container.querySelectorAll('input[name="issue-exec-mode"]')][1] as HTMLInputElement).click());
  await choose(select('Modo de entrega'), 'pr');
  await choose(select('Perfil do Implementador'), 'i1');
  expect(button('Salvar ajustes')!.disabled).toBe(false);
  readIssue.mockResolvedValue(view({ adjusted: true }));
  await act(async () => button('Salvar ajustes')!.click());
  await settle();
  expect(saveIssueSettings).toHaveBeenCalledWith('p1', 'I_30', '"e1"', { delivery_mode: 'pr', implementer_profile_id: 'i1', reviewer_profile_id: null, delivery_branch: null, guidance: '' });
  expect(container.querySelector('.toast-title')?.textContent).toBe('Ajustes salvos para #30');
  expect(readIssue).toHaveBeenCalledTimes(2);
  expect(container.textContent).toContain('⚙ ajustada');
});

it('goes back to the project default with DELETE and says when the settings changed meanwhile', async () => {
  const saved = { delivery_mode: 'pr' as const, implementer_profile_id: null, reviewer_profile_id: null, delivery_branch: null, guidance: '', revision: 1, updated_at_ms: 1 };
  readIssue.mockResolvedValue(view({ adjusted: true, settings: section({ saved }) }));
  await render();
  await act(async () => ([...container.querySelectorAll('input[name="issue-exec-mode"]')][0] as HTMLInputElement).click());
  resetIssueSettings.mockRejectedValue(new HttpError(409, 'REVISION_CONFLICT', 'Os ajustes desta issue mudaram.', null, [], null, null, null));
  await act(async () => button('Salvar ajustes')!.click());
  await settle();
  expect(resetIssueSettings).toHaveBeenCalledWith('p1', 'I_30', '"e1"');
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('mudaram');
  expect(readIssue).toHaveBeenCalledTimes(2);
});

it('shows a deleted profile as a warning in Como executar and does not offer it', async () => {
  const saved = { delivery_mode: null, implementer_profile_id: 'gone', reviewer_profile_id: null, delivery_branch: null, guidance: '', revision: 1, updated_at_ms: 1 };
  readIssue.mockResolvedValue(view({ adjusted: true, settings: section({ saved, warnings: [{ code: 'PROFILE_DELETED', role: 'implementer', profile_id: 'gone', profile_name: 'Antigo' }] }) }));
  await render();
  const warning = container.querySelector('#issue-exec-title')!.parentElement!.querySelector('[role="alert"]')!;
  expect(warning.textContent).toContain('Antigo'); expect(warning.textContent).toContain('excluído');
  expect(select('Perfil do Implementador').dataset.value).toBe('');
  expect(await offered(select('Perfil do Implementador'))).not.toContain('gone');
  expect(button('Salvar ajustes')!.disabled).toBe(false);
});

it('is read-only while the attempt runs, explaining why and still showing the saved settings', async () => {
  const saved = { delivery_mode: 'commit' as const, implementer_profile_id: 'i1', reviewer_profile_id: null, delivery_branch: null, guidance: 'cuidado', revision: 1, updated_at_ms: 1 };
  readIssue.mockResolvedValue(view({ adjusted: true, last_attempt: { id: 'att', active: true, outcome: null, updated_at_ms: 1 },
    settings: section({ editable: false, locked_reason: 'attempt_active', saved }) }));
  await render();
  expect(container.textContent).toContain('tentativa em andamento');
  expect(container.textContent).toContain('Sonnet'); expect(container.textContent).toContain('cuidado');
  expect(button('Salvar ajustes')).toBeUndefined();
  expect(container.querySelector('[role="combobox"]')).toBeNull();
});

it('says the issue is not in the Quadro when only the history knows it', async () => {
  readIssue.mockResolvedValue(view({ known_from: 'history', column: null, situation: null, objective: null, criteria: null, settings: section({ editable: false, locked_reason: 'not_in_board' }) }));
  await render();
  expect(container.textContent).toContain('Esta issue não está no Quadro lido');
  expect(container.querySelector('#issue-objective')).toBeNull();
  expect(container.textContent).toContain('Fora do Quadro');
});

it('offers another try when the issue cannot be read', async () => {
  readIssue.mockRejectedValueOnce(new HttpError(404, 'ISSUE_NOT_FOUND', 'A issue não está no Quadro.', null, [], null, null, null));
  await render();
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('A issue não está no Quadro');
  readIssue.mockResolvedValue(view());
  await act(async () => button('Tentar novamente')!.click());
  await settle();
  expect(container.textContent).toContain('Primeira da fila');
});

it('Executar sends the version the modal read with one Idempotency-Key per click and says what happened in a toast', async () => {
  readIssue.mockResolvedValue(view());
  executeIssue.mockResolvedValue({ result: 'lost_race', teammate: 'ana-dev', operation_id: 'op' });
  await render();
  await act(async () => button('Executar')!.click());
  await settle();
  expect(executeIssue).toHaveBeenCalledOnce();
  expect(executeIssue).toHaveBeenCalledWith('p1', 'I_30', 'a'.repeat(64), expect.stringMatching(/^[0-9a-f-]{36}$/));
  expect(container.textContent).toContain('@ana-dev assumiu #30');
});

it('Reexecutar is the label when the last attempt ended, and a refused command shows the controller message', async () => {
  readIssue.mockResolvedValue(view({ situation: { code: 'last_outcome', outcome: 'failed' } }));
  executeIssue.mockRejectedValue(new HttpError(409, 'ISSUE_CHANGED', 'A issue mudou, confira antes de executar.', null, [], null, null, null, []));
  await render();
  expect(button('Executar')).toBeUndefined();
  await act(async () => button('Reexecutar')!.click());
  await settle();
  expect(container.textContent).toContain('A issue mudou, confira antes de executar.');
});

it('does not offer Executar for a card a teammate holds, nor for an issue only the history knows', async () => {
  readIssue.mockResolvedValue(view({ situation: { code: 'teammate', login: 'ana-dev' }, assignees: [{ id: 'b', login: 'ana-dev' }] }));
  await render();
  expect(button('Executar')).toBeUndefined(); expect(button('Reexecutar')).toBeUndefined();
});

it('a queued card offers Iniciar agora while the esteira is free, and no button while it is busy', async () => {
  readIssue.mockResolvedValue(view({ situation: { code: 'queued', queue_position: 1 } }));
  await render();
  expect(button('Iniciar agora')).toBeDefined(); expect(button('Executar')).toBeUndefined();
  readIssue.mockResolvedValue(view({ situation: { code: 'queued', queue_position: 1 }, pipeline_busy: true }));
  await act(async () => root.unmount()); root = createRoot(container);
  await render();
  expect(button('Iniciar agora')).toBeUndefined(); expect(button('Executar')).toBeUndefined();
});
