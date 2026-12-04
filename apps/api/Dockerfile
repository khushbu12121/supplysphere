# syntax=docker/dockerfile:1.7
# ---- build: install deps, generate Prisma client, compile TypeScript
FROM node:22-bookworm-slim AS build
WORKDIR /app/apps/api
COPY apps/api/package.json apps/api/package-lock.json ./
RUN npm ci
COPY apps/api/ ./
RUN npx prisma generate && npm run build && npm prune --omit=dev

# ---- runtime: non-root, only what is needed to run API, worker and migrations
FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app/apps/api
RUN apt-get update && apt-get install -y --no-install-recommends curl && rm -rf /var/lib/apt/lists/* \
 && useradd --uid 10001 --create-home app
COPY --from=build --chown=app /app/apps/api/node_modules ./node_modules
COPY --from=build --chown=app /app/apps/api/dist ./dist
COPY --from=build --chown=app /app/apps/api/prisma ./prisma
COPY --from=build --chown=app /app/apps/api/package.json ./package.json
COPY --chown=app docs/openapi.yaml /app/docs/openapi.yaml
# Runtime executes Node directly; npm/npx are only needed in the build stage.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
USER app
EXPOSE 4000
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=5 CMD curl -fsS http://localhost:4000/health || exit 1
# Default: API server. The worker and migrate jobs override the command in docker-compose.
CMD ["node", "dist/src/server.js"]
