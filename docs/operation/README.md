# Operação local

Este manual cobre instalação, configuração, execução e recuperação. Consulte o [README](../../README.md) para os comandos principais. O pacote não transporta configuração pessoal, projetos, credenciais ou skills do autor.

## Publicar a imagem e o tarball

A distribuição é a imagem Linux x64 da Fábrica. Não há empacotamento por sistema operacional nem por ABI nativa.

Ao **publicar uma release** no GitHub (a tag precisa começar pelo número do major, como `v1.2.3` ou `1.2.3`), o workflow `.github/workflows/release.yaml`:

1. constrói a imagem (`Dockerfile`, estágio `runtime`). O build pega o gh e o OMP mais recentes no momento do build, sem versão fixa, e confere cada um pelo arquivo de checksums da própria release (`gh_<versão>_checksums.txt` e `SHA256SUMS.txt`); uma divergência derruba o build;
2. gera `fabrica-<tag>-linux-amd64.tar.gz` (`docker save` comprimido) e, a partir de `compose.yaml` e `compose.linux.yaml`, os arquivos da release, que apontam para a imagem do GHCR em vez de construí-la;
3. publica `ghcr.io/<dono>/fabrica:<major>` com o `GITHUB_TOKEN` e a permissão `packages: write`. O rótulo `org.opencontainers.image.source` liga o pacote ao repositório;
4. anexa à release o tarball, o `compose.yaml` e o `compose.linux.yaml`.

A tag `<major>` avança a cada release do mesmo major. Uma quebra de compatibilidade exige um major novo e um `compose.yaml` novo.

### Tornar o pacote público (passo manual, depois do primeiro push)

O primeiro push cria o pacote no GHCR como **privado**, e o `GITHUB_TOKEN` não consegue alterar essa visibilidade. Sem o passo abaixo, o `docker compose pull` dos alunos pede login. Uma vez só, depois da primeira release:

1. No GitHub, abra o perfil ou a organização dona do repositório, aba **Packages**, e entre no pacote `fabrica`.
2. **Package settings** → **Danger Zone** → **Change visibility** → **Public**, e confirme digitando o nome do pacote.
3. Confira num computador sem login: `docker logout ghcr.io && docker pull ghcr.io/<dono>/fabrica:<major>`.

As releases seguintes reaproveitam o pacote e mantêm a visibilidade.

### Distribuir por arquivo (pendrive ou rede local)

```bash
docker load -i fabrica-<tag>-linux-amd64.tar.gz
docker compose up -d   # com o compose.yaml da release; no Linux, também -f compose.linux.yaml
```

O `docker load` restaura a imagem com a mesma referência do GHCR, e o Compose a usa sem baixar nada.

### Validar antes de publicar

No repositório, no contêiner de desenvolvimento ([docs/desenvolvimento-conteiner.md](../desenvolvimento-conteiner.md)): `typecheck`, `lint`, `test` e `build`. O smoke da imagem (`npm run test:container`) é local e opt-in.

## Terminal-âncora e bootstrap

Abra um terminal normal **dentro do Maestri** no contexto autorizado do Windows. Não importe variáveis de outro terminal nem invente `MAESTRI_PIPE`, terminal ou workspace. Git, gh, OMP e a CLI do Maestri têm caminhos fixos e não são escolhidos nem pesquisados no `PATH`: `/usr/bin/git`, `/usr/local/bin/gh` (imagem) e `/data/omp/bin/omp` (volume); a CLI do Maestri vem de `MAESTRI_CLI` e, na falta dela, de `$HOME/.maestri/bin/maestri`. Versões observadas não provam conexão Maestri nem acesso ao GitHub. CMD/BAT/PS1 não substituem os executáveis nativos esperados pelo adapter.

Exemplo a adaptar aos executáveis do host, sem caminhos pessoais fixados pelo produto:

```powershell
$installationDirectory = 'D:\Aplicações\Fábrica local'
Set-Location -LiteralPath $installationDirectory
npm.cmd start
```

Alternativamente, após criar um `.env` **local** contendo somente as cinco opções de `.env.example`, use o carregamento nativo do Node:

```powershell
node --env-file=.env scripts/start-host.mjs
```

`GET /api/v1/settings/tool-options` alimenta a tela "Ferramentas", só de leitura: mostra a versão real (`--version`, sem shell) e o estado de Git, gh, OMP e Maestri, e a conexão Maestri aparece separada. Não existem rotas, campos nem controles para escolher executáveis; `PUT /api/v1/settings` rejeita `gh_executable_path` e `tool_preferences`. A migração 062 removeu as colunas `gh_executable_path` e `tool_preferences_json`; as migrações históricas continuam preservadas. A fábrica abre a UI mesmo quando uma ferramenta falta; início, Git local e outras ações dependentes seguem bloqueados até a ferramenta necessária estar disponível. A versão observada das ferramentas continua gravada em cada Tentativa.

