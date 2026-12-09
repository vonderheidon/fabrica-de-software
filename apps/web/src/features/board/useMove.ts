import type { IssueStatusAccepted, IssueStatusTarget } from '#contracts';
import { moveIssue } from '../../api/issues.js';
import { commandErrorMessage } from '../../app/operator-language.js';
import type { ToastInput } from '../../app/toast-state.js';
import { unconfirmedToast, useIssueCommand } from './useIssueCommand.js';

export interface MoveTarget { projectId: string; issueId: string; issueVersion: string; reference: string; to: IssueStatusTarget }

/** The toast of a move: `moved` only exists after the controller read the new Status back from GitHub. */
export function moveToast(target: Pick<MoveTarget, 'reference' | 'to'>, answer: IssueStatusAccepted): ToastInput {
  if (answer.result === 'moved') return { tone: 'success', title: `${target.reference} movida para ${target.to}`, detail: 'O GitHub confirmou o novo Status.' };
  return { tone: 'attention', title: `Não foi possível mover ${target.reference}`,
    detail: answer.message ?? (answer.code ? commandErrorMessage('move', answer.code) : 'O GitHub não confirmou o novo Status.') };
}

const send = async (target: MoveTarget): Promise<ToastInput> => moveToast(target, await moveIssue(target.projectId, target.issueId, target.to, target.issueVersion, crypto.randomUUID()));
const unconfirmed = (target: MoveTarget, error: unknown): ToastInput =>
  unconfirmedToast(`Não foi possível mover ${target.reference}`, error, 'O controlador não confirmou o movimento. Confira o Quadro antes de tentar de novo.');

/**
 * Dragging a card between Backlog and Ready. The card stays where it is, showing "Conferindo no GitHub…" (`pending`), until the controller
 * answers; `onDone` then reads the Board again and only then does the card change column. One move per issue at a time.
 */
export function useMove(onDone: () => void) {
  return useIssueCommand<MoveTarget>(onDone, { send, unconfirmed });
}
