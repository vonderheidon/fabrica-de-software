# Nova fábrica de software

Vocabulário exclusivo do produto novo especificado nesta pasta. Não altera o domínio nem a operação do Aula IA atual; em particular, Ready aqui representa fila, não o gatilho por transição do glossário da raiz.

## Language

**Fábrica**:
Produto organizado em torno do fluxo de skills do Matt Pocock: prepara projetos, abre as sessões em que o operador conduz descoberta e planejamento com um agente e conduz implementação, verificação, revisão e entrega das issues resultantes. O estado da descoberta e do planejamento vive nas issues e nos documentos do repositório, nunca na Fábrica.
_Avoid_: Dono do estado da descoberta, gerador de especificações, ferramenta genérica de agentes

**Esteira**:
Execução coordenada do trabalho de uma conta responsável, com projetos habilitados, fila e tentativas acompanhadas.
_Avoid_: Quadro, equipe permanente

**Projeto**:
Unidade cadastrada que associa um repositório, sua origem de trabalho e configurações reutilizáveis. Sua identidade não depende do nome ou da existência de remoto.
_Avoid_: Pasta como identidade, GitHub Project como sinônimo

**Pasta do projeto**:
Checkout Git local do projeto, mantido pelo operador, onde as entregas com commit aterrissam. É distinta do ambiente da issue, onde o trabalho acontece isolado.
_Avoid_: Projeto original, ambiente da issue, destino escolhido por tentativa

**Pasta dos projetos**:
Pasta fixa `/projetos` do contêiner, montada de `./projetos` ao lado do `compose.yaml`, onde ficam os checkouts Git dos projetos do usuário. Só as suas subpastas diretas que são checkouts Git podem ser cadastradas; clone e scaffold criam a pasta ali. O banco guarda o caminho do contêiner; o caminho do host só é exibido e copiado.
_Avoid_: Raiz configurável, pasta escolhida pelo usuário

**Quadro**:
GitHub Project associado a um projeto e espelhado pela Fábrica como superfície de trabalho compartilhada com a equipe, um projeto por vez.
_Avoid_: Kanban monitorado, tela do GitHub Projects

**Disponível**:
Situação de uma issue aberta do Quadro, em Backlog ou Ready, com o rótulo `ready-for-agent`, objetivo e critérios de aceite válidos, sem sub-issues, sem bloqueadores abertos e sem responsável ou com a conta como única responsável.
_Avoid_: Pronta para Play, pronta

**Fechada fora de Done**:
Situação de uma issue fechada no GitHub cujo card ficou em outra coluna do Quadro, em geral porque a automação "Item closed" do Project está desligada. O card mostra "Fechada · fora de Done" e é o único que o operador pode arrastar para Done; a Fábrica nunca o move sozinha.
_Avoid_: Indisponível, issue concluída

**Triagem**:
Raia do Quadro onde ficam as issues abertas que ainda não entraram no fluxo de execução: sem rótulo de estado, `needs-triage`, `needs-info` ou com rótulos de estado em conflito. Cada card diz o motivo, e a ação do card abre o Guia com `/triage` na issue. Só `ready-for-agent` roda na esteira; `ready-for-human` segue como Implementação humana e `wontfix` não aparece.
_Avoid_: Backlog, fila de entrada

**Mapa**:
Issue aberta com o rótulo `wayfinder:map`, que registra a exploração conduzida pelo `/wayfinder`. Aparece na raia Mapas com o progresso de seus tickets e nunca roda na esteira.
_Avoid_: Épico, spec

**Ticket**:
Sub-issue de um Mapa, com um rótulo `wayfinder:<tipo>` (`research`, `prototype`, `grilling` ou `task`). Não tem card próprio: aparece dentro do Mapa, e a ação "próximo ticket" abre o Guia com `/wayfinder` no ticket da fronteira. Não é a issue executável de uma Spec, que roda como tentativa.
_Avoid_: Tarefa, issue executável

**Configurar fluxo**:
Ação do projeto que prepara um projeto existente para o fluxo do Matt Pocock (rótulos, Quadro e bloco `## Agent skills`, como o `/setup-matt-pocock-skills`) e oferece marcar em lote issues abertas como `ready-for-agent`. Tem recibo persistido e pode ser repetida.
_Avoid_: Setup, reconfigurar projeto

**Implementação humana**:
Situação de uma issue com `ready-for-human`: pertence à coluna de seu Status, mas a Fábrica não a executa, porque quem implementa é uma pessoa.
_Avoid_: Bloqueada, indisponível

**Spec**:
Issue que descreve uma funcionalidade e agrupa como sub-issues os tickets que a implementam. Não roda na esteira; quem roda é cada ticket. O Quadro reconhece a Spec pelo título `Spec:` (a `/to-spec` publica assim) ou, já com tickets, pelas sub-issues; uma issue com `Spec:` no título que seja sub-issue de outra é um ticket. Antes dos tickets, o card da Spec mostra **Gerar tickets**, ação do Guia que manda a Sessão do Guia rodar `/to-tickets` sobre ela, e nunca Executar. Com a primeira sub-issue, o card passa a mostrar o progresso dos tickets.
_Avoid_: PRD, épico, issue executável