A observação usa comandos de versão fixos, sem shell, e guarda somente versão e código diagnóstico. O acesso ao GitHub é a capacidade neutra `gh_config` (diretório de configuração do gh em `GH_CONFIG_DIR=/data/gh`, no volume), concedida pela composição da imagem; ela substitui `windows_keyring` no gh e no Git, sem convivência, e um caminho de executável nunca cria autoridade. O gitconfig de sistema da imagem (`/etc/gitconfig`) usa o gh como credential helper e marca `/projetos/*` como `safe.directory`. `GH_TOKEN`/`GITHUB_TOKEN` não contam como instalação. O endpoint de opções GitHub consulta autenticação somente mediante ação de leitura explícita, usa `github.com`, não inclui tokens e não vincula nem troca a conta ativa. Não refazer login ou alterar ACLs para contornar erro de contexto.

O Git precisa oferecer `--no-lazy-fetch` (Git **2.45 ou posterior**). A observação confere essa capacidade: versões anteriores recebem `GIT_VERSION_UNSUPPORTED`, sem serem confundidas com falta de `user.name`/`user.email`. A imagem traz o Git da distribuição, que atende o mínimo; não remova a proteção contra downloads implícitos para contornar o bloqueio.

`GET /api/v1/settings/github-options` retorna o gh observado (caminho fixo e versão), conta vinculada, identidade ativa observada e contas do CLI com `active`, `valid` e `eligible`. Só conta ativa com autenticação validada e identidade GraphQL correspondente fica elegível. Inativas e inválidas recebem orientação para regularização externa. A consulta é somente leitura.

Ordem: validar bootstrap → adquirir lock → abrir/conferir migrations e configuração persistida → carregar papéis → validar templates distribuídos → compor scheduler/HTTP → listen loopback. O pré-voo de conexão não é executado antes da UI abrir; a leitura explícita de ferramentas o consulta sem recrutar agente ou chamar provider. Lock ocupado, banco desconhecido/mais novo/corrompido, checksum incompatível ou recurso inválido impedem avanço. Diagnósticos são sanitizados; não registrar ambiente, argv, pipe, tokens ou stderr nativo.

As únicas variáveis de bootstrap são `NODE_ENV`, `FACTORY_BIND_HOST` (`127.0.0.1` ou `0.0.0.0`), `FACTORY_PORT`, `FACTORY_BROWSER_ORIGIN` (sempre `http://127.0.0.1:<porta>`), `FACTORY_LOG_LEVEL` e, só na imagem, `FACTORY_STATE_DIR`. Defaults/validação estão no README raiz. O banco é fixo em `<raiz da instalação>/var/factory/factory.sqlite`, independentemente do cwd. `FACTORY_DATA_DIR` é ignorada; HTTP e configuração persistida não substituem esse caminho. Git retido, ambientes, evidências e lock usam a mesma raiz operacional `var/factory`. Não inserir senha humana, token, Wire, segredos de provider ou variáveis `VITE_*` no exemplo/bundle.

Comandos npm iniciados pelo OMP usam o cache compartilhado da instalação em `var/factory/runtime/npm-cache`. Ele fica fora dos workspaces por issue e dos repositórios Git retidos; `npm_config_cache` é configurada somente no processo OMP e seus filhos. `node_modules` continua dentro do workspace da issue.

Screenshots e relatórios de revisão ficam em `var/factory/projects/<project-id>/v1/managed/issues/<issue-number>/attempts/<attempt-id>/evidence/<delivery-id>`, fora do workspace mutável e do Git retido. Evidências antigas em `.factory-evidence` não são movidas automaticamente; a exclusão autorizada do projeto remove a raiz gerenciada que contém as evidências novas.

Confirmada a exclusão do projeto, o controlador tenta parar as tentativas próprias e prossegue mesmo que a parada falhe; tentativa em aberto, publicação ou escrita sem confirmação e terminal sem encerramento confirmado não a impedem. Continuam recusando a remoção as proteções de caminho (outro cadastro, a instalação ou recurso compartilhado, raiz de volume, pasta substituída), vínculos com registros de outro projeto, arquivo em uso ou sem permissão, e uma transição de armazenamento ou cópia de histórico ainda em andamento.

Antes de validar uma mudança que depende de pacotes, o Implementador reutiliza a árvore instalada quando ela está coerente. Se precisar reconciliar, escolhe npm, Yarn ou pnpm pelo campo `packageManager` e pelo lockfile do package root, e usa a instalação normal do gerenciador. Gerenciadores conflitantes, ausentes ou sem suporte bloqueiam a instalação e são registrados como impedimento. Não usa instalação limpa nem apaga `node_modules`; depois da instalação, confere mudanças rastreadas e só mantém alterações de lockfile necessárias à tarefa.

O arquivo de conexão temporário do OMP fica em `var/factory/runtime/bootstrap/<passage-id>/launch.json`, com modo `0600` numa pasta `0700`. O Terminal gerenciado executa só `node <raiz>/dist/resources/execution/passage-launcher.mjs <caminho-do-launch.json>`: o lançador recusa arquivo ou pasta com acesso de grupo/outros, ajusta `npm_config_cache`, `FACTORY_PASSAGE_BOOTSTRAP` e o diretório de trabalho, executa o OMP com stdio herdado e repassa `SIGHUP`, `SIGINT`, `SIGQUIT` e `SIGTERM`; nem tarefa nem capacidade vão em argv, e só códigos fixos vão para stderr. Após o handshake, o controlador revoga o arquivo e tenta remover somente a pasta vazia. Uma pasta existente só pode ser reutilizada se estiver vazia ou, quando contém o arquivo de conexão, após confirmar que o terminal anterior parou; conteúdo inesperado bloqueia a reconciliação. A exclusão autorizada do projeto confere e remove resíduos ligados às suas passagens, protegendo os demais projetos. Pastas sem vínculo registrado não são adotadas nem removidas automaticamente.

