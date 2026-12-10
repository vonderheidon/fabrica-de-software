#!/usr/bin/env bash
# Publica o código de um checkout no contêiner de uma Fábrica e reinicia o controlador que roda no Terminal-âncora dela.
# Uso: scripts/test-deploy.sh [checkout] [--homolog] [--no-restart]   (padrão: o checkout deste script)
# Alvo padrão: contêiner `fabrica`, volume `fabrica-test-dist`, porta 4320 (a Fábrica do operador).
# --homolog: contêiner `fabrica-homolog`, volume `fabrica-homolog-dist`, porta 4330.
# Cada item também se escolhe por FABRICA_CONTAINER, FABRICA_DIST_VOLUME e FACTORY_PORT (têm precedência sobre --homolog).
# O build roda numa cópia dentro de um contêiner Linux: nada é gravado no checkout.
set -euo pipefail

restart=1; homolog=0; src="$(dirname "$0")/.."
for arg in "$@"; do
  case "$arg" in --no-restart) restart=0 ;; --homolog) homolog=1 ;; *) src="$arg" ;; esac
done
src="$(cd "$src" && pwd)"
if ((homolog)); then default_container=fabrica-homolog default_volume=fabrica-homolog-dist default_port=4330
else default_container=fabrica default_volume=fabrica-test-dist default_port=4320; fi
container="${FABRICA_CONTAINER:-$default_container}"; volume="${FABRICA_DIST_VOLUME:-$default_volume}"
url="http://127.0.0.1:${FACTORY_PORT:-$default_port}/"
host_src="$(cygpath -w "$src" 2>/dev/null || printf '%s' "$src")"
export MSYS_NO_PATHCONV=1

cd "$src"
docker compose -f compose.dev.yaml build -q dev
image="$(docker compose -f compose.dev.yaml config --images dev)"

# Mesmas entradas do estágio `build` do Dockerfile; node_modules vem da imagem de desenvolvimento.
docker run --rm --user root -v "$host_src:/src:ro" -v "$volume:/out" "$image" bash -ec '
  mkdir /tmp/b && cd /src
  cp -a package.json package-lock.json .npmrc tsconfig.json config apps packages resources scripts /tmp/b/
  cd /tmp/b && ln -s /app/node_modules node_modules
  npm run build >/tmp/build.log 2>&1 || { tail -40 /tmp/build.log; exit 1; }
  find /out -mindepth 1 -delete && cp -a dist/. /out/ && chmod -R a+rX /out'
echo "test-deploy: build de $src publicado em $volume"

((restart)) || exit 0
# A âncora reinicia o próprio controlador (scripts/fabrica --restart): não depende do nome do terminal nem do Maestri.
docker exec "$container" fabrica --restart || { echo "test-deploy: o controlador não foi reiniciado; digite fabrica no Terminal-âncora" >&2; exit 1; }
for _ in $(seq 90); do
  [[ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 "$url")" == 200 ]] && { echo "test-deploy: controlador no ar em $url"; exit 0; }
  sleep 1
done
echo "test-deploy: o controlador não respondeu em $url; veja o Terminal-âncora" >&2; exit 1
