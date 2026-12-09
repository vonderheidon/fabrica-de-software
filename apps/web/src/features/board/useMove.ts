import { useCallback, useRef, useState } from 'react';
import type { IssueStatusAccepted, IssueStatusTarget } from '#contracts';
import { HttpError } from '../../api/http.js';
import { moveIssue } from '../../api/issues.js';
import { operatorErrorMessage } from '../../app/operator-language.js';
import { useToast } from '../../app/Toast.js';

export interface MoveTarget { projectId: string; issueId: string; issueVersion: string; reference: string; to: IssueStatusTarget }
type Toast = Parameters<ReturnType<typeof useToast>['show']>[0];

/** The toast of a move: `moved` only exists after the controller read the new Status back from GitHub. */
export function moveToast(target: Pick<MoveTarget, 'reference' | 'to'>, answer: IssueStatusAccepted): Toast {
  if (answer.result === 'moved') return { tone: 'success', title: `${target.reference} movida para ${target.to}`, detail: 'O GitHub confirmou o novo Status.' };
  return { tone: 'attention', title: `Não foi possível mover ${target.reference}`,
    detail: answer.message ?? (answer.code ? operatorErrorMessage(answer.code, '') : 'O GitHub não confirmou o novo Status.') };
}

/**
 * Dragging a card between Backlog and Ready. The card stays where it is, showing "Conferindo no GitHub…" (`pending`), until the controller
 * answers; `onDone` then reads the Board again and only then does the card change column. One move per issue at a time.
 */
export function useMove(onDone: () => void) {
  const toast = useToast();
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const active = useRef(new Set<string>());
  const run = useCallback(async (target: MoveTarget): Promise<void> => {
    if (active.current.has(target.issueId)) return;
    active.current.add(target.issueId); setPending(new Set(active.current));
    try {
      toast.show(moveToast(target, await moveIssue(target.projectId, target.issueId, target.to, target.issueVersion, crypto.randomUUID())));
    } catch (error: unknown) {
      toast.show({ tone: 'attention', title: `Não foi possível mover ${target.reference}`,
        detail: error instanceof HttpError ? error.message : 'O controlador não confirmou o movimento. Confira o Quadro antes de tentar de novo.' });
    } finally {
      active.current.delete(target.issueId); setPending(new Set(active.current));
      window.dispatchEvent(new Event('factory-controller-resync'));
      onDone();
    }
  }, [onDone, toast]);
  return { pending, run };
}
