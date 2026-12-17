# Manual de operação

Instalação, uso e resolução de problemas da Fábrica em contêiner Linux x64, seguidos do ciclo do mantenedor e da referência técnica. O [README](../../README.md) traz o resumo. A imagem não transporta configuração pessoal, projetos, credenciais ou skills do autor.

## Instalação e uso

### Requisitos

- **Maestri**, instalado e aberto: é nele que a Fábrica recruta os agentes e abre o painel.
- **Docker Desktop**, em Windows, macOS ou Linux, com Compose v2 (`docker compose`, não `docker-compose`). No Windows, use o backend WSL 2. Em Mac com Apple Silicon a imagem roda emulada; veja [macOS com imagem emulada](#macos-com-imagem-emulada). O Docker Engine sem o Desktop não é suportado.
- Uma conta do **GitHub** e uma assinatura do **Claude** ou do **ChatGPT** (ou uma chave de API).
- Internet no primeiro uso: imagem, logins e atualização do OMP.

Node, Git, gh e OMP já vêm dentro do contêiner.

### 1. Baixar e subir o contêiner

Numa pasta nova (por exemplo `fabrica`), baixe o `compose.yaml` da [última release](https://github.com/vonderheidon/fabrica-de-software/releases/latest) e suba:

```bash
curl -fLO https://github.com/vonderheidon/fabrica-de-software/releases/latest/download/compose.yaml
docker compose up -d
```

No PowerShell 5, use `curl.exe` (lá `curl` é apelido de outro comando) ou baixe pela página da release.

**Sem acesso ao GHCR:** baixe da mesma release o `fabrica-<tag>-linux-amd64.tar.gz` e rode `docker load -i fabrica-<tag>-linux-amd64.tar.gz` antes do `docker compose up -d`. A imagem carregada tem a mesma referência do GHCR, e o Compose não baixa nada.

O contêiner se chama `fabrica`, reinicia junto com o Docker e continua de pé entre os usos (`docker ps` mostra `fabrica` com o estado `Up`). Os projetos ficam em `./projetos`, ao lado do `compose.yaml`; logins, banco e histórico ficam no volume `fabrica-data`. Para outra porta no painel (padrão `4310`), crie antes um `.env` ao lado do `compose.yaml` com `FACTORY_PORT=4320`.

### 2. Abrir o Terminal-âncora (uma vez)

Com o contêiner de pé, crie no canvas do Maestri um terminal e abra **Editar Terminal** → aba **Detalhes**. Preencha:

| Campo | Valor |
| --- | --- |
| Nome do Terminal | Livre, por exemplo `fabrica-controlador` |
| Comando | Vazio (o terminal abre um shell) |
| Executa em | **Contêiner Docker** |
| Diretório de Trabalho | `/projetos` |
| Contêiner | `fabrica` (use o botão de atualizar se ele não aparecer na lista) |
| Contexto do Docker | Vazio (contexto local atual) |
| Usuário | `node` |
| Shell | `/bin/bash` |
| Manter processos remotos vivos | Desligado: fechar o terminal deve desligar a Fábrica |
| Maestro | **Ligado**: só um terminal maestro pode recrutar os agentes da Fábrica |

Clique **Testar** e depois **Salvar**. Ao abrir o terminal, o Maestri instala a sua CLI no contêiner e dá ao terminal a conexão (Bridge) que a Fábrica usa: esse é o **Terminal-âncora**. Os demais campos podem ficar no padrão.

Um shell comum (`docker exec`, o terminal do sistema) **não serve** como âncora: ele não tem a conexão do Bridge. Os nomes dos campos podem variar com a versão do Maestri; se o contêiner não aparecer, confira `docker ps`.

### 3. Iniciar

No Terminal-âncora, digite `fabrica`. O comando confere a âncora, atualiza o OMP (uma falha só avisa) e inicia o controlador. O painel abre como **portal** `Fábrica` no canvas, em `http://127.0.0.1:4310`; um portal `Fábrica` existente é reaproveitado.

Fechar o Terminal-âncora (ou Ctrl+C nele) **desliga a Fábrica** e os terminais gerenciados dela. Para voltar, reabra o Terminal-âncora e digite `fabrica`.

### 4. Primeiro uso

O painel abre num assistente e bloqueia o resto até as duas contas estarem conectadas. Tudo acontece **dentro do portal**, que volta sozinho ao painel ao fim de cada login.

- **GitHub:** **Conectar ao GitHub** copia o código de uso único e leva o portal a `github.com/login/device`; cole o código e autorize.
- **IA:** **Conectar Claude** ou **Conectar ChatGPT**; entre com a sua conta e autorize em até **5 minutos** (**Tentar de novo** se expirar). Se o retorno automático falhar, o painel mostra **Colar endereço**: veja [portas de login ocupadas](#portas-de-login-ocupadas) e [login com Google recusado](#login-com-google-recusado-no-portal). Sem assinatura, use **Usar chave de API**: escolha Claude ou ChatGPT, cole a chave e use **Salvar chave** (a chave vai direto para o OMP, sem login, sem prazo e sem colar endereço). Na **Configuração**, com a IA conectada, a linha mostra **IA: Claude ✓ (assinatura)** ou **(chave de API)**, e **Trocar** abre estes controles; o GitHub aparece como **GitHub: @conta ✓** com **Trocar conta** e um ícone de atualizar no lugar de Verificar status.

Em seguida, a configuração inicial confirma a pasta dos projetos (`/projetos`, fixa) e os perfis de Implementador, Revisor e Guia. Ao conectar a IA a fábrica cria os três perfis (o do Guia com o mesmo modelo do Implementador): só falta escolher o modelo e o esforço de cada um. A configuração não conclui sem os três; uma instalação que já concluiu passa a pedir o perfil do Guia na tela de Perfis, sem bloquear a esteira. Depois, cadastre projetos: clone por URL do GitHub, crie um novo ou registre uma subpasta de `./projetos` que já seja um checkout Git.

### 5. Usar, atualizar e desligar

- **Projetos:** os checkouts ficam em `./projetos` (a tela mostra e copia o caminho). Os ambientes das issues ficam no volume, e só o commit final chega à pasta. O painel oferece **Abrir terminal**.
- **Atualizar:** o painel avisa quando há versão nova. Na pasta do `compose.yaml`, rode `docker compose pull` e `docker compose up -d`. Projetos, logins e histórico são preservados. Recriar o contêiner derruba o Terminal-âncora: reabra-o e digite `fabrica`. **Nunca use `docker compose down -v`**: o `-v` apaga o volume com logins e histórico.
- **Plugin das skills (`mattpocock-skills`):** é obrigatório (ADR-0003). O `fabrica` o instala no volume no primeiro início e o reinstala sempre que estiver ausente; nada a fazer. O `omp update` do início **não atualiza plugins**: a versão instalada fica como está até você atualizá-la. Para atualizar, no Terminal-âncora (o OMP do volume), rode `omp plugin marketplace update mattpocock` e depois `omp plugin upgrade mattpocock-skills@mattpocock`; a Fábrica confere as skills a cada leitura, então o painel reflete a atualização sem reiniciar. Se faltar alguma skill, o painel (Configuração → Sobre esta instalação) lista os nomes e a orientação, e **Executar** é recusado com esse motivo até o plugin voltar ao normal: digite `fabrica` de novo para reinstalá-lo, ou atualize-o como acima se a skill foi renomeada ou removida em outra versão.
- **Desligar:** feche o Terminal-âncora. `docker compose stop` também para o contêiner.

## Ciclo do mantenedor

O mantenedor edita o código no computador e executa tudo no **contêiner de desenvolvimento** (Linux x64, `node:24-trixie-slim`). O estágio `dev` do `Dockerfile` traz as dependências de desenvolvimento e o Chromium do Playwright; o `compose.dev.yaml` monta o checkout em `/app` e mantém o `node_modules` em volume, para não misturar binários do computador com os do Linux. O `scripts/dev.sh` roda os comandos `npm` do projeto **dentro dele**, a partir de qualquer worktree:

```bash
docker compose -f compose.dev.yaml build
scripts/dev.sh npm run build
scripts/dev.sh npm run typecheck
scripts/dev.sh npm run lint
scripts/dev.sh npm test
scripts/dev.sh npm run test:browser
```

- O `typecheck` lê `dist/` (`tests/native/persistence-controller.mjs` importa o controlador compilado): rode o `build` antes dele num checkout sem `dist/`. O `test:browser` usa a interface compilada em `dist/web`.
- **Dependências por versão:** o `scripts/dev.sh` usa um volume de `node_modules` para cada versão do `package-lock.json`. Todos os worktrees com o mesmo lockfile compartilham esse volume, e a instalação roda uma única vez, sob trava. Um lockfile novo ganha um volume próprio, instalado sozinho no primeiro uso. O cache de downloads do npm é um volume só. `scripts/dev.sh prune` remove os volumes de versões que nenhum worktree usa mais. Uma troca da versão do `playwright` exige `docker compose -f compose.dev.yaml build`, porque o Chromium vem na imagem.
- A imagem não tem toolchain de compilação: o `better-sqlite3` usa o binário `linux-x64` do pacote, e `allowScripts` no `package.json` desliga os scripts de instalação só dele. Ao atualizar o `better-sqlite3`, atualize também essa chave. Detalhes em [docs/desenvolvimento-conteiner.md](../desenvolvimento-conteiner.md).
- Outros scripts conforme a superfície alterada: `test:http` (precisa de `bash`, ou seja, Linux), `test:acceptance`, `test:persistence`, `test:compiled` e `test:execution-compiled` (depois do `build`). A suíte padrão não chama provedores, não recruta terminais e não publica nada.
- **Smoke da imagem:** `npm run test:container` sobe o compose real num projeto próprio (`fabrica-smoke`); exige Docker no ambiente que o executa e que não exista um contêiner `fabrica`. É local e opt-in; veja a descrição em [Fábrica em contêiner](#fábrica-em-contêiner).
- **Rodar o controlador no contêiner de desenvolvimento:** `npm start` (depois do `build`) usa o bundle de `dist/`; alterações de fonte exigem novo build e reinício.

### Validar no ambiente real (Maestri)

Compilação e testes não comprovam a integração com Maestri/OMP/GitHub nem a interface. Para testar um checkout no contêiner `fabrica` sem recriá-lo (a recriação derruba o Terminal-âncora), use o `compose.test.yaml` e o `scripts/test-deploy.sh`:

1. Uma vez: `FACTORY_PORT=4320 FABRICA_PROJECTS_DIR=<pasta dos projetos> docker compose -f compose.yaml -f compose.test.yaml up -d --build`. O contêiner passa a ler `/app/dist` do volume `fabrica-test-dist`. Reabra o Terminal-âncora no Maestri.
2. A cada mudança, na raiz do checkout: `bash scripts/test-deploy.sh "$PWD"`. O script compila uma cópia num contêiner Linux (sem gravar no checkout), publica no volume, pede à âncora que reinicie o controlador (`fabrica --restart` via `docker exec`, qualquer que seja o nome do terminal) e termina com "controlador no ar em http://127.0.0.1:4320/". O controlador precisa estar rodando na âncora; se não estiver, digite `fabrica` nela.
3. Recrie o contêiner (e reabra a âncora) só quando `package.json`, `package-lock.json`, o `Dockerfile` ou `scripts/fabrica` mudarem. Nunca use `down -v`.

#### Fábrica de homologação

Para publicar a branch de integração numa segunda Fábrica, sem tocar a do operador, use o `compose.homolog.yaml` e `scripts/test-deploy.sh --homolog`:

1. Uma vez, e a cada mudança no `Dockerfile` ou em `scripts/fabrica`: `FABRICA_HOMOLOG_PROJECTS_DIR=<pasta dos projetos da homologação> docker compose -f compose.homolog.yaml up -d --build`. Sobe o contêiner `fabrica-homolog` (imagem própria `fabrica:homolog`, construída do checkout; o `test-deploy` só troca o `/app/dist`), com o painel na porta `4330`, o estado no volume `fabrica-homolog-data`, o `/app/dist` no volume `fabrica-homolog-dist` e `FACTORY_PORTAL_NAME=Homolog`. Um contêiner `fabrica-homolog` criado com `docker run` pode ficar como está se tiver esses mesmos volumes, porta e variável; senão recrie-o.
2. Uma vez, num terminal com Maestro ligado: crie no Maestri o terminal-âncora `Homolog`, conectado ao contêiner `fabrica-homolog`. Ele é configurado só nessa vez; recriar o contêiner exige reabri-lo.
3. A cada atualização, na raiz do checkout da branch de integração: `bash scripts/test-deploy.sh --homolog "$PWD"`. O build vai para `fabrica-homolog-dist`, só o controlador do `fabrica-homolog` é reiniciado (`docker exec fabrica-homolog fabrica --restart`) e o script termina com "controlador no ar em http://127.0.0.1:4330/". Se o controlador não estiver rodando, digite `fabrica` no terminal `Homolog`.
4. Outro alvo à mão: `FABRICA_CONTAINER`, `FABRICA_DIST_VOLUME` e `FACTORY_PORT` escolhem o contêiner, o volume de `dist` e a porta, e valem sobre `--homolog`. Sem `--homolog` e sem essas variáveis o alvo é o da Fábrica do operador (`fabrica`, `fabrica-test-dist`, `4320`).

O portal do painel da homologação se chama `Homolog`; o da Fábrica do operador continua `Fábrica`. Sem esse nome próprio, uma homologação conectada à mesma sessão do Maestri reapontaria o portal `Fábrica` do operador.

Reiniciar o controlador interrompe as tentativas em curso. Execuções reais com OMP/GitHub têm custo e efeitos: exigem autorização.

### Publicar uma release

A distribuição é a imagem Linux x64; não há empacotamento por sistema operacional nem por ABI nativa. Ao **publicar uma release** no GitHub (a tag precisa começar pelo número do major, como `v1.2.3` ou `1.2.3`), o workflow `.github/workflows/release.yaml`:

1. constrói a imagem (`Dockerfile`, estágio `runtime`). O build pega o gh e o OMP mais recentes no momento do build, sem versão fixa, e confere cada um pelo arquivo de checksums da própria release (`gh_<versão>_checksums.txt` e `SHA256SUMS.txt`); uma divergência derruba o build;
2. gera `fabrica-<tag>-linux-amd64.tar.gz` (`docker save` comprimido) e, a partir do `compose.yaml`, o arquivo da release, que aponta para a imagem do GHCR em vez de construí-la;
3. publica `ghcr.io/<dono>/fabrica:<major>` com o `GITHUB_TOKEN` e a permissão `packages: write`. O rótulo `org.opencontainers.image.source` liga o pacote ao repositório;
4. anexa à release o tarball e o `compose.yaml`.

A tag `<major>` avança a cada release do mesmo major. Uma quebra de compatibilidade exige um major novo e um `compose.yaml` novo. Antes de publicar, rode `typecheck`, `lint`, `test` e `build` no contêiner de desenvolvimento.

#### Escolher a versão

A versão segue o SemVer pelos commits desde a última tag (`git log <última-tag>..main --oneline`):

| Mudança desde a última release | Incremento | Exemplo |
|---|---|---|
| Quebra que exige novo `compose.yaml` ou reinstalação | major | `1.4.2` → `2.0.0` |
| Algum commit `feat` | minor | `1.0.4` → `1.1.0` |
| Só `fix`, `refactor`, `test`, `docs` ou `chore` | patch | `1.0.3` → `1.0.4` |

Uma migração do banco ou a remoção de uma rota da API não exige major se o `compose.yaml` continua servindo; nesse caso, avise nas notas.

#### Passos

1. Na `main` atualizada, rode as verificações acima.
2. Troque a `version` em `package.json` e nas duas ocorrências do topo de `package-lock.json`, sem outras mudanças no commit. Mensagem: `chore(release): <versão>`. Envie para a `main`.
3. Publique a release com a tag `v<versão>` e o título `Fábrica <versão>`, lendo as notas de um arquivo UTF-8: `gh release create v<versão> --target main --title "Fábrica <versão>" --notes-file notas.md`. Leia de volta com `gh release view` e confira os acentos.
4. Acompanhe o workflow (`gh run watch`) e confira na release o tarball e o `compose.yaml`.

#### Modelo das notas

As notas são para quem usa a Fábrica: descrevem o que muda no painel e na operação, sem detalhes de implementação. Cada item começa com o nome da mudança em negrito, seguido de dois-pontos e de uma ou duas frases; cite a issue entre parênteses quando houver. Use só as seções que se aplicam, nesta ordem:

- `## Novidades`: funcionalidades novas (commits `feat`).
- `## Correções`: defeitos corrigidos que o usuário percebia.
- `## Manutenção`: limpeza, testes e documentação, num item curto cada.
- `## Atenção ao atualizar`: migração do banco sem volta (para voltar à versão anterior é preciso restaurar um backup do volume `fabrica-data`), rotas da API removidas ou qualquer passo manual.
- `## Atualizar`: sempre presente, por último, com este texto:

```markdown
## Atualizar

Na pasta do `compose.yaml`: `docker compose pull` e `docker compose up -d`. Depois, reabra o Terminal-âncora e digite `fabrica`.
```

Uma release grande pode ganhar uma seção própria para um tema que atravessa várias issues (por exemplo, `## Menos chamadas ao GitHub` na 1.1.0).

#### Tornar o pacote público (passo manual, depois do primeiro push)

O primeiro push cria o pacote no GHCR como **privado**, e o `GITHUB_TOKEN` não consegue alterar essa visibilidade. Sem o passo abaixo, o `docker compose pull` pede login. Uma vez só, depois da primeira release:

1. No GitHub, abra o perfil ou a organização dona do repositório, aba **Packages**, e entre no pacote `fabrica`.
2. **Package settings** → **Danger Zone** → **Change visibility** → **Public**, e confirme digitando o nome do pacote.
3. Confira num computador sem login: `docker logout ghcr.io && docker pull ghcr.io/<dono>/fabrica:<major>`.

As releases seguintes reaproveitam o pacote e mantêm a visibilidade.

## Resolução de problemas

Para ver o que o contêiner está fazendo: `docker ps` (estado), `docker logs fabrica` (saída do contêiner) e a tela **Ferramentas** do painel (versões de Git, gh, OMP e Maestri e a conexão com o Maestri).

### Porta do painel ocupada

Sintomas: o `docker compose up -d` falha dizendo que a porta `4310` já está alocada ou em uso (Windows, macOS, Docker Desktop), ou o `fabrica` termina com `Erro: a porta <porta> já está em uso. Defina outra porta em FACTORY_PORT ou encerre o processo que a ocupa.` (Linux, rede do computador).

1. Descubra quem usa a porta: `lsof -nP -iTCP:4310 -sTCP:LISTEN` (macOS e Linux) ou `Get-NetTCPConnection -LocalPort 4310` (PowerShell).
2. Ou escolha outra porta: crie um arquivo `.env` ao lado do `compose.yaml` com

   ```
   FACTORY_PORT=4320
   ```

   (ou, uma vez só, `FACTORY_PORT=4320 docker compose up -d`; no PowerShell, `$env:FACTORY_PORT=4320; docker compose up -d`). Suba de novo; o contêiner é recriado, então **reabra o Terminal-âncora** e digite `fabrica`. O painel passa a ficar em `http://127.0.0.1:4320`. O número é o mesmo dentro e fora do contêiner; não mapeie portas diferentes, porque o painel recusa Host/Origin que não sejam exatamente `http://127.0.0.1:<porta>`.

### Portas de login ocupadas

O login da IA usa as portas de callback `54545` (Claude) e `1455` (ChatGPT), publicadas em `127.0.0.1` pelo `compose.yaml` e atendidas só enquanto um login iniciado pelo painel estiver em andamento. Se outro programa já usa uma delas, o `docker compose up -d` falha com "port is already allocated" ou "address already in use" citando a porta.

1. Abra o `compose.yaml` e **remova a linha** da porta ocupada (`- "127.0.0.1:54545:54545"` ou `- "127.0.0.1:1455:1455"`). O resto fica como está.
2. Suba de novo: `docker compose up -d` (reabra o Terminal-âncora e digite `fabrica`).
3. Ao conectar a IA, o retorno automático não estará disponível para aquele provedor. O painel avisa e mostra o campo **Colar endereço**: faça o login no provedor, copie o endereço completo em que o navegador/portal parou (`http://localhost:<porta>/callback?code=…`, mesmo que a página mostre erro de conexão) e cole no campo; depois clique em **Enviar endereço**. Respeite a janela de 5 minutos.

### Login com Google recusado no portal

Quem entra no Claude ou no ChatGPT com a conta Google pode ver o Google recusar o login no portal do Maestri (navegador embutido). Use o navegador normal do computador:

1. No painel, inicie **Conectar Claude** (ou **ChatGPT**) e deixe a janela de 5 minutos correr.
2. No navegador normal, abra `http://localhost:54545/launch` (Claude) ou `http://localhost:1455/launch` (ChatGPT) e entre com o Google. Essa página só responde enquanto o login do painel está em andamento.
3. Quando o provedor concluir, o navegador vai a `http://localhost:<porta>/callback?code=…`. Se o painel não ficar conectado sozinho, copie o endereço completo da barra do navegador e cole em **Colar endereço**.

Outra saída: entrar com e-mail e senha (ou o código por e-mail) em vez do Google, ou usar **Usar chave de API**.

### macOS com imagem emulada

A imagem da Fábrica é Linux **x64** (`platform: linux/amd64`). Em Mac com chip Apple (arm64) o Docker Desktop a executa **emulada**, e o aviso "requested image's platform (linux/amd64) does not match the detected host platform (linux/arm64/v8)" é esperado: não o contorne mudando a plataforma. Em Mac com chip Intel nada disso se aplica.

- Ative a emulação mais rápida: Docker Desktop → **Settings** → **General** → **Use Rosetta for x86_64/amd64 emulation on Apple Silicon**, e aplique e reinicie o Docker Desktop.
- Espere a emulação ser mais lenta: a primeira subida, o `fabrica` (que atualiza o OMP) e os testes e builds dos projetos levam mais tempo. Dê ao Docker Desktop mais CPU e memória em **Settings** → **Resources**.
- Se o contêiner reiniciar sozinho ou o Node falhar sem motivo aparente, veja `docker logs fabrica`; sem o Rosetta, a emulação por QEMU é menos estável.
- A imagem do tarball e a do GHCR são a mesma; a emulação vale para as duas.

### Outros casos

| Situação | O que fazer |
| --- | --- |
| `fabrica` recusa: "esta não é a âncora do Bridge do Maestri" | Você está num shell comum. Abra no Maestri o terminal conectado ao contêiner `fabrica` (Terminal-âncora) e digite `fabrica` ali. |
| O contêiner `fabrica` não aparece no Maestri | Confira `docker ps`, o ambiente Docker ligado no Maestri e que o contêiner se chama `fabrica`. |
| Mensagem sobre `/projetos` não montada ou não gravável | Suba pelo `compose.yaml` (ele monta `./projetos`). |
| `GITHUB_TOKEN` ou `GH_TOKEN` definido | O login do GitHub não roda com essas variáveis no ambiente (diagnóstico `GITHUB_TOKEN_ENVIRONMENT`). Remova-as do ambiente do contêiner. |
| Painel avisa "Skills obrigatórias ausentes" e Executar é recusado (`REQUIRED_SKILLS_MISSING`) | O plugin `mattpocock-skills` não está instalado ou perdeu uma skill. Digite `fabrica` no Terminal-âncora para reinstalá-lo; se ele já estiver instalado, atualize-o com `omp plugin marketplace update mattpocock` e `omp plugin upgrade mattpocock-skills@mattpocock`. |
| OMP não atualiza (`OMP_UPDATE_FAILED` em Ferramentas) | Não impede o uso; a Fábrica segue com a versão atual. Veja a rede e reinicie com `fabrica`. |
| Projeto com "Pasta do projeto indisponível" | A pasta sumiu de `./projetos`. Restaure-a; não há religação automática. |
| Criação de projeto para com `CREATION_CLOCK_SKEW` ("Relógio do computador fora de hora") | O relógio do computador difere do horário do GitHub em mais de 5 minutos (comum em dual boot, quando Windows e Linux leem o relógio do hardware de formas diferentes). Ligue a sincronização automática de data e hora e tente de novo. Até 5 minutos de diferença, a Fábrica compensa pelo horário informado pelo GitHub. |

A tabela de [Recuperação por situação](#recuperação-por-situação) cobre falhas da própria esteira (conflitos, capturas, publicações).

## Referência técnica

As seções abaixo detalham o comportamento da Fábrica para quem opera ou mantém a instalação.

## Terminal-âncora e bootstrap

O controlador só inicia num terminal **do Maestri conectado ao contêiner `fabrica`** (o Terminal-âncora). Não importe variáveis de outro terminal nem invente `MAESTRI_PIPE`, terminal ou workspace. Git, gh, OMP e a CLI do Maestri têm caminhos fixos e não são escolhidos nem pesquisados no `PATH`: `/usr/bin/git`, `/usr/local/bin/gh` (imagem) e `/data/omp/bin/omp` (volume); a CLI do Maestri vem de `MAESTRI_CLI` e, na falta dela, de `$HOME/.maestri/bin/maestri`. Versões observadas não provam conexão Maestri nem acesso ao GitHub.

No contêiner de desenvolvimento, `npm start` (depois do `npm run build`) segue as mesmas regras de âncora e de caminhos fixos do `fabrica`; alterações de fonte exigem novo build e reinício.

`GET /api/v1/settings/tool-options` alimenta a tela "Ferramentas", só de leitura: mostra a versão real (`--version`, sem shell) e o estado de Git, gh, OMP e Maestri, e a conexão Maestri aparece separada. Não existem rotas, campos nem controles para escolher executáveis; `PUT /api/v1/settings` rejeita `gh_executable_path` e `tool_preferences`. A migração 062 removeu as colunas `gh_executable_path` e `tool_preferences_json`; as migrações históricas continuam preservadas. A fábrica abre a UI mesmo quando uma ferramenta falta; início, Git local e outras ações dependentes seguem bloqueados até a ferramenta necessária estar disponível. A versão observada das ferramentas continua gravada em cada Tentativa.

A observação usa comandos de versão fixos, sem shell, e guarda somente versão e código diagnóstico. O acesso ao GitHub é a capacidade neutra `gh_config` (diretório de configuração do gh em `GH_CONFIG_DIR=/data/gh`, no volume), concedida pela composição da imagem; ela substitui `windows_keyring` no gh e no Git, sem convivência, e um caminho de executável nunca cria autoridade. O gitconfig de sistema da imagem (`/etc/gitconfig`) usa o gh como credential helper e marca `/projetos/*` como `safe.directory`. `GH_TOKEN`/`GITHUB_TOKEN` não contam como instalação. O endpoint de opções GitHub consulta autenticação somente mediante ação de leitura explícita, usa `github.com`, não inclui tokens e não vincula nem troca a conta ativa. Não refazer login ou alterar ACLs para contornar erro de contexto.

O Git precisa oferecer `--no-lazy-fetch` (Git **2.45 ou posterior**). A observação confere essa capacidade: versões anteriores recebem `GIT_VERSION_UNSUPPORTED`, sem serem confundidas com falta de `user.name`/`user.email`. A imagem traz o Git da distribuição, que atende o mínimo; não remova a proteção contra downloads implícitos para contornar o bloqueio.

`GET /api/v1/settings/github-options` retorna o gh observado (caminho fixo e versão), conta vinculada, identidade ativa observada e contas do CLI com `active`, `valid` e `eligible`. Só conta ativa com autenticação validada e identidade GraphQL correspondente fica elegível. Inativas e inválidas recebem orientação para regularização externa. A consulta é somente leitura.

Ordem: validar bootstrap → adquirir lock → abrir/conferir migrations e configuração persistida → carregar papéis → validar templates distribuídos → compor scheduler/HTTP → listen loopback. O pré-voo de conexão não é executado antes da UI abrir; a leitura explícita de ferramentas o consulta sem recrutar agente ou chamar provider. Lock ocupado, banco desconhecido/mais novo/corrompido, checksum incompatível ou recurso inválido impedem avanço. Diagnósticos são sanitizados; não registrar ambiente, argv, pipe, tokens ou stderr nativo.

As únicas variáveis de bootstrap são `NODE_ENV`, `FACTORY_BIND_HOST` (`127.0.0.1` ou `0.0.0.0`), `FACTORY_PORT`, `FACTORY_BROWSER_ORIGIN` (sempre `http://127.0.0.1:<porta>`), `FACTORY_LOG_LEVEL`, `FACTORY_PORTAL_NAME` (nome do portal do painel; padrão `Fábrica`, até 64 caracteres, sem aspas nem controle) e, só na imagem, `FACTORY_STATE_DIR`. Os defaults estão em `.env.example` e no `compose.yaml`. Banco, Git retido, ambientes, evidências e lock ficam no **diretório de estado**: `/data` na imagem (`FACTORY_STATE_DIR`, volume `fabrica-data`) e `<raiz da instalação>/var/factory` fora dela, independentemente do cwd; o banco é `<estado>/factory.sqlite`. `FACTORY_DATA_DIR` é ignorada; HTTP e configuração persistida não substituem esse caminho. Não inserir senha humana, token, Wire, segredos de provider ou variáveis `VITE_*` no exemplo/bundle.

Comandos npm iniciados pelo OMP usam um cache compartilhado em `<estado>/runtime/npm-cache` (`/data/runtime/npm-cache` na imagem). Ele fica fora dos workspaces por issue e dos repositórios Git retidos; `npm_config_cache` é configurada somente no processo OMP e seus filhos. `node_modules` continua dentro do workspace da issue.

Screenshots e relatórios de revisão ficam em `<estado>/projects/<project-id>/v1/managed/issues/<issue-number>/attempts/<attempt-id>/evidence/<delivery-id>`, fora do workspace mutável e do Git retido. Evidências antigas em `.factory-evidence` não são movidas automaticamente; a exclusão autorizada do projeto remove a raiz gerenciada que contém as evidências novas.

Confirmada a exclusão do projeto, o controlador tenta parar as tentativas próprias e prossegue mesmo que a parada falhe; tentativa em aberto, publicação ou escrita sem confirmação e terminal sem encerramento confirmado não a impedem. Continuam recusando a remoção as proteções de caminho (outro cadastro, a instalação ou recurso compartilhado, raiz de volume, pasta substituída), vínculos com registros de outro projeto, arquivo em uso ou sem permissão, e uma transição de armazenamento ou cópia de histórico ainda em andamento.

No contêiner (Linux), "Excluir definitivamente" apaga a pasta do projeto em `/projetos/<nome>` (a pasta real do computador, montada pelo compose), as áreas gerenciadas em `/data/projects` e os resíduos em `/data/runtime/bootstrap`, e depois o cadastro; o repositório no GitHub não é tocado e não há backup. A remoção abre cada pasta por referência (`O_NOFOLLOW`, via `/proc/self/fd`), confere dispositivo e inode do alvo e de todos os ancestrais contra o que foi inspecionado imediatamente antes de remover, não segue symlinks (um link é apagado, nunca o destino) e não atravessa pontos de montagem. `/`, `/data`, `/app`, a raiz `/projetos`, qualquer pasta fora dessas raízes e as pastas de outros projetos são recusadas como alvo. Fora do contêiner (sem raízes de remoção), a exclusão continua só observando e bloqueada.

Antes de validar uma mudança que depende de pacotes, o Implementador reutiliza a árvore instalada quando ela está coerente. Se precisar reconciliar, escolhe npm, Yarn ou pnpm pelo campo `packageManager` e pelo lockfile do package root, e usa a instalação normal do gerenciador. Gerenciadores conflitantes, ausentes ou sem suporte bloqueiam a instalação e são registrados como impedimento. Não usa instalação limpa nem apaga `node_modules`; depois da instalação, confere mudanças rastreadas e só mantém alterações de lockfile necessárias à tarefa.

O arquivo de conexão temporário do OMP fica em `<estado>/runtime/bootstrap/<passage-id>/launch.json`, com modo `0600` numa pasta `0700`. O Terminal gerenciado executa só `node <raiz>/dist/resources/execution/passage-launcher.mjs <caminho-do-launch.json>`: o lançador recusa arquivo ou pasta com acesso de grupo/outros, ajusta `npm_config_cache`, `FACTORY_PASSAGE_BOOTSTRAP` e o diretório de trabalho, executa o OMP com stdio herdado e repassa `SIGHUP`, `SIGINT`, `SIGQUIT` e `SIGTERM`; nem tarefa nem capacidade vão em argv, e só códigos fixos vão para stderr. Após o handshake, o controlador revoga o arquivo e tenta remover somente a pasta vazia. Uma pasta existente só pode ser reutilizada se estiver vazia ou, quando contém o arquivo de conexão, após confirmar que o terminal anterior parou; conteúdo inesperado bloqueia a reconciliação. A exclusão autorizada do projeto confere e remove resíduos ligados às suas passagens, protegendo os demais projetos. Pastas sem vínculo registrado não são adotadas nem removidas automaticamente.

## Fábrica em contêiner

A imagem (`Dockerfile`, estágio `runtime`, Linux x64) usa `tini` como init, roda como o usuário `node` (não root, home gravável) e traz `bash`, `curl`, `jq` e o comando `fabrica` no `PATH`. O processo principal é `sleep infinity` sob o `tini`; o controlador só sobe quando alguém digita `fabrica` no Terminal-âncora, e nunca é o PID 1.

`docker compose up -d` usa o `compose.yaml`: `container_name: fabrica`, `init`, `restart: unless-stopped`, `extra_hosts` com `host-gateway`, a porta `127.0.0.1:${FACTORY_PORT:-4310}` com o mesmo número nos dois lados, `./projetos:/projetos`, o volume nomeado `fabrica-data` em `/data` e as variáveis `FACTORY_CONTAINER_NAME` (`fabrica`) e `FACTORY_PROJECTS_HOST_PATH` (caminho de `./projetos` no computador; padrão `${PWD}/projetos`, e `./projetos` quando o Compose não recebe `PWD`). O Docker Compose preenche `PWD` com a pasta onde o comando rodou, inclusive no PowerShell; num caminho do Windows o painel mostra e copia o caminho só com `\` (`C:\Users\…\projetos`). O contêiner escuta em `0.0.0.0` (`FACTORY_BIND_HOST` no compose; o padrão da imagem é `127.0.0.1`); o acesso fica restrito ao computador pela publicação da porta no loopback do host.

**Pasta dos projetos.** Fica em `/projetos`, ao lado do `compose.yaml` no computador (`./projetos`), sem configuração; não há seletor de pasta nativo. A configuração inicial (`PUT /api/v1/settings` com `projects_root: "/projetos"`, único valor aceito, comparado de forma exata) verifica que `/projetos` é um ponto de montagem (`/proc/self/mountinfo`) e que o controlador consegue gravar nela; senão responde `PROJECTS_FOLDER_NOT_MOUNTED` ou `PROJECTS_FOLDER_NOT_WRITABLE` com o diagnóstico, e a etapa (e a conclusão da configuração inicial) ficam bloqueadas. `GET /api/v1/projects-folder` devolve o estado e só as subpastas diretas de `/projetos` que são checkouts Git (`.git` como pasta ou arquivo, sem symlinks), em ordem exata de nome; o cadastro aceita apenas um desses caminhos (`PROJECT_FOLDER_INVALID` caso contrário), e clone por URL e scaffold criam a pasta dentro de `/projetos`. O banco guarda sempre o caminho do contêiner; o caminho do host (`FACTORY_PROJECTS_HOST_PATH`) só é exibido e copiado. As comparações de caminho são POSIX exatas: sem dobra de maiúsculas, sem barra final, sem `.`/`..` e sem reconhecimento de letra de unidade (`C:\`). Um projeto cuja pasta sumiu aparece como "Pasta do projeto indisponível" (`PROJECT_FOLDER_UNAVAILABLE`) até a pasta voltar. A interface não oferece "Abrir no VS Code"; "Abrir terminal" segue como antes. Os ambientes das issues ficam em `/data/projects/<projeto>/v1/managed/issues/<N>/workspace` (o nome armazenado `var/factory/` designa o diretório de estado, `FACTORY_STATE_DIR`).

`fabrica` só inicia no Terminal-âncora: confere `MAESTRI_HOST`, `MAESTRI_TOKEN`, `MAESTRI_TERMINAL_ID`, `MAESTRI_WORKSPACE_ID` e caminhos POSIX (sem `MAESTRI_PIPE`, barra invertida, letra de unidade nem `.exe`). Fora da âncora, recusa e explica como abrir o terminal certo; as mensagens citam apenas nomes de variáveis, e o token só viaja no ambiente do processo (nunca em argv, log ou banco).

**OMP no volume.** A imagem traz um OMP inicial somente leitura em `/opt/omp-seed/omp` (release mais recente no build, conferida pelo digest sha256 publicado pela API do GitHub) e a configuração inicial em `/opt/omp-seed` (`config.yml` e `mcp.json`, modelos em `config/container/`). `PI_CODING_AGENT_DIR=/data/omp`, então o binário fica em `/data/omp/bin/omp` e toda a configuração do OMP no volume. A cada `fabrica`, depois da validação da âncora e antes de iniciar o controlador: (1) o binário da imagem é copiado para o volume só se `/data/omp/bin/omp` ainda não existir; (2) `/data/omp/config.yml` e `/data/omp/mcp.json` são criados só se não existirem e nunca são sobrescritos (alterações feitas neles permanecem). O `config.yml` traz `startup.setupWizard: false`, `update.auto: false`, `browser.enabled: false` e as preferências visuais (`symbolPreset`, `theme`, `hideThinkingBlock`), sem `modelRoles`: os modelos por Papel vêm dos perfis da Fábrica, pelo catálogo `omp models --json`; (3) `omp update` roda uma vez (limite de 180 s, ajustável por `FABRICA_OMP_UPDATE_TIMEOUT`). Falha, demora ou ausência do OMP não impedem o início: `fabrica` avisa no terminal, define `FABRICA_OMP_UPDATE=failed` para o controlador e a tela Ferramentas mostra `OMP_UPDATE_FAILED` junto da versão em uso (a mesma marca vai na observação de OMP de cada Tentativa). A versão exibida em Ferramentas e registrada em cada Tentativa é sempre a observada por `omp --version` no volume, depois da atualização. Recriar o contêiner preserva o OMP atualizado, porque ele vive em `/data`.

**Plugin obrigatório `mattpocock-skills`.** Os papéis da Fábrica chamam as skills do Matt Pocock pelo nome, então o plugin é dependência obrigatória (ADR-0003; a imagem continua sem transportar skills do autor). O OMP guarda o escopo de usuário em `~/.omp/plugins`, fora do volume; por isso, a cada `fabrica`, depois do `omp update`, o comando liga `~/.omp/plugins` a `/data/omp/plugins` (volume) e exporta `FABRICA_OMP_PLUGINS_DIR` para o controlador. Em seguida: (1) se `omp plugin marketplace list` não mostra `mattpocock`, roda `omp plugin marketplace add mattpocock/skills`; (2) se `omp plugin list` não mostra `mattpocock-skills@mattpocock`, roda `omp plugin install mattpocock-skills@mattpocock` (escopo `user`, o padrão). Um plugin presente não é tocado. O `omp update` é o simples, sem `--plugins`, e nenhum `omp plugin upgrade` ou `marketplace update` roda no início. Falha na rede ou na instalação só gera um aviso: o controlador sobe, confere a lista versionada em `resources/skills/required-skills.v1.json` (`ask-matt`, `grill-with-docs`, `grilling`, `domain-modeling`, `wayfinder`, `triage`, `to-spec`, `to-tickets`, `tdd`, `code-review`, `setup-matt-pocock-skills`) contra as pastas com `SKILL.md` do plugin registrado em `installed_plugins.json` e devolve o resultado em `skills` de `GET /api/v1/settings/tool-options` (`state` `complete` ou `missing`, `missing` com os nomes e `recovery` com a orientação). Com `missing`, o painel mostra os nomes e a orientação, e o lançamento de qualquer agente (Executar, nova tentativa, despacho automático) é recusado com `REQUIRED_SKILLS_MISSING` (409) antes de qualquer workspace ou terminal. A leitura é refeita a cada chamada: atualizar ou reinstalar o plugin dispensa reiniciar o controlador. Para trocar a pasta lida, defina `FABRICA_OMP_PLUGINS_DIR`.

Regras de rede em qualquer instalação: `FACTORY_BIND_HOST` aceita `127.0.0.1` e `0.0.0.0` (`::1` não é mais aceito). A origem do navegador é sempre `http://127.0.0.1:<FACTORY_PORT>`; Host e Origin com `localhost` são recusados. Fora do contêiner, não defina `FACTORY_STATE_DIR`. Com a porta ocupada (`EADDRINUSE`), o controlador sai com uma mensagem que cita a porta e `FACTORY_PORT`, sem stack trace.

`npm run test:container` sobe o compose real (projeto `fabrica-smoke`), confere a imagem, a recusa fora da âncora, a resposta em `127.0.0.1`, a ausência de resposta nos IPs não loopback do computador e o banco preservado após recriar o contêiner; depois remove o projeto e o volume. Exige Docker e que não exista um contêiner `fabrica`. Não chama provedores nem o Maestri (a âncora do smoke usa valores fictícios). `npm run test:http` cobre origem única, endereço de escuta, porta ocupada e o comando `fabrica` (requer `bash`, ou seja, Linux).

**Portal do painel.** Depois de ouvir a porta, o controlador abre o painel como portal do canvas do Maestri chamado `Fábrica` (ou o nome de `FACTORY_PORTAL_NAME`; as referências a `Fábrica` neste parágrafo valem para esse nome), sem navegador (`POST /api/v1/portal/panel` repete a abertura). Antes de criar, consulta a CLI: `maestri list` e, se o portal não aparecer (um portal aberto à mão pode não estar conectado à âncora), `maestri portal info "Fábrica"`. Existindo, o portal é reapontado com `maestri portal navigate`; só uma ausência confirmada pela própria CLI ("No portal named 'Fábrica' found") leva a `maestri portal create`, porque criar às cegas faz o Maestri abrir uma cópia com sufixo. Sem confirmação, nada é criado e o início segue com o painel servido (aviso `Panel portal not opened` no log). Internamente o controlador também expõe `navigate(endereço)` e `backToPanel()` (`maestri portal navigate` à URL do painel, não uma volta de histórico, que depois de páginas do provedor e do callback não pousaria no painel), para os logins. A chamada de `maestri portal navigate` de dentro do contêiner ainda não foi comprovada no Maestri real.

**Login do GitHub pelo painel.** O botão Conectar ao GitHub (Conta GitHub) chama `POST /api/v1/github/login`: o controlador roda `gh auth login --web --hostname github.com --git-protocol https --scopes project --insecure-storage` com o stdin aberto, lê o código de uso único e escreve Enter no stdin para o gh começar a consultar. O painel copia o código e chama `POST /api/v1/github/login/device-page`, que leva o portal `Fábrica` a `github.com/login/device`. Quando o gh termina (código 0 ou erro) o controlador volta o portal ao painel, que lê o resultado em `GET /api/v1/github/login` (`succeeded` ou `failed`, com "Tentar de novo"). O token fica só em `hosts.yml` de `GH_CONFIG_DIR` (volume, 0600), sem keyring. Com `GH_TOKEN` ou `GITHUB_TOKEN` no ambiente o login não roda e o diagnóstico `GITHUB_TOKEN_ENVIRONMENT` aparece nas opções GitHub. Depois do login a conta elegível é vinculada como antes. Commits da Fábrica (publicação) e dos agentes (`GIT_AUTHOR_*`/`GIT_COMMITTER_*` no terminal) usam o login e o e-mail `<id>+<login>@users.noreply.github.com` da conta vinculada; se a identidade não puder ser lida, o commit não é criado e o agente não é iniciado.

**Login da IA pelo painel.** Conta de IA (Claude ou ChatGPT): `POST /api/v1/ai-login` com `{"provider":"claude"|"chatgpt"}` roda `omp login anthropic` ou `omp login openai-codex` (OMP do volume, sem as variáveis `MAESTRI_*`) e, em seguida, o painel chama `POST /api/v1/ai-login/portal`, que leva o portal `Fábrica` a `http://localhost:<porta>/launch` (54545 para o Claude, 1455 para o ChatGPT), a página do servidor de callback do OMP que redireciona ao provedor. O callback `http://localhost:<porta>/callback` volta pela porta publicada no `compose.yaml` (`127.0.0.1:54545` e `127.0.0.1:1455`), mas o OMP escuta só o loopback interno do contêiner; por isso o controlador liga um relay TCP no IP da interface do contêiner, somente na porta do provedor escolhido. O relay só lê a linha de requisição para distinguir o callback da página de lançamento (o OMP valida o `state`): repassa o callback ao OMP, descarta a página de sucesso do provedor (ela fecha a própria janela e deixaria o portal preso em `localhost:<porta>/callback`) e responde ele mesmo ao portal com uma página "Login recebido", que mantém o portal carregado; em seguida o controlador leva o portal ao painel com `portal navigate`. A página não redireciona sozinha: `localhost:<porta>` → painel é navegação cross-site, e o painel a recusa (`FETCH_SITE_NOT_ALLOWED`). Depois do callback, o relay continua respondendo a mesma página a qualquer repetição por cerca de 5 segundos após o fim do login, em vez de deixar a porta fechada (o docker-proxy devolve resposta vazia). O relay desliga quando o `omp login` termina ou quando a janela de 5 minutos expira (o processo é encerrado e o estado vira `expired`). Se o endereço de escuta é loopback (`FACTORY_BIND_HOST=127.0.0.1`, rede do host), o relay não liga: o callback cai direto no OMP. Porta ocupada no contêiner também não derruba o login (`relay_active: false`). Quando o processo termina (`succeeded`, `failed`) ou a janela expira (`expired`), o controlador volta o portal ao painel, que lê o resultado em `GET /api/v1/ai-login` e oferece "Tentar de novo". Esse GET também devolve `connection` (`{"provider":"claude"|"chatgpt"|null,"method":"subscription"|"api_key"}` ou `null`), lido de `ai-connection.json`, que a linha de estado da Configuração usa (registro antigo sem provedor vem com `provider: null`). `POST /api/v1/ai-login/paste` grava uma linha no stdin do processo (o campo "colar endereço"; sem ser guardada nem registrada). A chave de API **não** passa por `omp login`: `POST /api/v1/ai-login/api-key` com `{"provider":"claude"|"chatgpt","key":"…"}` roda `omp auth import -` e entrega o JSON de credenciais (`{"version":1,"credentials":[{"provider":"anthropic"|"openai","credential":{"type":"api_key","key":"…"}}]}`, o formato de `omp auth export`) pelo stdin, nunca em argumentos nem em variáveis. O import preserva as credenciais OAuth já gravadas e substitui só a chave de API anterior do mesmo provedor; o OMP não valida a chave com o provedor, então uma chave falsa só falha quando a IA for usada (o OMP recusa só formato inválido: `AI_API_KEY_REJECTED`). A resposta é `{"provider","method":"api_key"}`, sem eco da chave. As credenciais ficam no volume, em `PI_CODING_AGENT_DIR=/data/omp`. Se outro programa do computador ocupar 54545 ou 1455, remova a linha da porta correspondente em `compose.yaml`: o login continua com "colar endereço". `npm run test:http` exercita o relay com sockets reais e `npm run test:container` confirma na imagem que o relay só responde durante um login simulado.

**Conversar com o Guia.** O botão ao lado de Sincronizar, no Quadro, abre uma Sessão do Guia para o projeto selecionado: um terminal Maestri gerenciado, nascido do Terminal-âncora, com o OMP na Pasta do projeto e o perfil do Guia. Com uma sessão já aberta, o botão a coloca em foco; **Nova sessão** abre outra. A sessão continua aberta enquanto o operador quiser e, quando termina, o Quadro é sincronizado de novo. Ela não cria tentativa, passagem nem resultado, e o Guia só faz commit quando o operador pede (mudanças sem commit não chegam às tentativas). Sem o perfil do Guia, sem a Pasta do projeto ou com skill obrigatória ausente, nada é aberto e o painel mostra o motivo. Se o host não puder colocar o terminal em foco (a CLI do Maestri não tem esse comando), o painel informa em qual terminal a sessão já está aberta; Nova sessão continua disponível.

**Primeiro uso guiado.** `GET /api/v1/first-use` devolve `{ "step": "github" | "ai" | null, "github_linked": boolean, "ai_connected": boolean }`, lido do que o controlador guarda e nunca do estado da página: a conta do GitHub vinculada (banco) e a IA conectada (arquivo `ai-connection.json` no diretório de estado, ou seja, no volume `fabrica-data`, gravado quando `omp login` termina com código 0 ou quando uma chave de API é salva). `step` é `github` enquanto não há conta vinculada, depois `ai` enquanto a IA não está conectada, e `null` quando os dois logins estão concluídos. Com `step` diferente de `null` o painel abre no assistente (conectar o GitHub, depois a IA) e as demais áreas ficam bloqueadas com uma explicação; recarregar a página, abrir outra sessão ou reiniciar/atualizar o contêiner retoma da etapa devolvida pelo controlador. Concluídos os dois logins o assistente não volta. Um controlador sem login da IA (fora da imagem) não exige a etapa `ai`.

**Aviso de atualização.** `GET /api/v1/update-notice` devolve `{ "available", "current_version", "latest_version", "commands" }`. O controlador compara a `version` do próprio `package.json` com a última release de `vonderheidon/fabrica-de-software` (API pública do GitHub, timeout de 5 s; resultado reaproveitado por 6 h, falha por 15 min). Com versão nova, o painel mostra `docker compose pull` e `docker compose up -d` e informa que projetos, logins e histórico são preservados (pasta `projetos` e volume `fabrica-data`). Versão igual, ausência de release (`UPDATE_NO_RELEASE`, informativo) ou falha na consulta não mostram nada no painel nem o bloqueiam: o log do controlador recebe uma linha JSON com `scope: "update-check"` e o código (`UPDATE_CHECK_FAILED`, `UPDATE_RELEASE_LOOKUP_REJECTED`, `UPDATE_RELEASE_TAG_INVALID`).

## Configurar e iniciar trabalho

Navegue à origem configurada, por padrão `http://127.0.0.1:4310`. Produção serve assets e API `/api/v1` na mesma origem. Health é somente técnico; não prova execução de agente. Host/Origin são exatos, sem CORS global, wildcard ou confiança genérica em headers de proxy. Para desenvolver a UI, use build + controlador na mesma origem; não há script `dev` configurado. Não abrir Vite em outra origem para contornar a proteção.

HTML, JS e CSS são entregues por GET/HEAD antes da sessão, permitindo a navegação inicial. Somente arquivos presentes no cliente compilado recebem essa permissão; leituras operacionais e SSE exigem sessão, e mutações preservam Origin/JSON/CSRF. A navegação direta (`Sec-Fetch-Site: none`) é permitida somente para esses arquivos; Host/Origin continuam validados. HTML usa `no-store`; assets do build usam cache imutável.

O hostname real é capturado automaticamente antes da preparação, do início e do controle da esteira; não há seleção de outra máquina. Maestri usa o contexto herdado do terminal-âncora, sem Workspace ID editável. Em Configuração, confirme a Pasta dos projetos (`/projetos`, fixa) e confira os perfis `maestri-omp` com provider/modelo/esforço exatos. Selecione Implementador e Revisor, branch-base e Project/owner/campo/quatro opções de Status por ID. Tempo ativo, TTL e polling são configuração persistida, não ambiente do bundle. Intervalo de consulta e tempo ativo usam inteiros de 1 a 2.147.483.647 ms, com defaults de 15.000 e 1.800.000 ms. A espera humana não acumula atividade e o TTL permanece independente. Não há configuração de teto financeiro ou de tokens de inferência. Revise o resumo de início; automação exige habilitação explícita e resumo atual. Várias UIs compartilham o worker do controlador.

O launcher básico habilita scaffold pela política de plano confirmado: consultar ou revisar não cria recursos; a criação exige confirmação explícita dos efeitos do plano. Publicação conserva suas autorizações próprias. Hosts restritos podem compor `startController({githubMutationAuthorization, scaffoldAuthorization, ...})` com alvos previamente autorizados. Consulte os tipos públicos compilados; não obter essas capacidades de body HTTP, flags de ambiente ou credencial no bundle. Abertura nativa/confirmar parada também depende dos callbacks confiáveis do host. Sem capacidade, a UI informa indisponibilidade/incerteza e não cria substituto.

**Quadro.** A aba **Quadro** (`#principal/quadro`) substitui a antiga Fila Ready: é o espelho do GitHub Project V3 de um projeto por vez, escolhido no seletor. Mostra as colunas `Backlog`, `Ready`, `In Progress` e `In Review`; `Done` começa estreita e recolhida e **Mostrar** carrega as 20 mais recentes. Cada card traz um selo calculado no controlador (`Disponível`, `Sua · Disponível`, `Fila Ready · Nº`, `Na Fila Ready · aguarda #N`, `Último: <desfecho>`, `@colega`, `Co-atribuída`, `Bloqueada por #N`, `Faltam critérios de aceite`, `Fechada · fora de Done`, `Rascunho`, `Pull request`). O cabeçalho mostra a esteira (ocupada, ligada · livre ou pausada · livre), a automação do projeto e o tamanho da Fila Ready no rodízio, com **Ligar esteira** e **Pausar novos inícios** (`PUT /api/v1/esteira`, sem diálogo, com toast). **Sincronizar** (`POST /api/v1/projects/:projectId/board/sync`) descarta o cache do projeto e lê o GitHub de novo, inclusive o workflow "Item closed" do Project (também lido em Configurar fluxo, nunca nas leituras automáticas); desligado, o Quadro avisa que issues fechadas fora da Fábrica não vão para Done sozinhas. O quadro também se atualiza sozinho e sem aviso quando o controlador publica `board.updated`. Se o GitHub bloquear por limite de uso, os cards continuam visíveis, **Sincronizar** e **Atualizar painel** ficam desabilitados e o horário exato de desbloqueio aparece no cabeçalho.

**Executar / Reexecutar.** Cada card executável (`Disponível`, `Sua · Disponível`, `Fila Ready · Nº`, `Último: <desfecho>`) e o modal da issue têm uma única ação: **Executar** (ou **Reexecutar**, quando a última tentativa terminou sem fechar a issue). `POST /api/v1/projects/:projectId/issues/:issueId/execute` (`Idempotency-Key` obrigatório, corpo `{ issue_version }`) é um comando do operador: valida os pré-requisitos locais (perfis ativos, perfil dos Ajustes, Pasta do projeto, branch-base publicada, modo compatível com a origem) antes de qualquer escrita; registra a operação; atribui a issue à conta (aditivo) e confere os responsáveis que a própria escrita devolve; com mais de um responsável remove só a própria conta, sem mexer no Status, e responde `lost_race` com `@colega`; com a esteira livre (mesmo pausada) inicia na hora, inclusive do `Backlog`; com a esteira ocupada coloca ou mantém em `Ready` e abre o ciclo da Fila Ready (`queued`; uma issue já na fila responde `already_queued`). O `issue_version` (hash de título, corpo, responsáveis, Status e bloqueadores abertos) é conferido no Quadro e no `beforeSend`: se a issue mudou, a resposta é "A issue mudou, confira antes de executar". Atribuiu mas não iniciou: o card fica atribuído e parado (`failed`). O resultado chega em um toast. A decisão humana **Trocar perfil** grava o perfil nos Ajustes da issue e encerra a tentativa, sem sucessora; use **Reexecutar** para recomeçar. Um card já na `Fila Ready · Nº` com a esteira livre (ligada ou pausada) mostra **Iniciar agora**, que chama o mesmo comando e começa a tentativa na hora, consumindo o ciclo aberto; com a esteira ocupada não mostra botão (já está na fila) e continua arrastável de volta ao Backlog. Quando a publicação de uma tentativa move a issue para Done, o Quadro a dá por fechada e libera os cards que ela bloqueava sem consultar o GitHub; depois do fim da tentativa o Quadro lê o GitHub na hora e confirma com uma segunda leitura cerca de 10 s depois, sem polling extra.

**Arrastar entre Backlog e Ready.** Arrastar um card de `Backlog` para `Ready` (`POST /api/v1/projects/:projectId/issues/:issueId/status`, `Idempotency-Key` obrigatório, corpo `{ to, issue_version, position? }`) é um comando do operador, com as mesmas garantias do Executar: recusa colega, co-atribuição, tentativa ativa, issue que mudou e limite de uso, tudo antes de registrar ou escrever. Arrasta para `Ready` o card Disponível e também o bloqueado que cumpre todo o resto de Disponível; este espera na fila com o selo `Na Fila Ready · aguarda #N`, sem posição e fora de "Próximos candidatos", e entra no rodízio quando o bloqueador fecha. Para `Ready` valida antes só os pré-requisitos locais (perfis, Ajustes da issue, Pasta do projeto); a branch-base e o modo compatível com a origem são conferidos no início da tentativa. Depois atribui a issue à conta (aditivo, só ela) e confere os responsáveis devolvidos pela escrita (com colega na corrida, remove só a própria conta, não mexe no Status e responde `lost_race` com `@colega`), move o Status para `Ready`, confere o Status devolvido e abre o ciclo da Fila Ready: 1 leitura da issue e 2 escritas no GitHub. **Não inicia na hora**: com a esteira ligada o rodízio automático a pega; pausada, ela espera na fila (o toast avisa). Arrastar de `Ready` para `Backlog` (card livre ou da conta, na fila, inclusive bloqueado) move o Status, fecha o ciclo da Fila Ready e remove só a atribuição da própria conta, deixando o card livre de novo; a Fábrica nunca remove a atribuição de outra pessoa. `position` é a posição onde o card foi solto na coluna de destino (contada de 1); ela é escrita depois que o Status é confirmado, e sem ela o card vai para o fim. A coluna de destino aceita o soltar em toda a altura, até o fim da página. O card muda de coluna na hora, com "Conferindo no GitHub…", e não pode ser arrastado até a resposta; se o comando for recusado, volta à origem e o toast diz o motivo. Se o Status chegou a `Ready` mas a issue não entrou na Fila Ready, o card fica em `Ready` e o toast explica. O Quadro não é relido depois do comando: o card é atualizado pelo estado que o GitHub devolveu na escrita.

**Reordenar.** Soltar um card de issue numa outra posição da própria coluna, em `Backlog` ou `Ready`, reordena (`POST /api/v1/projects/:projectId/issues/:issueId/reorder`, `Idempotency-Key` obrigatório, corpo `{ column, position, issue_version }`). Vale para qualquer card de issue aberta dessas colunas, inclusive bloqueado ou de um colega, sem mudar a atribuição; `In Progress`, `In Review` e `Done` não reordenam. É 1 escrita no GitHub (posição logo depois do card de cima, ou no topo), sem leitura antes, e a nova ordem devolvida atualiza o Quadro: os números da Fila Ready e o próximo início automático seguem essa ordem na hora. Recusado, o card volta para onde estava. A ordem da Fila Ready dentro do projeto é sempre a posição no Quadro, com o número da issue só como desempate; a antiga opção "Usar posição do quadro" foi removida, e configurações gravadas com ela continuam abrindo.

**Levar para Done.** Uma issue fechada no GitHub que ficou fora de `Done` mostra `Fechada · fora de Done` e é o único card que `Done` aceita: o arraste usa o mesmo `POST …/status` com `to: "Done"`. O comando é registrado, confere no `beforeSend` que a issue está fechada no GitHub e só conclui com o Status `Done` devolvido pela escrita; card aberto é recusado antes de qualquer escrita. A Fábrica nunca move sozinha uma issue fechada para `Done`; para isso, ligue a automação "Item closed" do Project no GitHub.

O controlador é o único leitor do GitHub Project: o Quadro é servido do snapshot em memória (`GET /api/v1/projects/:projectId/board`, `?done=20` para expandir `Done`) e só consulta o GitHub conforme a política de sincronização. `Done` só é lido enquanto um pedido recente o quis: cada `?done=20` (no `GET` ou em `POST …/board/sync`) renova o interesse por 10 minutos, e uma aba com `Done` recolhido não o retira das outras. Com a esteira pausada e nenhuma tela aberta, não há consulta; a tela anuncia sua presença nos parâmetros de `GET /api/v1/events/stream` (`view=board|main|other`, `project_id`, `visible`) e reconecta, mantendo o cursor, quando a aba muda de tela ou de visibilidade. Com a esteira pausada e o Quadro ou a Principal visíveis, a leitura ocorre ao abrir e depois a cada 2× o intervalo (mínimo de 60 s); com a esteira ligada e livre, no intervalo configurado, só para projetos com automação habilitada; com tentativa ativa, a fila não é varrida. Em **Próximos candidatos**, a Principal lê a ordem do rodízio dos snapshots (`next_candidates` de `GET /api/v1/operation`): com a esteira pausada avisa que não há início automático e, enquanto o controlador não leu o GitHub, pede para sincronizar. **Atualizar painel** (`POST /api/v1/board/sync`) sincroniza os projetos com automação habilitada. **Ver autoridade** lê responsáveis e Status do snapshot do Quadro.

**Cadastro por URL do GitHub:** em Adicionar existente → Repositório GitHub, informe a URL, o nome da pasta e, se quiser, a branch base. A fábrica clona (ou reconhece um clone já existente do mesmo repositório) em `<Pasta dos projetos>/<nome da pasta>` e só então registra o projeto, com a Pasta do projeto apontando para esse clone; `POST /api/v1/projects/imports` aceita o pedido com `Idempotency-Key` e `GET /api/v1/projects/imports/:importId` mostra as etapas. A pasta de destino nunca é sobrescrita: conteúdo de outro repositório bloqueia o cadastro (`IMPORT_DESTINATION_OCCUPIED`). Se o cadastro falha, apenas a pasta criada por ele é removida; pastas adotadas ou já existentes são preservadas. Um cadastro interrompido por reinício continua sozinho no próximo início do controlador. Em Configurar projeto, a pasta só pode ser trocada por outro clone do mesmo repositório (`PROJECT_FOLDER_NOT_CLONE` em caso contrário); `source.kind: github` não é mais aceito em novos cadastros (`SOURCE_KIND_UNSUPPORTED`) e projetos antigos nessa forma ficam com a pendência `PROJECT_FOLDER_MISSING` até apontarem para uma pasta local.

**Limpeza do ambiente:** em Configurar projeto → Entrega, a opção **Limpar o ambiente depois da entrega** (marcada em projetos novos; projetos existentes não mudam) define o padrão do projeto, selado quando a tentativa inicia; o Executar e a Fila Ready usam o padrão do projeto. A limpeza roda só depois de commit confirmado (Commit) ou PR aberta (PR), pelo mesmo plano e barreiras de **Remover ambiente**, e apaga apenas `issues/<N>/workspace`; o histórico da issue (`history.git`), as evidências, sessões e publicação de cada tentativa e os registros no banco são preservados. No ICR a limpeza automática fica indisponível; a remoção manual avisa que os arquivos alterados somem da pasta de trabalho. Se a limpeza não puder rodar (`RESOURCE_NOT_STOPPED`, `WORKSPACE_SHARED`, `RETAINED_CONTENT_AT_RISK`, arquivo em uso), a entrega continua concluída e a limpeza fica **pendente** com o motivo, sem nova tentativa automática; resolva o motivo e use **Remover ambiente** no detalhe da tentativa. Uma nova tentativa depois da limpeza recria o ambiente do zero a partir da base escolhida no Preparar.

**Linha da entrega e elevação de ICR:** o detalhe da tentativa mostra a entrega em etapas — Versão aprovada → Commit em `<branch>` (sha · pasta) → PR aberta → Limpeza —, cada uma com estado ok, atenção ou inativo e o nome final da branch. A ação fica na própria etapa: commit bloqueado lista os arquivos e oferece **Tentar de novo**; limpeza pendente mostra o motivo e **Remover ambiente**, que também aparece quando o ambiente foi mantido e leva ao plano de remoção em Ambiente e terminais; no ICR, a etapa **Sem commit (ICR)** oferece **Publicar…**. O diálogo de elevação escolhe Commit ou PR e a Branch de entrega nos mesmos cartões dos Ajustes da issue, marcados com o padrão do projeto (PR força branch nova). `POST /api/v1/attempts/:attemptId/publication/authorize-upgrade` aceita `delivery_branch` (`{ kind: 'existing' }` ou `{ kind: 'new', name? }`); a fábrica lê a Pasta do projeto nesse momento (branch em checkout, nome digitado livre ou o próximo sufixo livre do nome sugerido) e guarda a escolha na elevação. A publicação parte da referência aprovada no histórico da issue, sem nova revisão, e funciona depois da Limpeza do ambiente; se a base avançou, segue para a rodada de integração.

## Notificações locais

Na área **Notificações locais**, clique **Ativar notificações** para habilitar este navegador e solicitar a permissão do site. A escolha de ativação é por navegador e instalação; a permissão pertence ao navegador. Se estiver negada, altere-a nas configurações do site e volte à aplicação. Navegador sem suporte ou permissão negada mantém o controle desativado.

Os avisos usam mensagens genéricas e o clique abre o detalhe local da tentativa relacionada. Não executam publicação nem outra ação de negócio. Perguntas e pendências continuam acessíveis na interface quando os avisos estão desativados, indisponíveis ou incertos. Com a aplicação fechada não há garantia de entrega posterior; um recibo ausente ou incerto não provoca reenvio automático do mesmo evento.

## Encerrar, reiniciar e atualizar

1. **Encerrar controlador** na interface fecha o controlador sem aguardar a contagem de trabalhos. Sessões acompanhadas podem ser interrompidas; processos sem acompanhamento podem continuar no Maestri.
2. Para parar uma tentativa sem encerrar o controlador, use Cancelar e acompanhe separadamente a revogação, o pedido de parada, a confirmação física e a limpeza. Preserve ambientes quando a parada for incerta.
3. Ctrl+C no terminal-âncora solicita o mesmo shutdown local. O controlador fecha sessões/SSE, coordenadores, canais, banco e lock. O encerramento não comprova que todos os processos de agentes/filhos pararam; confira os recursos no Maestri.
4. Reinicie pelo novo terminal-âncora válido (digite `fabrica` nele), com o **mesmo volume `fabrica-data`**. Sessões/CSRF anteriores são recusados; registros/resultados/efeitos ficam preservados. Trabalho incompleto fica interrupted/unknown, sem restaurar conversa, adotar terminal ou reenviar publicação/pergunta.
5. Para atualizar, use `docker compose pull` e `docker compose up -d` (o painel mostra os comandos quando há versão nova), na pasta do `compose.yaml` e com o **mesmo volume `fabrica-data`**, que preserva banco, logins e histórico (`./projetos` fica no computador). Recriar o contêiner derruba o Terminal-âncora: reabra-o e digite `fabrica`. Outro volume representa outra instalação; não há migração entre volumes. Migrations são transacionais, ordenadas e verificadas por checksum. Uma imagem antiga pode recusar banco atualizado; não há downgrade automático. Mantenha a imagem anterior (tag ou tarball) para diagnóstico, sem presumir reversibilidade do schema. Nunca use `docker compose down -v`: o `-v` apaga o volume.

Não apagar WAL/SHM, substituir banco incompatível por vazio, editar ledger/checksum, copiar somente `factory.sqlite` em uso ou compartilhar o SQLite por rede. Diretório de dados e Workspace Maestri ID não pertencem à configuração editável. Banco incompatível produz diagnóstico e é preservado; esta atualização não executa limpeza ou reset da instalação atual. Export/restore e migração física são procedimentos futuros separados. O produto não é backup de projeto.

## Recuperação por situação

| Situação | Procedimento |
| --- | --- |
| Conflito 412 de configuração | Conservar rascunho, carregar revisão atual e reaplicar somente campos pretendidos. Conferir novo resumo/ETag antes de salvar/iniciar. |
| Resposta de comando incerta | Consultar `GET /api/v1/operations/:operationId` usando o ID preservado pela interface; não criar outra chave para repetir o efeito. 202/recibo confirma intenção, não conclusão física/remota. |
| Criação falha antes de qualquer efeito | Corrigir a causa indicada, voltar ao formulário, revisar um novo plano para o mesmo destino e confirmar novamente. A nova criação preserva o registro e o diagnóstico anteriores. A liberação só vale para falha sem etapas, efeitos remotos ou operações de quadro iniciados; estado ativo, interrompido/incerto ou qualquer efeito iniciado continua reservando o destino. |
| Pergunta com `delivery_unknown` | Consultar pergunta/operação e o recibo correlacionado na passagem original. Não reenviar resposta automaticamente, recrutar substituto ou tratar texto da conversa como resolução. Após perda de tracking, usar nova tentativa quando elegível. |
| Captura falha | Preservar clone e resultado; encerrar escritas próprias. Usar Repetir captura somente quando a versão/passagem/revisão continuarem elegíveis. Não editar ref capturada, índice da implementação ou iniciar outro Implementador para mera falha técnica. |
| Parada incerta | Conferir os terminais próprios no host; dismiss aceito não comprova término físico. Sem capacidade confiável, manter uncertain e ambiente preservado. Não matar processos por nome nem apagar clone. |
| Retry | **Reexecutar** a issue (herda `previous_attempt_id`) após encerramento da anterior. Revalidar issue/base/conta/assignee/Project; identidade/clone/processo são novos. Dispensa apenas Ready, sem importar alterações/sessão anteriores. |
| Publicação pendente/unknown | No detalhe da versão aprovada, Reconciliar primeiro; conferir SHA/ref/PR/comentário/Status por identidade. Concluir somente pendências autorizadas e elegíveis; não repetir mutação desconhecida. Em tentativa já encerrada, Reconciliar também encerra, sem reenvio, a escrita enviada há pelo menos 5 minutos quando a leitura completa não encontra o marcador do comentário (`COMMENT_NOT_OBSERVED`) ou mostra o card em outro Status (`STATUS_SUPERSEDED`); isso libera a configuração do projeto, e aquela tentativa não publica mais o comentário. Aumento de modo exige confirmação do resumo adicional e mesma versão aprovada. |
| Criação parcial | Abrir pelo `creationId`, conferir etapas/efeitos conhecidos e Reconciliar. Não adotar destino existente, apagar parcial ou criar outro remoto para contornar unknown. Etapas não iniciadas continuam pendentes. |
| Cadastro por URL falhou ou foi interrompido | Abrir pelo `importId`, ler a etapa e o diagnóstico (`IMPORT_CLONE_FAILED`, `IMPORT_BASE_BRANCH_NOT_FOUND`, `IMPORT_INTERRUPTED`, `IMPORT_CLEANUP_FAILED`…) e cadastrar de novo com uma nova chave de idempotência. Se `cleanup` for `failed`, conferir a pasta de destino antes de repetir; a fábrica não apaga pastas que não criou. |
| Lock ocupado | Usar a UI do controlador existente ou encerrar seu proprietário de forma normal. Outro processo/porta/projeto não ganha autoridade. O SO libera a trava ao morrer o proprietário; não apagar o arquivo do lock para forçar acesso. |
| `MIGRATION_RESOURCES_INVALID` no início | O controlador não conseguiu ler ou validar os recursos SQL distribuídos. No repositório, preserve os finais de linha dos arquivos SQL protegidos por `.gitattributes` e execute `npm run build` no contêiner de desenvolvimento antes de reiniciar. Recompilar não corrige fontes com checksum divergente; nesse caso, restaure os recursos da versão correspondente. Não edite o ledger do banco nem apague o diretório de estado. |
| Handoff entre contas/instalações | Pausar novos inícios (esteira), cancelar/encerrar tentativa anterior e conferir recursos/efeitos. Só então alterar assignee no GitHub e permitir rearmamento observado de Ready na conta nova. A outra instalação tem lock independente; não há lease distribuído nem takeover de In progress. |

## Provas locais e opt-in real

No repositório de desenvolvimento, dentro do contêiner de desenvolvimento (`scripts/dev.sh npm run <script>`), executar os comandos efetivamente configurados: `typecheck`, `lint`, `test`, `test:http`, `test:acceptance`, `build`, `test:compiled`, `test:execution-compiled`, `test:persistence` e `proof:persistence`. `test:maintenance-native` faz build e processos Node de prova local. Comandos de smoke são opt-in **locais**, usam loopback/processos próprios e não provam Maestri/GitHub. A suíte padrão bloqueia rede/subprocessos de produto. Esses checks exigem o repositório, devDependencies e autorização de execução correspondentes.

Prova Maestri/OMP/Git/GitHub real exige alvo, conta, host, perfis, orçamento e efeitos previamente autorizados; o acesso de manutenção ao Maestri por shell externo está em [manutencao-maestri.md](../manutencao-maestri.md). Não executar providers, recrutar ou publicar como efeito de build/instalação/health. Preflight Maestri é não pago, mas é consulta nativa real. Para AC-24, `test:execution-compiled` exercita frames/UTF-8/malformed/oversize/EOF com transporte local; TUI/MCP real exige observação separada.

## Playwright MCP no OMP para revisão web

A imagem traz o que a prova visual do Revisor exige, sem download durante o uso: o `@playwright/mcp` (fixado no `package-lock.json`, em `/app/node_modules/@playwright/mcp`) e o Chromium headless shell da mesma versão do Playwright, em `/ms-playwright` (`PLAYWRIGHT_BROWSERS_PATH`), com as bibliotecas de sistema que ele exige e acessível em `/usr/local/bin/chrome-headless-shell`. O servidor `playwright` vem do `/data/omp/mcp.json` semeado pelo `fabrica` (veja [OMP no volume](#fábrica-em-contêiner)).

O servidor roda com `--headless --isolated` (perfil de teste em memória, separado de qualquer navegador pessoal), `--allow-unrestricted-file-access` (abre páginas por `file://`, necessário para HTML local sem servidor, e grava screenshots no `evidenceDirectory`, fora do checkout) e `--output-dir /tmp/playwright-mcp` (os arquivos automáticos do MCP não sujam o checkout da tentativa). Build não substitui essa prova, e o Revisor não alega inspeção por screenshots que não observou.

O navegador nativo do OMP fica desligado (`browser.enabled: false`) porque, ligado, o OMP descarta em silêncio os MCPs de navegador e baixa por conta própria um Chromium e um WebKit para `/home/node`, fora do volume. Para conferir num terminal do contêiner: abra o `omp` e rode `/mcp list`; `playwright` deve aparecer conectado.

Referências de configuração: [OMP MCP](https://github.com/can1357/oh-my-pi/blob/main/docs/mcp-config.md) e [Playwright MCP](https://github.com/microsoft/playwright-mcp).

## Fronteiras da operação

Loopback não oferece cliente remoto pronto. Conexão remota autenticada precisa ser provida explicitamente pelo operador; esta entrega não provisiona túnel, proxy, TLS ou deployment. Sessão técnica não autentica pessoa. Credenciais normais do host e ferramentas/MCPs OMP são confiáveis, sem sandbox geral. O lock protege apenas a instalação local. A fábrica acompanha recursos próprios, preserva incerteza e não garante contenção de brokers/daemons/descendentes globais. O único executor de produção é Maestri/OMP; Wire pertence aos ensaios LionClaw e não ao bootstrap do produto.
