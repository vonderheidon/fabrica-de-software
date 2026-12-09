// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createPresenceStore, PresenceProvider, useAnnounceScreen, type PresenceStore } from './presence.js';

let root: Root;
let container: HTMLDivElement;
let store: PresenceStore;
const setVisibility = (state: 'visible' | 'hidden') => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
  document.dispatchEvent(new Event('visibilitychange'));
};
function Screen({ view, projectId }: { view: 'board' | 'main' | 'other' | null; projectId?: string }) { useAnnounceScreen(view, projectId ?? null); return null; }
const mount = (children: ReturnType<typeof createElement>) => act(async () => root.render(createElement(PresenceProvider, { store }, children)));
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  store = createPresenceStore();
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); setVisibility('visible'); vi.unstubAllGlobals(); });

it('announces the screen and its project while mounted, and `other` when it leaves', async () => {
  await mount(createElement(Screen, { view: 'board', projectId: 'p1' }));
  expect(store.current()).toEqual({ view: 'board', projectId: 'p1', visible: true });
  await mount(createElement(Screen, { view: 'main' }));
  expect(store.current()).toEqual({ view: 'main', projectId: null, visible: true });
  await mount(createElement(Screen, { view: null }));
  expect(store.current().view).toBe('other');
});

it('notifies subscribers only when what is announced changes', () => {
  const listener = vi.fn();
  const unsubscribe = store.subscribe(listener);
  store.announce('board', 'p1'); store.announce('board', 'p1');
  expect(listener).toHaveBeenCalledTimes(1);
  store.announce('other');
  expect(store.current()).toEqual({ view: 'other', projectId: null, visible: true });
  unsubscribe(); store.announce('main');
  expect(listener).toHaveBeenCalledTimes(2);
});

it('follows the visibility of the page only while the provider is mounted', async () => {
  await mount(createElement(Screen, { view: 'board', projectId: 'p1' }));
  setVisibility('hidden');
  expect(store.current().visible).toBe(false);
  setVisibility('visible');
  expect(store.current().visible).toBe(true);
  await act(async () => root.render(createElement('div')));
  setVisibility('hidden');
  expect(store.current().visible).toBe(true);
});
