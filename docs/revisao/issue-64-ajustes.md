# Ajustes pós-issue 64 (contêiner Linux)

Registro por partes dos bugs e otimizações encontrados após a implementação.
Branch: `fix/primeira-configuracao`.

## 1. Primeira configuração (assistente de primeiro uso)

### Observado
- Polling em repouso (25 s, sem conta conectada): `/first-use` a cada 3 s,
  `/attempts` a cada 5 s, `/settings` a cada ~12 s. Normal, não é o loop.
- Selo do topo oscilou entre "Falha nas atualizações" e "Atualizações conectadas";
  o stream SSE (`/events/stream`) reconectou 5 vezes em ~6 min.
- Login do GitHub: concluído sem loop.
- Relato: após conectar as contas, a tela fica "em loop". Suspeita agora na etapa
  "Conectar a IA" (Claude). Investigando.

### Melhoria visual — painel "Conta de IA"
- Faltava espaço entre os botões "Conectar Claude"/"Conectar ChatGPT" (colados) e
  entre eles e "Usar chave de API".
- Origem: `apps/web/src/features/onboarding/AiLoginPanel.tsx` usa as classes
  `.ai-login-providers` e `.ai-login-api-key`, que não têm CSS nenhum.
- Proposta (não aplicada): em `apps/web/src/app/styles/settings.css`,
  `.ai-login-providers` com flex + gap 10px + margem 14/18px, e campos de
  `.ai-login-api-key` em grade com gap 8px.

### Linha do tempo do login do Claude (2026-12-04, host Linux, rede bridge `fabrica_default`)
| Hora | Portal |
|---|---|
| 14:07:29 | painel `#principal/dashboard` |
| 14:09:07 | `claude.ai/login?...returnTo=/oauth/authorize...redirect_uri=localhost:54545/callback` |
| 14:09:47 | `claude.ai/oauth/authorize` (autorização) |
| 14:09:52 → | `maestri: error: portal not loaded, reload it in the canvas first` (fica assim) |

- Depois disso o `omp login` já tinha terminado (não aparece entre os processos do contêiner).
- O log do omp só mostra `xdg-open ENOENT` (esperado: não há navegador no contêiner).
- A porta 54545 está publicada em 127.0.0.1, então neste setup o relay está ativo
  (rede bridge, não a rede do host de `compose.linux.yaml`).

### Hipótese de causa
- A página de sucesso do provedor fecha a própria janela e **descarrega** o portal.
- `panel-portal.ts:93` `backToPanel`: tenta `portal navigate` e, se falhar, usa
  `portal edit --url`. O `edit` só troca a URL guardada; o portal continua
  descarregado até alguém clicar em recarregar no canvas. Pela CLI ele segue em
  "portal not loaded".
- Falta confirmar o que o usuário vê como "loop" (recarregando sem parar? volta ao
  login?) e se o login do Claude foi gravado.

### Confirmação com o usuário (print do canvas)
- O login do Claude **deu certo**.
- O "loop": a barra do portal mostra `localhost:54545/callback?code=...` com o botão
  de parar (X) aceso, como se carregasse sem fim; o conteúdo exibido já é o painel
  e é interativo. A CLI continua dizendo "portal not loaded".
- `curl localhost:54545/callback` agora: `Empty reply from server` em <1 ms. O
  docker-proxy do host aceita a conexão e a fecha vazia, porque o relay/OMP no
  contêiner já fecharam a porta.

### Causa provável
A navegação de topo para o callback nunca termina de forma limpa: o relay devolve o
portal ao painel assim que o OMP responde (`ai-login.ts:223`), mas a navegação
original ao callback segue pendente ou falha (resposta vazia do docker-proxy depois
que o relay fecha). O Maestri tenta de novo ou fica em "carregando", e o `edit --url`
de reserva (`panel-portal.ts:97`) só troca o conteúdo sem encerrar esse estado. Por
isso a barra fica presa no callback, a CLI recusa comandos e a página parece
recarregar sem parar.

Direções de correção (a decidir):
1. O relay responde ao callback com uma página própria que redireciona
   (`Location`/meta refresh) para o painel, em vez de deixar o portal nesse
   endereço; o controlador não precisa do `navigate`.
