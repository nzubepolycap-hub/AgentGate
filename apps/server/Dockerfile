# syntax=docker/dockerfile:1
# Build context: the repository root.  docker build -f apps/server/Dockerfile -t agentgate-server .

FROM node:22-slim AS build
RUN npm install -g pnpm@11.24.0
WORKDIR /repo

# Manifests first so dependency layers cache across source changes.
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml tsconfig.base.json ./
COPY packages/agentgate packages/agentgate
COPY packages/client/package.json packages/client/package.json
COPY packages/mcp/package.json packages/mcp/package.json
COPY apps/server apps/server
COPY apps/dashboard/package.json apps/dashboard/package.json

RUN pnpm install --frozen-lockfile --filter "@agentgate/server..."
RUN pnpm --filter agentgate build && pnpm --filter @agentgate/server build
# Self-contained production bundle: only runtime deps, workspace package inlined.
RUN pnpm --filter @agentgate/server deploy --legacy --prod /out

FROM node:22-slim
ENV NODE_ENV=production PORT=8787 DB_PATH=/data/agentgate.db
RUN useradd --system --uid 10001 --no-create-home agentgate && mkdir -p /data && chown agentgate /data
WORKDIR /app
COPY --from=build /out/package.json ./package.json
COPY --from=build /out/node_modules ./node_modules
COPY --from=build /out/dist ./dist
USER agentgate
VOLUME /data
EXPOSE 8787
# Ready = can reach the chain RPC and the database.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/main.js"]
