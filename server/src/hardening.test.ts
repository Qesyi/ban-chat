import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { like } from "drizzle-orm";
import { buildApp } from "./app.js";
import { parseEnv } from "./config.js";
import { db, pool } from "./db/client.js";
import { users } from "./db/schema.js";

// Phase 6a "hardening": the checks that matter once the app is on the public internet.
// Its own email domain, so parallel test files never touch our data.
const TEST_DOMAIN = "@hardening.vitest.invalid";
const run = randomBytes(4).toString("hex");
const apps: ReturnType<typeof buildApp>[] = [];
const make = (options: Parameters<typeof buildApp>[0] = {}) => {
  const app = buildApp(options);
  apps.push(app);
  return app;
};

async function register(app: ReturnType<typeof buildApp>, name: string) {
  const res = await app.inject({
    method: "POST",
    url: "/auth/register",
    payload: { username: `hd_${name}_${run}`, email: `${name}_${run}${TEST_DOMAIN}`, password: "correcthorse1" },
  });
  if (res.statusCode !== 201) throw new Error(`register failed: ${res.statusCode} ${res.body}`);
  return res.cookies.find((c) => c.name === "token")?.value ?? "";
}

const cleanup = () => db.delete(users).where(like(users.email, `%${TEST_DOMAIN}`));
beforeAll(cleanup);
afterAll(async () => {
  await cleanup();
  await Promise.all(apps.map((a) => a.close()));
  await pool.end();
});

describe("health checks", () => {
  it("/health says the process is alive and /ready says the database and Redis answer", async () => {
    const app = make();
    expect((await app.inject({ method: "GET", url: "/health" })).json()).toEqual({ status: "ok" });
    const ready = await app.inject({ method: "GET", url: "/ready" });
    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toEqual({ status: "ready" });
  });
});

describe("per-person rate limits on the REST routes", () => {
  it("stops one person after the limit, answers 429 with Retry-After, and leaves other people alone", async () => {
    const app = make({ userRateLimitMax: 3 });
    const alice = await register(app, "lim_a");
    const bob = await register(app, "lim_b");
    // An invalid body: the request is rejected (400), but it still COUNTS against the limit.
    const attempt = (token: string) =>
      app.inject({ method: "POST", url: "/rooms", payload: {}, cookies: { token } });

    expect((await Promise.all([attempt(alice), attempt(alice), attempt(alice)])).map((r) => r.statusCode)).toEqual([400, 400, 400]);
    const blocked = await attempt(alice);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.headers["retry-after"]).toBeDefined();
    // Same network address, different person: not affected.
    expect((await attempt(bob)).statusCode).toBe(400);
  });
});

describe("trustProxy: whose address do we believe?", () => {
  const login = (app: ReturnType<typeof buildApp>, forwardedFor: string) =>
    app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: `nobody${TEST_DOMAIN}`, password: "wrongpassword1" },
      headers: { "x-forwarded-for": forwardedFor },
    });

  it("behind a trusted proxy, two visitors with different addresses are counted separately", async () => {
    const app = make({ trustProxy: true, authRateLimitMax: 2 });
    expect((await login(app, "10.1.1.1")).statusCode).not.toBe(429);
    expect((await login(app, "10.1.1.1")).statusCode).not.toBe(429);
    expect((await login(app, "10.1.1.1")).statusCode).toBe(429); // the same visitor: blocked
    expect((await login(app, "10.2.2.2")).statusCode).not.toBe(429); // another visitor: fine
  });

  it("without a trusted proxy the header is IGNORED (it cannot be used to dodge the limit)", async () => {
    const app = make({ trustProxy: false, authRateLimitMax: 2 });
    expect((await login(app, "10.1.1.1")).statusCode).not.toBe(429);
    expect((await login(app, "10.2.2.2")).statusCode).not.toBe(429);
    expect((await login(app, "10.3.3.3")).statusCode).toBe(429); // a faked address changes nothing
  });
});

describe("production settings are checked at startup", () => {
  const base = {
    DATABASE_URL: "postgres://x:y@localhost:5433/z",
    JWT_SECRET: "a".repeat(40),
    NODE_ENV: "production",
    CLIENT_ORIGIN: "https://ban.example.dev",
  };

  it("accepts a good production setup", () => {
    expect(() => parseEnv(base)).not.toThrow();
  });

  it("refuses the .env.example placeholder secret in production (but not in development)", () => {
    const placeholder = "replace_me_with_a_long_random_string_32_chars_min";
    expect(() => parseEnv({ ...base, JWT_SECRET: placeholder })).toThrow(/placeholder/);
    expect(() => parseEnv({ ...base, JWT_SECRET: placeholder, NODE_ENV: "development" })).not.toThrow();
  });

  it("refuses a plain-http website address in production, except localhost", () => {
    expect(() => parseEnv({ ...base, CLIENT_ORIGIN: "http://ban.example.dev" })).toThrow(/https/);
    expect(() => parseEnv({ ...base, CLIENT_ORIGIN: "http://localhost:8080" })).not.toThrow();
  });

  it("reads TRUST_PROXY as false, true, or a list of addresses", () => {
    expect(parseEnv({ ...base }).TRUST_PROXY).toBe(false);
    expect(parseEnv({ ...base, TRUST_PROXY: "true" }).TRUST_PROXY).toBe(true);
    expect(parseEnv({ ...base, TRUST_PROXY: "10.0.0.0/8, 172.16.0.0/12" }).TRUST_PROXY).toEqual(["10.0.0.0/8", "172.16.0.0/12"]);
  });
});
