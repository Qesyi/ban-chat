import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { like } from "drizzle-orm";
import { buildApp } from "../app.js";
import { db, pool } from "../db/client.js";
import { users } from "../db/schema.js";

// Its own email domain, so parallel test files never delete each other's users.
const TEST_DOMAIN = "@flood.vitest.invalid";
const run = randomBytes(4).toString("hex");

// A tiny cup that practically never refills: 3 messages, then blocked. 3 strikes = out.
const app = buildApp({ wsMessageLimit: { capacity: 3, refillPerSecond: 0.001, maxStrikes: 3 } });

const cleanup = () => db.delete(users).where(like(users.email, `%${TEST_DOMAIN}`));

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

describe("message flood protection", () => {
  it("answers rate_limited when the cup is empty, then disconnects a client that keeps going", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/auth/register",
      payload: {
        username: `f_${run}`,
        email: `flooder_${run}${TEST_DOMAIN}`,
        password: "correcthorse1",
      },
    });
    const cookie = `token=${res.cookies.find((c) => c.name === "token")?.value ?? ""}`;

    const inbox: any[] = [];
    let wake: (() => void) | undefined;
    const ws = await app.injectWS("/ws", { headers: { cookie } }, {
      onInit: (socket) =>
        socket.on("message", (data) => {
          inbox.push(JSON.parse(data.toString()));
          wake?.();
        }),
    });
    const next = async () => {
      while (inbox.length === 0) await new Promise<void>((r) => (wake = r));
      return inbox.shift();
    };

    expect((await next()).type).toBe("welcome");
    expect(app.websocketServer.clients.size).toBe(1);

    // The first 3 messages are allowed. (Junk still costs a token, and gets a normal error.)
    for (let i = 0; i < 3; i++) {
      ws.send("junk");
      expect((await next()).code).toBe("bad_message");
    }

    // Cup empty: strikes 1 and 2 get a warning and the connection stays open.
    for (let i = 0; i < 2; i++) {
      ws.send("junk");
      expect((await next()).code).toBe("rate_limited");
    }
    expect(app.websocketServer.clients.size).toBe(1);

    // Strike 3: warned one last time, then disconnected.
    ws.send("junk");
    expect((await next()).code).toBe("rate_limited");
    expect(await waitUntil(() => app.websocketServer.clients.size === 0)).toBe(true);

    ws.terminate();
  });
});
