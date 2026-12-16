import { describe, expect, it } from 'vitest';
import type { BoardCard } from '#contracts';
import { badgeOf, boardTabs, canDrag, canReorder, dragKind, dropIndex, dropTarget, lanesOfTab, parseBoardTab, cardReference, executeLabel, guideActionOf, pipelineLabel, rateLimitedUntil, unblockLabel, withPendingDone, withPendingMoves } from './board-model.js';

const person = (login: string) => ({ id: login, login });
const card = (situation: BoardCard['situation'], column: BoardCard['column'] = 'ready', assignees: BoardCard['assignees'] = [], triage: BoardCard['triage'] = null) => ({ column, situation, assignees, triage });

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

describe('the action of a card', () => {
  const runnable = (situation: BoardCard['situation'], column: BoardCard['column'] = 'ready') => ({ kind: 'issue' as const, column, situation, issue_version: 'a'.repeat(64) });

  it('is Reexecutar for the card whose attempt ended without closing the issue, as after Trocar perfil (cancelled)', () => {
    for (const outcome of ['cancelled', 'failed', 'rejected', 'interrupted'] as const) {
      expect(executeLabel(runnable({ code: 'last_outcome', outcome }), false)).toBe('Reexecutar');
    }
    expect(badgeOf(card({ code: 'last_outcome', outcome: 'cancelled' }))?.text).toBe('Último: Cancelada');
    expect(canDrag(runnable({ code: 'last_outcome', outcome: 'cancelled' }), false)).toBe(true);
  });

  it('is Iniciar agora for a queued card while the esteira is free, even paused, and nothing while it is busy', () => {
    const queued = runnable({ code: 'queued', queue_position: 2 });
    expect(executeLabel(queued, false)).toBe('Iniciar agora');
    expect(executeLabel(queued, true)).toBeNull();
  });

  it('keeps a queued card draggable back to Backlog whether or not it has a button, but not while GitHub rate limits', () => {
    const queued = runnable({ code: 'queued', queue_position: 1 });
    expect(executeLabel(queued, true)).toBeNull();
    expect(canDrag(queued, false)).toBe(true);
    expect(canDrag(queued, true)).toBe(false);
  });

  it('is Executar for free cards, busy or not, and nothing for a card that cannot run', () => {
    expect(executeLabel(runnable({ code: 'mine_available' }), true)).toBe('Executar');
    expect(executeLabel(runnable({ code: 'available' }, 'backlog'), false)).toBe('Executar');
    expect(executeLabel(runnable({ code: 'teammate', login: 'ana' }), false)).toBeNull();
    expect(executeLabel(runnable({ code: 'last_outcome', outcome: 'cancelled' }, 'in_progress'), false)).toBeNull();
  });
});

describe('a card whose attempt is in progress', () => {
  const running = (column: BoardCard['column']) => ({ kind: 'issue' as const, column, situation: { code: 'running', attempt_id: 'att-1' } as const, assignees: [], triage: null, issue_version: 'a'.repeat(64) });

  it.each(['backlog', 'ready', 'in_progress', 'in_review'] as const)('offers neither Executar nor dragging in %s, even with a stale Status', column => {
    expect(executeLabel(running(column), false)).toBeNull();
    expect(canDrag(running(column), false)).toBe(false);
  });

  it('says Em execução in any column and links to the attempt', () => {
    for (const column of ['backlog', 'in_progress'] as const) {
      expect(badgeOf(running(column))).toEqual({ text: 'Em execução', tone: 'run', href: '#principal/tentativas?attemptId=att-1&dialog=detail' });
    }
  });
});

