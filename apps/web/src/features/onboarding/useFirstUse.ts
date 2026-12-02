import { useCallback, useEffect, useRef, useState } from 'react';
import type { FirstUseView } from '#contracts';
import { HttpError, requestJson } from '../../api/http.js';

export type FirstUseController = {
  /** What the controller keeps, `null` until the first read. The page keeps nothing of its own: a reload resumes from here. */
  view: FirstUseView | null;
  error: string | null;
  refresh: () => Promise<void>;
};

const pollMs = 3000;

/** Reads the first-use step from the controller and follows it until both logins are done. */
export function useFirstUse(): FirstUseController {
  const [view, setView] = useState<FirstUseView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const sequenceRef = useRef(0);

  const refresh = useCallback(async (): Promise<void> => {
    const sequence = ++sequenceRef.current;
    try {
      const next = await requestJson<FirstUseView>('/api/v1/first-use');
      if (sequence !== sequenceRef.current) return;
      setView(next);
      setError(null);
    } catch (failure) {
      if (sequence !== sequenceRef.current) return;
      setError(failure instanceof HttpError ? failure.message : 'Não foi possível consultar o primeiro uso no controlador.');
    }
  }, []);

  // Once both logins are done the assistant is gone for good: nothing keeps asking.
  const done = view !== null && view.step === null;
  useEffect(() => {
    if (done) return undefined;
    void refresh();
    const interval = window.setInterval(() => void refresh(), pollMs);
    const onEvent = (event: Event): void => {
      if ((event as CustomEvent<{ event_type?: string }>).detail?.event_type === 'settings.updated') void refresh();
    };
    const onResync = (): void => void refresh();
    window.addEventListener('factory-controller-event', onEvent);
    window.addEventListener('factory-controller-resync', onResync);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener('factory-controller-event', onEvent);
      window.removeEventListener('factory-controller-resync', onResync);
      sequenceRef.current += 1;
    };
  }, [done, refresh]);

  return { view, error, refresh };
}
