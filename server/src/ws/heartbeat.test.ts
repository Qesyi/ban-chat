import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { like } from "drizzle-orm";
import { buildApp } from "../app.js";
import { db, pool } from "../db/client.js";
import { users } from "../db/schema.js";

// Its own email domain, so parallel test files never delete each other's users.
const TEST_DOMAIN = "@hb.vitest.invalid";
const run = randomBytes(4).toString("hex");

// Check every 200ms instead of every 30 seconds.
const app = buildApp({ heartbeatIntervalMs: 200 });

async function cookieFor(name: string) {
  const res = await app.inject({
    method: "POST",
    url: "/auth/register",
    payload: {
      username: `h_${name}_${run}`,
      email: `${name}_${run}${TEST_DOMAIN}`,
      password: "correcthorse1",
    },
  });
  return `token=${res.cookies.find((c) => c.name === "token")?.value ?? ""}`;
}

const cleanup = () => db.delete(users).where(like(users.email, `%${TEST_DOMAIN}`));

// Poll until a condition is true (or give up after 3 seconds).
async function waitUntil(condition: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!condition() && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
  return condition();
}

beforeAll(async () => {
  await app.ready();
  await cleanup();
});

afterAll(async () => {
  await cleanup();
  await app.close();
  await pool.end();
});

describe("heartbeat", () => {
  it("drops a connection that stops answering pings, and keeps healthy ones", async () => {
    // Register BOTH users first, so the two connections open back to back.
    const healthyCookie = await cookieFor("healthy");
    const deafCookie = await cookieFor("deaf");

    // NOTE: sockets made by injectWS do NOT answer pings on their own (a real browser
    // does). So the healthy client replies explicitly, and the "deaf" one simply never
    // does, which is exactly what a dead connection looks like to the server.
    const healthy = await app.injectWS(
      "/ws",
      { headers: { cookie: healthyCookie } },
      {
        onInit: (socket) => {
          socket.on("ping", (data: Buffer) => socket.pong(data));
        },
      },
    );
    const deaf = await app.injectWS("/ws", { headers: { cookie: deafCookie } });

    expect(app.websocketServer.clients.size).toBe(2);

    // The deaf one should be dropped within a few checks...
    expect(await waitUntil(() => app.websocketServer.clients.size === 1)).toBe(true);

    // ...and the one still connected must be the healthy one, which still works.
    // (Ignore the "welcome" message, which may arrive first. We wait for the error reply.)
    const reply = new Promise<{ type: string }>((resolve) =>
      healthy.on("message", (data) => {
        const msg = JSON.parse(data.toString());
        if (msg.type === "error") resolve(msg);
      }),
    );
    healthy.send(JSON.stringify({ type: "join", roomId: "00000000-0000-4000-8000-000000000000" }));
    expect((await reply).type).toBe("error"); // an error reply = the connection is alive and listening

    healthy.terminate();
    deaf.terminate();
  });
});
