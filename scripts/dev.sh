#!/usr/bin/env bash
# Roda um comando no contêiner de desenvolvimento (compose.dev.yaml) a partir de qualquer worktree.
#   scripts/dev.sh npm test
#   scripts/dev.sh npm run typecheck
#   scripts/dev.sh prune        # remove volumes de dependências que nenhum worktree usa mais
# As dependências (node_modules) ficam num volume por versão do package-lock.json, compartilhado por todos os
# worktrees com o mesmo lockfile: uma cópia por versão, instalada uma única vez sob trava, e nenhum worktree instala
# por cima do volume que outro está usando. O cache de downloads do npm é um volume único para todas as versões.
set -euo pipefail
export MSYS_NO_PATHCONV=1

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
prefix=nova-fabrica-dev_node_modules_

lock_hash() { sha256sum < "$1/package-lock.json" | cut -c1-12; }

if [[ "${1:-}" == prune ]]; then
  keep=" "
  while read -r line; do
    [[ "$line" == worktree\ * ]] || continue
    dir="${line#worktree }"
    [[ -f "$dir/package-lock.json" ]] && keep+="$prefix$(lock_hash "$dir") "
  done < <(git worktree list --porcelain)
  docker volume ls -q --filter "name=^$prefix" | while read -r volume; do
    [[ "$keep" == *" $volume "* ]] || docker volume rm "$volume" >/dev/null
  done
  exit 0
fi

(($#)) || { echo "uso: scripts/dev.sh <comando> | prune" >&2; exit 2; }

export NODE_MODULES_VOLUME="$prefix$(lock_hash "$root")"
compose=(docker compose -f compose.dev.yaml)
tty=(); [[ -t 0 && -t 1 ]] || tty=(-T)

ready() { "${compose[@]}" run --rm --no-deps -T dev test -f node_modules/.lock-installed; }

if ! ready 2>/dev/null; then
  # A trava fica no diretório git comum, visível a todos os worktrees do mesmo repositório.
  lock="$(git rev-parse --path-format=absolute --git-common-dir)/dev-install.lock"
  until mkdir "$lock" 2>/dev/null; do sleep 2; done
  trap 'rmdir "$lock"' EXIT
  ready 2>/dev/null || "${compose[@]}" run --rm --no-deps -T dev bash -c 'npm ci && touch node_modules/.lock-installed'
  rmdir "$lock"; trap - EXIT
fi

exec "${compose[@]}" run --rm "${tty[@]}" dev "$@"
