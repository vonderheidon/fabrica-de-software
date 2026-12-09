import { describe, expect, it } from 'vitest';
import { parseInline, parseMarkdown } from './markdown-parse.js';

describe('issue Markdown', () => {
  it('reads paragraphs, lists and code fences, keeping wrapped list items together', () => {
    expect(parseMarkdown('Primeira linha\ncontinua aqui.\n\n- um\n- dois\n  continua\n\n1. a\n2. b\n\n```\ncódigo <b>\n```')).toEqual([
      { kind: 'paragraph', text: 'Primeira linha continua aqui.' },
      { kind: 'list', ordered: false, items: ['um', 'dois continua'] },
      { kind: 'list', ordered: true, items: ['a', 'b'] },
      { kind: 'code', text: 'código <b>' },
    ]);
  });

  it('marks code and bold spans and leaves everything else as plain text, never as HTML', () => {
    expect(parseInline('use `npm test` e **cuidado** <script>')).toEqual([
      { kind: 'text', text: 'use ' }, { kind: 'code', text: 'npm test' }, { kind: 'text', text: ' e ' }, { kind: 'bold', text: 'cuidado' }, { kind: 'text', text: ' <script>' }]);
  });
});