describe('esteira and rate limit', () => {
  it('states the esteira from what the controller reports', () => {
    expect(pipelineLabel({ enabled: true, busy: true, project_automation: true, queue_size: 0 })).toBe('Ocupada');
    expect(pipelineLabel({ enabled: true, busy: false, project_automation: true, queue_size: 0 })).toBe('Ligada · livre');
    expect(pipelineLabel({ enabled: false, busy: false, project_automation: true, queue_size: 0 })).toBe('Pausada · livre');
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

describe('abas do Quadro', () => {
  it('AC-1: Tudo mostra todas as raias; Descoberta, Triagem, Mapas e Backlog; Esteira, de Backlog a Done', () => {
    expect(boardTabs.map(tab => tab.label)).toEqual(['Tudo', 'Descoberta', 'Esteira']);
    expect(lanesOfTab('all')).toEqual(['triage', 'maps', 'backlog', 'ready', 'in_progress', 'in_review', 'done']);
    expect(lanesOfTab('discovery')).toEqual(['triage', 'maps', 'backlog']);
    expect(lanesOfTab('pipeline')).toEqual(['backlog', 'ready', 'in_progress', 'in_review', 'done']);
  });

  it('AC-1: the tab comes from the URL and falls back to Tudo', () => {
    expect(parseBoardTab('discovery')).toBe('discovery');
    expect(parseBoardTab('pipeline')).toBe('pipeline');
    expect(parseBoardTab(null)).toBe('all');
    expect(parseBoardTab('qualquer')).toBe('all');
  });
});

describe('marcações do fluxo', () => {
  it.each([
    [card({ code: 'triage' }, 'backlog', [], { reason: 'new', labels: ['needs-triage'] }), 'Nova'],
    [card({ code: 'triage' }, 'backlog', [], { reason: 'unlabeled', labels: [] }), 'Sem rótulo do fluxo'],
    [card({ code: 'triage' }, 'ready', [], { reason: 'awaiting_info', labels: ['needs-info'] }), 'Aguardando informação'],
    [card({ code: 'triage' }, 'ready', [], { reason: 'conflict', labels: ['ready-for-agent', 'needs-info'] }), 'Rótulos em conflito: ready-for-agent, needs-info'],
    [card({ code: 'human' }, 'ready'), 'Implementação humana'],
  ] as const)('labels %#', (input, text) => expect(badgeOf(input)?.text).toBe(text));

  it('has no Executar for Triagem and Implementação humana cards', () => {
    const base = { kind: 'issue' as const, issue_version: 'a'.repeat(64) };
    expect(executeLabel({ ...base, column: 'backlog', situation: { code: 'triage' } }, false)).toBeNull();
    expect(executeLabel({ ...base, column: 'ready', situation: { code: 'human' } }, false)).toBeNull();
  });

  it('AC-1 & AC-2 & AC-3: assigns Triar com o Guia, Retomar triagem and Próximo ticket to the matching cards', () => {
    const issue = (number: number, situation: BoardCard['situation'], triage: BoardCard['triage'] = null, map: BoardCard['map'] = null) =>
      ({ kind: 'issue' as const, number, situation, triage, map });

    expect(guideActionOf(issue(40, { code: 'triage' }, { reason: 'new', labels: ['needs-triage'] }))).toEqual({
      label: 'Triar com o Guia', target: { kind: 'triage', issue_number: 40 },
    });
    expect(guideActionOf(issue(41, { code: 'triage' }, { reason: 'unlabeled', labels: [] }))).toEqual({
      label: 'Triar com o Guia', target: { kind: 'triage', issue_number: 41 },
    });
    expect(guideActionOf(issue(42, { code: 'triage' }, { reason: 'awaiting_info', labels: ['needs-info'] }))).toEqual({
      label: 'Retomar triagem', target: { kind: 'triage', issue_number: 42, resume: true },
    });
    expect(guideActionOf(issue(43, { code: 'triage' }, { reason: 'conflict', labels: ['ready-for-agent', 'needs-info'] }))).toEqual({
      label: 'Triar com o Guia', target: { kind: 'triage', issue_number: 43 },
    });
    expect(guideActionOf(issue(44, { code: 'missing_criteria' }))).toEqual({
      label: 'Triar com o Guia', target: { kind: 'triage', issue_number: 44 },
    });
    expect(guideActionOf(issue(1, { code: 'map' }, null, {
      total: 3, decided: 1, complete: true,
      frontier: [{ number: 12, title: 'Protótipo', url: 'https://x/12', type: 'prototype', blocked_by: [] }, { number: 14, title: 'Pesquisa', url: 'https://x/14', type: 'research', blocked_by: [] }],
      blocked: [], decisions: [],
    }))).toEqual({
      label: 'Próximo ticket', target: { kind: 'next_ticket', map_number: 1, ticket_number: 12 },
    });
    expect(guideActionOf(issue(2, { code: 'map' }, null, { total: 1, decided: 1, complete: true, frontier: [], blocked: [], decisions: [] }))).toBeNull();
    expect(guideActionOf({ ...issue(60, { code: 'spec' }) })).toEqual({
      label: 'Gerar tickets', target: { kind: 'generate_tickets', issue_number: 60 },
    });
    expect(guideActionOf({ ...issue(61, { code: 'spec' }), spec: { closed: 0, total: 2, tickets: [] } })).toBeNull();
    expect(guideActionOf(issue(5, { code: 'available' }))).toBeNull();
    expect(guideActionOf(issue(6, { code: 'human' }))).toBeNull();
  });
});

describe('reordering by dragging', () => {
  const issue = (column: BoardCard['column'], code: string, extra: Partial<BoardCard> = {}) => ({ kind: 'issue', column, situation: { code }, issue_version: 'v', ...extra }) as BoardCard;

  it('AC-1: any issue card of Backlog and Ready reorders, a blocked or a colleague\'s too; In progress, In review, Done and a running card do not; nor while GitHub rate limits', () => {
    for (const code of ['available', 'queued', 'teammate', 'blocked', 'human', 'last_outcome']) {
      for (const column of ['backlog', 'ready'] as const) expect(canReorder(issue(column, code), false), `${code} in ${column}`).toBe(true);
    }
    for (const column of ['in_progress', 'in_review', 'done'] as const) expect(canReorder(issue(column, 'available'), false), column).toBe(false);
    expect(canReorder(issue('ready', 'running'), false)).toBe(false);
    expect(canReorder(issue('ready', 'available', { kind: 'draft' as never }), false)).toBe(false);
    expect(canReorder(issue('ready', 'available', { issue_version: null }), false)).toBe(false);
    expect(canReorder(issue('ready', 'queued'), true)).toBe(false);
  });

  it('AC-1: the card\'s own column accepts the drop to reorder; the other one only when the card can move; the rest stays dimmed', () => {
    expect(dropTarget('ready', 'ready')).toBe('allowed');
    expect(dropTarget('backlog', 'ready')).toBe('allowed');
    expect(dropTarget('backlog', 'ready', 'reorder')).toBe('forbidden');
    expect(dropTarget('ready', 'ready', 'reorder')).toBe('allowed');
    expect(dropTarget('ready', 'ready', 'done')).toBe('origin');
    expect(dropTarget('in_progress', 'ready')).toBe('forbidden');
    expect(dropTarget('in_progress', 'in_progress')).toBe('origin');
  });

  it('AC-1: what a dragged card does: Done for the closed one, a move for a card that can run or queue, only a reorder for the rest', () => {
    const base = { kind: 'issue', column: 'backlog', issue_version: 'v' } as const;
    expect(dragKind({ ...base, situation: { code: 'closed_outside_done' } })).toBe('done');
    expect(dragKind({ ...base, situation: { code: 'available' } })).toBe('move');
    expect(dragKind({ ...base, situation: { code: 'teammate', login: 'ana' } })).toBe('reorder');
    expect(dragKind({ ...base, situation: { code: 'blocked', blocked_by: [3] } })).toBe('reorder');
    expect(canReorder({ ...base, situation: { code: 'closed_outside_done' } }, false)).toBe(false);
  });

  it('AC-1: the drop height decides the place among the other cards, and no height means the end', () => {
    const middles = [120, 180, 240];
    expect(dropIndex(middles, 50)).toBe(0);
    expect(dropIndex(middles, 150)).toBe(1);
    expect(dropIndex(middles, 200)).toBe(2);
    expect(dropIndex(middles, 900)).toBe(3);
    expect(dropIndex([], 10)).toBe(0);
    expect(dropIndex(middles, undefined)).toBe(3);
  });
});

describe('pending moves over the Board', () => {
  const full = (number: number, column: 'backlog' | 'ready') => ({ item_id: `ITEM_${number}`, issue_id: `I_${number}`, number, column }) as BoardCard;
  const columns = (backlog: BoardCard[], ready: BoardCard[]) => ({ triage: [], maps: [], backlog, ready, in_progress: [], in_review: [] });

  it('AC-1: moves the card to the end of the destination and out of the origin', () => {
    const result = withPendingMoves(columns([full(5, 'backlog'), full(6, 'backlog')], [full(30, 'ready')]), [{ projectId: 'p1', issueId: 'I_5', from: 'backlog', to: 'ready', phase: 'checking' }], 'p1');
    expect(result.backlog.map(item => item.number)).toEqual([6]);
    expect(result.ready.map(item => item.number)).toEqual([30, 5]);
    expect(result.ready[1]!.column).toBe('ready');
  });

  it('places the card at the position the move carries', () => {
    const result = withPendingMoves(columns([full(5, 'backlog')], [full(30, 'ready'), full(31, 'ready')]), [{ projectId: 'p1', issueId: 'I_5', from: 'backlog', to: 'ready', position: 1, phase: 'checking' }], 'p1');
    expect(result.ready.map(item => item.number)).toEqual([30, 5, 31]);
  });

  it('a reorder is a move inside one column: the card leaves its place and takes the one it was dropped at', () => {
    const board = columns([full(5, 'backlog'), full(6, 'backlog'), full(7, 'backlog')], []);
    const up = withPendingMoves(board, [{ projectId: 'p1', issueId: 'I_7', from: 'backlog', to: 'backlog', position: 0, phase: 'checking' }], 'p1');
    expect(up.backlog.map(item => item.number)).toEqual([7, 5, 6]);
    const down = withPendingMoves(board, [{ projectId: 'p1', issueId: 'I_5', from: 'backlog', to: 'backlog', position: 2, phase: 'checking' }], 'p1');
    expect(down.backlog.map(item => item.number)).toEqual([6, 7, 5]);
  });

  it('ignores moves of another project and cards the Board no longer shows in the origin', () => {
    const board = columns([full(5, 'backlog')], []);
    expect(withPendingMoves(board, [{ projectId: 'p2', issueId: 'I_5', from: 'backlog', to: 'ready', phase: 'checking' }], 'p1')).toEqual(board);
    expect(withPendingMoves(board, [{ projectId: 'p1', issueId: 'I_9', from: 'backlog', to: 'ready', phase: 'checking' }], 'p1')).toEqual(board);
  });
});

describe('issue fechada fora de Done', () => {
  const closed = (column: BoardCard['column'] = 'backlog') => ({ kind: 'issue' as const, column, situation: { code: 'closed_outside_done' } as const, assignees: [], triage: null, issue_version: 'a'.repeat(64) });

  it('AC-1: the seal says "Fechada · fora de Done" in every column but Done', () => {
    for (const column of ['backlog', 'ready', 'in_progress', 'in_review'] as const) expect(badgeOf(closed(column))?.text).toBe('Fechada · fora de Done');
    expect(badgeOf(card({ code: 'unavailable' }, 'backlog'))?.text).toBe('Indisponível');
  });

  it('AC-2/AC-3: only the closed card is dragged to Done, and an open card never gets Done as a destination', () => {
    expect(canDrag(closed(), false)).toBe(true);
    expect(canDrag(closed(), true)).toBe(false);
    expect(canDrag({ ...closed(), column: 'done' }, false)).toBe(false);
    expect(canDrag({ ...closed(), issue_version: null }, false)).toBe(false);
    expect(dropTarget('done', 'backlog', 'done')).toBe('allowed');
    for (const column of ['backlog', 'ready', 'in_progress', 'in_review'] as const) expect(dropTarget(column, 'in_progress', 'done')).toBe(column === 'in_progress' ? 'origin' : 'forbidden');
    expect(dropTarget('done', 'backlog')).toBe('forbidden');
  });

  it('a pending move to Done takes the card out of its column and puts it first in a loaded Done', () => {
    const open = { item_id: 'ITEM_12', issue_id: 'I_12', number: 12, column: 'backlog' } as BoardCard;
    const older = { item_id: 'ITEM_3', issue_id: 'I_3', number: 3, column: 'done' } as BoardCard;
    const board = { triage: [], maps: [], backlog: [open], ready: [], in_progress: [], in_review: [] };
    const moves = [{ projectId: 'p1', issueId: 'I_12', from: 'backlog' as const, to: 'done' as const, phase: 'checking' as const }];
    expect(withPendingMoves(board, moves, 'p1').backlog).toEqual([]);
    expect(withPendingDone(board, { expanded: true, loaded: true, cards: [older] }, moves, 'p1').cards.map(item => item.number)).toEqual([12, 3]);
    expect(withPendingDone(board, { expanded: false, loaded: false, cards: [] }, moves, 'p1').cards).toEqual([]);
  });
});

describe('card bloqueado na Fila Ready', () => {
  const blocked = (situation: BoardCard['situation'], column: BoardCard['column'] = 'ready') => ({ kind: 'issue' as const, column, situation, assignees: [], triage: null, issue_version: 'a'.repeat(64) });

  it('AC-4: in the Fila Ready the seal is "Na Fila Ready · aguarda #N", the first two blockers and "+k"; outside it stays "Bloqueada"', () => {
    expect(badgeOf(blocked({ code: 'blocked', blocked_by: [7], queueable: true, in_queue: true }))).toEqual({ text: 'Na Fila Ready · aguarda #7', tone: 'queue' });
    expect(badgeOf(blocked({ code: 'blocked', blocked_by: [7, 8], queueable: true, in_queue: true }))?.text).toBe('Na Fila Ready · aguarda #7, #8');
    expect(badgeOf(blocked({ code: 'blocked', blocked_by: [7, 8, 9, 10, 11], queueable: true, in_queue: true }))?.text).toBe('Na Fila Ready · aguarda #7, #8 +3');
    expect(badgeOf(blocked({ code: 'blocked', blocked_by: [7, 8], queueable: true }, 'backlog'))?.text).toBe('Bloqueada por #7, #8');
    expect(badgeOf(blocked({ code: 'blocked', blocked_by: [7] }))?.text).toBe('Bloqueada por #7');
  });

  it('AC-1/AC-2/AC-3: only a blocked card that meets the other conditions of Disponível is dragged, and it never offers Executar nor Iniciar agora', () => {
    const queueable = blocked({ code: 'blocked', blocked_by: [7], queueable: true }, 'backlog');
    expect(canDrag(queueable, false)).toBe(true);
    expect(canDrag(blocked({ code: 'blocked', blocked_by: [7], queueable: true, in_queue: true }), false)).toBe(true);
    expect(canDrag(queueable, true)).toBe(false);
    expect(canDrag(blocked({ code: 'blocked', blocked_by: [7] }, 'backlog'), false)).toBe(false);
    expect(canDrag(blocked({ code: 'blocked', blocked_by: [7], queueable: true }, 'in_progress'), false)).toBe(false);
    for (const input of [queueable, blocked({ code: 'blocked', blocked_by: [7], queueable: true, in_queue: true })]) {
      expect(executeLabel(input, false)).toBeNull();
      expect(executeLabel(input, true)).toBeNull();
    }
  });
});
