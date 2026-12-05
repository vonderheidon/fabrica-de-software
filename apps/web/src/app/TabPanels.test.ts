// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { TabPanels, type TabPanel } from './TabPanels.js';

let root: Root;
let container: HTMLDivElement;
beforeEach(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; container = document.createElement('div'); document.body.append(container); root = createRoot(container); });
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); });

const panels = (extra: Partial<TabPanel>[] = []): TabPanel[] => [
  { id: 'a', label: 'Alfa', content: createElement('p', null, 'conteúdo alfa'), ...extra[0] },
  { id: 'b', label: 'Beta', content: createElement('p', null, 'conteúdo beta'), ...extra[1] },
  { id: 'c', label: 'Gama', content: createElement('p', null, 'conteúdo gama'), ...extra[2] },
];
const render = (tabs: TabPanel[]) => act(async () => root.render(createElement(TabPanels, { label: 'Seções', tabs })));
const tabs = () => [...container.querySelectorAll<HTMLElement>('[role="tab"]')];
const panelOf = (tab: HTMLElement) => document.getElementById(tab.getAttribute('aria-controls')!)!;

it('shows only the selected panel and keeps the others mounted but hidden', async () => {
  await render(panels());
  expect(container.querySelector('[role="tablist"]')?.getAttribute('aria-label')).toBe('Seções');
  expect(tabs().map(tab => tab.textContent)).toEqual(['Alfa', 'Beta', 'Gama']);
  expect(tabs().map(tab => tab.getAttribute('aria-selected'))).toEqual(['true', 'false', 'false']);
  expect(tabs().map(tab => panelOf(tab).hidden)).toEqual([false, true, true]);
  expect(panelOf(tabs()[1]!).textContent).toBe('conteúdo beta');
  await act(async () => tabs()[1]!.click());
  expect(tabs().map(tab => tab.getAttribute('aria-selected'))).toEqual(['false', 'true', 'false']);
  expect(tabs().map(tab => panelOf(tab).hidden)).toEqual([true, false, true]);
});

it('moves with arrow keys, Home and End, wrapping around', async () => {
  await render(panels());
  const key = async (name: string) => act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true })); });
  tabs()[0]!.focus();
  await key('ArrowRight'); expect(tabs()[1]!.getAttribute('aria-selected')).toBe('true'); expect(document.activeElement).toBe(tabs()[1]);
  await key('End'); expect(tabs()[2]!.getAttribute('aria-selected')).toBe('true');
  await key('ArrowRight'); expect(tabs()[0]!.getAttribute('aria-selected')).toBe('true');
  await key('ArrowLeft'); expect(tabs()[2]!.getAttribute('aria-selected')).toBe('true');
  await key('Home'); expect(tabs()[0]!.getAttribute('aria-selected')).toBe('true');
});

it('omits hidden tabs and falls back to the first when the selected tab disappears', async () => {
  await render(panels());
  await act(async () => tabs()[2]!.click());
  await render(panels([{}, {}, { hidden: true }]));
  expect(tabs().map(tab => tab.textContent)).toEqual(['Alfa', 'Beta']);
  expect(tabs()[0]!.getAttribute('aria-selected')).toBe('true');
  expect(container.textContent).not.toContain('conteúdo gama');
});

it('announces a tab note to assistive technology and marks the tab', async () => {
  await render(panels([{}, { note: 'alterações não salvas' }]));
  const beta = tabs()[1]!;
  expect(beta.getAttribute('data-note')).toBe('true');
  expect(beta.querySelector('.tab-note-text')?.textContent).toBe('alterações não salvas');
  expect(tabs()[0]!.hasAttribute('data-note')).toBe(false);
});
