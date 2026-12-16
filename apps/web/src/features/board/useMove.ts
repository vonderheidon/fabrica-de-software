import { useCallback, useEffect, useRef, useState } from 'react';
import type { BoardView, IssueReorderAccepted, IssueStatusAccepted, IssueStatusTarget } from '#contracts';
import { moveIssue, reorderIssue } from '../../api/issues.js';
import { commandErrorMessage } from '../../app/operator-language.js';
import { useToast } from '../../app/Toast.js';
import type { ToastInput } from '../../app/toast-state.js';
import type { PendingMove } from './board-model.js';
import { unconfirmedToast } from './useIssueCommand.js';

/** `position`: the index (from 0) the card is dropped at in the destination, counted over the cards it shows without the dragged one. `from` equal to the destination column is a reorder. */
export interface MoveTarget { projectId: string; issueId: string; issueVersion: string; reference: string; from: PendingMove['from']; to: IssueStatusTarget; position?: number }

/** The column a command target names. */
const columnOf = (to: IssueStatusTarget): PendingMove['to'] => to === 'Ready' ? 'ready' : to === 'Done' ? 'done' : 'backlog';

/** The controller's words when the Status reached the destination but the rest of the command did not (the Fila Ready, the position): the card is there, the move is not refused. */
const stoppedIn = (to: IssueStatusTarget): string => `A issue está em ${to}`;

/**
 * What the card does when the controller answered: `confirmed` stays in the destination; `partial` (in Ready, outside the Fila Ready) also stays, with
 * the controller's message; `refused` (lost race, issue changed, GitHub did not answer) goes back to the origin.
 */
export function moveOutcomeOf(target: Pick<MoveTarget, 'to'>, answer: IssueStatusAccepted | IssueReorderAccepted): 'confirmed' | 'partial' | 'refused' {
  if (answer.result === 'moved') return 'confirmed';
  return answer.result === 'failed' && answer.message?.startsWith(stoppedIn(target.to)) ? 'partial' : 'refused';
}

/** The toast of a reorder: `moved` only after GitHub answered with the new order. */
export function reorderToast(target: Pick<MoveTarget, 'reference' | 'to'>, answer: IssueReorderAccepted): ToastInput {
  if (answer.result === 'moved') return { tone: 'success', title: `${target.reference} reordenada em ${target.to}` };
  return { tone: 'attention', title: `Não foi possível reordenar ${target.reference}`, detail: answer.message ?? (answer.code ? commandErrorMessage('move', answer.code) : 'O GitHub não confirmou a nova ordem.') };
}

/** The toast of a move: `moved` only exists after the controller read the new Status back from GitHub. Dragging to Ready also assigned the account and queued the card; back to Backlog it removed the assignment. */
export function moveToast(target: Pick<MoveTarget, 'reference' | 'to'>, answer: IssueStatusAccepted): ToastInput {
  switch (answer.result) {
    case 'moved':
      if (target.to === 'Backlog') return { tone: 'success', title: `${target.reference} movida para Backlog`, detail: 'A sua atribuição foi removida: a issue voltou a ficar livre.' };
      if (target.to === 'Done') return { tone: 'success', title: `${target.reference} movida para Done`, detail: 'O GitHub confirmou o Status Done da issue fechada.' };
      return { tone: answer.pipeline_paused ? 'attention' : 'success', title: `${target.reference} na Fila Ready`,
        detail: answer.pipeline_paused ? 'Atribuída a você. A esteira está pausada: ligue-a para a fila andar.' : 'Atribuída a você; começa quando a esteira ficar livre.' };
    case 'lost_race': return { tone: 'attention', title: `@${answer.teammate ?? 'um colega'} assumiu ${target.reference}`,
      detail: 'A issue foi assumida no mesmo instante. Só a sua atribuição foi desfeita; nada foi movido.' };
    case 'failed': return { tone: 'attention', title: `Não foi possível mover ${target.reference}`,
      detail: answer.message ?? (answer.code ? commandErrorMessage('move', answer.code) : 'O GitHub não confirmou o novo Status.') };
  }
}

const unconfirmed = (target: MoveTarget, error: unknown): ToastInput =>
  unconfirmedToast(`Não foi possível mover ${target.reference}`, error, 'O controlador não confirmou o movimento. Confira o Quadro antes de tentar de novo.');

/**
 * Dragging a card between Backlog and Ready, or a closed issue left outside Done to Done. The card goes to the destination at once (`moves`, applied over the Board by `withPendingMoves`) and shows
 * "Conferindo no GitHub…" until the controller answers; a refusal sends it back with a toast. Moves of different issues run side by side; one per issue.
 * An answered move that stays (confirmed or partial) is kept over the Board until the next snapshot arrives, so the card does not jump back meanwhile.
 */
export function useMove(onDone: () => void, view: BoardView | null) {
  const toast = useToast();
  const [moves, setMoves] = useState<readonly PendingMove[]>([]);
  const active = useRef(new Set<string>());
  const latest = useRef(view);
  latest.current = view;
  useEffect(() => { setMoves(current => { const kept = current.filter(move => move.phase === 'checking' || move.settledOn === view); return kept.length === current.length ? current : kept; }); }, [view]);
  const run = useCallback(async (target: MoveTarget): Promise<void> => {
    if (active.current.has(target.issueId)) return;
    active.current.add(target.issueId);
    const { projectId, issueId, from } = target;
    const { position } = target;
    const to = columnOf(target.to);
    setMoves(current => [...current, { projectId, issueId, from, to, ...(position === undefined ? {} : { position }), phase: 'checking' }]);
    let stays = false;
    try {
      if (target.to !== 'Done' && from === to) {
        // Dropped inside its own column: only the position changes.
        const answer = await reorderIssue(projectId, issueId, target.to, (position ?? 0) + 1, target.issueVersion, crypto.randomUUID());
        toast.show(reorderToast(target, answer));
        stays = moveOutcomeOf(target, answer) !== 'refused';
      } else {
        const answer = await moveIssue(projectId, issueId, target.to, target.issueVersion, crypto.randomUUID(), position === undefined ? undefined : position + 1);
        toast.show(moveToast(target, answer));
        stays = moveOutcomeOf(target, answer) !== 'refused';
      }
    } catch (error: unknown) {
      toast.show(unconfirmed(target, error));
    } finally {
      active.current.delete(issueId);
      setMoves(current => current.flatMap(move => move.issueId !== issueId ? [move] : stays ? [{ ...move, phase: 'settled' as const, settledOn: latest.current }] : []));
      window.dispatchEvent(new Event('factory-controller-resync'));
      onDone();
    }
  }, [onDone, toast]);
  const moving = useCallback((issueId: string) => moves.some(move => move.issueId === issueId && move.phase === 'checking'), [moves]);
  return { moves, moving, run };
}
