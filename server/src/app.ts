import Fastify from "fastify";
import fastifyCookie from "@fastify/cookie";
import fastifyJwt from "@fastify/jwt";
import rateLimit from "@fastify/rate-limit";
import fastifyWebsocket from "@fastify/websocket";
import { env } from "./config.js";
import { authRoutes } from "./auth/routes.js";
import { wsRoutes } from "./ws/routes.js";
import { roomRoutes } from "./chat/routes.js";
import { RoomBus } from "./chat/bus.js";
import { createRegistry } from "./chat/registry.js";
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
};

// In tests we fire many requests from one address, so the default is effectively "off".
// A dedicated test passes a small number to prove the limit works.
const DEFAULT_AUTH_LIMIT = env.NODE_ENV === "test" ? 10_000 : 10;

export function buildApp(options: AppOptions = {}) {
  const app = Fastify({ logger: true });

  // Order matters: cookie support first, then JWT (which can read the cookie).
  app.register(fastifyCookie);
  app.register(fastifyJwt, {
    secret: env.JWT_SECRET,
    cookie: { cookieName: "token", signed: false },
  });

  // global: false = limit NOTHING by default; routes opt in with their own settings.
  // Must be registered BEFORE the routes that use it.
  app.register(rateLimit, { global: false });

  // maxPayload: refuse any single message bigger than 16 KB.
  app.register(fastifyWebsocket, { options: { maxPayload: 16 * 1024 } });
  registerHeartbeat(app, options.heartbeatIntervalMs ?? 30_000);

  // The link to the other servers. Tests use a different channel prefix than real runs.
  const bus = new RoomBus(env.REDIS_URL, {
    channelPrefix: env.NODE_ENV === "test" ? "test:" : "",
    log: app.log,
  });
  const registry = createRegistry(bus);
  registerMembershipSweep(app, registry, options.membershipSweepMs ?? 60_000);
  app.addHook("onReady", async () => {
    await bus.ping(); // fail fast if Redis is down
  });
  app.addHook("onClose", async () => {
    await bus.close();
  });

  app.get("/health", async () => ({ status: "ok" }));
  app.register(authRoutes, {
    rateLimit: {
      max: options.authRateLimitMax ?? DEFAULT_AUTH_LIMIT,
      timeWindow: "1 minute",
    },
  });

  app.register(roomRoutes, { bus });
  app.register(wsRoutes, {
    messageLimit: options.wsMessageLimit ?? DEFAULT_MESSAGE_LIMIT,
    registry,
    bus,
  });

  return app;
}
