import { expect, it } from 'vitest';
import { operatorErrorMessage } from '../../app/operator-language.js';
import { executeToast } from './useExecute.js';
import { moveOutcomeOf, moveToast } from './useMove.js';

const execute = { reference: '#17', rerun: false };
const move = { reference: '#17', to: 'Ready' as const };

it('a failed Executar says what the controller said, without a generic sentence behind it', () => {
  const toast = executeToast(execute, { operation_id: 'op', result: 'failed', code: 'LOST_RACE_UNDO_FAILED', message: 'colega assumiu a issue antes de você. Remova a sua atribuição.' } as never);
  expect(toast).toMatchObject({ tone: 'attention', title: 'Não foi possível executar #17', detail: 'colega assumiu a issue antes de você. Remova a sua atribuição.' });
  expect(toast.detail).not.toContain('A solicitação não pôde ser concluída');
});

it('falls back to the code only when the controller sent no message, in the words of the command', () => {
  expect(executeToast(execute, { operation_id: 'op', result: 'failed', code: 'ISSUE_CHANGED' } as never).detail).toBe('A issue mudou, confira antes de executar.');
  expect(moveToast(move, { operation_id: 'op', result: 'failed', code: 'ISSUE_CHANGED' } as never).detail).toBe('A issue mudou, confira antes de mover o card.');
  for (const code of ['ISSUE_CHANGED', 'ATTEMPT_ACTIVE', 'ISSUE_NOT_EXECUTABLE']) {
    expect(moveToast(move, { operation_id: 'op', result: 'failed', code } as never).detail, code).not.toMatch(/execut/i);
  }
});

it('keeps the controller message of a refused HTTP command, whichever command it was', () => {
  expect(operatorErrorMessage('ISSUE_CHANGED', 'A issue mudou, confira antes de mover o card.', 409)).toBe('A issue mudou, confira antes de mover o card.');
  expect(operatorErrorMessage('ISSUE_CHANGED', 'A issue mudou, confira antes de executar.', 409)).toBe('A issue mudou, confira antes de executar.');
  expect(operatorErrorMessage('ATTEMPT_ACTIVE', 'Esta issue já tem uma tentativa em andamento.', 409)).toBe('Esta issue já tem uma tentativa em andamento.');
});

it('a drag to Ready says the card is in the Fila Ready and assigned, warning when the esteira is paused', () => {
  expect(moveToast(move, { operation_id: 'op', result: 'moved' } as never)).toMatchObject({ tone: 'success', title: '#17 na Fila Ready', detail: expect.stringContaining('Atribuída a você') });
  expect(moveToast(move, { operation_id: 'op', result: 'moved', pipeline_paused: true } as never)).toMatchObject({ tone: 'attention', detail: expect.stringContaining('esteira está pausada') });
});

it('a drag back to Backlog says the own assignment was removed', () => {
  expect(moveToast({ reference: '#17', to: 'Backlog' }, { operation_id: 'op', result: 'moved' } as never)).toMatchObject({ tone: 'success', title: '#17 movida para Backlog', detail: expect.stringContaining('atribuição foi removida') });
});

it('a lost race on a drag names the colleague and says only the own assignment was undone', () => {
  const toast = moveToast(move, { operation_id: 'op', result: 'lost_race', teammate: 'colega' } as never);
  expect(toast).toMatchObject({ tone: 'attention', title: '@colega assumiu #17', detail: expect.stringContaining('Só a sua atribuição foi desfeita') });
});

it('AC-3/AC-4: a move is refused unless it was confirmed or stopped only short of the Fila Ready', () => {
  const to = { to: 'Ready' as const };
  expect(moveOutcomeOf(to, { operation_id: 'op', result: 'moved' } as never)).toBe('confirmed');
  expect(moveOutcomeOf(to, { operation_id: 'op', result: 'lost_race' } as never)).toBe('refused');
  expect(moveOutcomeOf(to, { operation_id: 'op', result: 'failed', code: 'ISSUE_CHANGED', message: 'A issue mudou, confira antes de mover o card.' } as never)).toBe('refused');
  expect(moveOutcomeOf(to, { operation_id: 'op', result: 'failed', code: 'X', message: 'A issue está em Ready e atribuída a você, mas não entrou na Fila Ready.' } as never)).toBe('partial');
  expect(moveOutcomeOf({ to: 'Backlog' }, { operation_id: 'op', result: 'failed', message: 'A issue está em Ready e atribuída a você, mas não entrou na Fila Ready.' } as never)).toBe('refused');
});
