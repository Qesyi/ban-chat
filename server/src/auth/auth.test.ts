import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { like } from "drizzle-orm";
import { buildApp } from "../app.js";
import { db, pool } from "../db/client.js";
import { users } from "../db/schema.js";

// Every test user gets an email ending in @vitest.invalid, so cleanup can delete
// ONLY our test users and can never touch real ones (like your "sam").
const TEST_DOMAIN = "@vitest.invalid";
const run = randomBytes(4).toString("hex"); // unique per test run
const PASSWORD = "correcthorse1";

const app = buildApp();

const email = (name: string) => `${name}_${run}${TEST_DOMAIN}`;
const username = (name: string) => `t_${name}_${run}`;

const register = (name: string, password = PASSWORD) =>
  app.inject({
    method: "POST",
    url: "/auth/register",
    payload: { username: username(name), email: email(name), password },
  });

const login = (emailAddress: string, password: string) =>
  app.inject({ method: "POST", url: "/auth/login", payload: { email: emailAddress, password } });

const tokenFrom = (res: { cookies: { name: string; value: string }[] }) =>
  res.cookies.find((c) => c.name === "token")?.value;

const cleanup = () => db.delete(users).where(like(users.email, `%${TEST_DOMAIN}`));

beforeAll(async () => {
  await app.ready();
  await cleanup(); // in case a previous run crashed halfway
});

afterAll(async () => {
  await cleanup();
  await app.close();
  await pool.end();
});

describe("POST /auth/register", () => {
  it("creates a user, hides the hash, and sets an HttpOnly cookie", async () => {
    const res = await register("happy");
    expect(res.statusCode).toBe(201);

    const body = res.json();
    expect(body.user.username).toBe(username("happy"));
    expect(body.user).not.toHaveProperty("passwordHash");

    const cookie = res.cookies.find((c) => c.name === "token");
    expect(cookie).toBeDefined();
    expect((cookie as { httpOnly?: boolean }).httpOnly).toBe(true);
  });

  it("stores a bcrypt hash, never the real password", async () => {
    await register("hashcheck");
    const rows = await db.select().from(users).where(like(users.email, `hashcheck_${run}%`));
    const hash = rows[0]?.passwordHash ?? "";
    expect(hash.startsWith("$2b$04$")).toBe(true); // cost 4 in tests, 12 in production
    expect(hash).not.toContain(PASSWORD);
  });

  it("lowercases the username and email", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/auth/register",
      payload: {
        username: `T_Upper_${run}`.toUpperCase().replace(/[^A-Z0-9_]/g, ""),
        email: `UPPER_${run}${TEST_DOMAIN}`.toUpperCase(),
        password: PASSWORD,
      },
    });
    expect(res.statusCode).toBe(201);
    const { user } = res.json();
    expect(user.username).toBe(user.username.toLowerCase());
    expect(user.email).toBe(user.email.toLowerCase());
  });

  it("rejects a duplicate with 409, even if the capitalization differs", async () => {
    await register("dupe");
    const again = await app.inject({
      method: "POST",
      url: "/auth/register",
      payload: {
        username: username("dupe").toUpperCase(),
        email: email("dupe").toUpperCase(),
        password: PASSWORD,
      },
    });
    expect(again.statusCode).toBe(409);
  });

  it("rejects a short password with 400 naming the field", async () => {
    const res = await register("short", "short");
    expect(res.statusCode).toBe(400);
    expect(res.json().issues[0].field).toBe("password");
  });

  it("counts BYTES: 40 accented letters is 80 bytes, over bcrypt's 72 limit", async () => {
    const res = await register("bytes", "é".repeat(40));
    expect(res.statusCode).toBe(400);
  });

  it("rejects a bad username with 400", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/auth/register",
      payload: { username: "no spaces!", email: email("badname"), password: PASSWORD },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe("POST /auth/login", () => {
  it("logs in with the right password and sets a cookie", async () => {
    await register("login");
    const res = await login(email("login"), PASSWORD);
    expect(res.statusCode).toBe(200);
    expect(tokenFrom(res)).toBeTruthy();
  });

  it("gives the SAME 401 for a wrong password and an unknown email", async () => {
    await register("wrongpw");
    const wrongPassword = await login(email("wrongpw"), "not-the-password");
    const unknownEmail = await login(email("nobody_exists"), "not-the-password");

    expect(wrongPassword.statusCode).toBe(401);
    expect(unknownEmail.statusCode).toBe(401);
    expect(wrongPassword.json()).toEqual(unknownEmail.json());
    expect(tokenFrom(wrongPassword)).toBeUndefined();
  });
});

describe("GET /auth/me", () => {
  it("returns 401 without a cookie", async () => {
    const res = await app.inject({ method: "GET", url: "/auth/me" });
    expect(res.statusCode).toBe(401);
  });

  it("returns the user when the cookie is valid", async () => {
    const reg = await register("me");
    const res = await app.inject({
      method: "GET",
      url: "/auth/me",
      cookies: { token: tokenFrom(reg) ?? "" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().user.email).toBe(email("me"));
  });

  it("returns 401 for a tampered token", async () => {
    const reg = await register("tamper");
    const res = await app.inject({
      method: "GET",
      url: "/auth/me",
      cookies: { token: `${tokenFrom(reg)}x` },
    });
    expect(res.statusCode).toBe(401);
  });
});

describe("POST /auth/logout", () => {
  it("returns 204 and clears the cookie", async () => {
    const res = await app.inject({ method: "POST", url: "/auth/logout" });
    expect(res.statusCode).toBe(204);
    const cookie = res.cookies.find((c) => c.name === "token");
    expect(cookie?.value).toBe("");
  });
});

describe("PATCH /auth/me (edit profile)", () => {
  const patch = (token: string | undefined, payload: unknown) =>
    app.inject({ method: "PATCH", url: "/auth/me", payload: payload as object, cookies: { token: token ?? "" } });

  it("starts empty, saves a trimmed about line, and /auth/me shows it", async () => {
    const reg = await register("about1");
    expect(reg.json().user.about).toBe("");
    const token = tokenFrom(reg);

    const res = await patch(token, { about: "  Hello there  " });
    expect(res.statusCode).toBe(200);
    expect(res.json().user.about).toBe("Hello there");

    const me = await app.inject({ method: "GET", url: "/auth/me", cookies: { token: token ?? "" } });
    expect(me.json().user.about).toBe("Hello there");
  });

  it("can be cleared again", async () => {
    const reg = await register("about2");
    const token = tokenFrom(reg);
    await patch(token, { about: "something" });
    const res = await patch(token, { about: "" });
    expect(res.statusCode).toBe(200);
    expect(res.json().user.about).toBe("");
  });

  it("rejects more than 139 characters and a missing field", async () => {
    const reg = await register("about3");
    const token = tokenFrom(reg);
    expect((await patch(token, { about: "x".repeat(140) })).statusCode).toBe(400);
    expect((await patch(token, {})).statusCode).toBe(400);
    expect((await patch(token, { about: "x".repeat(139) })).statusCode).toBe(200);
  });

  it("requires login, and ignores attempts to change other fields", async () => {
    expect((await patch(undefined, { about: "hi" })).statusCode).toBe(401);

    const reg = await register("about4");
    const res = await patch(tokenFrom(reg), { about: "ok", username: "hacker", email: "x@y.z" });
    expect(res.statusCode).toBe(200);
    expect(res.json().user.username).toBe(username("about4"));
    expect(res.json().user.email).toBe(email("about4"));
  });
});
