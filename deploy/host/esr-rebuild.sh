#!/bin/sh
# Reconstruit et redémarre eat-sleep-repeat, sur l'HÔTE du VPS.
#
# Lancé par esr-rebuild.path dès que le récepteur du webhook a déposé son drapeau, c'est-à-dire
# après chaque push sur main dont la CI est verte.
#
# Pourquoi sur l'hôte et pas dans le conteneur : monter /var/run/docker.sock dans le conteneur
# du webhook lui donnerait root sur le serveur, alors que c'est lui qui lit ce qui arrive
# d'Internet. Il écrit un fichier, l'hôte fait la reconstruction.
#
# Installation : README, « Déploiement automatique ».
set -eu

REPO="${REPO:?REPO absent - voir deploy/host/esr-rebuild.service}"
FLAG="$REPO/.deploy-rebuild-requested"
# Même port que docker-compose.yml et deploy/nginx/eat-sleep-repeat.conf.
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:8780/health}"

[ -f "$FLAG" ] || exit 0
cd "$REPO"

# Ne construire que du code venu de GitHub. Sans ces deux contrôles, quiconque aurait pris la
# main sur le conteneur pourrait faire construire son propre Dockerfile, et un build tourne avec
# les droits de Docker sur l'hôte. Le fetch repart de GitHub au lieu de croire les refs écrites
# par le conteneur.
if [ -n "$(git status --porcelain)" ]; then
	echo "copie de travail modifiée : reconstruction annulée (voir git status)" >&2
	exit 1
fi
git fetch --quiet --prune origin main
if ! git merge-base --is-ancestor HEAD origin/main; then
	echo "HEAD n'est pas sur origin/main : reconstruction annulée" >&2
	exit 1
fi

# Le drapeau part AVANT le build : un déploiement qui arrive pendant le build en redépose un, et
# systemd refait un tour au lieu de le perdre. Si le build échoue, le drapeau est déjà effacé :
# l'échec est dans `journalctl -u esr-rebuild`, et le prochain push vert réessaie.
rm -f "$FLAG"
echo "reconstruction de $(git log -1 --format='%h %s')"

# Les migrations s'appliquent au démarrage de l'app : sauvegarde chiffrée avant, si la base
# tourne. Une sauvegarde en échec annule la mise à jour (l'ancienne version continue de tourner).
if [ -n "$(docker compose ps --status running --quiet backup)" ]; then
	echo "sauvegarde chiffrée avant mise à jour"
	docker compose exec -T backup /usr/local/bin/backup.sh
else
	echo "service backup arrêté (premier déploiement ?) : pas de sauvegarde préalable"
fi

# --pull rafraîchit les images de base. Pas de --no-cache : npm ci + build à chaque push
# serait inutilement long.
# MAJ_PAQUETS : sans lui, l'`apk upgrade` de l'app resterait en cache et un déploiement pourrait
# remettre des paquets plus anciens que ceux posés par la reconstruction nocturne.
MAJ_PAQUETS="$(date -u +%Y-%m-%dT%H%M)" docker compose build --pull

# --wait attend que chaque service soit sain et échoue sinon. Les volumes nommés (pgdata) ne
# sont pas touchés.
docker compose up -d --wait --wait-timeout 300

curl --fail --silent --show-error --retry 5 --retry-delay 3 --retry-all-errors \
	-o /dev/null "$HEALTH_URL"
echo "déployé et vérifié : $(git log -1 --format='%h %s')"

# Pas de `docker image prune` : la commande est globale, et ce serveur héberge d'autres projets.
