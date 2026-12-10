# TestCraft API Dockerfile
#
# Build from the repository root: the API uses the npm workspace lockfile and the
# @testcraft/shared-types workspace package.
#   docker build -f apps/api/Dockerfile -t testcraft-api .
# apps/api/Dockerfile.dockerignore keeps node_modules and other apps out of the context.

# Build stage: dev dependencies (typescript) are needed for tsc.
FROM node:22-alpine AS build

WORKDIR /repo

COPY package.json package-lock.json ./
COPY packages/shared-types/package.json packages/shared-types/
COPY apps/api/package.json apps/api/
RUN npm ci -w @testcraft/api -w @testcraft/shared-types

COPY packages/shared-types packages/shared-types
COPY apps/api apps/api
RUN npm run build -w @testcraft/shared-types && npm run build -w @testcraft/api

# Runtime stage: production dependencies and the compiled output only.
FROM node:22-alpine

ENV NODE_ENV=production
WORKDIR /repo

COPY package.json package-lock.json ./
COPY packages/shared-types/package.json packages/shared-types/
COPY apps/api/package.json apps/api/
RUN npm ci -w @testcraft/api --omit=dev && npm cache clean --force

COPY --from=build /repo/packages/shared-types/dist packages/shared-types/dist
COPY --from=build /repo/apps/api/dist apps/api/dist

WORKDIR /repo/apps/api

# Expose port
EXPOSE 3000

# Health check
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
    CMD wget -qO- http://localhost:3000/api/v1/health || exit 1

# Run the server
CMD ["node", "dist/main.js"]
