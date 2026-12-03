# Nova Fábrica de Software

Esteira local que coordena implementação, revisão, correção e entrega de software com Maestri, OMP e GitHub. Oferece os modos ICR, ICR + commit e ICR + commit + PR.

A Fábrica é distribuída como **um contêiner Linux x64** com o controlador, o OMP, o Git e o gh dentro. No seu computador (Windows, macOS ou Linux) você só precisa do **Maestri** e do **Docker**: sem Node, sem compilador, sem Visual Studio Build Tools.

## Começar

1. Instale o Maestri e o Docker (Docker Desktop no Windows e no macOS; Docker Engine ou Docker Desktop no Linux).
2. Numa pasta nova, baixe o `compose.yaml` da [última release](https://github.com/vonderheidon/fabrica-de-software/releases/latest) e suba a Fábrica:

   ```bash
   curl -fLO https://github.com/vonderheidon/fabrica-de-software/releases/latest/download/compose.yaml
   docker compose up -d
   ```

   No Linux com Docker Engine, baixe também o `compose.linux.yaml` e suba com `FABRICA_UID=$(id -u) FABRICA_GID=$(id -g) docker compose -f compose.yaml -f compose.linux.yaml up -d`. Sem acesso ao GHCR, carregue antes o tarball da release com `docker load -i fabrica-<tag>-linux-amd64.tar.gz`.

3. No Maestri, ligue o ambiente Docker e crie um terminal conectado ao contêiner `fabrica`: é o **Terminal-âncora**. Digite `fabrica` nele. O painel abre como portal no canvas.
4. Na primeira vez, conecte a conta do GitHub e a conta de IA (Claude ou ChatGPT) no portal.

Os projetos ficam em `./projetos`, ao lado do `compose.yaml`; logins, banco e histórico ficam num volume do Docker e sobrevivem a reinícios e atualizações. Passo a passo e [resolução de problemas](docs/operation/README.md#resolução-de-problemas) no [manual de operação](docs/operation/README.md#instalação-e-uso).

## Mantenedor

O código é editado no computador e executado no contêiner de desenvolvimento (Linux x64, `compose.dev.yaml`). Os comandos `npm` abaixo rodam **dentro dele**:

```bash
docker compose -f compose.dev.yaml build
docker compose -f compose.dev.yaml run --rm dev npm run build
docker compose -f compose.dev.yaml run --rm dev npm run typecheck
docker compose -f compose.dev.yaml run --rm dev npm run lint
docker compose -f compose.dev.yaml run --rm dev npm test
```

Também existem `npm run test:http`, `npm run test:acceptance`, `npm run test:browser` (Chromium do Playwright, na imagem de desenvolvimento) e, depois do build, `npm run test:compiled` e `npm run test:execution-compiled`. Os scripts estão em [package.json](package.json). Testes locais não substituem provas reais de Maestri/OMP, interface, publicação ou aceite do usuário. O ciclo completo (dependências, validação no ambiente real, smoke da imagem e release) está em [Ciclo do mantenedor](docs/operation/README.md#ciclo-do-mantenedor); detalhes do contêiner de desenvolvimento em [docs/desenvolvimento-conteiner.md](docs/desenvolvimento-conteiner.md).

## Organização

| Caminho | Finalidade |
| --- | --- |
| `apps/controller/` | Servidor e coordenação da esteira |
| `apps/web/` | Interface |
| `packages/contracts/` | Contratos compartilhados |
| `resources/` | Recursos usados no build e na execução |
| `config/container/` | Configuração inicial do OMP e `gitconfig` da imagem |
| `scripts/`, `tests/` | Build, comando `fabrica`, verificações e testes |
| `Dockerfile`, `compose*.yaml` | Imagem (estágios `dev` e `runtime`) e composições |
| `docs/` | Manual de operação, contêiner de desenvolvimento, manutenção do Maestri e roadmap |

## Referências

- [Manual de operação](docs/operation/README.md): instalação e uso, mantenedor, problemas e referência técnica.
- [GLOSSARY.md](GLOSSARY.md): termos e estados.
- [AGENTS.md](AGENTS.md): regras de trabalho no repositório.

## Licença

[MIT](LICENSE).
