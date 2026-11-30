import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import { sql } from "drizzle-orm";
import { Redis } from "ioredis";
import fastifyCookie from "@fastify/cookie";
import fastifyJwt from "@fastify/jwt";
import rateLimit from "@fastify/rate-limit";
import fastifyWebsocket from "@fastify/websocket";
import { env } from "./config.js";
import { db } from "./db/client.js";
import { authRoutes } from "./auth/routes.js";
import { wsRoutes } from "./ws/routes.js";
import { roomRoutes } from "./chat/routes.js";
import { messageRoutes } from "./chat/message-routes.js";
import { searchRoutes } from "./chat/search-routes.js";
import { usersRoutes } from "./chat/users-routes.js";
import { RoomBus } from "./chat/bus.js";
import { createUserLimit } from "./chat/limits.js";
import { createRegistry } from "./chat/registry.js";
import { createPresence } from "./chat/presence.js";
import { createRevocations } from "./auth/revocation.js";
import { registerMembershipSweep } from "./chat/sweep.js";
import { registerHeartbeat } from "./ws/heartbeat.js";
import { DEFAULT_MESSAGE_LIMIT, type MessageLimit } from "./ws/token-bucket.js";

export type AppOptions = {
  // Max register/login attempts per IP per minute. Tests can override it.
  authRateLimitMax?: number;
  // How often to check that WebSocket connections are alive. Tests can shorten it.
  heartbeatIntervalMs?: number;
  // How fast one WebSocket connection may send messages. Tests can tighten it.
  wsMessageLimit?: MessageLimit;
  // How often to double-check that everyone we send room messages to is still on the guest list.
  membershipSweepMs?: number;
  // Test hooks for the login/register limiter. Two apps given the SAME namespace share one count
  // (that is how a test plays "two servers"); a bad URL simulates Redis being down.
  rateLimitNamespace?: string;
  rateLimitRedisUrl?: string;
  // Believe X-Forwarded-For? (see TRUST_PROXY in config.ts). Tests can force it either way.
  trustProxy?: boolean | string[];
  // Replace every per-person limit on the REST routes (tests: a huge number, or a tiny one).
  userRateLimitMax?: number;
};

// In tests we fire many requests from one address, so the default is effectively "off".
// A dedicated test passes a small number to prove the limit works.
const DEFAULT_AUTH_LIMIT = env.NODE_ENV === "test" ? 10_000 : 10;

export function buildApp(options: AppOptions = {}) {
  const app = Fastify({ logger: true, trustProxy: options.trustProxy ?? env.TRUST_PROXY });
  // In tests we fire many requests as one person, so the per-person limits are effectively "off".
  const userLimit = createUserLimit(options.userRateLimitMax ?? (env.NODE_ENV === "test" ? 100_000 : undefined));

  // Order matters: cookie support first, then JWT (which can read the cookie).
  app.register(fastifyCookie);
  app.register(fastifyJwt, {
    secret: env.JWT_SECRET,
    cookie: { cookieName: "token", signed: false },
  });

  // global: false = limit NOTHING by default; routes opt in with their own settings.
  // Must be registered BEFORE the routes that use it.
  // The attempt counters live in REDIS, not in this server's memory. With in-memory counters,
  // N servers behind a load balancer would each allow the full limit (N times too many guesses).
  // Each test app gets its own private namespace, so counts left over from an earlier run (they
  // last a minute) can't leak into the next one.
  const limiterRedis = new Redis(options.rateLimitRedisUrl ?? env.REDIS_URL, { commandTimeout: 3000 });
  limiterRedis.on("error", (err) => app.log.warn({ err }, "rate-limit redis error"));
  app.addHook("onClose", async () => {
    await Promise.allSettled([limiterRedis.quit()]);
    limiterRedis.disconnect();
  });
  app.register(rateLimit, {
    global: false,
    redis: limiterRedis,
    nameSpace: options.rateLimitNamespace ?? (env.NODE_ENV === "test" ? `test:rl:${randomUUID()}:` : "rl:"),
    // If Redis is unreachable, let the request through (the plugin lets it pass and we log the
    // error above) instead of making EVERY login fail. A rate limit is a second line of defence;
    // passwords are still bcrypt-checked. (Chat itself needs Redis anyway, so this is a short window.)
    skipOnError: true,
  });

  // maxPayload: refuse any single message bigger than 16 KB.
  app.register(fastifyWebsocket, { options: { maxPayload: 16 * 1024 } });
  registerHeartbeat(app, options.heartbeatIntervalMs ?? 30_000);

  // The link to the other servers. Tests use a different channel prefix than real runs.
  const bus = new RoomBus(env.REDIS_URL, {
    channelPrefix: env.NODE_ENV === "test" ? "test:" : "",
    log: app.log,
  });
  const registry = createRegistry(bus);
  // Who is online (name tags in Redis). Same test/real key separation as the bus.
  const presence = createPresence({
    redisUrl: env.REDIS_URL,
    prefix: env.NODE_ENV === "test" ? "test:" : "",
    bus,
    log: app.log,
  });
  // The "cancelled login tickets" board (see auth/revocation.ts).
  const revocations = createRevocations({
    redisUrl: env.REDIS_URL,
    prefix: env.NODE_ENV === "test" ? "test:" : "",
    log: app.log,
  });
  app.decorate("revocations", revocations);
  registerMembershipSweep(app, registry, options.membershipSweepMs ?? 60_000);
  app.addHook("onReady", async () => {
    await bus.ping(); // fail fast if Redis is down
  });
  app.addHook("onClose", async () => {
    await Promise.allSettled([bus.close(), presence.close(), revocations.close()]);
  });

  // "Is the process alive?" (cheap: Docker restarts the container if this fails.)
  app.get("/health", async () => ({ status: "ok" }));
  // "Can it actually do its job?" (needs the database AND Redis.) A proxy / load balancer can use
  // this to stop sending visitors to a server that has lost its database.
  app.get("/ready", async (_request, reply) => {
    try {
      await Promise.all([db.execute(sql`select 1`), bus.ping()]);
      return { status: "ready" };
    } catch (err) {
      app.log.warn({ err }, "not ready");
      return reply.status(503).send({ status: "unavailable" });
    }
  });
  app.register(authRoutes, {
    rateLimit: {
      max: options.authRateLimitMax ?? DEFAULT_AUTH_LIMIT,
      timeWindow: "1 minute",
    },
    presence,
    bus,
  });

  app.register(roomRoutes, { bus, presence, userLimit });
  app.register(messageRoutes, { bus, userLimit });
  app.register(searchRoutes);
  app.register(usersRoutes);
  app.register(wsRoutes, {
    messageLimit: options.wsMessageLimit ?? DEFAULT_MESSAGE_LIMIT,
    registry,
    bus,
    presence,
  });

  return app;
}
