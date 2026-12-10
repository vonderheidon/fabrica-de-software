import type { IssueStatusAccepted, IssueStatusTarget } from '#contracts';
import { moveIssue } from '../../api/issues.js';
import { commandErrorMessage } from '../../app/operator-language.js';
import type { ToastInput } from '../../app/toast-state.js';
import { unconfirmedToast, useIssueCommand } from './useIssueCommand.js';

export interface MoveTarget { projectId: string; issueId: string; issueVersion: string; reference: string; to: IssueStatusTarget }

/** The toast of a move: `moved` only exists after the controller read the new Status back from GitHub. Dragging to Ready also assigned the account and queued the card; back to Backlog it removed the assignment. */
export function moveToast(target: Pick<MoveTarget, 'reference' | 'to'>, answer: IssueStatusAccepted): ToastInput {
  switch (answer.result) {
    case 'moved':
      if (target.to === 'Backlog') return { tone: 'success', title: `${target.reference} movida para Backlog`, detail: 'A sua atribuição foi removida: a issue voltou a ficar livre.' };
      return { tone: answer.pipeline_paused ? 'attention' : 'success', title: `${target.reference} na Fila Ready`,
        detail: answer.pipeline_paused ? 'Atribuída a você. A esteira está pausada: ligue-a para a fila andar.' : 'Atribuída a você; começa quando a esteira ficar livre.' };
    case 'lost_race': return { tone: 'attention', title: `@${answer.teammate ?? 'um colega'} assumiu ${target.reference}`,
      detail: 'A issue foi assumida no mesmo instante. Só a sua atribuição foi desfeita; nada foi movido.' };
    case 'failed': return { tone: 'attention', title: `Não foi possível mover ${target.reference}`,
      detail: answer.message ?? (answer.code ? commandErrorMessage('move', answer.code) : 'O GitHub não confirmou o novo Status.') };
  }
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
