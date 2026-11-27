import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { and, eq, like } from "drizzle-orm";
import type { WebSocket } from "ws";
import { buildApp } from "../app.js";
import { env } from "../config.js";
import { ensureGeneralRoom } from "../chat/general.js";
import { db, pool } from "../db/client.js";
import { messages, roomMembers, rooms, users } from "../db/schema.js";

// A DIFFERENT email domain from auth.test.ts, so the two test files running at the
// same time can never delete each other's users.
const TEST_DOMAIN = "@ws.vitest.invalid";
const run = randomBytes(4).toString("hex");
const app = buildApp();
const openSockets: WebSocket[] = [];
const PRIVATE_ROOM_NAME = `vitest_private_${run}`;

async function registerUser(name: string) {
  const username = `w_${name}_${run}`;
  const res = await app.inject({
    method: "POST",
    url: "/auth/register",
    payload: { username, email: `${name}_${run}${TEST_DOMAIN}`, password: "correcthorse1" },
  });
  const token = res.cookies.find((c) => c.name === "token")?.value ?? "";
  return { username, token, cookie: `token=${token}` };
}

// Opens a socket and collects every message it receives into an inbox.
async function connect(headers: Record<string, string>) {
  const inbox: any[] = [];
  let wake: (() => void) | undefined;

  const ws = await app.injectWS("/ws", { headers }, {
    // Runs BEFORE the connection opens, so we can't miss the welcome message.
    onInit: (socket) =>
      socket.on("message", (data) => {
        inbox.push(JSON.parse(data.toString()));
        wake?.();
      }),
  });
  openSockets.push(ws);

  const next = async () => {
    while (inbox.length === 0) await new Promise<void>((r) => (wake = r));
    return inbox.shift();
  };
  // Skips anything else (a late "joined", presence...) until a note of the wanted type arrives.
  const nextOfType = async (type: string) => {
    for (;;) {
      const m = await next();
      if (m.type === type) return m;
    }
  };
  const sendJson = (payload: unknown) => ws.send(JSON.stringify(payload));
  return { ws, next, nextOfType, sendJson };
}

// Register + connect + swallow the welcome message.
async function openChat(name: string) {
  const { cookie, username } = await registerUser(name);
  const conn = await connect({ cookie });
  const welcome = await conn.next();
  return { ...conn, username, userId: welcome.user.id as string };
}

const cleanup = async () => {
  await db.delete(users).where(like(users.email, `%${TEST_DOMAIN}`)); // cascades to members + messages
  await db.delete(rooms).where(eq(rooms.name, PRIVATE_ROOM_NAME));
};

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

describe("WebSocket handshake", () => {
  it("rejects a visitor with no cookie (401)", async () => {
    await expect(app.injectWS("/ws")).rejects.toThrow("401");
  });

  it("rejects a tampered token (401)", async () => {
    const { cookie } = await registerUser("tamper");
    await expect(app.injectWS("/ws", { headers: { cookie: `${cookie}x` } })).rejects.toThrow("401");
  });

  it("rejects a valid cookie from the WRONG website (403)", async () => {
    const { cookie } = await registerUser("evil");
    await expect(
      app.injectWS("/ws", { headers: { cookie, origin: "https://evil.example" } }),
    ).rejects.toThrow("403");
  });

  it("accepts a valid cookie and says welcome with the right username", async () => {
    const { cookie, username } = await registerUser("welcome");
    const { next } = await connect({ cookie });
    const msg = await next();
    expect(msg.type).toBe("welcome");
    expect(msg.user.username).toBe(username);
  });

  it("accepts the real client's Origin", async () => {
    const { cookie } = await registerUser("origin");
    const { next } = await connect({ cookie, origin: env.CLIENT_ORIGIN });
    expect((await next()).type).toBe("welcome");
  });
});