2. Manter o relay ouvindo alguns segundos depois do callback, para que repetições
   recebam um redirect ao painel em vez de resposta vazia.

### Contorno usado
- O portal só voltou ao normal quando o usuário encerrou o controlador pelo painel,
  **removeu o portal do canvas** e rodou `fabrica` de novo (o portal é recriado).
  Recarregar ou continuar usando não limpou o estado preso. Sem a correção, todo
  aluno cai nisso logo no primeiro uso.

### Outro achado: diálogo "Nova Fábrica" com etapa fora de ordem
- Após concluir o primeiro uso, o diálogo abre em "1 Ferramentas — Etapa atual",
  mas a etapa 2 "Conectar GitHub" já aparece como "Confirmada". Verificar se a
  etapa atual deveria pular para a 3 (pasta dos projetos), ou se Ferramentas
  precisa de confirmação explícita mesmo assim.

### Causa
_(ver "Causa provável")_

### Correção
_(pendente — nesta fase só registramos)_

## 2. Diálogo "Nova Fábrica" (configuração inicial)

Arquivo: `apps/web/src/features/onboarding/InitialSetupDialog.tsx`
(lista de etapas nas linhas 14–19; conteúdo da etapa 2 nas linhas 255–260).

### 2.1 Etapa 1 "Ferramentas" é desnecessária
- Só lista Git, gh, OMP e Maestri com "Disponível". No contêiner essas
  ferramentas sempre vêm na imagem: não há ação para o usuário.
- Ainda por cima abre como "Etapa atual" com a etapa 2 já "Confirmada" (ordem
  estranha, ver seção 1).
- Proposta: tirar a etapa do assistente (4 → 3 etapas). Só mostrar algo se uma
  ferramenta estiver **indisponível**, como aviso/bloqueio, não como etapa.
  A lista de versões pode ficar em Configuração para consulta.

### 2.2 Etapa 2 "Conectar GitHub": informação demais e conta de IA repetida
- O primeiro uso já obriga GitHub vinculado **e** IA conectada; quando o diálogo
  abre, os dois já estão feitos. Mesmo assim a etapa mostra de novo:
  "Vinculada à fábrica", botão "Conectar ao GitHub", aviso "Conta conectada",
  seletor "Conta elegível" + "Trocar conta" e o painel inteiro de IA
  (`<AiLoginPanel>`, linha 257) com "Conectar Claude/ChatGPT".
- Oferecer "Conectar Claude" de novo, logo após o login, confunde.
- Proposta: transformar em um resumo de confirmação: "GitHub: @conta ✓" e
  "IA: Claude ✓", cada um com uma ação discreta "Trocar". Os controles completos
  ficam em Configuração. Avaliar também se a etapa inteira some (já confirmada no
  primeiro uso), ficando só "Pasta dos projetos" e "Perfis".

### 2.3 Espaçamento (mesmo problema da seção 1)
- Botões "Conectar ao GitHub", "Conectar Claude" e "Conectar ChatGPT" colados nos
  avisos verdes logo abaixo.
- "Conectar Claude" e "Conectar ChatGPT" colados entre si.
- "Usar chave de API" encostado no aviso "Conta de IA conectada".
- O bloco "Conta de IA" começa sem separação do bloco do GitHub.
- Proposta: a mesma regra de espaçamento de `.ai-login-providers` e
  `.ai-login-api-key`, mais uma margem entre botão e aviso e um separador entre
  as seções GitHub e IA. Se a 2.2 for adotada, boa parte disso deixa de existir.

### 2.4 Etapa 3 "Confirmar a pasta dos projetos": fica, mas precisa de limpeza visual
Componente: `ProjectsFolderPanel`, usado em `InitialSetupDialog.tsx`.
- **Título repetido 3 vezes:** no topo do diálogo, no cartão da etapa e de novo
  em "Etapa 3 de 4 / Confirmar a pasta dos projetos" com a descrição. O mesmo
  vale para todas as etapas.
- **Duas ações para a mesma coisa:** "Confirmar pasta dos projetos" (laranja, no
  corpo) e "Continuar para os perfis" (desabilitado, no rodapé). O usuário não
  sabe qual clicar. Proposta: um único botão no rodapé, "Confirmar e continuar".
