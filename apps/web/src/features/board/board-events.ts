import { useEffect } from 'react';

/** A burst of events (a sync emits several) becomes one read of the snapshot in memory. */
const EVENT_COALESCE_MS = 250;

/** Whether a controller event changes what the Quadro of the project (or one of its issues) shows. A resync signal carries no event and always does. */
export function boardEventMatches(detail: unknown, projectId: string): boolean {
  const notice = detail as { event_type?: string; project_id?: string; entity?: { type?: string; id?: string } } | undefined;
  if (!notice?.event_type) return true;
  // `board.updated` follows the snapshot; `issue.settings-updated` the seal ⚙ ajustada of the project's issues.
  if (notice.event_type === 'board.updated' || notice.event_type === 'issue.settings-updated') return notice.project_id === projectId || notice.entity?.id === projectId;
  // The esteira and the active attempt are part of the header.
  return notice.event_type === 'queue.updated' || notice.entity?.type === 'attempt' || notice.entity?.type === 'queue';
}

/** Calls `onChange`, coalesced, whenever the controller says the Quadro of the project changed or a screen asks everyone to read again. */
export function useBoardEvents(projectId: string | null, onChange: () => void): void {
  useEffect(() => {
    if (!projectId) return;
    let timer: number | undefined;
    const onSignal = (event: Event): void => {
      if (event.type === 'factory-controller-event' && !boardEventMatches((event as CustomEvent).detail, projectId)) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(onChange, EVENT_COALESCE_MS);
    };
    window.addEventListener('factory-controller-event', onSignal);
    window.addEventListener('factory-controller-resync', onSignal);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('factory-controller-event', onSignal);
      window.removeEventListener('factory-controller-resync', onSignal);
    };
  }, [projectId, onChange]);
}
