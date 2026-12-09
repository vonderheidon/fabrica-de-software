import { useCallback, useEffect, useState } from 'react';
import type { BoardView } from '#contracts';
import { HttpError, requestJson } from '../../api/http.js';
import { useAppliedObservation } from '../../app/applied-observations.js';
import { useToast } from '../../app/Toast.js';
import { useBoardEvents } from './board-events.js';

const DONE_PAGE = '20';

type Loaded = { projectId: string; view: BoardView } | null;
export type BoardLoad = { view: BoardView | null; loading: boolean; error: string | null; syncing: boolean; blockedUntilMs: number | null };

/** The Quadro of one project: reads the controller's snapshot (never GitHub), refreshes silently on `board.updated`, and `sync` asks for a new read. */
export function useBoard(projectId: string | null, doneExpanded: boolean) {
  const toast = useToast();
  const [loaded, setLoaded] = useState<Loaded>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(projectId !== null);
  const [syncing, setSyncing] = useState(false);
  const [blockedUntilMs, setBlockedUntilMs] = useState<number | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const reload = useCallback(() => setReloadKey(value => value + 1), []);
  const view = loaded && loaded.projectId === projectId ? loaded.view : null;
  useAppliedObservation(projectId !== null, loading, error !== null && view === null, loaded);

  useEffect(() => {
    if (!projectId) { setLoaded(null); setLoading(false); setError(null); return; }
    let active = true;
    const controller = new AbortController();
    setLoading(true);
    const query = doneExpanded ? `?done=${DONE_PAGE}` : '';
    requestJson<BoardView>(`/api/v1/projects/${encodeURIComponent(projectId)}/board${query}`, { signal: controller.signal }).then(next => {
      if (!active) return;
      setLoaded({ projectId, view: next });
      setError(null);
      setLoading(false);
    }).catch((failure: unknown) => {
      if (!active || (failure instanceof DOMException && failure.name === 'AbortError')) return;
      setError(failure instanceof HttpError ? failure.message : 'Não foi possível consultar o Quadro.');
      setLoading(false);
    });
    return () => { active = false; controller.abort(); };
  }, [projectId, doneExpanded, reloadKey]);

  useBoardEvents(projectId, reload);

  useEffect(() => { setBlockedUntilMs(null); }, [projectId]);

  /** `Sincronizar`: the controller drops its cache and reads GitHub again. A refusal by the rate limit keeps the cards and carries the unblock time. */
  const sync = useCallback(async (): Promise<void> => {
    if (!projectId || syncing) return;
    setSyncing(true);
    try {
      const next = await requestJson<BoardView>(`/api/v1/projects/${encodeURIComponent(projectId)}/board/sync${doneExpanded ? `?done=${DONE_PAGE}` : ''}`, { method: 'POST', body: '{}' });
      setLoaded({ projectId, view: next });
      setBlockedUntilMs(null);
      setError(null);
    } catch (failure: unknown) {
      const retryAt = failure instanceof HttpError && failure.code === 'GITHUB_RATE_LIMITED' ? failure.facts?.retry_at_ms : null;
      if (typeof retryAt === 'number') { setBlockedUntilMs(retryAt); reload(); }
      else toast.show({ tone: 'attention', title: 'Não foi possível sincronizar', detail: failure instanceof HttpError ? failure.message : 'O controlador não respondeu. Tente de novo.' });
    } finally {
      setSyncing(false);
    }
  }, [projectId, doneExpanded, reload, syncing, toast]);

  return { view, loading, error, syncing, blockedUntilMs, sync, reload };
}
