#!/bin/sh
# Sauvegarde chiffrée : pg_dump (format custom) | age (clé publique) -> /backups.
# Variables : PGHOST PGUSER PGPASSWORD PGDATABASE BACKUP_AGE_RECIPIENT BACKUP_RETENTION_DAYS
set -eu
# Sans pipefail, un pg_dump en échec passerait inaperçu : age chiffre alors un flux vide.
set -o pipefail

: "${BACKUP_AGE_RECIPIENT:?BACKUP_AGE_RECIPIENT manquant}"
RETENTION="${BACKUP_RETENTION_DAYS:-30}"
DIR="${BACKUP_DIR_IN_CONTAINER:-/backups}"
STAMP="$(date +%Y%m%d-%H%M%S)"
FILE="$DIR/journal-$STAMP.dump.age"
TMP="$FILE.partial"

umask 077
trap 'rm -f "$TMP"' EXIT
pg_dump --format=custom --no-owner --no-privileges | age --encrypt --recipient "$BACKUP_AGE_RECIPIENT" --output "$TMP"
# Contrôle minimal : fichier non vide et en-tête age présent.
if [ ! -s "$TMP" ] || ! head -c 40 "$TMP" | grep -q "age-encryption.org"; then
  rm -f "$TMP"
  echo "ERREUR : sauvegarde vide ou non chiffrée" >&2
  exit 1
fi
mv "$TMP" "$FILE"
trap - EXIT
echo "Sauvegarde écrite : $FILE ($(wc -c < "$FILE") octets)"

# Rétention : supprime les sauvegardes plus anciennes que RETENTION jours.
find "$DIR" -maxdepth 1 -name 'journal-*.dump.age' -type f -mtime +"$RETENTION" -print -delete
