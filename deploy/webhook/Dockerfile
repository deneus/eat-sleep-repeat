# Récepteur du webhook de déploiement : Python stdlib + git/ssh, rien d'autre.
# Repris de free-poker-planning (deploy/). Base épinglée sur la dernière stable au 2026-12-14
# (Python 3.15.3, Alpine 3.25) ; à re-vérifier en éditant.
FROM python:3.15.3-alpine3.25

# `upgrade` d'abord : l'image amont peut être en retard sur les correctifs Alpine.
RUN apk upgrade --no-cache && apk add --no-cache git openssh-client

COPY webhook.py /usr/local/bin/webhook.py

# HOME sous /tmp : le conteneur tourne en système de fichiers racine en lecture seule avec un
# tmpfs sur /tmp, et git veut un HOME inscriptible.
ENV PYTHONUNBUFFERED=1 \
    HOME=/tmp

EXPOSE 9000
ENTRYPOINT ["python", "/usr/local/bin/webhook.py"]
