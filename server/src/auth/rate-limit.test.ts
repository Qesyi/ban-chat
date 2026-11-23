import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { pool } from "../db/client.js";

// This app allows only 3 attempts per minute, so we can hit the limit quickly.
const app = buildApp({ authRateLimitMax: 3 });

beforeAll(async () => {
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await pool.end();
});

describe("rate limiting on /auth/login", () => {
  it("allows 3 attempts, then answers 429 Too Many Requests", async () => {
    const attempt = () =>
      app.inject({
        method: "POST",
        url: "/auth/login",
        payload: { email: "nobody@vitest.invalid", password: "wrongpassword" },
      });

    // Attempts 1-3 get through to the real check (and fail with 401).
    for (let i = 0; i < 3; i++) {
      expect((await attempt()).statusCode).toBe(401);
    }

    // Attempt 4 is blocked before any password check happens.
    const blocked = await attempt();
    expect(blocked.statusCode).toBe(429);
    expect(blocked.headers["retry-after"]).toBeDefined();
  });

  it("does not limit other routes like /health", async () => {
    for (let i = 0; i < 6; i++) {
      expect((await app.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
    }
  });
});

type App = ReturnType<typeof buildApp>;

const failedLogin = (target: App) =>
  target.inject({
    method: "POST",
    url: "/auth/login",
    payload: { email: "nobody@vitest.invalid", password: "wrongpassword" },
  });

describe("rate limiting across servers (counters live in Redis)", () => {
  it("two servers share ONE count instead of each allowing the full limit", async () => {
    // Same namespace = the same set of counters, exactly like two real servers on one Redis.
    const namespace = `test:rl:shared:${randomUUID()}:`;
    const serverA = buildApp({ authRateLimitMax: 3, rateLimitNamespace: namespace });
    const serverB = buildApp({ authRateLimitMax: 3, rateLimitNamespace: namespace });
    await Promise.all([serverA.ready(), serverB.ready()]);
    try {
      expect((await failedLogin(serverA)).statusCode).toBe(401);
      expect((await failedLogin(serverB)).statusCode).toBe(401);
      expect((await failedLogin(serverA)).statusCode).toBe(401);
      // That was the 3rd attempt IN TOTAL. The 4th, on the OTHER server, is blocked.
      expect((await failedLogin(serverB)).statusCode).toBe(429);
    } finally {
      await Promise.all([serverA.close(), serverB.close()]);
    }
  });

  it("lets people through (never a 500 or 429) if the limiter's Redis is unreachable", async () => {
    // Port 1 has nothing listening. With a working limiter, the 2nd attempt would be a 429.
    const broken = buildApp({ authRateLimitMax: 1, rateLimitRedisUrl: "redis://127.0.0.1:1" });
    await broken.ready();
    try {
      expect((await failedLogin(broken)).statusCode).toBe(401);
      expect((await failedLogin(broken)).statusCode).toBe(401);
    } finally {
      await broken.close();
    }
  }, 30_000);
});
