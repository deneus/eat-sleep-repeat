#!/bin/sh
# schedule (défaut) : une sauvegarde par jour à BACKUP_HOUR (heure locale TZ).
# backup            : une sauvegarde immédiate.
# restore F K       : restauration (voir restore.sh).
set -eu

case "${1:-schedule}" in
  backup)
    exec /usr/local/bin/backup.sh
    ;;
  restore)
    shift
    exec /usr/local/bin/restore.sh "$@"
    ;;
  schedule)
    HOUR="${BACKUP_HOUR:-3}"
    echo "Sauvegardes planifiées chaque jour à ${HOUR}h (TZ=${TZ:-UTC})"
    while true; do
      now=$(date +%s)
      target=$(date -d "$(date +%Y-%m-%d) $(printf '%02d' "$HOUR"):00:00" +%s)
      [ "$target" -le "$now" ] && target=$((target + 86400))
      sleep $((target - now))
      /usr/local/bin/backup.sh || echo "ERREUR : sauvegarde en échec à $(date)" >&2
      sleep 60
    done
    ;;
  *)
    exec "$@"
    ;;
esac
