# syntax=docker/dockerfile:1
FROM node:24-trixie-slim AS base
WORKDIR /app
# git: usado pelos testes de integração e pelos módulos de workspaces.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git \
 && rm -rf /var/lib/apt/lists/* \
 && chown node:node /app

# Estágio de desenvolvimento: dependências de desenvolvimento e Chromium do Playwright.
# Sem build-essential/python3: o better-sqlite3 usa o binário linux-x64 que já vem no pacote,
# por isso seus scripts de instalação ficam desligados em `allowScripts` (package.json).
FROM base AS dev
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
USER node
COPY --chown=node:node package.json package-lock.json .npmrc ./
RUN npm ci
USER root
RUN npx playwright install --with-deps chromium \
 && chmod -R a+rX /ms-playwright \
 && rm -rf /var/lib/apt/lists/*
USER node
CMD ["bash"]

# Estágio de compilação: build completo e, depois, só as dependências de produção.
FROM base AS build
USER node
COPY --chown=node:node package.json package-lock.json .npmrc ./
RUN npm ci
COPY --chown=node:node tsconfig.json ./
COPY --chown=node:node config ./config
COPY --chown=node:node apps ./apps
COPY --chown=node:node packages ./packages
COPY --chown=node:node resources ./resources
COPY --chown=node:node scripts ./scripts
RUN npm run build \
 && npm prune --omit=dev

# Estágio de execução: tini como init, usuário não root e o comando `fabrica` no PATH.
# O banco e o estado ficam em /data (volume); /projetos recebe os projetos do aluno.
FROM base AS runtime
RUN apt-get update \
 && apt-get install -y --no-install-recommends tini bash curl jq \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /data /projetos \
 && chown node:node /data /projetos
ENV NODE_ENV=production \
    FACTORY_BIND_HOST=127.0.0.1 \
    FACTORY_PORT=4310 \
    FACTORY_STATE_DIR=/data \
    FABRICA_HOME=/app
COPY --from=build --chown=node:node /app/package.json /app/package-lock.json ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chmod=755 scripts/fabrica /usr/local/bin/fabrica
USER node
WORKDIR /projetos
ENTRYPOINT ["tini", "-s", "--"]
CMD ["sleep", "infinity"]
