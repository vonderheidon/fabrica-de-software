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