**Agent Brief**:
Comentário que a triagem publica ao marcar uma issue como `ready-for-agent`, com o comportamento esperado e os critérios de aceite. Quando o autor tem permissão de escrita no repositório, o brief mais recente é o contrato da issue e prevalece sobre o corpo.
_Avoid_: Comentário qualquer, descrição da issue

**Executar**:
Comando do operador que assume uma issue Disponível para a conta e inicia uma tentativa na hora, se a esteira estiver livre, ou a coloca na Fila Ready, se estiver ocupada.
_Avoid_: Play, Preparar

**Reexecutar**:
Executar sobre uma issue cuja última tentativa terminou sem fechá-la; com a esteira ocupada, a issue entra uma única vez na Fila Ready, sem nova tentativa automática depois.
_Avoid_: Nova tentativa automática, retry

**Comando do operador**:
Escrita no GitHub fora de uma tentativa, feita só por ação explícita do operador: assumir a issue para a conta, desfazer só a própria atribuição (numa corrida ou ao arrastar de volta para Backlog), mover a issue entre Backlog e Ready (com a posição onde o card foi solto), levar para Done uma issue Fechada fora de Done ou reordenar um card dentro de Backlog ou Ready, o dele ou de um colega, sem mudar a atribuição.
_Avoid_: Sincronização, automação

**Fila Ready**:
Issues em Ready atribuídas exclusivamente à conta responsável pela esteira e ainda não consumidas por uma tentativa desde que entraram na fila. Arrastar um card do Backlog para Ready o atribui à conta e o coloca na fila, sem iniciá-lo na hora (a esteira ligada o pega no rodízio; pausada, ele espera); arrastá-lo de volta para Backlog fecha o ciclo e remove só a atribuição da própria conta. Também entra o card bloqueado enfileirado: o que cumpre tudo de Disponível, menos "sem bloqueadores abertos", é arrastado para Ready e espera lá ("Na Fila Ready · aguarda #N"), sem posição e fora de "Próximos candidatos", até o bloqueador fechar; então segue como qualquer card da fila. Executar e Iniciar agora continuam exigindo Disponível.
_Avoid_: Evento de transição Ready, qualquer card em Ready

**Ordem da fila**:
Rodízio entre os projetos com automação ligada, por nome (A–Z, ID como desempate), que avança só nos inícios automáticos. Dentro do projeto, segue sempre a posição no Quadro (a que o operador muda ao reordenar os cards de Ready), com o número da issue só como desempate quando falta posição.

**Tentativa**:
Execução identificada de uma issue, com configuração de partida, resultados, sessões e evidências próprios. Ela mantém vínculo explícito ao ambiente da issue e não substitui o histórico de tentativas anteriores.
_Avoid_: Rodada, reinício do agente

**Rodada**:
Ciclo de implementação, verificação e revisão dentro de uma tentativa. Uma correção abre outra rodada, numerada a partir de 1.
_Avoid_: Nova tentativa

**Passagem**:
Trabalho de um papel em uma rodada, com resultado e vínculo próprios, associado à sessão lógica desse papel na tentativa.
_Avoid_: Terminal, conversa

**Resultado do Implementador**:
Resultado estruturado da passagem com as validações técnicas pertinentes realizadas pelo agente e evidências vinculadas à identidade imutável da versão. Cada correção exige novo resultado para a nova versão.
A fábrica não cadastra comandos de validação nem inicia executor manual.

**Sessão lógica OMP**:
Conversa própria de um papel dentro de uma tentativa, compartilhada pelas passagens daquele papel nas rodadas. Outra tentativa recebe uma sessão nova, mesmo quando usa o mesmo terminal físico.
_Avoid_: Terminal Maestri, sessão restaurada após reinício

**Terminal gerenciado**:
Terminal físico Maestri cuja identidade e posse foram registradas pela fábrica. Pode ser reutilizado após uma observação atual confirmar identidade e disponibilidade; incerteza ou ocupação não é liberada por tempo.
_Avoid_: Terminal manual, sessão lógica

**Terminal-âncora**:
Terminal Maestri em que o operador abre a fábrica; os terminais gerenciados nascem dele e param quando ele fecha ou a fábrica cai.
_Avoid_: Terminal do controlador, terminal gerenciado

**Papel**:
Responsabilidade de um agente da Fábrica: Implementador ou Revisor no ciclo de uma tentativa, ou Guia fora dela; distinta do executor, modelo e especialização.
_Avoid_: Provider, especialização

**Guia**:
Papel que conversa com o operador fora de tentativa, lê o estado do projeto e indica o fluxo de descoberta, planejamento ou execução adequado. Não comanda outros agentes nem guarda estado próprio.
_Avoid_: Orquestrador, assistente