- **Jargão técnico:** "No contêiner `/projetos`", "Pasta fixa montada pelo compose
  em ./projetos". Para o aluno importa só a pasta do computador dele. Proposta:
  destacar "Seus projetos ficam em `/home/.../projetos`" + "Copiar caminho"; o
  caminho do contêiner sai ou vai para um detalhe recolhido.
- **Alinhamento:** o selo "Pronta" fica solto ao lado de `/projetos`; o botão
  "Copiar caminho" é mais alto que a linha do caminho; o texto auxiliar pequeno
  fica espremido entre o caminho e o botão laranja.
- **Rodapé:** "Não exibir novamente" parece texto solto, sem cara de ação nem de
  checkbox.
- Proposta geral: um cartão único com o caminho do computador, a ação de copiar
  alinhada à direita, um selo de status e uma linha de ajuda. A confirmação fica
  só no rodapé.

### 2.5 Etapa 4 "Configurar os perfis"
- A tela inicial da etapa (cartões Implementador/Revisor + "Criar perfil de
  Implementador") está boa.

### 2.6 Formulário "Criar perfil" dentro do assistente: poluído
Componente: `apps/web/src/features/projects/ProfileForm.tsx`.
- **Cabeçalhos empilhados:** o título do diálogo vira "Criar perfil de
  Implementador", mas continuam "Etapa 4 de 4 / Configurar os perfis" + descrição
  e os dois cartões de status. O formulário começa abaixo da metade e precisa de
  rolagem. Proposta: no modo formulário, esconder o cabeçalho da etapa e os
  cartões (ou reduzi-los a uma linha) e mostrar só o formulário.
- **Bloco "Opções de modelo / Modelos disponíveis atualizados / Tentar
  novamente":** mostra "Tentar novamente" mesmo com sucesso. Proposta: exibir só
  em caso de falha; no sucesso, nada (ou um ícone discreto de atualizar).
- **Texto solto** "Selecione uma combinação válida do catálogo para criar o
  perfil." sem relação visual com nenhum campo.
- **Campos travados sem escolha:** "Tipo" (já definido pelo botão clicado) e
  "Executor" (sempre Maestri/OMP) aparecem como selects desabilitados, cada um com
  ajuda. Proposta: mostrar como texto/selo ("Implementador · Maestri/OMP") ou
  omitir.
- **Ajuda em todo campo:** cada campo tem uma linha de ajuda abaixo; somadas, viram
  ruído. Proposta: manter só onde há decisão real, o resto no ícone de ajuda
  (`FieldHelp.tsx` já existe).
- Rodapé ganha "Salve ou descarte as alterações antes de ocultar este
  assistente." enquanto o formulário está aberto, mais texto.

### 2.7 Campo "Esforço" pré-preenchido com "Não se aplica"
`ProfileForm.tsx:407–411`.
- Antes de escolher provedor/modelo, o select mostra "Não se aplica", o que parece
  uma escolha já feita e válida. Depois de escolher um modelo com níveis, a opção
  aparece desabilitada no topo da lista.
- Os valores vêm crus do catálogo (`low`, `medium`, `high`, `xhigh`, `max`) numa
  interface em português.
- Proposta: placeholder "Escolha o modelo primeiro" enquanto não houver modelo;
  com modelo sem níveis, esconder o campo (em vez de "Não se aplica"); com níveis,
  pré-selecionar o padrão do modelo e exibir rótulos traduzidos (Baixo, Médio,
  Alto, Muito alto, Máximo), mantendo o valor técnico por baixo.

## 3. Criar projeto

Arquivo: `apps/web/src/features/projects/ProjectCreationDialog.tsx`.

### 3.1 Mostrar o caminho completo do computador
- O diálogo mostra só o caminho do contêiner (`/projetos/teste3452`): na prévia
  do campo "Pasta do projeto" (linha ~410) e no resumo "Pasta" (linha 451,
  `creation.plan.destination`).
- O aluno não conhece `/projetos`; o que ele procura no explorador de arquivos é
  `/home/<usuario>/Dev/maestri/projetos/teste3452` (ou `C:\...` no Windows).
- A informação já existe: `projects_folder.host_path` vem do controlador e é usada
  em `ProjectsFolderPanel.tsx:20` e `ProjectFolderDisplay.tsx:34`.
- Proposta: exibir `host_path + nome` como caminho principal (com "Copiar
  caminho"), e o caminho do contêiner só como detalhe, se houver. Mesma regra
  da etapa 3 do assistente (item 2.4).

### 3.2 Progresso conta 13 etapas, mas a tela lista só 8
- Tela: "4 de 13 etapas confirmadas", mas só aparecem 5 em "Etapas locais" e 3 em
  "Efeitos remotos e pendências".
- Correção do diagnóstico (o usuário viu as etapas do Kanban aparecerem depois):
  a lista "Quadro Kanban e vínculo" existe (`ProjectCreationDialog.tsx:456`), mas
  só é desenhada quando `board_operations` já tem itens, ou seja, quando o
  controlador começa o quadro. O total (linha 445) usa `plan.effects.length`
  (13) desde o início. Por isso, durante a maior parte da criação, a tela conta 13
  e mostra 8, e as 5 restantes "brotam" no fim.
- Proposta: desenhar a lista do quadro desde o início, com as 5 etapas como "Ainda
  não iniciada" (a partir do plano), como já é feito com as etapas locais e
  remotas.
- Outros pontos na mesma tela:
  - A "Pasta" mostra `/projetos/teste3452`: ver item 3.1.
  - "Efeitos remotos e pendências" é jargão; algo como "No GitHub" fica mais claro.
  - "Próxima ação: Aguardar conclusão" ocupa um cartão inteiro sem acrescentar nada.
  - "Progresso por etapas confirmadas" repete o texto acima da barra.

### 3.3 Botão "Consultar criação novamente" parece não fazer nada
`ProjectCreationDialog.tsx:462` (`onRefresh`, linha 375).
- O botão só pede o mesmo estado ao controlador de novo. Como a tela já se
  atualiza sozinha, o resultado é igual e nada muda visualmente: nenhum
  "consultando…", nenhuma confirmação.
- Continua aparecendo depois de "Criação concluída", quando não há mais nada a
  consultar.
- Proposta: esconder o botão enquanto a atualização automática estiver
  funcionando e depois da conclusão; mostrar "Tentar consultar de novo" só quando
  a consulta falhar ou as atualizações estiverem desconectadas. Se ficar, dar
  retorno visível ("Consultando…" / "Atualizado às 14:32").

## 4. Configuração do projeto (`?dialog=project-configuration`)

Arquivo principal: `apps/web/src/features/projects/ProjectForm.tsx`
(+ `ProjectFolderDisplay.tsx`). Diálogo de uma coluna só, muito longo (rolagem de
várias telas), com tudo no mesmo peso visual.

### 4.1 Repetição
- **Caminho do projeto 3 vezes:** "Armazenamento do projeto `/projetos/teste3452`
  + Copiar", depois "Pasta do projeto / No contêiner `/projetos/teste3452`", depois
  "No computador `/home/.../teste3452` + Copiar caminho". Dois botões de copiar.
  Proposta: um bloco só, "Pasta: `/home/.../teste3452`" + Abrir no VS Code + Copiar
  (ver 2.4 e 3.1).
- **Nome do projeto e títulos:** "Nova Fábrica / Configuração do projeto /
  teste3452 / Origem, perfis e quadro usados nas próximas preparações".
- **Perfis:** os campos "Perfil implementador/revisor" e logo abaixo o cartão
  "Associe os perfis do projeto — Pendente — Associação ainda não salva:
  Implementador e Revisor — Selecione nos campos ... acima e salve". O cartão só
  repete o que os campos já mostram.
- **Status do quadro:** 5 campos (Backlog, Ready, In progress, In review, Done),
  cada um com rótulo "Status X", valor e frase de ajuda; no projeto criado pela
  fábrica o mapeamento já vem pronto e quase nunca muda.

### 4.2 Texto fora do lugar / jargão
- "A issue deve pertencer ao quadro selecionado, inclusive no início manual."
  aparece solto logo abaixo do armazenamento, longe do campo do quadro.
- Toda opção tem um parágrafo de ajuda, alguns enormes (GitHub Project, Limpar o
  ambiente, Orientações). Termos como "ICR", "preparações", "tentativas",
  "capturas", "branch em checkout", "ponta de main" sem explicação curta.
- "Branch de entrega padrão (Commit)" com explicação extra abaixo ("No PR a fábrica
  sempre cria...; no ICR nada é gravado...") aparece mesmo com o modo **ICR**
  selecionado, em que essa escolha não tem efeito.

### 4.3 Layout
- Botões "Abrir no VS Code"/"Copiar caminho" grudados no título "Entrega".
- "Atualizar branches" solto embaixo do select de branch.
- Muito espaço vazio antes de "Limpar o ambiente depois da entrega".
- Ação perigosa "Excluir definitivamente" no mesmo fluxo da edição, só um pouco
  acima de "Salvar configuração".

### 4.4 Proposta de reorganização
Dividir em seções recolhíveis ou abas, na ordem de uso:
1. **Resumo** (sempre visível): pasta (computador) + VS Code + copiar; quadro
   vinculado com link; perfis.
2. **Entrega**: modo; opções de branch **só** quando o modo for Commit/PR; limpar
   ambiente só quando fizer sentido.
3. **Perfis e automação**: implementador, revisor, limite de correções, automação,
   posição do quadro, orientações.
4. **Avançado** (recolhido): quadro GitHub e mapeamento de Status.
5. **Zona de perigo** separada: excluir projeto.
Ajuda: uma linha curta por campo; o resto no ícone de ajuda (`FieldHelp`).

### 4.5 Padrões de um projeto novo (decisão do usuário)
Hoje um projeto novo vem com modo ICR, "Limpar o ambiente" desmarcado e automação
do projeto desligada. Decidido:
- **Modo de entrega padrão:** ICR + Commit.
- **Limpar o ambiente depois da entrega:** marcado.
- **Automação deste projeto habilitada:** marcada.
- **Automação global:** ligada já na primeira configuração (assistente "Nova
  Fábrica"), para que a automação do projeto funcione sem passo extra.
- A verificar na implementação: onde nascem esses padrões (controlador, no
  cadastro do projeto e nas configurações iniciais, e não só na UI) e se a
  automação ligada por padrão precisa de aviso, já que ela inicia trabalho sozinha
  quando houver issues em Ready.

### 4.6 "Abrir no VS Code" não faz nada
`ProjectFolderDisplay.tsx:25` gera um `<a href>` com
`vscode://vscode-remote/attached-container+{"containerName":"/fabrica"}/projetos/teste3452`.
- O host está pronto: o `vscode://` tem handler (`com.microsoft.VSCode.UrlHandler`),
  o `code` está no PATH e a extensão Dev Containers está instalada.
- Causa provável: o portal do Maestri (navegador embutido) não repassa esquemas
  externos (`vscode://`) ao sistema operacional. O clique é engolido e nada
  avisa. A testar: o mesmo link num navegador comum.
- Mesmo funcionando, abre o VS Code **anexado ao contêiner**, o que exige a
  extensão Dev Containers e o Docker. O aluno pode preferir abrir a pasta do
  computador (`vscode://file/<host_path>`), que já está montada.
- Propostas:
  1. O controlador abre o VS Code pelo Maestri/host (comando do lado do host),
     em vez de depender do navegador do portal.
  2. Ou trocar para `vscode://file/<host_path>` e, se o portal bloquear, mostrar
     uma alternativa visível: "Copie e rode `code <host_path>`".
  3. No mínimo, dar retorno quando o clique não tiver efeito.

### 4.7 BUG: não é possível excluir projeto (reproduzido pelo agente)
Projeto `teste3452`, "Excluir definitivamente" → diálogo mostra 2 bloqueios e não
deixa prosseguir:
1. "O caminho atinge outro cadastro, a instalação ou um recurso compartilhado."
2. "A plataforma não oferece a primitiva segura necessária para excluir estes alvos."

**Bloqueio 2: a exclusão nunca funciona, por projeto**
- `workspaces/index.ts:59` liga `createDeletionInspector(nativeDeletionInspectionPlatform())`.
- `deletion.ts:219`: a plataforma nativa (Node) tem `safeReferenceRemoval: false`
  fixo, sem `removeReference`. `deletion.ts:152` bloqueia qualquer alvo existente
  e `projectDeletionCapability` (linha 212) responde "indisponível".
- Isso vem da era Windows (remoção por handle/referência). No contêiner Linux não
  há implementação, então **excluir projeto é impossível em qualquer caso**.

**Bloqueio 1: provável falso positivo pelo layout do contêiner**
- `storage/project-deletion-paths.ts:144–151` protege `dataDirectory`, `..` e
  `../..`, tanto em `containers` quanto em `originalProtectedPaths`.
- No contêiner `FACTORY_STATE_DIR=/data`. Se `dataDirectory` for `/data` (ou
  `/data/x`), `resolve(dataDirectory, '../..')` vira **`/`**, e a raiz contém
  qualquer caminho, inclusive `/projetos/teste3452`. Essas proteções "de
  instalação" foram pensadas para o layout Windows (`%LOCALAPPDATA%\...\data`).
- A confirmar: o valor real de `dataDirectory` no controlador e qual proteção
  dispara (pode ser também `projects_root` = `/projetos` em `containers`).

**Propostas**
- Implementar uma plataforma de remoção para Linux (ex.: `rm` recursivo com
  verificação de identidade dev+inode do alvo e dos ancestrais imediatamente antes
  de remover, sem seguir symlinks), com `safeReferenceRemoval: true`.
- Recalcular as proteções para o layout do contêiner: proteger `/data`, `/app`,
  `/projetos` (a raiz em si) e nunca `/` nem os ancestrais genéricos.
- Teste de integração: criar projeto em `/projetos/x` e excluir com sucesso.

**Decisão (usuário):** reestruturar a exclusão definitiva para o Docker, e ela
**apaga os arquivos** da pasta do projeto (que é a pasta real no computador, via
montagem `./projetos`). Sem opção de "remover só o cadastro".
- Escopo: (1) remoção Linux dentro de `/projetos/<nome>`: confere a identidade
  (dev+inode) do alvo inspecionado, exige estar dentro de `/projetos` e não ser
  `/projetos`, não segue symlinks; (2) proteções explícitas (`/data`, `/app`, raiz
  `/projetos`, outros projetos) no lugar de "dados e ancestrais".
- Mantém: diálogo, fluxo inspecionar → confirmar → excluir, inventário, aviso
  "sem backup" e GitHub preservado.

## 5. Tela "Configuração" (global, `#principal/configuracao`)

Uma coluna longa com 6 blocos no mesmo peso; vários repetem o resumo do topo.

### 5.1 Repetição
- **Resumo do topo** ("Automação global: Habilitada", "Perfis: 1 Implementador ·
  1 Revisor", "Pasta de projetos: Definida") e depois as mesmas três coisas de
  novo em seções próprias, mais embaixo. A frase "Resumo dos valores salvos. As
  verificações de cada seção confirmam…" só explica a duplicação.
- **Pasta dos projetos:** "No contêiner `/projetos` Pronta" + "No computador ..."
  + "Pasta fixa montada pelo compose em ./projetos..." + "Pasta dos projetos
  confirmada." São quatro linhas para um caminho fixo que não se edita. Proposta: uma
  linha só, com o caminho do computador e o botão de copiar (ver 2.4/3.1/4.1).
- **Perfis:** contagem no resumo e de novo em "Perfis de execução".

### 5.2 Estado ausente / confuso
- **Conta de IA não mostra qual conta está conectada:** só "Conectar Claude /
  Conectar ChatGPT / Usar chave de API", como se nada estivesse conectado (o
  Claude está). Proposta: "IA: Claude ✓ conectada" + "Trocar" (mesma ideia de 2.2).
- **Conta GitHub:** "Vinculada @vonderheidon" + botão "Conectar ao GitHub" +
  "Conta elegível @vonderheidon" + "Vínculo com a fábrica / Trocar conta" +
  "Verificar status". O mesmo login aparece duas vezes e há três ações.
  Proposta: "GitHub: @vonderheidon ✓" + "Trocar conta"; "Verificar status" vira
  ícone de atualizar.
- **Notificações locais:** "Permissão negada" + botão "Ativar notificações" que
  não funciona no portal (permissão do navegador embutido). Proposta: esconder
  quando a permissão estiver negada no portal, ou explicar onde liberar.
- **Ferramentas desta instalação** (Git, gh, OMP, Maestri): o mesmo conteúdo da
  etapa 1 removida (2.1); não há ação. Proposta: recolher em "Sobre esta
  instalação" e só alertar quando algo estiver indisponível.

### 5.3 Organização proposta
1. **Contas:** GitHub e IA, uma linha cada, com estado e "Trocar".
2. **Execução:** automação global, perfis (link para Perfis), tempos e prazo
   das perguntas.
3. **Projetos:** pasta (uma linha).
4. **Notificações** (só se aplicável).
5. **Sobre esta instalação** (recolhido): ferramentas e versões, link para
   registros.
Remover o resumo do topo (ou deixá-lo como único lugar do estado, com as seções
recolhidas). Um único "Salvar configuração" fixo no rodapé, só ativo com
alterações.

### 5.4 Fluxo "Usar chave de API" estranho
`AiLoginPanel.tsx:49–63` + `ai-login.ts` (`start` com `{ portal: false }` e `paste`).
- **Dois passos para uma coisa só:** abrir "Usar chave de API" → escolher
  provedor → "Continuar com chave de API" → só então aparece o campo "Chave de
  API" + "Enviar chave". O usuário espera ver o campo da chave direto.
- **O que "Continuar" faz por baixo:** inicia o mesmo `omp login <provedor>` do
  fluxo por assinatura (OAuth), só que sem abrir o portal. A chave colada é
  escrita no stdin desse processo (`paste`). Ou seja, a chave entra no prompt do
  login OAuth do OMP. **A verificar** se o `omp login anthropic/openai` aceita
  mesmo uma chave de API nesse prompt, ou se espera o código/URL de callback.
- **Campos misturados:** enquanto esse login roda, a UI mostra também "Colar
  endereço" (`http://localhost:…/callback?code=…`) e o aviso "Aguardando o
  login… a janela dura 5 minutos", tudo do fluxo OAuth, sem relação com chave.
- **Prazo de 5 min e "expirado"** para colar uma chave não fazem sentido.
- **Visual:** select ocupando a largura toda para 2 opções; botão colado no
  select; tudo isso dentro de um `<details>` sem espaçamento (ver seção 1).

**Teste real (autorizado pelo usuário) — confirma o bug**
1. "Continuar com chave de API" (Claude) inicia `/data/omp/bin/omp login anthropic`
   (OAuth). A UI mostra "Conectando ao Claude…", "Aguardando… 5 minutos",
   "Colar endereço" e "Chave de API" ao mesmo tempo.
2. Chave falsa colada + "Enviar chave" → "Login da IA não concluído — O login
   terminou com erro ou foi recusado. Use 'Tentar de novo'."
3. Rodando o mesmo comando à mão: o OMP diz *"paste the final redirect URL or
   authorization code"*. **O `omp login` não aceita chave de API**: a chave vira
   um "código de autorização" inválido. O fluxo de chave **nunca funciona**, nem
   com chave verdadeira.
4. A credencial OAuth do Claude **não foi afetada** (`/data/omp/agent.db` sem
   alteração desde 17:09). Mas a UI ficou com "Login da IA não concluído" +
   "Tentar de novo (Claude)", como se a conta tivesse caído (enganoso, ver 5.2).
5. O OMP tem caminhos próprios para chave: `omp auth import -` (JSON de
   credenciais, inclusive API keys, por stdin) e `--api-key`/variáveis de
   ambiente. A forma correta de gravar a chave deve usar um deles (confirmar o
   formato do JSON com `omp auth export` de uma instalação com chave).

**Proposta**
- Um formulário direto: [Claude | ChatGPT] (botões de rádio ou segmentado) +
  campo "Chave de API" + "Salvar chave". Sem processo OAuth, sem prazo, sem
  "Colar endereço".
- No controlador, salvar a chave pelo caminho próprio do OMP para chaves (a
  confirmar na doc/CLI do OMP: variável `ANTHROPIC_API_KEY`/`OPENAI_API_KEY`
  persistida ou comando de credencial), e não pelo stdin do `omp login`.
- Depois de salva, mostrar "IA: Claude (chave de API) ✓" + "Trocar" (como em 5.2).
