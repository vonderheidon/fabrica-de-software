import { useCallback, useRef, useState } from 'react';
import { HttpError } from '../../api/http.js';
import { useToast } from '../../app/Toast.js';
import type { ToastInput } from '../../app/toast-state.js';

/** The toast when the controller did not answer the command: its own message when it refused, `fallback` when it was not reached. */
export function unconfirmedToast(title: string, error: unknown, fallback: string): ToastInput {
  return { tone: 'attention', title, detail: error instanceof HttpError ? error.message : fallback };
}

/**
 * An operator command on an issue (Executar, the drag between Backlog and Ready) with the toast of what it concluded. One command per issue
 * at a time (`pending`); `onDone` runs after the answer so the caller reads the new state, and every other screen is told to read again.
 */
export function useIssueCommand<Target extends { issueId: string }>(onDone: () => void, command: {
  /** Sends the command and answers with the toast of what the controller concluded. */
  send(target: Target): Promise<ToastInput>;
  /** The toast when the controller did not answer. */
  unconfirmed(target: Target, error: unknown): ToastInput;
}) {
  const toast = useToast();
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const active = useRef(new Set<string>());
  const { send, unconfirmed } = command;
  const run = useCallback(async (target: Target): Promise<void> => {
    if (active.current.has(target.issueId)) return;
    active.current.add(target.issueId); setPending(new Set(active.current));
    try {
      toast.show(await send(target));
    } catch (error: unknown) {
      toast.show(unconfirmed(target, error));
    } finally {
      active.current.delete(target.issueId); setPending(new Set(active.current));
      window.dispatchEvent(new Event('factory-controller-resync'));
      onDone();
    }
  }, [onDone, send, toast, unconfirmed]);
  return { pending, run };
}