## Fábrica em contêiner

A imagem (`Dockerfile`, estágio `runtime`, Linux x64) usa `tini` como init, roda como o usuário `node` (não root, home gravável) e traz `bash`, `curl`, `jq` e o comando `fabrica` no `PATH`. O processo principal é `sleep infinity` sob o `tini`; o controlador só sobe quando o aluno digita `fabrica`, e nunca é o PID 1.

`docker compose up -d` usa o `compose.yaml`: `container_name: fabrica`, `init`, `restart: unless-stopped`, `extra_hosts` com `host-gateway`, a porta `127.0.0.1:${FACTORY_PORT:-4310}` com o mesmo número nos dois lados, `./projetos:/projetos`, o volume nomeado `fabrica-data` em `/data` e as variáveis `FACTORY_CONTAINER_NAME` (`fabrica`) e `FACTORY_PROJECTS_HOST_PATH` (caminho de `./projetos` no computador; padrão `${PWD}/projetos`, e `./projetos` quando o shell não exporta `PWD`, como o PowerShell). O contêiner escuta em `0.0.0.0` (`FACTORY_BIND_HOST` no compose; o padrão da imagem é `127.0.0.1`); o acesso fica restrito ao computador pela publicação da porta no loopback do host.

**Linux (Docker Engine).** `docker compose -f compose.yaml -f compose.linux.yaml up -d` com `FABRICA_UID=$(id -u)` e `FABRICA_GID=$(id -g)` (obrigatórios; sem eles o compose recusa com a instrução). O `compose.linux.yaml` (Compose 2.24.4 ou mais novo, por causa de `!reset` e `!override`) coloca o contêiner em `network_mode: host` para alcançar o Bridge do Maestri, que escuta só em `127.0.0.1`: `ports` fica vazio (o painel escuta direto em `127.0.0.1:${FACTORY_PORT:-4310}` do computador, `FACTORY_BIND_HOST=127.0.0.1`), `extra_hosts` vira só `host.docker.internal:127.0.0.1` (sem `host-gateway`) e o `FACTORY_PORT` do `compose.yaml` continua valendo. Como o endereço de escuta é loopback, o relay do login da IA não liga e o callback (54545 e 1455) chega direto ao OMP pelo loopback do computador; se outro programa já usa a porta do painel, o controlador sai com a mensagem que cita `FACTORY_PORT`. O contêiner roda com `user: FABRICA_UID:FABRICA_GID`, então os arquivos criados em `/projetos` pertencem ao aluno. Como esse UID pode não existir no `passwd` da imagem, `HOME=/data/home` (no volume) e o serviço `permissoes` (uma execução como root antes do controlador, sem rede) entrega `/data` e a pasta `./projetos` (que o Docker cria como root se não existir) ao UID/GID e cria o home. Não use esse arquivo no Docker Desktop, onde a rede do host não é o loopback do computador.

