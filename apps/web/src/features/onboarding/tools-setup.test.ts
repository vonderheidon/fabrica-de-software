// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ToolOptions } from '#contracts';
import { ToolsSetupPanel, ToolsUnavailableNotice } from './ToolsSetupPanel.js';

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('../../api/http.js', async original => ({ ...await original<typeof import('../../api/http.js')>(), requestJson: request }));

let options: ToolOptions;
let payload: unknown;
let root: Root;
let container: HTMLDivElement;

async function mount(props: Parameters<typeof ToolsSetupPanel>[0] = {}) {
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
  await act(async () => root.render(createElement(ToolsSetupPanel, props)));
}
function tool(name: string) {
  const item = [...container.querySelectorAll('.tool-summary')].find(entry => entry.querySelector('b')?.textContent?.startsWith(name));
  expect(item, name).toBeDefined();
  return item!.textContent ?? '';
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  options = {
    tools: {
      git: { state: 'observed', version: '2.45.1', diagnostic: null },
      gh: { state: 'observed', version: '2.50.0', diagnostic: null },
      omp: { state: 'unavailable', version: null, diagnostic: 'TOOL_NOT_FOUND' },
      maestri: { state: 'observed', version: '1.2.3', diagnostic: null },
    },
    maestri_connection: { state: 'unavailable', diagnostic: 'MAESTRI_CONTEXT_UNAVAILABLE' },
    skills: { state: 'complete', list_version: 1, missing: [], recovery: null },
    observed_at_ms: 1,
  };
  payload = options;
  request.mockImplementation(async (url: string) => {
    if (url === '/api/v1/settings/tool-options') return structuredClone(payload);
    throw new Error('Unexpected read');
  });
});
afterEach(async () => {
  if (root) await act(async () => root.unmount());
  document.body.replaceChildren(); request.mockReset(); vi.unstubAllGlobals();
});

it('shows state and version of each tool and the Maestri connection', async () => {
  await mount();
  expect(tool('Git')).toContain('Disponível');
  expect(tool('Git')).toContain('2.45.1');
  expect(tool('GitHub CLI')).toContain('2.50.0');
  expect(tool('Maestri')).toContain('1.2.3');
  expect(tool('OMP')).toContain('Não disponível');
  expect(tool('OMP')).toContain('TOOL_NOT_FOUND');
  expect(container.textContent).toContain('Sem conexão');
  expect(container.textContent).toContain('MAESTRI_CONTEXT_UNAVAILABLE');
});

it('maps every Maestri connection state', async () => {
  options.maestri_connection = { state: 'connected', diagnostic: null };
  await mount();
  expect(container.textContent).toContain('Conectado');
  await act(async () => root.unmount());
  options.maestri_connection = { state: 'not_checked', diagnostic: null };
  payload = options;
  await mount();
  expect(container.textContent).toContain('Não verificada');
});

it('is read-only: the only control is Atualizar, which re-reads the observation', async () => {
  await mount();
  expect(container.querySelectorAll('input, select, textarea, [role="combobox"]')).toHaveLength(0);
  const buttons = [...container.querySelectorAll('button')];
  expect(buttons.map(button => button.textContent)).toEqual(['Atualizar']);
  expect(request).toHaveBeenCalledTimes(1);
  payload = { ...options, tools: { ...options.tools, omp: { state: 'observed', version: '9.9.9', diagnostic: null } } };
  await act(async () => buttons[0]!.click());
  expect(request).toHaveBeenCalledTimes(2);
  expect(tool('OMP')).toContain('Disponível');
  expect(tool('OMP')).toContain('9.9.9');
});

it('shows an error for an invalid payload and keeps no stale observation', async () => {
  payload = { tools: {} };
  await mount();
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('Não foi possível ler as ferramentas');
  expect(container.querySelector('.tool-summary [class="tool-path"]')).toBeNull();
  expect(container.textContent).not.toContain('Disponível');
});

it('wizard notice names the unavailable tools and renders nothing when all are available', async () => {
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
  await act(async () => root.render(createElement(ToolsUnavailableNotice, { observation: options })));
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('OMP');
  expect(container.querySelector('[role="alert"]')?.textContent).not.toContain('Git,');
  const allAvailable = { ...options, tools: { ...options.tools, omp: { state: 'observed', version: '1.0.0', diagnostic: null } } } as ToolOptions;
  await act(async () => root.render(createElement(ToolsUnavailableNotice, { observation: allAvailable })));
  expect(container.querySelector('[role="alert"]')).toBeNull();
});

it('quiet mode lists versions on one line each and raises no alert while everything is available', async () => {
  options.tools.omp = { state: 'observed', version: '3.0.0', diagnostic: null };
  options.maestri_connection = { state: 'connected', diagnostic: null };
  payload = options;
  const problems: boolean[] = [];
  await mount({ quiet: true, onProblemChange: value => problems.push(value) });
  const lines = [...container.querySelectorAll('.tool-line')].map(item => item.textContent);
  expect(lines).toEqual(['Git 2.45.1', 'GitHub CLI (gh) 2.50.0', 'OMP 3.0.0', 'Maestri 1.2.3', 'Conexão com o Maestri: Conectado']);
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(container.querySelector('.tool-summary')).toBeNull();
  expect(container.textContent).not.toContain('As ferramentas ficam em locais fixos');
  expect(problems.at(-1)).toBe(false);
});

it('quiet mode alerts only about what is unavailable and reports the problem', async () => {
  const problems: boolean[] = [];
  await mount({ quiet: true, onProblemChange: value => problems.push(value) });
  const alert = container.querySelector('[role="alert"]')?.textContent ?? '';
  expect(alert).toContain('OMP');
  expect(alert).toContain('TOOL_NOT_FOUND');
  expect(alert).toContain('Maestri');
  expect(alert).toContain('MAESTRI_CONTEXT_UNAVAILABLE');
  expect(alert).not.toContain('Git');
  expect(problems.at(-1)).toBe(true);
});

it('AC-4: names the missing required skills and how to fix them, in both layouts', async () => {
  options.skills = { state: 'missing', list_version: 1, missing: ['tdd', 'wayfinder'], recovery: 'Reinicie a Fábrica digitando fabrica no Terminal-âncora.' };
  payload = options;
  for (const quiet of [false, true]) {
    const problems: boolean[] = [];
    await mount({ quiet, onProblemChange: value => problems.push(value) });
    const alert = [...container.querySelectorAll('[role="alert"]')].map(item => item.textContent).join(' ');
    expect(alert).toContain('tdd, wayfinder');
    expect(alert).toContain('Reinicie a Fábrica digitando fabrica no Terminal-âncora.');
    await act(async () => root.unmount()); container.remove();
  }
});

it('AC-5: shows nothing about skills while every required skill is present', async () => {
  await mount();
  expect(container.textContent).not.toContain('Skills obrigatórias');
});
