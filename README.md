# Nova Fábrica de Software

Esteira local que coordena implementação, revisão, correção e entrega de software com Maestri, OMP e GitHub. Oferece os modos ICR, ICR + commit e ICR + commit + PR.

## Executar a partir do repositório

Use Node.js 24.x e npm. Instale as dependências e compile na raiz do repositório:

```powershell
npm.cmd ci --cache .cache/npm --no-audit --no-fund
npm.cmd run build
```

Em um terminal dentro do Maestri, entre na pasta do repositório e execute:

```powershell
npm.cmd start
```

Acesse http://127.0.0.1:4310. Git, gh, OMP e a CLI do Maestri têm caminhos fixos; a tela "Ferramentas" só mostra a versão e o estado de cada uma e a conexão com o Maestri. Configure a conta pela interface. Git deve ser 2.45 ou posterior. O servidor usa o bundle compilado em `dist/`: alterações de fonte exigem novo build e reinicialização.

O endpoint http://127.0.0.1:4310/api/v1/health verifica a disponibilidade HTTP e SQLite. Ele não comprova integração com Maestri, OMP ou providers.

## Executar no contêiner Linux x64

```bash
docker compose up -d
```

O `compose.yaml` publica o painel só em `127.0.0.1:${FACTORY_PORT:-4310}` (para outra porta: `FACTORY_PORT=4320 docker compose up -d`). No Terminal-âncora (terminal do Maestri conectado ao contêiner `fabrica`) digite `fabrica` e abra http://127.0.0.1:4310. O contêiner reinicia junto com o Docker; o banco e o estado ficam no volume `/data` e sobrevivem à recriação, e os projetos ficam em `./projetos` (`/projetos` no contêiner, fixa e sem configuração; a tela mostra e copia o caminho no computador e abre o projeto no VS Code anexado ao contêiner). Veja [Fábrica em contêiner](docs/operation/README.md#fábrica-em-contêiner).

**Linux (Docker Engine).** O Bridge do Maestri escuta só em `127.0.0.1` do computador; use a camada extra, que coloca o contêiner na rede do computador (o painel continua só em `127.0.0.1:${FACTORY_PORT:-4310}`):

```bash
FABRICA_UID=$(id -u) FABRICA_GID=$(id -g) docker compose -f compose.yaml -f compose.linux.yaml up -d
```

O contêiner roda com o seu UID/GID e os arquivos de `./projetos` ficam seus. Requer Docker Compose 2.24.4 ou mais novo. No Docker Desktop (Windows e macOS) use só o `compose.yaml`.

Consulte o [manual de operação](docs/operation/README.md) para configuração, modos de entrega, revisão web, recuperação e encerramento.

## Validar alterações

```powershell
npm.cmd run typecheck
npm.cmd run lint
npm.cmd test
npm.cmd run test:http
npm.cmd run test:acceptance
```

Depois do build, as verificações do código compilado são:

```powershell
npm.cmd run test:compiled
npm.cmd run test:execution-compiled
```

Os comandos disponíveis estão em [package.json](package.json). Testes locais não substituem provas reais de Maestri/OMP, interface, publicação ou aceite do usuário.

Para validar no contêiner Linux x64 (ambiente do mantenedor), consulte [docs/desenvolvimento-conteiner.md](docs/desenvolvimento-conteiner.md).

## Publicar uma release

Cada release publicada no GitHub aciona `.github/workflows/release.yaml`, que publica a imagem em `ghcr.io/<dono>/fabrica:<major>` e anexa à release o tarball de `docker save` (`fabrica-<tag>-linux-amd64.tar.gz`), o `compose.yaml` e o `compose.linux.yaml`. Os passos, inclusive o de tornar o pacote público depois do primeiro push, estão em [docs/operation/README.md](docs/operation/README.md#publicar-a-imagem-e-o-tarball).

## Organização

| Caminho | Finalidade |
| --- | --- |
| `apps/controller/` | Servidor e coordenação da esteira |
| `apps/web/` | Interface |
| `packages/contracts/` | Contratos compartilhados |
| `resources/` | Recursos usados no build e na execução |
| `scripts/`, `tests/` | Build, empacotamento e validações |
| `docs/` | Manual de operação, manutenção do Maestri e roadmap |
| `var/` | Dados locais da instalação; não tratar como cache descartável |
| `dist/`, `build/` | Compilação e distribuições geradas |

## Referências de desenvolvimento

- [GLOSSARY.md](GLOSSARY.md): termos e estados.
- [AGENTS.md](AGENTS.md): regras de trabalho no repositório.

## Licença

[MIT](LICENSE).
