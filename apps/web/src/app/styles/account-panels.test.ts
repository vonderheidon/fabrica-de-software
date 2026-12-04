import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('./settings.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

/** Corpo da primeira regra cujo seletor contém exatamente `selector` (lista separada por vírgula). */
function declarations(selector: string): string {
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = (match[1] ?? '').split(',').map(part => part.trim());
    if (selectors.includes(selector)) return match[2] ?? '';
  }
  return '';
}

describe('espaçamento dos painéis de conta (GitHub e IA)', () => {
  it('separa os botões de provedor entre si e dos avisos', () => {
    const rule = declarations('.ai-login-providers');
    expect(rule).toMatch(/display:\s*flex/);
    expect(rule).toMatch(/flex-wrap:\s*wrap/);
    expect(rule).toMatch(/gap:\s*10px/);
    expect(rule).toMatch(/margin:\s*14px 0 18px/);
  });

  it('põe os campos da chave de API em grade com espaço', () => {
    expect(declarations('.ai-login-api-key')).toMatch(/margin-top:/);
    const form = declarations('.ai-login-api-key > form');
    expect(form).toMatch(/display:\s*grid/);
    expect(form).toMatch(/gap:\s*8px/);
  });

  it('afasta o botão do GitHub dos avisos logo abaixo', () => {
    const rule = declarations('.github-login');
    expect(rule).toMatch(/display:\s*grid/);
    expect(rule).toMatch(/gap:\s*12px/);
  });

  it('separa visivelmente os blocos GitHub e IA', () => {
    expect(declarations('.github-setup-panel + .ai-login')).toMatch(/margin-top:\s*20px/);
  });
});
