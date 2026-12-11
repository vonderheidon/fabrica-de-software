# Skills do Matt Pocock como dependência obrigatória, instaladas no volume

Os papéis da Fábrica (Implementador, Revisor e Guia) chamam as skills do Matt Pocock pelo nome em vez de copiar o conteúdo delas para os próprios prompts. Por isso o plugin `mattpocock-skills` deixa de ser algo que "o ambiente fornece" e passa a ser dependência obrigatória. O comando `fabrica` instala o plugin pelo marketplace do OMP no volume de dados (`/data/omp`) e o reinstala sempre que estiver ausente. A cada início, ele confere uma lista versionada com os nomes das skills exigidas. Se alguma faltar, o controlador sobe, mas bloqueia o lançamento de agentes e diz quais skills faltam. A atualização do plugin fica a cargo do operador: o `omp update` do início não inclui plugins.

O mesmo vale para o setup de projeto. O clone, o scaffold e o "Configurar fluxo" copiam os modelos do `/setup-matt-pocock-skills` direto do plugin instalado, com as respostas padrão da skill (GitHub, rótulos padrão, single-context), e seguem as regras dela para o bloco `## Agent skills`. A Fábrica não mantém modelos próprios. Os modelos antigos dela tinham sido reescritos e perderam seções de que as skills dependem, como "Wayfinding operations".

## Considered Options

- **Copiar as skills na imagem**: rejeitado. Congela as skills na release da Fábrica, e o operador não consegue atualizá-las nem trocá-las sem gerar uma nova imagem.
- **Instalar por projeto (`.omp/plugins` no repositório)**: rejeitado. Escreve no repositório do usuário, algo que o scaffold evita de propósito.
- **Só verificar e avisar, sem instalar**: rejeitado. Sem as skills os papéis perdem a disciplina que se espera deles, então a ausência não pode ser só um aviso.
- **Exigir uma versão exata do plugin**: rejeitado. Impediria o operador de atualizar. Conferir os nomes já detecta o risco real, que é uma skill renomeada ou removida.
- **Modelos de setup próprios da Fábrica**: rejeitado. Eles se afastaram da skill e ficaram desatualizados.

## Emenda (2026-12-11): o texto das skills é entregue na passagem

As skills continuam vindo do plugin, sem cópia no repositório. Mas, em execução real, citar a skill pelo nome não fez os agentes usá-la. Por isso a Fábrica lê o `SKILL.md` de `tdd` e `code-review` do plugin instalado e o entrega na instrução da passagem, com o hash fixado. Isso substitui o trecho "em vez de copiar o conteúdo delas para os próprios prompts" apenas nesse ponto: o conteúdo não é copiado para a Fábrica, é lido do plugin no momento do lançamento. O resultado da passagem precisa trazer a prova vermelho-verde (Implementador) e a avaliação Standards (Revisor), e a Fábrica recusa o que vier sem elas.
