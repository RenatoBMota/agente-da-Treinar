#!/usr/bin/env bash
# Gera uma cópia consistente do banco do Training Hub em /opt/training-hub-backups (mantém os 30 últimos).
set -euo pipefail
DESTINO="/opt/training-hub-backups"
mkdir -p "$DESTINO"
ARQ="traininghub-$(date +%Y%m%d-%H%M%S).db"
docker exec training-hub node --disable-warning=ExperimentalWarning -e \
  "new (require('node:sqlite').DatabaseSync)('/app/data/traininghub.db').exec(\"VACUUM INTO '/app/data/$ARQ'\")"
docker cp "training-hub:/app/data/$ARQ" "$DESTINO/$ARQ"
docker exec training-hub rm -f "/app/data/$ARQ"
ls -1t "$DESTINO"/traininghub-*.db | tail -n +31 | xargs -r rm -f
echo "Backup salvo em $DESTINO/$ARQ"
