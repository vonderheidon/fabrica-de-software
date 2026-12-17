import { OperationError, type IssueCommandKind } from '../storage/index.js';

/** The wording of the refusals, by command: a move never speaks of executing. */
export const wording = {
  execute: { stale: 'A issue mudou, confira antes de executar.', retry: 'Reabra a issue, confira as mudanças e execute de novo.', account: 'A conta do GitHub mudou. Confira a conta antes de executar.',
    notAllowed: 'executado', rateLimited: 'O GitHub limitou as consultas. Tente executar depois que o limite passar.',
    interrupted: 'O comando foi interrompido antes de terminar. Confira a issue no GitHub e execute de novo se for o caso.' },
  status: { stale: 'A issue mudou, confira antes de mover o card.', retry: 'Reabra a issue, confira as mudanças e arraste de novo.', account: 'A conta do GitHub mudou. Confira a conta antes de mover o card.',
    notAllowed: 'movido', rateLimited: 'O GitHub limitou as consultas. Tente mover o card depois que o limite passar.',
    interrupted: 'O movimento foi interrompido antes de terminar. Confira a issue no GitHub e arraste de novo se for o caso.' },
  reorder: { stale: 'A issue mudou, confira antes de reordenar o card.', retry: 'Reabra a issue, confira as mudanças e arraste de novo.', account: 'A conta do GitHub mudou. Confira a conta antes de reordenar o card.',
    notAllowed: 'reordenado', rateLimited: 'O GitHub limitou as consultas. Tente reordenar o card depois que o limite passar.',
    interrupted: 'A reordenação foi interrompida antes de terminar. Confira o Quadro e arraste de novo se for o caso.' },
} as const satisfies Record<IssueCommandKind, Record<string, string>>;

export const moveNotSent = 'Não foi possível mover a issue no GitHub.';
export const moveToDoneNotSent = 'Não foi possível levar a issue para Done no GitHub.';

/** A refusal before anything is written to GitHub. */
export function refuse(status: 409 | 503, code: string, message: string, recovery?: string): OperationError {
  return new OperationError(status, code, message, recovery ? { recovery } : undefined);
}