describe("chat", () => {
  let generalId: string;

  beforeAll(async () => {
    generalId = await ensureGeneralRoom();
  });

  it("a new user is automatically a member of #general", async () => {
    const { username } = await registerUser("automember");
    const rows = await db
      .select({ username: users.username })
      .from(roomMembers)
      .innerJoin(users, eq(users.id, roomMembers.userId))
      .where(and(eq(roomMembers.roomId, generalId), eq(users.username, username)));
    expect(rows).toHaveLength(1);
  });

  it("join answers with the room's history", async () => {
    const a = await openChat("join");
    a.sendJson({ type: "join", roomId: generalId });
    const joined = await a.next();
    expect(joined.type).toBe("joined");
    expect(joined.roomId).toBe(generalId);
    expect(Array.isArray(joined.history)).toBe(true);
  });

  it("SAVES a message, then delivers it to everyone in the room", async () => {
    const a = await openChat("sender");
    const b = await openChat("listener");
    for (const u of [a, b]) {
      u.sendJson({ type: "join", roomId: generalId });
      await u.next(); // joined
    }

    a.sendJson({ type: "send", roomId: generalId, content: "  hello room  " });
    const [forA, forB] = [await a.nextOfType("message"), await b.nextOfType("message")];

    for (const msg of [forA, forB]) {
      expect(msg.type).toBe("message");
      expect(msg.message.content).toBe("hello room"); // trimmed by Zod
      expect(msg.message.username).toBe(a.username);
      expect(typeof msg.message.id).toBe("number");
      expect(new Date(msg.message.createdAt).getTime()).not.toBeNaN();
    }
    expect(forA.message.id).toBe(forB.message.id);

    // It really is in the database.
    const rows = await db.select().from(messages).where(eq(messages.id, forA.message.id));
    expect(rows[0]?.content).toBe("hello room");
    expect(rows[0]?.userId).toBe(a.userId);
  });

  it("delivers messages in the order they were sent", async () => {
    const a = await openChat("order_a");
    const b = await openChat("order_b");
    for (const u of [a, b]) {
      u.sendJson({ type: "join", roomId: generalId });
      await u.next();
    }

    for (let i = 1; i <= 5; i++) a.sendJson({ type: "send", roomId: generalId, content: `m${i}` });

    const received: string[] = [];
    for (let i = 0; i < 5; i++) received.push((await b.next()).message.content);
    expect(received).toEqual(["m1", "m2", "m3", "m4", "m5"]);
  });

  it("joining later shows recent history, oldest first", async () => {
    const a = await openChat("hist_a");
    a.sendJson({ type: "join", roomId: generalId });
    await a.next();
    for (const text of ["first", "second", "third"]) {
      a.sendJson({ type: "send", roomId: generalId, content: `${text}_${run}` });
      await a.next(); // wait until saved + delivered
    }

    const late = await openChat("hist_late");
    late.sendJson({ type: "join", roomId: generalId });
    const { history } = await late.next();
    const last3 = history.slice(-3).map((m: { content: string }) => m.content);
    expect(last3).toEqual([`first_${run}`, `second_${run}`, `third_${run}`]);
  });

  it("keeps outsiders out: can't join, can't send, never hears a private room", async () => {
    const insider = await openChat("insider");
    const outsider = await openChat("outsider");

    // A private room with ONE member: the insider.
    const [room] = await db
      .insert(rooms)
      .values({ type: "group", name: PRIVATE_ROOM_NAME })
      .returning({ id: rooms.id });
    const privateId = room?.id ?? "";
    await db.insert(roomMembers).values({ roomId: privateId, userId: insider.userId });

    outsider.sendJson({ type: "join", roomId: privateId });
    expect((await outsider.next()).code).toBe("not_a_member");
    outsider.sendJson({ type: "send", roomId: privateId, content: "let me in" });
    expect((await outsider.next()).code).toBe("not_a_member");

    insider.sendJson({ type: "join", roomId: privateId });
    await insider.next(); // joined
    insider.sendJson({ type: "send", roomId: privateId, content: "secret" });
    expect((await insider.next()).message.content).toBe("secret");

    // If the secret had leaked to the outsider, it would be the NEXT message in their inbox.
    outsider.sendJson({ type: "join", roomId: generalId });
    expect((await outsider.next()).type).toBe("joined");

    const rows = await db.select().from(messages).where(eq(messages.roomId, privateId));
    expect(rows.map((r) => r.content)).toEqual(["secret"]); // the outsider's message was NOT saved
  });

  it("stops a member who is removed while still connected", async () => {
    const a = await openChat("removed");
    a.sendJson({ type: "join", roomId: generalId });
    await a.next();

    await db
      .delete(roomMembers)
      .where(and(eq(roomMembers.roomId, generalId), eq(roomMembers.userId, a.userId)));

    a.sendJson({ type: "send", roomId: generalId, content: `ghost_${run}` });
    expect((await a.next()).code).toBe("not_a_member");

    const rows = await db.select().from(messages).where(eq(messages.content, `ghost_${run}`));
    expect(rows).toHaveLength(0);
  });

  it("answers bad input with an error and STAYS connected", async () => {
    const a = await openChat("bad");

    a.ws.send("this is not json");
    expect((await a.next()).code).toBe("bad_message");

    a.sendJson({ type: "nonsense" });
    expect((await a.next()).code).toBe("bad_message");

    a.sendJson({ type: "join", roomId: "not-a-uuid" });
    expect((await a.next()).code).toBe("bad_message");

    a.sendJson({ type: "send", roomId: generalId, content: "   " }); // only spaces
    expect((await a.next()).code).toBe("bad_message");

    a.sendJson({ type: "send", roomId: generalId, content: "x".repeat(2001) });
    expect((await a.next()).code).toBe("bad_message");

    // Still open? A good message must still work.
    a.sendJson({ type: "join", roomId: generalId });
    expect((await a.next()).type).toBe("joined");
  });
});
