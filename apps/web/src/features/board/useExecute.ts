import type { IssueExecuteAccepted } from '#contracts';
import { executeIssue } from '../../api/issues.js';
import { operatorErrorMessage } from '../../app/operator-language.js';
import type { ToastInput } from '../../app/toast-state.js';
import { unconfirmedToast, useIssueCommand } from './useIssueCommand.js';

export interface ExecuteTarget { projectId: string; issueId: string; issueVersion: string; reference: string; rerun: boolean }

/** The toast of each result of Executar. A queued card warns when the esteira is paused: the Fila Ready waits for it. */
export function executeToast(target: Pick<ExecuteTarget, 'reference' | 'rerun'>, answer: IssueExecuteAccepted): ToastInput {
  switch (answer.result) {
    case 'started': return { tone: 'success', title: `${target.reference} ${target.rerun ? 'reexecutando' : 'em execução'}`, detail: 'A tentativa começou agora.' };
    case 'queued': return { tone: answer.pipeline_paused ? 'attention' : 'success', title: answer.already_queued ? `${target.reference} já está na fila` : `${target.reference} na Fila Ready`,
      detail: answer.pipeline_paused ? 'Atribuída a você. A esteira está pausada: ligue-a para a fila andar.' : 'Atribuída a você; começa quando a esteira ficar livre.' };
    case 'lost_race': return { tone: 'attention', title: `@${answer.teammate ?? 'um colega'} assumiu ${target.reference}`,
      detail: 'A issue foi assumida no mesmo instante. Só a sua atribuição foi desfeita; nada foi iniciado.' };
    case 'failed': {
      const reason = answer.code ? operatorErrorMessage(answer.code, '') : null;
      return { tone: 'attention', title: `Não foi possível executar ${target.reference}`,
        detail: [answer.message ?? 'O controlador não iniciou a tentativa.', reason && reason !== answer.message ? reason : null].filter(Boolean).join(' ') };
    }
  }
}

const send = async (target: ExecuteTarget): Promise<ToastInput> => executeToast(target, await executeIssue(target.projectId, target.issueId, target.issueVersion, crypto.randomUUID()));
const unconfirmed = (target: ExecuteTarget, error: unknown): ToastInput =>
  unconfirmedToast(`Não foi possível executar ${target.reference}`, error, 'O controlador não confirmou o comando. Confira o Quadro antes de tentar de novo.');

/** Executar / Reexecutar with the toast of the result. One command per issue at a time; `onDone` runs after the answer so the caller reads the new state. */
export function useExecute(onDone: () => void) {
  return useIssueCommand<ExecuteTarget>(onDone, { send, unconfirmed });
}
