import { describe, expect, it } from 'vitest';
import { check, type GitHubClient, type CheckedIssue } from '../../.github/actions/check-ready-for-agent/check.ts';
import { interpretIssue } from '../../apps/controller/src/modules/pipeline/criteria.ts';

const issueBody = (criteria: string, objective = 'Entregar o recurso observável.') => `## O que construir\n${objective}\n\n## Critérios de aceite\n${criteria}\n`;
const issue = (partial: Partial<CheckedIssue> = {}): CheckedIssue => ({
  number: 7, title: 'Ticket', body: issueBody('- [ ] Primeiro\n- [x] Segundo'), labels: ['ready-for-agent'], subIssues: 0, parentTitle: null, ...partial,
});
function client() {
  const comments: string[] = []; const removed: string[] = [];
  const api: GitHubClient = {
    comment: async (_n, text) => { comments.push(text); },
    removeLabel: async (_n, label) => { removed.push(label); },
  };
  return { api, comments, removed };
}

describe('conferência de issues ready-for-agent', () => {
  it('AC-1: lista simples recebe comentário apontando o problema e perde o rótulo', async () => {
    const c = client();
    const r = await check(issue({ body: issueBody('- Primeiro\n- [ ] Segundo') }), c.api);
    expect(r.outcome).toBe('failed');
    expect(c.comments).toHaveLength(1);
    expect(c.comments[0]).toContain('- Primeiro');
    expect(c.comments[0]).toContain('- [ ]');
    expect(c.removed).toEqual(['ready-for-agent']);
  });

  it.each([
    ['quebra de linha duplicada', issueBody('- [ ] Um').replaceAll('\n', '\r\r')],
    ['acentuação corrompida', issueBody('- [ ] Validação').replace('ção', 'Ã§Ã£o')],
  ])('AC-2: %s recebe comentário e perde o rótulo', async (_nome, body) => {
    const c = client();
    const r = await check(issue({ body }), c.api);
    expect(r.outcome).toBe('failed');
    expect(c.comments).toHaveLength(1);
    expect(c.removed).toEqual(['ready-for-agent']);
  });

  it.each([
    ['sem objetivo', '## Critérios de aceite\n- [ ] Um\n'],
    ['sem critérios', '## O que construir\nFazer algo.\n'],
  ])('AC-3: issue %s recebe comentário e perde o rótulo', async (_nome, body) => {
    const c = client();
    const r = await check(issue({ body }), c.api);
    expect(r.outcome).toBe('failed');
    expect(c.comments).toHaveLength(1);
    expect(c.removed).toEqual(['ready-for-agent']);
  });

  it('AC-4: issue válida, com checklist, não recebe comentário e mantém o rótulo', async () => {
    const c = client();
    const r = await check(issue(), c.api);
    expect(r.outcome).toBe('passed');
    expect(c.comments).toEqual([]);
    expect(c.removed).toEqual([]);
  });

  it('AC-5: issue com sub-issues não é verificada', async () => {
    const c = client();
    const r = await check(issue({ body: 'sem formato algum', subIssues: 3 }), c.api);
    expect(r.outcome).toBe('skipped');
    expect(c.comments).toEqual([]);
    expect(c.removed).toEqual([]);
  });

  it('Spec recém-publicada (título "Spec:", sem sub-issues nem pai) não é verificada e mantém o rótulo', async () => {
    const c = client();
    const r = await check(issue({ title: 'Spec: correções da homologação', body: '## Problem Statement\nTexto.' }), c.api);
    expect(r.outcome).toBe('skipped');
    expect(c.comments).toEqual([]);
    expect(c.removed).toEqual([]);
  });

  it('Spec sub-issue de um mapa do wayfinder não é verificada e mantém o rótulo', async () => {
    const c = client();
    const r = await check(issue({ title: 'Spec: correções', body: '## Problem Statement\nTexto.', parentTitle: 'Mapa: correções' }), c.api);
    expect(r.outcome).toBe('skipped');
    expect(c.removed).toEqual([]);
  });

  it('ticket com título "Spec:" filho de uma Spec é verificado como ticket', async () => {
    const c = client();
    const r = await check(issue({ title: 'Spec: detalhe', body: 'sem formato algum', parentTitle: 'Spec: a principal' }), c.api);
    expect(r.outcome).toBe('failed');
    expect(c.removed).toEqual(['ready-for-agent']);
  });

  it('AC-6: usa o leitor de critérios da Fábrica: o que ele recusa a Action recusa, com a mesma mensagem', async () => {
    const body = issueBody('- [ ] [ac-1] A\n- [ ] [ac-1] B');
    const reasons = interpretIssue({ title: 'Ticket', body }).reasons;
    expect(reasons).toEqual(['CRITERION_ID_DUPLICATED']);
    const c = client();
    const r = await check(issue({ body }), c.api);
    expect(r.outcome).toBe('failed');
    expect(c.comments[0]).toContain('Dois ou mais critérios usam o mesmo identificador.');
  });

  it('o comentário traz o aviso de que foi gerado por automação', async () => {
    const c = client();
    await check(issue({ body: issueBody('- Primeiro') }), c.api);
    expect(c.comments[0]).toMatch(/gerado por automação/i);
  });

  it('issue sem o rótulo ready-for-agent não é verificada', async () => {
    const c = client();
    const r = await check(issue({ body: 'lixo', labels: ['bug'] }), c.api);
    expect(r.outcome).toBe('skipped');
    expect(c.comments).toEqual([]);
  });
});

