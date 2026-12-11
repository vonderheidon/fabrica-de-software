# Desenvolvimento no contêiner Linux x64

O mantenedor edita o código no host e executa `typecheck`, `lint`, `test`, `build` e os testes de navegador num contêiner Linux x64 (`node:24-trixie-slim`). O Dockerfile tem o estágio `dev`, com as dependências de desenvolvimento e o Chromium do Playwright. O `compose.dev.yaml` monta o checkout em `/app` e mantém `node_modules` em volume, para não misturar binários do Windows com os do Linux. O `scripts/dev.sh` roda os comandos no contêiner a partir de qualquer worktree.

## Ciclo

```bash
docker compose -f compose.dev.yaml build
scripts/dev.sh npm run build
scripts/dev.sh npm run typecheck
scripts/dev.sh npm run lint
scripts/dev.sh npm test
scripts/dev.sh npm run test:browser
```

O `typecheck` lê `dist/` (o `tests/native/persistence-controller.mjs` importa o controlador compilado): rode o `build` antes dele num checkout sem `dist/`. O `test:browser` usa a interface compilada em `dist/web`.

## Dependências e paralelismo

O `node_modules` fica num volume por versão do `package-lock.json` (`nova-fabrica-dev_node_modules_<hash>`).
- Worktrees com o mesmo lockfile compartilham o volume, então há uma cópia por versão, não uma por worktree.
- A primeira execução de uma versão instala as dependências uma única vez, sob uma trava no diretório git comum. As outras execuções esperam a instalação terminar e nunca instalam por cima de um volume em uso.
- O cache de downloads do npm (`nova-fabrica-dev_npm_cache`) é um volume único, aproveitado por todas as versões.
- `scripts/dev.sh prune` remove os volumes de versões que nenhum worktree usa mais.

Uma troca da versão do `playwright` exige `docker compose -f compose.dev.yaml build`, porque o Chromium vem na imagem.

## Instalação sem toolchain

A imagem não tem `build-essential` nem `python3`. O `better-sqlite3` já traz o binário `linux-x64` no pacote; o `binding.gyp` dispararia um `node-gyp rebuild` implícito, que falha sem Python e compilador. Por isso `allowScripts` no `package.json` desliga os scripts de instalação só desse pacote (`"better-sqlite3@13.0.3": false`). Ao atualizar o `better-sqlite3`, atualize também essa chave.
