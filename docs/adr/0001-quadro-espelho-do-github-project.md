# Quadro como espelho do GitHub Project, com o controlador como leitor único

O Quadro da Fábrica espelha o GitHub Project V3 de cada projeto em vez de manter um quadro próprio: o GitHub Project continua sendo a fonte compartilhada com a equipe, e a Fábrica só escreve nele por comando do operador (atribuir a própria conta, desfazer a própria atribuição numa corrida, mover entre Backlog e Ready; arrastar para Ready também atribui a própria conta e a coloca na Fila Ready, e arrastar de volta para Backlog também remove a própria atribuição, nunca a de outra pessoa). O controlador é o único processo que lê o GitHub e guarda o Quadro num snapshot **só em memória**, servido à interface e avisado por SSE; após reinício o snapshot começa vazio e é ressincronizado sob demanda. A escolha elimina o rate limit causado por vários loops de polling (interface, scheduler, observação de autoridade) e evita duplicar cards e corpos de issue no SQLite, aceitando uma leitura inicial depois de cada reinício.

**Escopo do "leitor único":** a regra vale para as leituras que a própria Fábrica faz, para o Quadro e para as telas. Não vale para os agentes que trabalham numa conversa com o operador, como o Guia. As skills desses agentes (`/triage`, `/wayfinder`, `/to-tickets`) leem e escrevem issues pelo `gh`, do mesmo jeito que faria qualquer pessoa da equipe. Quando uma Sessão do Guia termina, a Fábrica ressincroniza o Quadro.

## Considered Options

- **Quadro próprio na Fábrica**: rejeitado; quebraria o trabalho em equipe, que já vive no GitHub Project.
- **Polling direto do navegador**: rejeitado; multiplica chamadas por aba e foi a causa do rate limit.
- **Cache do Quadro no SQLite**: rejeitado; copia conteúdo do GitHub para o banco, contra a regra de persistir só o estado operacional, e cria uma segunda verdade para reconciliar. A segurança contra colegas vem da conferência ao vivo (`beforeSend` + confirmação pelo estado que o GitHub devolve na escrita, ou por leitura) em cada escrita, não da frescura do snapshot.
