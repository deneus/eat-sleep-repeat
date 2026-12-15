# Même version majeure que le serveur : pg_dump / pg_restore compatibles.
FROM postgres:19.0-alpine
# Correctifs Alpine parus depuis l'image de base ; MAJ_PAQUETS relance l'étape malgré le cache
# (même principe que api/Dockerfile).
ARG MAJ_PAQUETS=
RUN apk upgrade --no-cache && apk add --no-cache age tzdata
COPY backup.sh restore.sh entrypoint.sh /usr/local/bin/
RUN chmod 0755 /usr/local/bin/backup.sh /usr/local/bin/restore.sh /usr/local/bin/entrypoint.sh \
 && install -d -o postgres -g postgres -m 0700 /backups
USER postgres
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
CMD ["schedule"]
