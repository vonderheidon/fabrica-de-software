# Desenvolvimento no contêiner Linux x64

O mantenedor edita o código no host e executa `typecheck`, `lint`, `test`, `build` e os testes de navegador num contêiner Linux x64 (`node:24-trixie-slim`). O Dockerfile tem o estágio `dev`, com as dependências de desenvolvimento e o Chromium do Playwright. O `compose.dev.yaml` monta o checkout em `/app` e mantém `node_modules` num volume próprio, para não misturar binários do Windows com os do Linux.

## Ciclo

```bash
docker compose -f compose.dev.yaml build
docker compose -f compose.dev.yaml run --rm dev npm run build
docker compose -f compose.dev.yaml run --rm dev npm run typecheck
docker compose -f compose.dev.yaml run --rm dev npm run lint
docker compose -f compose.dev.yaml run --rm dev npm test
docker compose -f compose.dev.yaml run --rm dev npm run test:browser
```

O `typecheck` lê `dist/` (o `tests/native/persistence-controller.mjs` importa o controlador compilado): rode o `build` antes dele num checkout sem `dist/`. O `test:browser` usa a interface compilada em `dist/web`.

Depois de alterar `package.json` ou `package-lock.json`, reinstale as dependências no volume:

```bash
docker compose -f compose.dev.yaml run --rm dev npm ci
```

Uma troca da versão do `playwright` exige `docker compose -f compose.dev.yaml build`, porque o Chromium vem na imagem.

## Instalação sem toolchain

A imagem não tem `build-essential` nem `python3`. O `better-sqlite3` já traz o binário `linux-x64` no pacote; o `binding.gyp` dispararia um `node-gyp rebuild` implícito, que falha sem Python e compilador. Por isso `allowScripts` no `package.json` desliga os scripts de instalação só desse pacote (`"better-sqlite3@13.0.3": false`). Ao atualizar o `better-sqlite3`, atualize também essa chave.