**Pasta dos projetos.** Fica em `/projetos`, ao lado do `compose.yaml` no computador (`./projetos`), sem configuração; não há seletor de pasta nativo. A configuração inicial (`PUT /api/v1/settings` com `projects_root: "/projetos"`, único valor aceito, comparado de forma exata) verifica que `/projetos` é um ponto de montagem (`/proc/self/mountinfo`) e que o controlador consegue gravar nela; senão responde `PROJECTS_FOLDER_NOT_MOUNTED` ou `PROJECTS_FOLDER_NOT_WRITABLE` com o diagnóstico, e a etapa (e a conclusão da configuração inicial) ficam bloqueadas. `GET /api/v1/projects-folder` devolve o estado e só as subpastas diretas de `/projetos` que são checkouts Git (`.git` como pasta ou arquivo, sem symlinks), em ordem exata de nome; o cadastro aceita apenas um desses caminhos (`PROJECT_FOLDER_INVALID` caso contrário), e clone por URL e scaffold criam a pasta dentro de `/projetos`. O banco guarda sempre o caminho do contêiner; o caminho do host (`FACTORY_PROJECTS_HOST_PATH`) só é exibido e copiado. As comparações de caminho são POSIX exatas: sem dobra de maiúsculas, sem barra final, sem `.`/`..` e sem reconhecimento de letra de unidade (`C:\`). Um projeto cuja pasta sumiu aparece como "Pasta do projeto indisponível" (`PROJECT_FOLDER_UNAVAILABLE`) até a pasta voltar. "Abrir no VS Code" é um link `vscode://vscode-remote/attached-container+<hex>/<pasta>` (hex do JSON `{"containerName":"/fabrica"}`) que anexa o VS Code ao contêiner pela extensão Dev Containers; também abre o ambiente da issue, e "Abrir terminal" segue como antes. Os ambientes das issues ficam em `/data/projects/<projeto>/v1/managed/issues/<N>/workspace` (o nome armazenado `var/factory/` designa o diretório de estado, `FACTORY_STATE_DIR`).

`fabrica` só inicia no Terminal-âncora: confere `MAESTRI_HOST`, `MAESTRI_TOKEN`, `MAESTRI_TERMINAL_ID`, `MAESTRI_WORKSPACE_ID` e caminhos POSIX (sem `MAESTRI_PIPE`, barra invertida, letra de unidade nem `.exe`). Fora da âncora, recusa e explica como abrir o terminal certo; as mensagens citam apenas nomes de variáveis, e o token só viaja no ambiente do processo (nunca em argv, log ou banco).

**OMP no volume.** A imagem traz um OMP inicial somente leitura em `/opt/omp-seed/omp` (release mais recente no build, conferida pelo digest sha256 publicado pela API do GitHub) e a configuração inicial `/opt/omp-seed/config.yml` (modelo em `config/container/omp-config.yml`). `PI_CODING_AGENT_DIR=/data/omp`, então o binário fica em `/data/omp/bin/omp` e toda a configuração do OMP no volume. A cada `fabrica`, depois da validação da âncora e antes de iniciar o controlador: (1) o binário da imagem é copiado para o volume só se `/data/omp/bin/omp` ainda não existir; (2) `/data/omp/config.yml` é criado só se não existir, com `startup.setupWizard: false`, `update.auto: false` e as preferências visuais (`symbolPreset`, `theme`, `hideThinkingBlock`), sem `modelRoles`, e nunca é sobrescrito (as alterações do aluno permanecem; a configuração de modelos por Papel continua nos perfis da Fábrica, pelo catálogo `omp models --json`); (3) `omp update` roda uma vez (limite de 180 s, ajustável por `FABRICA_OMP_UPDATE_TIMEOUT`). Falha, demora ou ausência do OMP não impedem o início: `fabrica` avisa no terminal, define `FABRICA_OMP_UPDATE=failed` para o controlador e a tela Ferramentas mostra `OMP_UPDATE_FAILED` junto da versão em uso (a mesma marca vai na observação de OMP de cada Tentativa). A versão exibida em Ferramentas e registrada em cada Tentativa é sempre a observada por `omp --version` no volume, depois da atualização. Recriar o contêiner preserva o OMP atualizado, porque ele vive em `/data`.

Regras de rede em qualquer instalação: `FACTORY_BIND_HOST` aceita `127.0.0.1` e `0.0.0.0` (`::1` não é mais aceito). A origem do navegador é sempre `http://127.0.0.1:<FACTORY_PORT>`; Host e Origin com `localhost` são recusados. `FACTORY_STATE_DIR` (caminho POSIX absoluto, definido pela imagem como `/data`) substitui `<raiz>/var/factory` como raiz do banco e do estado; fora do contêiner, não a defina. Com a porta ocupada (`EADDRINUSE`), o controlador sai com uma mensagem que cita a porta e `FACTORY_PORT`, sem stack trace.

`npm run test:container` sobe o compose real (projeto `fabrica-smoke`), confere a imagem, a recusa fora da âncora, a resposta em `127.0.0.1`, a ausência de resposta nos IPs não loopback do computador e o banco preservado após recriar o contêiner; depois remove o projeto e o volume. Exige Docker e que não exista um contêiner `fabrica`. Não chama provedores nem o Maestri (a âncora do smoke usa valores fictícios). `npm run test:http` cobre origem única, endereço de escuta, porta ocupada e o comando `fabrica` (requer `bash`, ou seja, Linux).

**Portal do painel.** Depois de ouvir a porta, o controlador abre o painel como portal do canvas do Maestri chamado `Fábrica`, sem navegador (`POST /api/v1/portal/panel` repete a abertura). Antes de criar, consulta a CLI: `maestri list` e, se o portal não aparecer (um portal aberto à mão pode não estar conectado à âncora), `maestri portal info "Fábrica"`. Existindo, o portal é reapontado com `maestri portal navigate`; só uma ausência confirmada pela própria CLI ("No portal named 'Fábrica' found") leva a `maestri portal create`, porque criar às cegas faz o Maestri abrir uma cópia com sufixo. Sem confirmação, nada é criado e o início segue com o painel servido (aviso `Panel portal not opened` no log). Internamente o controlador também expõe `navigate(endereço)` e `backToPanel()` (`maestri portal navigate` à URL do painel, não uma volta de histórico, que depois de páginas do provedor e do callback não pousaria no painel), para os logins. A chamada de `maestri portal navigate` de dentro do contêiner ainda não foi comprovada no Maestri real.

**Login do GitHub pelo painel.** O botão Conectar ao GitHub (Conta GitHub) chama `POST /api/v1/github/login`: o controlador roda `gh auth login --web --hostname github.com --git-protocol https --scopes project --insecure-storage` com o stdin aberto, lê o código de uso único e escreve Enter no stdin para o gh começar a consultar. O painel copia o código e chama `POST /api/v1/github/login/device-page`, que leva o portal `Fábrica` a `github.com/login/device`. Quando o gh termina (código 0 ou erro) o controlador volta o portal ao painel, que lê o resultado em `GET /api/v1/github/login` (`succeeded` ou `failed`, com "Tentar de novo"). O token fica só em `hosts.yml` de `GH_CONFIG_DIR` (volume, 0600), sem keyring. Com `GH_TOKEN` ou `GITHUB_TOKEN` no ambiente o login não roda e o diagnóstico `GITHUB_TOKEN_ENVIRONMENT` aparece nas opções GitHub. Depois do login a conta elegível é vinculada como antes. Commits da Fábrica (publicação) e dos agentes (`GIT_AUTHOR_*`/`GIT_COMMITTER_*` no terminal) usam o login e o e-mail `<id>+<login>@users.noreply.github.com` da conta vinculada; se a identidade não puder ser lida, o commit não é criado e o agente não é iniciado.

**Login da IA pelo painel.** Conta de IA (Claude ou ChatGPT): `POST /api/v1/ai-login` com `{"provider":"claude"|"chatgpt"}` roda `omp login anthropic` ou `omp login openai-codex` (OMP do volume, sem as variáveis `MAESTRI_*`) e, em seguida, o painel chama `POST /api/v1/ai-login/portal`, que leva o portal `Fábrica` a `http://localhost:<porta>/launch` (54545 para o Claude, 1455 para o ChatGPT), a página do servidor de callback do OMP que redireciona ao provedor. O callback `http://localhost:<porta>/callback` volta pela porta publicada no `compose.yaml` (`127.0.0.1:54545` e `127.0.0.1:1455`), mas o OMP escuta só o loopback interno do contêiner; por isso o controlador liga um relay TCP (sem inspecionar o tráfego: o OMP valida o `state`) no IP da interface do contêiner, somente na porta do provedor escolhido. O relay desliga quando o `omp login` termina ou quando a janela de 5 minutos expira (o processo é encerrado e o estado vira `expired`). Se o endereço de escuta é loopback (`FACTORY_BIND_HOST=127.0.0.1`, rede do host), o relay não liga: o callback cai direto no OMP. Porta ocupada no contêiner também não derruba o login (`relay_active: false`). Quando o processo termina (`succeeded`, `failed`) ou a janela expira (`expired`), o controlador volta o portal ao painel, que lê o resultado em `GET /api/v1/ai-login` e oferece "Tentar de novo". `POST /api/v1/ai-login/paste` grava uma linha no stdin do processo (o campo "colar endereço"; a chave de API da opção secundária segue o mesmo caminho, sem ser guardada nem registrada). As credenciais ficam no volume, em `PI_CODING_AGENT_DIR=/data/omp`. Se outro programa do computador ocupar 54545 ou 1455, remova a linha da porta correspondente em `compose.yaml`: o login continua com "colar endereço". `npm run test:http` exercita o relay com sockets reais e `npm run test:container` confirma na imagem que o relay só responde durante um login simulado.

**Primeiro uso guiado.** `GET /api/v1/first-use` devolve `{ "step": "github" | "ai" | null, "github_linked": boolean, "ai_connected": boolean }`, lido do que o controlador guarda e nunca do estado da página: a conta do GitHub vinculada (banco) e a IA conectada (arquivo `ai-connection.json` no diretório de estado, ou seja, no volume `fabrica-data`, gravado quando `omp login` termina com código 0). `step` é `github` enquanto não há conta vinculada, depois `ai` enquanto a IA não está conectada, e `null` quando os dois logins estão concluídos. Com `step` diferente de `null` o painel abre no assistente (conectar o GitHub, depois a IA) e as demais áreas ficam bloqueadas com uma explicação; recarregar a página, abrir outra sessão ou reiniciar/atualizar o contêiner retoma da etapa devolvida pelo controlador. Concluídos os dois logins o assistente não volta. Um controlador sem login da IA (fora da imagem) não exige a etapa `ai`.

**Aviso de atualização.** `GET /api/v1/update-notice` devolve `{ "available", "current_version", "latest_version", "commands" }`. O controlador compara a `version` do próprio `package.json` com a última release de `vonderheidon/fabrica-de-software` (API pública do GitHub, timeout de 5 s; resultado reaproveitado por 6 h, falha por 15 min). Com versão nova, o painel mostra `docker compose pull` e `docker compose up -d` e informa que projetos, logins e histórico são preservados (pasta `projetos` e volume `fabrica-data`). Versão igual ou falha na consulta não mostram nada ao aluno nem bloqueiam o painel: a falha só grava no log do controlador uma linha JSON com `scope: "update-check"` e o código (`UPDATE_CHECK_FAILED`, `UPDATE_RELEASE_LOOKUP_REJECTED`, `UPDATE_RELEASE_TAG_INVALID`).

## Configurar e iniciar trabalho

Navegue à origem configurada, por padrão `http://127.0.0.1:4310`. Produção serve assets e API `/api/v1` na mesma origem. Health é somente técnico; não prova execução de agente. Host/Origin são exatos, sem CORS global, wildcard ou confiança genérica em headers de proxy. Para desenvolver a UI, use build + controlador na mesma origem; não há script `dev` configurado. Não abrir Vite em outra origem para contornar a proteção.

HTML, JS e CSS são entregues por GET/HEAD antes da sessão, permitindo a navegação inicial. Somente arquivos presentes no cliente compilado recebem essa permissão; leituras operacionais e SSE exigem sessão, e mutações preservam Origin/JSON/CSRF. A navegação direta (`Sec-Fetch-Site: none`) é permitida somente para esses arquivos; Host/Origin continuam validados. HTML usa `no-store`; assets do build usam cache imutável.

O hostname real é capturado automaticamente antes da preparação, do início e do controle da fila; não há seleção de outra máquina. Maestri usa o contexto herdado do terminal-âncora, sem Workspace ID editável. Em Configuração, confirme a Pasta dos projetos (`/projetos`, fixa) e confira os perfis `maestri-omp` com provider/modelo/esforço exatos. Selecione Implementador e Revisor, branch-base e Project/owner/campo/quatro opções de Status por ID. Tempo ativo, TTL e polling são configuração persistida, não ambiente do bundle. Intervalo de consulta e tempo ativo usam inteiros de 1 a 2.147.483.647 ms, com defaults de 15.000 e 1.800.000 ms. A espera humana não acumula atividade e o TTL permanece independente. Não há configuração de teto financeiro ou de tokens de inferência. Revise o resumo de início; automação exige habilitação explícita e resumo atual. Várias UIs compartilham o worker do controlador.

**Limite de instalação nova:** a superfície atual ainda não oferece vínculo inicial da conta observada ao singleton; observação de conta não faz esse vínculo. Se a conta persistida estiver ausente, mantenha execução bloqueada e registre o impedimento. Não usar seed SQL, conta demonstrativa ou edição manual do banco como procedimento de operação. Este pacote não resolve esse gate preexistente.

O launcher básico habilita scaffold pela política de plano confirmado: consultar ou revisar não cria recursos; a criação exige confirmação explícita dos efeitos do plano. Publicação conserva suas autorizações próprias. Hosts restritos podem compor `startController({githubMutationAuthorization, scaffoldAuthorization, ...})` com alvos previamente autorizados. Consulte os tipos públicos compilados; não obter essas capacidades de body HTTP, flags de ambiente ou credencial no bundle. Abertura nativa/confirmar parada também depende dos callbacks confiáveis do host. Sem capacidade, a UI informa indisponibilidade/incerteza e não cria substituto.

**Cadastro por URL do GitHub:** em Adicionar existente → Repositório GitHub, informe a URL, o nome da pasta e, se quiser, a branch base. A fábrica clona (ou reconhece um clone já existente do mesmo repositório) em `<Pasta dos projetos>/<nome da pasta>` e só então registra o projeto, com a Pasta do projeto apontando para esse clone; `POST /api/v1/projects/imports` aceita o pedido com `Idempotency-Key` e `GET /api/v1/projects/imports/:importId` mostra as etapas. A pasta de destino nunca é sobrescrita: conteúdo de outro repositório bloqueia o cadastro (`IMPORT_DESTINATION_OCCUPIED`). Se o cadastro falha, apenas a pasta criada por ele é removida; pastas adotadas ou já existentes são preservadas. Um cadastro interrompido por reinício continua sozinho no próximo início do controlador. Em Configurar projeto, a pasta só pode ser trocada por outro clone do mesmo repositório (`PROJECT_FOLDER_NOT_CLONE` em caso contrário); `source.kind: github` não é mais aceito em novos cadastros (`SOURCE_KIND_UNSUPPORTED`) e projetos antigos nessa forma ficam com a pendência `PROJECT_FOLDER_MISSING` até apontarem para uma pasta local.

**Limpeza do ambiente:** em Configurar projeto → Entrega, a opção **Limpar o ambiente depois da entrega** (desligada por padrão) define o padrão do projeto; o Preparar pode trocá-la só para a tentativa, e a escolha fica selada quando a tentativa inicia. A fila usa o padrão do projeto. A limpeza roda só depois de commit confirmado (Commit) ou PR aberta (PR), pelo mesmo plano e barreiras de **Remover ambiente**, e apaga apenas `issues/<N>/workspace`; o histórico da issue (`history.git`), as evidências, sessões e publicação de cada tentativa e os registros no banco são preservados. No ICR a limpeza automática fica indisponível; a remoção manual avisa que os arquivos alterados somem da pasta de trabalho. Se a limpeza não puder rodar (`RESOURCE_NOT_STOPPED`, `WORKSPACE_SHARED`, `RETAINED_CONTENT_AT_RISK`, arquivo em uso), a entrega continua concluída e a limpeza fica **pendente** com o motivo, sem nova tentativa automática; resolva o motivo e use **Remover ambiente** no detalhe da tentativa. Uma nova tentativa depois da limpeza recria o ambiente do zero a partir da base escolhida no Preparar.

**Linha da entrega e elevação de ICR:** o detalhe da tentativa mostra a entrega em etapas — Versão aprovada → Commit em `<branch>` (sha · pasta) → PR aberta → Limpeza —, cada uma com estado ok, atenção ou inativo e o nome final da branch. A ação fica na própria etapa: commit bloqueado lista os arquivos e oferece **Tentar de novo**; limpeza pendente mostra o motivo e **Remover ambiente**, que também aparece quando o ambiente foi mantido e leva ao plano de remoção em Ambiente e terminais; no ICR, a etapa **Sem commit (ICR)** oferece **Publicar…**. O diálogo de elevação escolhe Commit ou PR e a Branch de entrega nos mesmos cartões do Preparar, marcados com o padrão do projeto (PR força branch nova). `POST /api/v1/attempts/:attemptId/publication/authorize-upgrade` aceita `delivery_branch` (`{ kind: 'existing' }` ou `{ kind: 'new', name? }`); a fábrica lê a Pasta do projeto nesse momento (branch em checkout, nome digitado livre ou o próximo sufixo livre do nome sugerido) e guarda a escolha na elevação. A publicação parte da referência aprovada no histórico da issue, sem nova revisão, e funciona depois da Limpeza do ambiente; se a base avançou, segue para a rodada de integração.

## Notificações locais

Na área **Notificações locais**, clique **Ativar notificações** para habilitar este navegador e solicitar a permissão do site. A escolha de ativação é por navegador e instalação; a permissão pertence ao navegador. Se estiver negada, altere-a nas configurações do site e volte à aplicação. Navegador sem suporte ou permissão negada mantém o controle desativado.

Os avisos usam mensagens genéricas e o clique abre o detalhe local da tentativa relacionada. Não executam publicação nem outra ação de negócio. Perguntas e pendências continuam acessíveis na interface quando os avisos estão desativados, indisponíveis ou incertos. Com a aplicação fechada não há garantia de entrega posterior; um recibo ausente ou incerto não provoca reenvio automático do mesmo evento.

## Encerrar, reiniciar e atualizar

1. **Encerrar controlador** na interface fecha o controlador sem aguardar a contagem de trabalhos. Sessões acompanhadas podem ser interrompidas; processos sem acompanhamento podem continuar no Maestri.
2. Para parar uma tentativa sem encerrar o controlador, use Cancelar e acompanhe separadamente a revogação, o pedido de parada, a confirmação física e a limpeza. Preserve ambientes quando a parada for incerta.
3. Ctrl+C no terminal-âncora solicita o mesmo shutdown local. O controlador fecha sessões/SSE, coordenadores, canais, banco e lock. O encerramento não comprova que todos os processos de agentes/filhos pararam; confira os recursos no Maestri.
4. Reinicie pelo novo terminal-âncora válido e pela **mesma raiz de instalação**. Sessões/CSRF anteriores são recusados; registros/resultados/efeitos ficam preservados. Trabalho incompleto fica interrupted/unknown, sem restaurar conversa, adotar terminal ou reenviar publicação/pergunta.
5. Para atualizar, encerre o proprietário anterior, prepare/verifique o pacote e atualize os arquivos da mesma instalação preservando `var/factory` integralmente. Uma pasta de instalação diferente representa outra instalação; apontar uma variável para os dados antigos não faz migração. Migrations são transacionais, ordenadas e verificadas por checksum. Um pacote antigo pode recusar banco atualizado; não há downgrade automático. Mantenha o pacote anterior para diagnóstico, sem presumir reversibilidade do schema.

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
| Retry | Preparar Nova tentativa com `previousAttemptId` após encerramento da anterior. Revalidar issue/base/conta/assignee/Project; identidade/clone/processo são novos. Dispensa apenas Ready, sem importar alterações/sessão anteriores. |
| Publicação pendente/unknown | No detalhe da versão aprovada, Reconciliar primeiro; conferir SHA/ref/PR/comentário/Status por identidade. Concluir somente pendências autorizadas e elegíveis; não repetir mutação desconhecida. Em tentativa já encerrada, Reconciliar também encerra, sem reenvio, a escrita enviada há pelo menos 5 minutos quando a leitura completa não encontra o marcador do comentário (`COMMENT_NOT_OBSERVED`) ou mostra o card em outro Status (`STATUS_SUPERSEDED`); isso libera a configuração do projeto, e aquela tentativa não publica mais o comentário. Aumento de modo exige confirmação do resumo adicional e mesma versão aprovada. |
| Criação parcial | Abrir pelo `creationId`, conferir etapas/efeitos conhecidos e Reconciliar. Não adotar destino existente, apagar parcial ou criar outro remoto para contornar unknown. Etapas não iniciadas continuam pendentes. |
| Cadastro por URL falhou ou foi interrompido | Abrir pelo `importId`, ler a etapa e o diagnóstico (`IMPORT_CLONE_FAILED`, `IMPORT_BASE_BRANCH_NOT_FOUND`, `IMPORT_INTERRUPTED`, `IMPORT_CLEANUP_FAILED`…) e cadastrar de novo com uma nova chave de idempotência. Se `cleanup` for `failed`, conferir a pasta de destino antes de repetir; a fábrica não apaga pastas que não criou. |
| Lock ocupado | Usar a UI do controlador existente ou encerrar seu proprietário de forma normal. Outro processo/porta/projeto não ganha autoridade. O SO libera a trava ao morrer o proprietário; não apagar o arquivo do lock para forçar acesso. |
| `MIGRATION_RESOURCES_INVALID` no início | O controlador não conseguiu ler ou validar os recursos SQL distribuídos. No repositório, preserve os finais de linha dos arquivos SQL protegidos por `.gitattributes` e execute `npm.cmd run build` antes de reiniciar. Recompilar não corrige fontes com checksum divergente; nesse caso, restaure os recursos da versão correspondente. Não edite o ledger do banco nem apague `var/factory`. |
| Handoff entre contas/instalações | Pausar fila, cancelar/encerrar tentativa anterior e conferir recursos/efeitos. Só então alterar assignee no GitHub e permitir rearmamento observado de Ready na conta nova. A outra instalação tem lock independente; não há lease distribuído nem takeover de In progress. |

## Provas locais e opt-in real

No repositório de desenvolvimento, executar os comandos efetivamente configurados: `typecheck`, `lint`, `test`, `test:http`, `test:acceptance`, `build`, `test:compiled`, `test:execution-compiled`, `test:persistence` e `proof:persistence`. `test:maintenance-native` faz build e processos Node de prova local. Comandos de smoke são opt-in **locais**, usam loopback/processos próprios e não provam Maestri/GitHub. A suíte padrão bloqueia rede/subprocessos de produto. Esses checks exigem o repositório, devDependencies e autorização de execução correspondentes.

Prova Maestri/OMP/Git/GitHub real exige alvo, conta, host, perfis, orçamento e efeitos previamente autorizados; o acesso Wire pelo LionClaw está descrito em [AGENTS.md](../../AGENTS.md). Não executar providers, recrutar ou publicar como efeito de build/instalação/health. Preflight Maestri é não pago, mas é consulta nativa real. `npm run acceptance:check -- <manifest.json>` verifica consistência de evidência; exit 2 é pendência, não aceite. Para AC-24, `test:execution-compiled` exercita frames/UTF-8/malformed/oversize/EOF com transporte local; TUI/MCP real exige observação separada.

Aceite visual usa Playwright MCP/Chrome de teste: conteúdo, screenshots conferidas, teclado/foco, desktop/mobile e as jornadas previstas. Build não o substitui. Não usar browser pessoal nem alegar inspeção por screenshots não observadas.

## Playwright MCP no OMP para revisão web

Revisões com critérios de interface exigem Playwright MCP e Google Chrome instalado no host executor. Ter Playwright disponível no chat do operador não o disponibiliza automaticamente às sessões OMP da fábrica.

Na configuração de usuário do OMP, `~/.omp/agent/mcp.json`, acrescente a entrada abaixo ao objeto `mcpServers`, preservando os demais servidores e configurações:

```json
{
  "mcpServers": {
    "playwright": {
      "command": "npx",
      "args": [
        "-y",
        "@playwright/mcp@0.0.83",
        "--browser",
        "chrome",
        "--isolated",
        "--allow-unrestricted-file-access"
      ]
    }
  }
}
```

Node.js/npm devem estar acessíveis ao OMP para executar `npx`. A versão acima foi validada em 19/10/2026. `--isolated` usa um perfil de teste separado do navegador pessoal; `--allow-unrestricted-file-access` permite abrir páginas por `file://`, necessário para critérios que exigem HTML local sem servidor, e também permite acesso a arquivos fora das raízes do workspace.

Em `~/.omp/agent/config.yml`, configure:

```yaml
browser:
  enabled: false
```

O OMP 18.11.1 suprime servidores de automação como Playwright MCP quando o navegador nativo está habilitado. Desabilitá-lo permite carregar o MCP exigido pelo Revisor. Se houver perfil OMP nomeado ou diretório de configuração personalizado, aplique as entradas na configuração efetivamente usada pelo executor; não apenas na do chat do operador.

Novas sessões carregam a configuração. Em sessões existentes, execute `/mcp reload` e confira `/mcp list`: `playwright` deve aparecer conectado. Antes de uma revisão real, confirme abertura de HTML, inspeção do conteúdo renderizado e screenshot pelo MCP, fechando o navegador de teste ao terminar. A configuração foi validada com 25 ferramentas descobertas no OMP e abertura de HTML local no Chrome isolado; isso comprova o ambiente, não aprova entregas anteriores nem inicia outra tentativa.

Referências de configuração: [OMP MCP](https://github.com/can1357/oh-my-pi/blob/main/docs/mcp-config.md) e [Playwright MCP](https://github.com/microsoft/playwright-mcp).

## Fronteiras da operação

Loopback não oferece cliente remoto pronto. Conexão remota autenticada precisa ser provida explicitamente pelo operador; esta entrega não provisiona túnel, proxy, TLS ou deployment. Sessão técnica não autentica pessoa. Credenciais normais do host e ferramentas/MCPs OMP são confiáveis, sem sandbox geral. O lock protege apenas a instalação local. A fábrica acompanha recursos próprios, preserva incerteza e não garante contenção de brokers/daemons/descendentes globais. O único executor de produção é Maestri/OMP; Wire pertence aos ensaios LionClaw e não ao bootstrap do produto.
