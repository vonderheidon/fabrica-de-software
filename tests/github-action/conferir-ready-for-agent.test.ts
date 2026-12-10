import { describe, expect, it } from 'vitest';
import { conferir, type ClienteGitHub, type IssueConferida } from '../../.github/actions/conferir-ready-for-agent/conferir.ts';
import { interpretIssue } from '../../apps/controller/src/modules/pipeline/criteria.ts';

const corpo = (criterios: string, objetivo = 'Entregar o recurso observável.') => `## O que construir\n${objetivo}\n\n## Critérios de aceite\n${criterios}\n`;
const issue = (parcial: Partial<IssueConferida> = {}): IssueConferida => ({
  number: 7, title: 'Ticket', body: corpo('- [ ] Primeiro\n- [x] Segundo'), labels: ['ready-for-agent'], subIssues: 0, ...parcial,
});
function cliente() {
  const comentarios: string[] = []; const removidos: string[] = [];
  const api: ClienteGitHub = {
    comentar: async (_n, texto) => { comentarios.push(texto); },
    removerRotulo: async (_n, rotulo) => { removidos.push(rotulo); },
  };
  return { api, comentarios, removidos };
}

describe('conferência de issues ready-for-agent', () => {
  it('AC-1: lista simples recebe comentário apontando o problema e perde o rótulo', async () => {
    const c = cliente();
    const r = await conferir(issue({ body: corpo('- Primeiro\n- [ ] Segundo') }), c.api);
    expect(r.resultado).toBe('reprovada');
    expect(c.comentarios).toHaveLength(1);
    expect(c.comentarios[0]).toContain('- Primeiro');
    expect(c.comentarios[0]).toContain('- [ ]');
    expect(c.removidos).toEqual(['ready-for-agent']);
  });

  it.each([
    ['quebra de linha duplicada', corpo('- [ ] Um').replaceAll('\n', '\r\r')],
    ['acentuação corrompida', corpo('- [ ] Validação').replace('ção', 'Ã§Ã£o')],
  ])('AC-2: %s recebe comentário e perde o rótulo', async (_nome, body) => {
    const c = cliente();
    const r = await conferir(issue({ body }), c.api);
    expect(r.resultado).toBe('reprovada');
    expect(c.comentarios).toHaveLength(1);
    expect(c.removidos).toEqual(['ready-for-agent']);
  });

  it.each([
    ['sem objetivo', '## Critérios de aceite\n- [ ] Um\n'],
    ['sem critérios', '## O que construir\nFazer algo.\n'],
  ])('AC-3: issue %s recebe comentário e perde o rótulo', async (_nome, body) => {
    const c = cliente();
    const r = await conferir(issue({ body }), c.api);
    expect(r.resultado).toBe('reprovada');
    expect(c.comentarios).toHaveLength(1);
    expect(c.removidos).toEqual(['ready-for-agent']);
  });

  it('AC-4: issue válida, com checklist, não recebe comentário e mantém o rótulo', async () => {
    const c = cliente();
    const r = await conferir(issue(), c.api);
    expect(r.resultado).toBe('aprovada');
    expect(c.comentarios).toEqual([]);
    expect(c.removidos).toEqual([]);
  });

  it('AC-5: issue com sub-issues não é verificada', async () => {
    const c = cliente();
    const r = await conferir(issue({ body: 'sem formato algum', subIssues: 3 }), c.api);
    expect(r.resultado).toBe('ignorada');
    expect(c.comentarios).toEqual([]);
    expect(c.removidos).toEqual([]);
  });

  it('AC-6: usa o leitor de critérios da Fábrica: o que ele recusa a Action recusa, com a mesma mensagem', async () => {
    const body = corpo('- [ ] [ac-1] A\n- [ ] [ac-1] B');
    const motivos = interpretIssue({ title: 'Ticket', body }).reasons;
    expect(motivos).toEqual(['CRITERION_ID_DUPLICATED']);
    const c = cliente();
    const r = await conferir(issue({ body }), c.api);
    expect(r.resultado).toBe('reprovada');
    expect(c.comentarios[0]).toContain('Dois ou mais critérios usam o mesmo identificador.');
  });

  it('o comentário traz o aviso de que foi gerado por automação', async () => {
    const c = cliente();
    await conferir(issue({ body: corpo('- Primeiro') }), c.api);
    expect(c.comentarios[0]).toMatch(/gerado por automação/i);
  });

  it('issue sem o rótulo ready-for-agent não é verificada', async () => {
    const c = cliente();
    const r = await conferir(issue({ body: 'lixo', labels: ['bug'] }), c.api);
    expect(r.resultado).toBe('ignorada');
    expect(c.comentarios).toEqual([]);
  });
});
