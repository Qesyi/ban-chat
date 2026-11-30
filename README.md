# BorakApaNi?! — real-time chat

[![CI](https://github.com/Qesyi/ban-chat/actions/workflows/ci.yml/badge.svg)](https://github.com/Qesyi/ban-chat/actions/workflows/ci.yml)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6)
![License](https://img.shields.io/badge/license-MIT-green)

A WhatsApp/iMessage-style chat app built to production standards: real-time messaging over WebSockets,
horizontally scalable through Redis Pub/Sub, backed by PostgreSQL, shipped as a Docker Compose stack
behind Caddy (automatic HTTPS).

**Live demo:** https://ban.ameeraqasyah.dev &nbsp;·&nbsp; *demo data is public, please don't post anything private.*

<p>
  <img src="docs/screenshots/chats.png" width="190" alt="Chat list">
  <img src="docs/screenshots/chat-light.png" width="190" alt="Group chat, light mode">
  <img src="docs/screenshots/chat-dark.png" width="190" alt="Group chat, dark mode">
  <img src="docs/screenshots/hide-from.png" width="190" alt="Hiding one message from one member">
</p>

<sub>Screenshots use sample data.</sub>

## Features

- **Chats:** DMs (exactly one per pair of people) and groups with owner / admin / member roles, ownership transfer, leave and delete rules
- **Live everything:** one WebSocket per browser carries messages, edits, reactions, typing, presence, read receipts and "you were added/removed" events
- **Messages:** replies with jump-to-original, six reactions, @-mentions, edit (15-minute window) and delete-for-everyone, emoji-only big bubbles
- **Secret messages:** hide a single message from chosen group members without creating a second group. Enforced on the server at every read path (history, search, unread counts, live delivery); covered by dedicated leak tests
- **Unread badges** counted by the server, sent / delivered / read ticks in DMs, "N unread messages" divider
- **Typing indicator, online / last seen** (DMs) with a privacy switch
- **History paging** (gap-free, "older than id N") and **search** across all your chats (Postgres `pg_trgm` index)
- **Resilient client:** auto-reconnect, "Sending… / Not sent · Retry" bubbles, idempotent retries (a retry can never duplicate a message)
- **Phone-first UI:** light/dark, swipe to reply, swipe to delete a DM row, bottom navigation, landing page

## Architecture

```mermaid
flowchart LR
  B["Browser<br/>React + Vite + Tailwind"] -- "HTTPS / WSS" --> C["Caddy<br/>TLS, static files, security headers"]
  C -- "/auth /rooms /dms /search /users /ws" --> S1["Fastify server"]
  C -. "more instances, same config" .-> S2["Fastify server #2"]
  S1 <--> R[("Redis<br/>Pub/Sub, rate limits, presence")]
  S2 <--> R
  S1 <--> P[("PostgreSQL<br/>users, rooms, messages")]
  S2 <--> P
```

**What happens when you press send**

1. The browser sends the message over its single WebSocket (with a random `clientId` ticket).
2. The server validates the payload (Zod), checks you are *currently* a member of the room, and **saves it to PostgreSQL first** (the database assigns the id and time).
3. Only then is it **published to Redis** on the topic `room:<id>`.
4. Every server instance with a listener for that room relays it to its own sockets, including the sender's own server. There is no special local path, so one server or ten behave identically.
5. Clients sort and merge by id and de-duplicate, so duplicated or reordered notes are harmless.

**Design principles**

- **The database is the truth; events are best-effort.** If a Redis note is lost, a reload or reconnect shows the right state.
- **The server is stateless**, so you can run several behind the proxy. Presence, rate-limit counters and fan-out all live in Redis.
- **Authorization lives on the server.** Membership is re-checked on every join and every send, removal is enforced even if the browser misbehaves (plus a 60 s sweep), and outsiders get `404` rather than `403` so rooms can't be probed.

## Security

- Passwords hashed with **bcrypt**; auth via **JWT in an HttpOnly, SameSite=Lax, Secure cookie**; WebSocket handshake verifies the token and the request origin
- Every payload validated with **Zod**
- **Rate limits** shared across servers through Redis: login / register, people search and message search per address; room, message and receipt actions per person
- Production start-up **refuses** placeholder secrets and non-HTTPS origins
- Caddy sends HSTS, a strict Content-Security-Policy, `X-Frame-Options: DENY`, `nosniff`; only Caddy publishes ports (Postgres, Redis and the app are internal)
- The app container runs as a non-root user; a runtime dependency audit runs in CI

## Tech stack

| Layer | Choice |
|---|---|
| Frontend | React 19, TypeScript, Vite, Tailwind CSS v4 |
| Backend | Node.js 22, TypeScript, Fastify, `ws` |
| Real-time / scaling | WebSockets + Redis Pub/Sub |
| Database | PostgreSQL 16 + Drizzle ORM (SQL migrations) |
| Tests | Vitest, integration tests against real Postgres and Redis (168 tests) |
| Ops | Docker Compose, Caddy, GitHub Actions |

## Run it locally

Requirements: Node 22, Docker.

```bash
cp .env.example .env            # then set JWT_SECRET to a long random string
docker compose up -d            # Postgres (port 5433) + Redis (port 6379)
npm ci && npm --prefix client ci
npm run db:migrate
npm run dev:server              # API + WebSocket on :3000
npm run dev:client              # app on http://localhost:5173
```

Run the tests (needs the two containers above): `npm test`

## Run the production stack

The same stack that runs on the server: Caddy, the app, migrations, Postgres and Redis.

```bash
cp .env.prod.example .env.prod  # fill in secrets; for a local rehearsal use http://localhost for both addresses
docker compose -f docker-compose.prod.yml --env-file .env.prod up -d --build
# open http://localhost
```

On a real server set `SITE_ADDRESS=your.domain` and `CLIENT_ORIGIN=https://your.domain`; Caddy then gets and renews the HTTPS certificate by itself.

Full server runbook (one-command setup, DNS, backups with a CI-tested restore drill, updating): [docs/DEPLOY.md](docs/DEPLOY.md).

## Project layout

```
server/src/auth    registration, login, cookies
server/src/chat    rooms, messages, search, registry (live delivery), presence, limits
server/src/ws      WebSocket endpoint and message schemas
server/src/db      Drizzle schema, client, runtime migrator
server/drizzle     SQL migrations
client/src         React app
deploy/            Caddyfile + front-door image
```

## Load test

`node loadtest/run.mjs` seeds fake users, opens real WebSockets through Caddy and measures how long a message takes to reach everyone in the room. On the production Docker stack, on one Windows laptop (generator and server on the same machine), **1,600 simultaneous users sending about 180 messages/s lost 0 messages, with p95 delivery time 16 ms** (server about 100 MB RAM, about 30% of one core). The ceiling was not found. Details and caveats: [docs/LOADTEST.md](docs/LOADTEST.md).

## Known limitations (honest list)

- **No end-to-end encryption.** Traffic is encrypted in transit (HTTPS / WSS), but the server can read messages.
- Logging out clears the cookie but does not revoke the JWT.
- Search is substring matching, not ranked full-text search.
- Group chats show a single ✓ (read / delivered ticks are DM-only).
- No media or file sharing, push notifications or voice / video calls yet.

## License

[MIT](LICENSE)
