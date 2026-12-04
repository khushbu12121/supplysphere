#!/usr/bin/env bash
# Run on the target VM by the deploy workflow. Controlled migration sequence:
#   1. pull images  2. run migrations as a one-shot job (fails → abort, old version keeps running)
#   3. restart api/worker/web  4. wait for readiness, else roll back to previous tag.
set -euo pipefail
TAG="$1"
PREV="$(cat .deployed-tag 2>/dev/null || echo '')"
export IMAGE_TAG="$TAG"
docker compose -f docker-compose.yml -f infra/docker-compose.prod.yml pull
docker compose -f docker-compose.yml -f infra/docker-compose.prod.yml run --rm migrate
docker compose -f docker-compose.yml -f infra/docker-compose.prod.yml up -d --no-deps api worker web planning
for i in $(seq 1 30); do
  if curl -fsS http://localhost:4000/ready > /dev/null; then echo "$TAG" > .deployed-tag; echo "deployed $TAG"; exit 0; fi
  sleep 2
done
echo "readiness failed — rolling back to ${PREV:-<none>}"
[ -n "$PREV" ] && IMAGE_TAG="$PREV" docker compose -f docker-compose.yml -f infra/docker-compose.prod.yml up -d --no-deps api worker web planning
exit 1