**Sessão do Guia**:
Conversa do operador com o Guia na superfície de interação, mantida enquanto o operador quiser. Chamar o Guia foca a sessão corrente do projeto (ou lhe envia a instrução da ação escolhida); só "Iniciar projeto" e "Nova sessão" abrem outra, e uma nova abre também quando a corrente já foi fechada. A sessão corrente é a que o Maestri ainda mostra, não um registro da Fábrica. A continuidade entre sessões vem das issues e dos documentos do repositório.
_Avoid_: Conversa permanente do projeto, tentativa, passagem

**Perfil de execução**:
Escolhas reutilizáveis de executor, modelo, esforço e orientação para um papel; não substituem seus critérios ou permissões.
_Avoid_: Sessão, terminal

**Ajustes da issue**:
Escolhas de execução guardadas na Fábrica para uma issue (modo de entrega, perfis do Implementador e do Revisor, branch de entrega e orientação), válidas em toda execução até o operador voltar ao padrão do projeto.
_Avoid_: Preparação, ajuste da tentativa

**Ambiente da issue**:
Área de trabalho identificada pelo projeto, repositório e ID estável da issue. O vínculo de cada tentativa registra o ambiente físico, a origem e a base de comparação. Ambientes históricos ambíguos permanecem como candidatos até sua identidade e elegibilidade serem verificadas.
_Avoid_: Pasta como identidade, clone automaticamente escolhido

**Vínculo da tentativa ao ambiente**:
Registro persistido que associa uma tentativa ao ambiente da issue, identifica a origem do conteúdo inicial e conserva a base usada para comparar sua entrega. O caminho físico sozinho não estabelece a identidade da issue.
_Avoid_: Associação inferida pelo nome ou caminho da pasta

**Entrega**:
Conjunto identificado de alterações e evidências produzido pela tentativa, independente da conversa do agente.
_Avoid_: Resposta textual, qualquer diff presente

**Versão de entrega**:
Identidade do conteúdo associado aos resultados e evidências das validações técnicas pertinentes e à revisão independente. Aprovação de uma versão não aprova alterações posteriores.
_Avoid_: HEAD como único identificador, sessão aprovada

**Modo de entrega**:
Percurso escolhido entre ICR, ICR + Commit e ICR + Commit + PR.
_Avoid_: Permissão permanente de publicação

**ICR**:
Implement -> Code-review: Implementação, validações técnicas pertinentes registradas pelo Implementador e revisão independente, com resultado e alterações disponíveis sem commit de entrega.
_Avoid_: Código integrado, PR criada

**Branch de entrega**:
Opção dos modos com commit que define onde o commit aterrissa na pasta do projeto: na branch em checkout, que serve de base da tentativa e permite empilhar várias issues numa mesma branch, ou em uma branch nova, criada a partir da branch base e que passa a ser a branch em checkout. O padrão pertence ao projeto, é o que a fila usa, e pode ser trocado nos Ajustes da issue ou na Elevação de ICR; o modo com PR sempre usa branch nova.
_Avoid_: Quarto modo de entrega, branch base

**Elevação de ICR**:
Publicação posterior de um ICR aprovado como Commit ou PR, com a Branch de entrega escolhida nesse momento, a partir da versão aprovada guardada no histórico da issue e sem nova revisão; funciona depois da limpeza do ambiente, e uma base que avançou leva à rodada de integração.
_Avoid_: Nova tentativa, nova revisão

**Linha da entrega**:
Etapas da entrega no detalhe da tentativa (Versão aprovada, Commit, PR aberta, Limpeza), cada uma com estado ok, atenção ou inativo e a ação que resolve o problema no lugar.
_Avoid_: Destino de publicação por tentativa

**Publicação**:
Efeitos de entrega executados pelo controlador conforme o modo escolhido, separados da aprovação técnica.
_Avoid_: Aprovação, merge

**Decisão humana**:
Resposta necessária para resolver uma escolha de escopo ou alternativas, sem implicar falha nem cancelamento da tentativa.
_Avoid_: Bloqueio por qualquer erro de ferramenta

**Interrupção**:
Perda do acompanhamento necessário para continuar automaticamente, sem presumir encerramento físico dos recursos.
_Avoid_: Recursos parados, retomada automática

**Limpeza do ambiente**:
Remoção da área de trabalho do ambiente da issue depois da entrega, preservando as versões aprovadas, as evidências e o histórico das tentativas. Pode ser automática, depois de commit confirmado (Commit) ou PR aberta (PR), ou manual; no ICR é só manual. Uma falha na limpeza não desfaz a entrega: a limpeza fica pendente com o motivo até o operador remover o ambiente.
_Avoid_: Exclusão da issue, cancelamento, remoção do histórico

**Cancelamento**:
Revogação da continuidade e publicação da tentativa pelo operador ou por uma condição terminal, distinta da conclusão da limpeza.
_Avoid_: Teardown concluído, exclusão de trabalho

**Superfície de interação**:
Meio em que o operador conversa com o agente; inicialmente um terminal comum Maestri com TUI OMP.
_Avoid_: Canal de resultados, requisito de terminal para qualquer executor futuro
