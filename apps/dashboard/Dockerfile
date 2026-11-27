# syntax=docker/dockerfile:1
# Build context: the repository root.
#   docker build -f apps/dashboard/Dockerfile \
#     --build-arg NEXT_PUBLIC_AGENTGATE_API=https://api.example.com \
#     --build-arg NEXT_PUBLIC_TOKEN_DECIMALS=6 -t agentgate-dashboard .
# NEXT_PUBLIC_* values are inlined into the browser bundle at build time.

FROM node:22-slim AS build
RUN npm install -g pnpm@11.24.0
WORKDIR /repo
ARG NEXT_PUBLIC_AGENTGATE_API
ARG NEXT_PUBLIC_TOKEN_DECIMALS=6
ENV NEXT_PUBLIC_AGENTGATE_API=$NEXT_PUBLIC_AGENTGATE_API \
    NEXT_PUBLIC_TOKEN_DECIMALS=$NEXT_PUBLIC_TOKEN_DECIMALS \
    NEXT_TELEMETRY_DISABLED=1

COPY pnpm-workspace.yaml package.json pnpm-lock.yaml ./
COPY packages/agentgate/package.json packages/agentgate/package.json
COPY packages/client/package.json packages/client/package.json
COPY packages/mcp/package.json packages/mcp/package.json
COPY apps/server/package.json apps/server/package.json
COPY apps/dashboard apps/dashboard

RUN pnpm install --frozen-lockfile --filter "@agentgate/dashboard..."
RUN test -n "$NEXT_PUBLIC_AGENTGATE_API" || (echo "build-arg NEXT_PUBLIC_AGENTGATE_API is required" && exit 1)
RUN pnpm --filter @agentgate/dashboard build

FROM node:22-slim
ENV NODE_ENV=production PORT=3000 HOSTNAME=0.0.0.0 NEXT_TELEMETRY_DISABLED=1
WORKDIR /app
COPY --from=build /repo/apps/dashboard/.next/standalone ./
COPY --from=build /repo/apps/dashboard/.next/static ./apps/dashboard/.next/static
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "apps/dashboard/server.js"]
