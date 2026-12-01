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
# gh em caminho fixo (/usr/local/bin/gh): a versão mais recente no momento do build, conferida pelo
# arquivo de checksums da própria release. A fábrica não oferece escolha de executável.
RUN set -eu; \
    tag="$(curl -fsSL https://api.github.com/repos/cli/cli/releases/latest | jq -r .tag_name)"; \
    version="${tag#v}"; \
    archive="gh_${version}_linux_amd64.tar.gz"; \
    release="https://github.com/cli/cli/releases/download/${tag}"; \
    cd /tmp; \
    curl -fsSLO "${release}/${archive}"; \
    curl -fsSLo checksums.txt "${release}/gh_${version}_checksums.txt"; \
    grep " ${archive}\$" checksums.txt | sha256sum -c -; \
    tar -xzf "${archive}" --strip-components=2 -C /usr/local/bin "gh_${version}_linux_amd64/bin/gh"; \
    rm -f "${archive}" checksums.txt; \
    /usr/local/bin/gh --version
# OMP inicial em /opt/omp-seed (somente leitura): o `fabrica` o copia para o volume (/data/omp/bin) só se ainda
# não existir, e a partir daí o `omp update` o troca no próprio volume. Conferido pelo digest sha256 que a API da
# release publica para o asset (o SHA256SUMS.txt da release não é servido de forma confiável).
RUN set -eu; \
    release_json="$(curl -fsSL https://api.github.com/repos/can1357/oh-my-pi/releases/latest)"; \
    tag="$(printf '%s' "$release_json" | jq -r .tag_name)"; \
    digest="$(printf '%s' "$release_json" | jq -r '.assets[] | select(.name == "omp-linux-x64") | .digest' | sed 's/^sha256://')"; \
    printf '%s' "$digest" | grep -Eq '^[a-f0-9]{64}$'; \
    cd /tmp; \
    curl -fsSLo omp-linux-x64 "https://github.com/can1357/oh-my-pi/releases/download/${tag}/omp-linux-x64"; \
    echo "${digest}  omp-linux-x64" | sha256sum -c -; \
    mkdir -p /opt/omp-seed; \
    install -m 755 omp-linux-x64 /opt/omp-seed/omp; \
    rm -f omp-linux-x64; \
    /opt/omp-seed/omp --version
COPY config/container/omp-config.yml /opt/omp-seed/config.yml
# O Git autentica pelo gh (credential helper) e confia nas pastas de /projetos.
COPY config/container/gitconfig /etc/gitconfig
ENV NODE_ENV=production \
    FACTORY_BIND_HOST=127.0.0.1 \
    FACTORY_PORT=4310 \
    FACTORY_STATE_DIR=/data \
    FABRICA_HOME=/app \
    GH_CONFIG_DIR=/data/gh \
    PI_CODING_AGENT_DIR=/data/omp
COPY --from=build --chown=node:node /app/package.json /app/package-lock.json ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chmod=755 scripts/fabrica /usr/local/bin/fabrica
USER node
WORKDIR /projetos
ENTRYPOINT ["tini", "-s", "--"]
CMD ["sleep", "infinity"]
