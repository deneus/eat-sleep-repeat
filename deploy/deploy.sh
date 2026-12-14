#!/bin/sh
# Déploiement sur le VPS, appelé par GitHub Actions via SSH.
#
# Ce script est la commande forcée de la clé de déploiement (authorized_keys,
# voir README « Déploiement automatique ») : la clé ne peut rien faire d'autre
# que lancer ce script. GitHub envoie seulement le SHA du commit à déployer,
# reçu dans SSH_ORIGINAL_COMMAND.
#
# Étapes : verrou -> fetch -> avance rapide sur ce SHA (jamais de retour en
# arrière) -> sauvegarde chiffrée si la base tourne -> build + redémarrage en
# attendant les healthchecks -> vérification de /health sur 127.0.0.1:8780.
#
# Pas de `docker image prune` : la commande est globale, et le VPS héberge
# d'autres projets.
#
# Ne touche jamais aux volumes : pas de down -v, pas de prune --volumes,
# pas de git clean (il effacerait .env et backups/).
#
# Tout est dans main(), appelée en dernière ligne : le shell lit le fichier en
# entier avant d'exécuter, donc la mise à jour du script par git pendant
# l'exécution est sans effet sur le déploiement en cours.
set -eu

main() {
  REPO_DIR="${DEPLOY_REPO_DIR:-$(cd "$(dirname "$0")/.." && pwd)}"
  BRANCH="${DEPLOY_BRANCH:-main}"
  SHA="${SSH_ORIGINAL_COMMAND:-${1:-}}"

  case "$SHA" in
    *[!0-9a-f]*|'') fail "SHA attendu (40 caractères hexadécimaux), reçu : '$SHA'" ;;
  esac
  [ "${#SHA}" -eq 40 ] || fail "SHA attendu (40 caractères hexadécimaux), reçu : '$SHA'"

  cd "$REPO_DIR"

  # Un seul déploiement à la fois, même si deux runs arrivent ensemble.
  exec 9>"$REPO_DIR/.deploy.lock"
  flock -w 600 9 || fail "un autre déploiement tient le verrou depuis 10 min"

  log "dépôt $REPO_DIR, commit demandé $SHA"

  [ "$(git rev-parse --abbrev-ref HEAD)" = "$BRANCH" ] \
    || fail "le dépôt du VPS n'est pas sur la branche $BRANCH"
  git diff --quiet HEAD -- \
    || fail "fichiers suivis modifiés à la main sur le VPS : voir git status"

  git fetch --quiet origin "$BRANCH"
  git merge-base --is-ancestor "$SHA" "origin/$BRANCH" \
    || fail "$SHA n'est pas sur origin/$BRANCH"

  # Avance rapide uniquement : un vieux run relancé ne fait pas revenir en arrière.
  if git merge-base --is-ancestor "$SHA" HEAD; then
    log "HEAD contient déjà $SHA : pas de changement de code, redémarrage seul"
  else
    git merge --ff-only --quiet "$SHA"
  fi
  log "code au commit $(git rev-parse HEAD)"

  # Les migrations s'appliquent au démarrage de l'app : sauvegarde avant, si possible.
  if [ -n "$(docker compose ps --status running --quiet backup)" ]; then
    log "sauvegarde chiffrée avant mise à jour"
    docker compose exec -T backup /usr/local/bin/backup.sh \
      || fail "sauvegarde en échec : déploiement annulé, l'ancienne version tourne toujours"
  else
    log "service backup arrêté (premier déploiement ?) : pas de sauvegarde préalable"
  fi

  log "build et redémarrage"
  docker compose up -d --build --remove-orphans --wait --wait-timeout 180 \
    || { docker compose ps; docker compose logs --tail 50 app; fail "services pas sains après 180 s"; }

  # Même port que deploy/nginx/eat-sleep-repeat.conf et docker-compose.yml.
  curl --fail --silent --show-error --retry 5 --retry-delay 2 --retry-all-errors \
    -o /dev/null http://127.0.0.1:8780/health \
    || fail "l'app ne répond pas sur http://127.0.0.1:8780/health"

  docker compose ps
  log "déploiement terminé"
}

log() { printf '[deploy %s] %s\n' "$(date '+%F %T')" "$*"; }
fail() { log "ERREUR : $*" >&2; exit 1; }

main "$@"; exit
