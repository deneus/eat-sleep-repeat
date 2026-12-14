#!/bin/sh
# Restauration : restore.sh <fichier.dump.age> <fichier-cle-privee-age>
# Restaure dans la base PGDATABASE, qui doit être vide (aucune table applicative).
# Passer FORCE=1 pour écraser une base existante (pg_restore --clean).
set -eu

FILE="${1:?usage: restore.sh <fichier.dump.age> <cle-privee-age>}"
KEY="${2:?usage: restore.sh <fichier.dump.age> <cle-privee-age>}"

existing="$(psql -tAc "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'meals'")"
if [ "$existing" != "0" ] && [ "${FORCE:-0}" != "1" ]; then
  echo "ERREUR : la base $PGDATABASE contient déjà des données. Restaurer sur une base vide, ou FORCE=1." >&2
  exit 1
fi

CLEAN=""
[ "${FORCE:-0}" = "1" ] && CLEAN="--clean --if-exists"

# shellcheck disable=SC2086
age --decrypt --identity "$KEY" "$FILE" | pg_restore --no-owner --no-privileges --exit-on-error $CLEAN --dbname "$PGDATABASE"
echo "Restauration terminée depuis $FILE"
psql -tAc "SELECT 'repas: ' || count(*) FROM meals UNION ALL SELECT 'nuits: ' || count(*) FROM nights UNION ALL SELECT 'recettes: ' || count(*) FROM recipes"
