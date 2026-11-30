# Front-door image: builds the React app, then puts the finished files INSIDE a Caddy image.
# Build context is the repository root (see docker-compose.prod.yml).
FROM --platform=$BUILDPLATFORM node:22-slim AS client
WORKDIR /app
COPY client/package.json client/package-lock.json ./
RUN npm ci
COPY client ./
RUN npm run build

FROM caddy:2-alpine
COPY deploy/Caddyfile /etc/caddy/Caddyfile
COPY --from=client /app/dist /srv
