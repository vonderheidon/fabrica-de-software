import { describe, expect, it } from 'vitest';
import type { BoardCard } from '#contracts';
import { badgeOf, cardReference, esteiraLabel, rateLimitedUntil, unblockLabel } from './board-model.js';

const person = (login: string) => ({ id: login, login });
const card = (situation: BoardCard['situation'], column: BoardCard['column'] = 'ready', assignees: BoardCard['assignees'] = []) => ({ column, situation, assignees });

describe('card seals', () => {
  it.each([
    [card({ code: 'available' }, 'backlog'), 'Disponível'],
    [card({ code: 'mine_available' }, 'backlog', [person('eu')]), 'Sua · Disponível'],
    [card({ code: 'queued', queue_position: 3 }), 'Fila Ready · 3º'],
    [card({ code: 'last_outcome', outcome: 'failed' }), 'Último: Falhou'],
    [card({ code: 'last_outcome', outcome: 'delivered' }), 'Último: Entregue'],
    [card({ code: 'teammate', login: 'ana-dev' }), '@ana-dev'],
    [card({ code: 'co_assigned' }, 'ready', [person('eu'), person('bruno')]), 'Co-atribuída: @eu, @bruno'],
    [card({ code: 'blocked', blocked_by: [4, 9] }), 'Bloqueada por #4, #9'],
    [card({ code: 'missing_criteria' }), 'Faltam critérios de aceite'],
    [card({ code: 'draft' }), 'Rascunho'],
    [card({ code: 'pull_request' }, 'in_review'), 'Pull request'],
  ] as const)('labels %#', (input, text) => expect(badgeOf(input)?.text).toBe(text));

  it('says nothing about availability once the card has left Backlog and Ready', () => {
    expect(badgeOf(card({ code: 'available' }, 'in_progress'))).toBeNull();
    expect(badgeOf(card({ code: 'mine_available' }, 'in_review'))).toBeNull();
    expect(badgeOf(card({ code: 'unavailable' }, 'done'))).toBeNull();
    expect(badgeOf(card({ code: 'teammate', login: 'ana' }, 'in_progress'))?.text).toBe('@ana');
  });

  it('names cards without a number by their kind', () => {
    expect(cardReference({ kind: 'draft', number: null })).toBe('Rascunho');
    expect(cardReference({ kind: 'issue', number: 12 })).toBe('#12');
  });
});

describe('esteira and rate limit', () => {
  it('states the esteira from what the controller reports', () => {
    expect(esteiraLabel({ ligada: true, ocupada: true, project_automation: true, queue_size: 0 })).toBe('Ocupada');
    expect(esteiraLabel({ ligada: true, ocupada: false, project_automation: true, queue_size: 0 })).toBe('Ligada · livre');
    expect(esteiraLabel({ ligada: false, ocupada: false, project_automation: true, queue_size: 0 })).toBe('Pausada · livre');
  });

  it('blocks only while the rate limit has a future unlock time', () => {
    const now = Date.parse('2026-12-08T12:00:00Z');
    expect(rateLimitedUntil({ state: 'rate_limited', retry_at_ms: now + 1000 }, now)).toBe(now + 1000);
    expect(rateLimitedUntil({ state: 'rate_limited', retry_at_ms: now - 1 }, now)).toBeNull();
    expect(rateLimitedUntil({ state: 'rate_limited', retry_at_ms: null }, now)).toBeNull();
    expect(rateLimitedUntil({ state: 'synced', retry_at_ms: now + 1000 }, now)).toBeNull();
  });

  it('shows the exact time, and the date only when the unlock is not today', () => {
    const now = new Date(2026, 11, 8, 12, 0, 0).getTime();
    expect(unblockLabel(new Date(2026, 11, 8, 14, 37, 5).getTime(), now)).toBe(new Date(2026, 11, 8, 14, 37, 5).toLocaleTimeString('pt-BR'));
    expect(unblockLabel(new Date(2026, 11, 9, 1, 2, 3).getTime(), now)).toBe(new Date(2026, 11, 9, 1, 2, 3).toLocaleString('pt-BR'));
  });
});
