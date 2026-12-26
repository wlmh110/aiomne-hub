# Build from the server repository root. Pass AIOMNE_TOKEN at runtime.
#   docker build -f packaging/docker/Dockerfile -t aiomne-hub .
#   docker run -p 127.0.0.1:8787:8787 -v aiomne-hub-data:/app/data -e AIOMNE_TOKEN aiomne-hub
# Optionally add -v /path/to/dist:/web:ro -e AIOMNE_STATIC=/web before the image name.
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/server/package.json ./packages/server/
COPY packages/protocol/package.json ./packages/protocol/
RUN npm ci -w @aiomne/server -w @aiomne/protocol --include=dev --no-audit --no-fund
COPY packages/server/src ./packages/server/src
COPY packages/protocol/src ./packages/protocol/src
RUN ./node_modules/.bin/esbuild packages/server/src/index.ts --bundle --platform=node \
    --target=node22 --format=cjs --outfile=server.cjs

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production AIOMNE_DATA=/app/data
RUN install -d -m 0700 -o node -g node /app/data
COPY --from=build /app/server.cjs ./
USER node
EXPOSE 8787
ENTRYPOINT ["node", "/app/server.cjs"]
