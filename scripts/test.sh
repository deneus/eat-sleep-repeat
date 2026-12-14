#!/usr/bin/env sh
# Lance la suite de tests dans Docker (même runtime Linux que la CI et la prod).
# Arguments éventuels transmis à vitest. Installe les dépendances si api/node_modules est absent (CI).
set -eu
# Git Bash (Windows) : ne pas réécrire les chemins /backups/... passés à Docker.
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")/.."

if [ ! -f .env.test ]; then
  printf 'TEST_DB_PASSWORD=%s\n' "$(od -An -tx1 -N16 /dev/urandom | tr -d ' \n')" > .env.test
  echo ".env.test créé (mot de passe aléatoire de la base de test)"
fi

PREP="true"
[ -d api/node_modules ] || PREP="npm ci --no-audit --no-fund"

docker compose --env-file .env.test -f docker-compose.test.yml run --rm tests \
  sh -c "$PREP && npx tsc -p tsconfig.json --noEmit && npx vitest run $*"
