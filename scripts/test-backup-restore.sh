#!/usr/bin/env sh
# Critère d'acceptation 5 : une sauvegarde chiffrée est restaurée avec succès sur une base vide.
# 1. base source : migrations + semaine de démonstration ;
# 2. sauvegarde chiffrée (age, clé générée pour le test) ;
# 3. base cible vidée, restauration ;
# 4. comparaison d'empreintes table par table.
set -eu
# Git Bash (Windows) : ne pas réécrire les chemins /backups/... passés à Docker.
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")/.."

ENVF=.env.backup-test
if [ ! -f "$ENVF" ]; then
  printf 'BT_DB_PASSWORD=%s\n' "$(od -An -tx1 -N16 /dev/urandom | tr -d ' \n')" > "$ENVF"
fi
DC="docker compose --env-file $ENVF -f docker-compose.backup-test.yml"

echo "== Construction des images"
$DC build seeder backup-src >/dev/null

echo "== Démarrage des bases"
$DC up -d --wait src-db dst-db >/dev/null

reset_db() {
  $DC exec -T "$1" psql -q -U jrs -d journal -c 'DROP SCHEMA public CASCADE; CREATE SCHEMA public;' >/dev/null
}
reset_db src-db
reset_db dst-db

echo "== Base source : migrations + données de démonstration"
$DC run --rm seeder sh -c 'node dist/src/migrate-cli.js && node dist/scripts/seed-demo.js' >/dev/null

echo "== Clé age de test"
$DC run --rm --entrypoint sh backup-src -c 'rm -f /backups/journal-*.dump.age; age-keygen -o /backups/test.key 2>/dev/null; chmod 600 /backups/test.key'
RECIPIENT="$($DC run --rm --entrypoint age-keygen backup-src -y /backups/test.key | tr -d '\r\n')"

echo "== Sauvegarde chiffrée"
$DC run --rm -e BACKUP_AGE_RECIPIENT="$RECIPIENT" backup-src backup
FILE="$($DC run --rm --entrypoint sh backup-src -c 'ls -1 /backups/journal-*.dump.age | tail -n 1' | tr -d '\r\n')"
echo "   fichier : $FILE"
$DC run --rm --entrypoint sh backup-src -c "head -c 21 '$FILE'; echo" | grep -q 'age-encryption.org/v1' || { echo "ÉCHEC : fichier non chiffré"; exit 1; }

echo "== Une sauvegarde en échec (base injoignable) échoue et ne laisse aucun fichier"
COUNT_FILES='ls -1 /backups | grep -c "dump.age" || true'
BEFORE="$($DC run --rm --entrypoint sh backup-src -c "$COUNT_FILES" | tr -d '\r\n')"
if $DC run --rm -e BACKUP_AGE_RECIPIENT="$RECIPIENT" -e PGHOST=hote-inexistant backup-src backup >/dev/null 2>&1; then
  echo "ÉCHEC : une sauvegarde sans base joignable a réussi"
  exit 1
fi
AFTER="$($DC run --rm --entrypoint sh backup-src -c "$COUNT_FILES" | tr -d '\r\n')"
[ "$BEFORE" = "$AFTER" ] || { echo "ÉCHEC : fichier laissé par une sauvegarde en échec ($BEFORE -> $AFTER)"; exit 1; }

echo "== Restauration sur la base vide"
$DC run --rm backup-dst restore "$FILE" /backups/test.key

echo "== Comparaison"
FINGERPRINT="SELECT string_agg(t || ':' || n || ':' || h, ' ' ORDER BY t) FROM (
  SELECT 'recipes' t, count(*) n, md5(coalesce(string_agg(r::text, '|' ORDER BY id), '')) h FROM recipes r UNION ALL
  SELECT 'meals', count(*), md5(coalesce(string_agg(m::text, '|' ORDER BY id), '')) FROM meals m UNION ALL
  SELECT 'nights', count(*), md5(coalesce(string_agg(x::text, '|' ORDER BY id), '')) FROM nights x UNION ALL
  SELECT 'bipap', count(*), md5(coalesce(string_agg(b::text, '|' ORDER BY id), '')) FROM bipap_nights b UNION ALL
  SELECT 'activities', count(*), md5(coalesce(string_agg(ac::text, '|' ORDER BY id), '')) FROM activities ac UNION ALL
  SELECT 'practices', count(*), md5(coalesce(string_agg(pr::text, '|' ORDER BY id), '')) FROM practices pr UNION ALL
  SELECT 'workouts', count(*), md5(coalesce(string_agg(w::text, '|' ORDER BY id), '')) FROM workouts w UNION ALL
  SELECT 'factors', count(*), md5(coalesce(string_agg(f::text, '|' ORDER BY id), '')) FROM daily_factors f UNION ALL
  SELECT 'profile', count(*), md5(coalesce(string_agg(pf::text, '|' ORDER BY id), '')) FROM profile pf UNION ALL
  SELECT 'energy', count(*), md5(coalesce(string_agg(de::text, '|' ORDER BY day), '')) FROM daily_energy de UNION ALL
  SELECT 'audit', count(*), md5(coalesce(string_agg(a::text, '|' ORDER BY id), '')) FROM audit_log a UNION ALL
  SELECT 'migrations', count(*), md5(coalesce(string_agg(s::text, '|' ORDER BY version), '')) FROM schema_migrations s
) z"
SRC="$($DC exec -T src-db psql -U jrs -d journal -tAc "$FINGERPRINT" | tr -d '\r')"
DST="$($DC exec -T dst-db psql -U jrs -d journal -tAc "$FINGERPRINT" | tr -d '\r')"
echo "   source : $SRC" | cut -c1-160
echo "   cible  : $DST" | cut -c1-160
if [ "$SRC" != "$DST" ] || [ -z "$SRC" ]; then
  echo "ÉCHEC : les données restaurées diffèrent"
  exit 1
fi
MEALS="$($DC exec -T dst-db psql -U jrs -d journal -tAc 'SELECT count(*) FROM meals' | tr -d '\r\n ')"
[ "$MEALS" -gt 0 ] || { echo "ÉCHEC : aucun repas restauré"; exit 1; }

echo "== Restauration refusée sur une base non vide (sans FORCE=1)"
if $DC run --rm backup-dst restore "$FILE" /backups/test.key >/dev/null 2>&1; then
  echo "ÉCHEC : la restauration aurait dû refuser une base non vide"
  exit 1
fi

$DC stop >/dev/null
echo "OK : sauvegarde chiffrée restaurée à l'identique ($MEALS repas)."
