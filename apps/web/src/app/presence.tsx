import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import type { PresenceAnnouncement } from './controller-events.js';

type Listener = () => void;

/** The screen of this tab, announced to the controller on the event stream so that it syncs the Board only while someone looks at it. */
export interface PresenceStore {
  current(): PresenceAnnouncement;
  /** Sets the screen of the tab. Leaving the screen announces `other`, so the owner announces again in its own cleanup. */
  announce(view: PresenceAnnouncement['view'], projectId?: string | null): void;
  setVisible(visible: boolean): void;
  subscribe(listener: Listener): () => void;
}

export function createPresenceStore(visible = true): PresenceStore {
  let announcement: PresenceAnnouncement = { view: 'other', projectId: null, visible };
  const listeners = new Set<Listener>();
  function replace(next: PresenceAnnouncement): void {
    if (next.view === announcement.view && next.projectId === announcement.projectId && next.visible === announcement.visible) return;
    announcement = next;
    for (const listener of [...listeners]) listener();
  }
  return {
    current: () => announcement,
    announce: (view, projectId = null) => replace({ ...announcement, view, projectId: view === 'board' ? projectId : null }),
    setVisible: visible => replace({ ...announcement, visible }),
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}

const PresenceContext = createContext<PresenceStore | null>(null);

export function usePresence(): PresenceStore {
  const store = useContext(PresenceContext);
  if (!store) throw new Error('usePresence requires a PresenceProvider.');
  return store;
}

/** Owns the presence of the tab: follows the visibility of the page while mounted. `store` is for tests that need to observe it. */
export function PresenceProvider({ children, store }: { children?: ReactNode; store?: PresenceStore }) {
  const [owned] = useState(() => store ?? createPresenceStore(document.visibilityState !== 'hidden'));
  useEffect(() => {
    const follow = (): void => owned.setVisible(document.visibilityState !== 'hidden');
    follow();
    document.addEventListener('visibilitychange', follow);
    return () => document.removeEventListener('visibilitychange', follow);
  }, [owned]);
  return <PresenceContext.Provider value={owned}>{children}</PresenceContext.Provider>;
}

/** Announces the screen while the component is mounted, and `other` when it leaves. `null`: this screen announces itself elsewhere. */
export function useAnnounceScreen(view: PresenceAnnouncement['view'] | null, projectId: string | null = null): void {
  const store = usePresence();
  useEffect(() => {
    if (view === null) return;
    store.announce(view, projectId);
    return () => store.announce('other');
  }, [store, view, projectId]);
}
