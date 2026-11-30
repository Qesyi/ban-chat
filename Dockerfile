# Server image. Three stages = a "workshop" that is thrown away and a small clean "lunchbox".
#  1. build: all dependencies + TypeScript compiler -> dist/
#  2. deps:  production dependencies only (no vitest, tsx, drizzle-kit...)
#  3. final: node + deps + compiled code + SQL migrations, running as the non-root user "node"
FROM --platform=$BUILDPLATFORM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY server ./server
RUN npm run build:server

FROM node:22-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:22-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY server/drizzle ./server/drizzle
USER node
EXPOSE 3000
# "Is the server up AND are Postgres + Redis answering?" (/ready, see Phase 6a)
HEALTHCHECK --interval=10s --timeout=3s --start-period=15s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/index.js"]
