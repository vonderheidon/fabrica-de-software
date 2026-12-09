import type { PresenceAnnouncement } from './controller-events.js';

/** The screen of this tab, announced to the controller on the event stream so that it syncs the Board only while someone looks at it. */
type Listener = () => void;
let announcement: PresenceAnnouncement = { view: 'other', projectId: null, visible: typeof document === 'undefined' || document.visibilityState !== 'hidden' };
const listeners = new Set<Listener>();

function replace(next: PresenceAnnouncement): void {
  if (next.view === announcement.view && next.projectId === announcement.projectId && next.visible === announcement.visible) return;
  announcement = next;
  for (const listener of [...listeners]) listener();
}

export function currentPresence(): PresenceAnnouncement { return announcement; }

/** Sets the screen of the tab. Leaving the screen announces `other`, so the owner calls this again with its own cleanup. */
export function announceScreen(view: PresenceAnnouncement['view'], projectId: string | null = null): void {
  replace({ ...announcement, view, projectId: view === 'board' ? projectId : null });
}

export function onPresenceChange(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => replace({ ...announcement, visible: document.visibilityState !== 'hidden' }));
}
