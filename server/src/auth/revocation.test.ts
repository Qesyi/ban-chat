import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { like } from "drizzle-orm";
import type { WebSocket } from "ws";
import { buildApp } from "../app.js";
import { db, pool } from "../db/client.js";
import { users } from "../db/schema.js";

// Its own email domain, so parallel test files never delete each other's users.
const TEST_DOMAIN = "@revoke.vitest.invalid";
const run = randomBytes(4).toString("hex");
const app = buildApp();
const openSockets: WebSocket[] = [];

async function login(name: string) {
  const username = `rv_${name}_${run}`;
  const email = `${name}_${run}${TEST_DOMAIN}`;
  const res = await app.inject({
    method: "POST",
    url: "/auth/register",
    payload: { username, email, password: "correcthorse1" },
  });
  return { email, cookie: `token=${res.cookies.find((c) => c.name === "token")?.value ?? ""}` };
}

// A SECOND login for the same person (a second device): a fresh token with its own serial number.
async function loginAgain(email: string) {
  const res = await app.inject({ method: "POST", url: "/auth/login", payload: { email, password: "correcthorse1" } });
  return `token=${res.cookies.find((c) => c.name === "token")?.value ?? ""}`;
}

async function openSocket(cookie: string) {
  const inbox: any[] = [];
  const ws = await app.injectWS("/ws", { headers: { cookie } }, { onInit: (s) => s.on("message", (d) => inbox.push(JSON.parse(d.toString()))) });
  openSockets.push(ws);
  // wait for the welcome (the mailbox is open by then)
  for (let i = 0; i < 100 && !inbox.some((m) => m.type === "welcome"); i++) await new Promise((r) => setTimeout(r, 20));
  return { ws, inbox };
}

const closed = (ws: WebSocket) =>
  new Promise<number>((resolve) => (ws.readyState === ws.CLOSED ? resolve(0) : ws.once("close", (code) => resolve(code))));

const cleanup = () => db.delete(users).where(like(users.email, `%${TEST_DOMAIN}`));

beforeAll(async () => {
  await app.ready();
  await cleanup();
});
afterEach(() => {
  while (openSockets.length) openSockets.pop()?.terminate();
});
afterAll(async () => {
  await cleanup();
  await app.close();
  await pool.end();
});

describe("logout really cancels the login ticket", () => {
  it("a token keeps working until logout, then REST answers 401", async () => {
    const { cookie } = await login("rest");
    expect((await app.inject({ method: "GET", url: "/auth/me", headers: { cookie } })).statusCode).toBe(200);

    const out = await app.inject({ method: "POST", url: "/auth/logout", headers: { cookie } });
    expect(out.statusCode).toBe(204);

    // The same (stolen / copied) cookie is dead now.
    expect((await app.inject({ method: "GET", url: "/auth/me", headers: { cookie } })).statusCode).toBe(401);
  });

  it("a cancelled token cannot open a new WebSocket", async () => {
    const { cookie } = await login("newws");
    await app.inject({ method: "POST", url: "/auth/logout", headers: { cookie } });
    await expect(app.injectWS("/ws", { headers: { cookie } })).rejects.toThrow("401");
  });

  it("an OPEN socket is hung up on logout", async () => {
    const { cookie } = await login("openws");
    const { ws } = await openSocket(cookie);
    const done = closed(ws);
    await app.inject({ method: "POST", url: "/auth/logout", headers: { cookie } });
    expect(await done).toBe(1008);
  });

  it("only THIS device is logged out; the same person's other device keeps working", async () => {
    const first = await login("two");
    const email = first.email;
    const secondCookie = await loginAgain(email);
    const a = await openSocket(first.cookie);
    const b = await openSocket(secondCookie);

    const aClosed = closed(a.ws);
    await app.inject({ method: "POST", url: "/auth/logout", headers: { cookie: first.cookie } });
    await aClosed;

    expect(b.ws.readyState).toBe(b.ws.OPEN);
    expect((await app.inject({ method: "GET", url: "/auth/me", headers: { cookie: secondCookie } })).statusCode).toBe(200);
  });

  it("the hang-up note is never forwarded to browsers", async () => {
    const first = await login("quiet");
    const secondCookie = await loginAgain(first.email);
    const b = await openSocket(secondCookie);
    await app.inject({ method: "POST", url: "/auth/logout", headers: { cookie: first.cookie } });
    await new Promise((r) => setTimeout(r, 200));
    expect(b.inbox.some((m) => m.type === "session_revoked")).toBe(false);
  });

  it("logging out twice, or without a cookie, is harmless (204 both times)", async () => {
    const { cookie } = await login("twice");
    expect((await app.inject({ method: "POST", url: "/auth/logout", headers: { cookie } })).statusCode).toBe(204);
    expect((await app.inject({ method: "POST", url: "/auth/logout", headers: { cookie } })).statusCode).toBe(204);
    expect((await app.inject({ method: "POST", url: "/auth/logout" })).statusCode).toBe(204);
  });

  it("an old token WITHOUT a serial number still works (and logout just clears the cookie)", async () => {
    const { email } = await login("legacy");
    const me = await app.inject({ method: "POST", url: "/auth/login", payload: { email, password: "correcthorse1" } });
    const sub = (app.jwt.decode(me.cookies.find((c) => c.name === "token")!.value) as { sub: string }).sub;
    const legacy = `token=${app.jwt.sign({ sub }, { expiresIn: "7d" })}`;
    expect((await app.inject({ method: "GET", url: "/auth/me", headers: { cookie: legacy } })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: "/auth/logout", headers: { cookie: legacy } })).statusCode).toBe(204);
  });
});
