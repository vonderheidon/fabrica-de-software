#!/usr/bin/env bash
# Publica o código de um checkout no contêiner `fabrica` e reinicia o controlador no Terminal-âncora.
# Uso: scripts/test-deploy.sh [checkout] [--no-restart]   (padrão: o checkout deste script)
# O build roda numa cópia dentro de um contêiner Linux: nada é gravado no checkout.
set -euo pipefail

restart=1; src="$(dirname "$0")/.."
for arg in "$@"; do if [[ "$arg" == --no-restart ]]; then restart=0; else src="$arg"; fi; done
src="$(cd "$src" && pwd)"
anchor="${FABRICA_ANCHOR:-fabrica-ancora}"
url="http://127.0.0.1:${FACTORY_PORT:-4320}/"
host_src="$(cygpath -w "$src" 2>/dev/null || printf '%s' "$src")"
export MSYS_NO_PATHCONV=1

cd "$src"
docker compose -f compose.dev.yaml build -q dev
image="$(docker compose -f compose.dev.yaml config --images dev)"

# Mesmas entradas do estágio `build` do Dockerfile; node_modules vem da imagem de desenvolvimento.
docker run --rm --user root -v "$host_src:/src:ro" -v fabrica-test-dist:/out "$image" bash -ec '
  mkdir /tmp/b && cd /src
  cp -a package.json package-lock.json .npmrc tsconfig.json config apps packages resources scripts /tmp/b/
  cd /tmp/b && ln -s /app/node_modules node_modules
  npm run build >/tmp/build.log 2>&1 || { tail -40 /tmp/build.log; exit 1; }
  find /out -mindepth 1 -delete && cp -a dist/. /out/ && chmod -R a+rX /out'
echo "test-deploy: build de $src publicado em fabrica-test-dist"

((restart)) || exit 0
command -v maestri >/dev/null || { echo "test-deploy: maestri indisponível; reinicie o controlador na âncora" >&2; exit 1; }
prompt() { maestri check "$anchor" 2>/dev/null | grep -v '^[[:space:]]*$' | tail -1 | grep -q '\$[[:space:]]*$'; }
if ! prompt; then
  maestri ask "$anchor" --raw '\x03' >/dev/null
  for _ in $(seq 30); do prompt && break; sleep 1; done
  prompt || { echo "test-deploy: a âncora não voltou ao prompt" >&2; exit 1; }
fi
maestri ask "$anchor" --raw 'fabrica\n' >/dev/null
for _ in $(seq 90); do
  [[ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 "$url")" == 200 ]] && { echo "test-deploy: controlador no ar em $url"; exit 0; }
  sleep 1
done
echo "test-deploy: o controlador não respondeu em $url; veja: maestri check \"$anchor\"" >&2; exit 1
