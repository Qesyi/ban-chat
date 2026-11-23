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