describe('issue triada: o Agent Brief em comentário é o contrato', () => {
  const rawBody = 'Descrição solta do usuário, sem seções.';
  const brief = '## Agent Brief\n\n**Objective:** Entregar o recurso.\n\n**Acceptance criteria:**\n- Primeiro\n- Segundo\n';

  it('mantém o rótulo de uma issue de corpo cru cujo brief tem objetivo e critérios', async () => {
    const c = client();
    const r = await check(issue({ body: rawBody, agentBrief: brief }), c.api);
    expect(r.outcome).toBe('passed');
    expect(c.comments).toEqual([]);
    expect(c.removed).toEqual([]);
  });

  it('o corpo de formato inválido não pesa quando o brief prevalece, como no leitor de critérios', async () => {
    const c = client();
    const r = await check(issue({ body: issueBody('- lista simples'), agentBrief: brief }), c.api);
    expect(r.outcome).toBe('passed');
    expect(interpretIssue({ title: 'Ticket', body: issueBody('- lista simples'), agentBrief: brief }).executable).toBe(true);
  });

  it('um brief sem critérios remove o rótulo mesmo que o corpo seja válido', async () => {
    const c = client();
    const r = await check(issue({ agentBrief: '## Agent Brief\n\n**Objective:** Só objetivo.\n' }), c.api);
    expect(r.outcome).toBe('failed');
    expect(c.removed).toEqual(['ready-for-agent']);
  });

  it('um brief com acentuação corrompida remove o rótulo', async () => {
    const c = client();
    const r = await check(issue({ agentBrief: brief.replace('recurso', 'recursÃ£o') }), c.api);
    expect(r.outcome).toBe('failed');
    expect(c.comments[0]).toContain('O Agent Brief');
  });
});

describe('mensagem do comentário', () => {
  it('não duplica a pontuação quando o critério termina em ponto', async () => {
    const c = client();
    await check(issue({ body: issueBody('- Primeiro critério.\n- [ ] Segundo') }), c.api);
    const comment = c.comments[0]!;
    expect(comment).toContain('`- Primeiro critério.`');
    expect(comment).toContain('`- [ ] Primeiro critério.`');
    expect(comment).not.toMatch(/\.`\./);
    expect(comment).not.toMatch(/\.\./);
  });
});
