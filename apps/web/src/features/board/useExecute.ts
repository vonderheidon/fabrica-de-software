import { useCallback, useRef, useState } from 'react';
import type { IssueExecuteAccepted } from '#contracts';
import { HttpError } from '../../api/http.js';
import { executeIssue } from '../../api/issues.js';
import { operatorErrorMessage } from '../../app/operator-language.js';
import { useToast } from '../../app/Toast.js';

export interface ExecuteTarget { projectId: string; issueId: string; issueVersion: string; reference: string; rerun: boolean }
type Toast = Parameters<ReturnType<typeof useToast>['show']>[0];

/** The toast of each result of Executar. A queued card warns when the esteira is paused: the Fila Ready waits for it. */
export function executeToast(target: Pick<ExecuteTarget, 'reference' | 'rerun'>, answer: IssueExecuteAccepted): Toast {
  switch (answer.result) {
    case 'started': return { tone: 'success', title: `${target.reference} ${target.rerun ? 'reexecutando' : 'em execução'}`, detail: 'A tentativa começou agora.' };
    case 'queued': return { tone: answer.esteira_pausada ? 'attention' : 'success', title: answer.already_queued ? `${target.reference} já está na fila` : `${target.reference} na Fila Ready`,
      detail: answer.esteira_pausada ? 'Atribuída a você. A esteira está pausada: ligue-a para a fila andar.' : 'Atribuída a você; começa quando a esteira ficar livre.' };
    case 'lost_race': return { tone: 'attention', title: `@${answer.teammate ?? 'um colega'} assumiu ${target.reference}`,
      detail: 'A issue foi assumida no mesmo instante. Só a sua atribuição foi desfeita; nada foi iniciado.' };
    case 'failed': {
      const reason = answer.code ? operatorErrorMessage(answer.code, '') : null;
      return { tone: 'attention', title: `Não foi possível executar ${target.reference}`,
        detail: [answer.message ?? 'O controlador não iniciou a tentativa.', reason && reason !== answer.message ? reason : null].filter(Boolean).join(' ') };
    }
  }
}

/** Executar / Reexecutar with the toast of the result. One command per issue at a time; `onDone` runs after the answer so the caller reads the new state. */
export function useExecute(onDone: () => void) {
  const toast = useToast();
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const active = useRef(new Set<string>());
  const run = useCallback(async (target: ExecuteTarget): Promise<void> => {
    if (active.current.has(target.issueId)) return;
    active.current.add(target.issueId); setPending(new Set(active.current));
    try {
      const answer = await executeIssue(target.projectId, target.issueId, target.issueVersion, crypto.randomUUID());
      toast.show(executeToast(target, answer));
    } catch (error: unknown) {
      toast.show({ tone: 'attention', title: `Não foi possível executar ${target.reference}`,
        detail: error instanceof HttpError ? error.message : 'O controlador não confirmou o comando. Confira o Quadro antes de tentar de novo.' });
    } finally {
      active.current.delete(target.issueId); setPending(new Set(active.current));
      window.dispatchEvent(new Event('factory-controller-resync'));
      onDone();
    }
  }, [onDone, toast]);
  return { pending, run };
}
