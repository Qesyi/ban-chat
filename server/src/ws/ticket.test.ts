import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { eq, like } from "drizzle-orm";
import type { WebSocket } from "ws";
import { buildApp } from "../app.js";
import { db, pool } from "../db/client.js";
import { messages, roomMembers, rooms, users } from "../db/schema.js";
import { saveMessage } from "../chat/service.js";

// "Tickets" (clientId): a retried send must never post twice, and the echo carries the ticket back.
// Own email domain so other test files can't interfere.
const TEST_DOMAIN = "@ticket.vitest.invalid";
const run = randomBytes(4).toString("hex");
const app = buildApp();
const openSockets: WebSocket[] = [];
// Our OWN private room, not #general: #general is shared, so messages sent there by this file would be
// heard by sockets of other test files running in parallel (and break their assertions).
const ROOM_NAME = `vitest_ticket_${run}`;
let roomId = "";

async function connect(headers: Record<string, string>) {
  const inbox: any[] = [];
  let wake: (() => void) | undefined;
  const ws = await app.injectWS("/ws", { headers }, {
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
  const sendJson = (payload: unknown) => ws.send(JSON.stringify(payload));
  return { ws, next, sendJson, inbox };
}

async function openChat(name: string) {
  const username = `t_${name}_${run}`;
  const res = await app.inject({
    method: "POST",
    url: "/auth/register",
    payload: { username, email: `${name}_${run}${TEST_DOMAIN}`, password: "correcthorse1" },
  });
  const token = res.cookies.find((c) => c.name === "token")?.value ?? "";
  const conn = await connect({ cookie: `token=${token}` });
  const welcome = await conn.next();
  const userId = welcome.user.id as string;
  await db.insert(roomMembers).values({ roomId, userId });
  return { ...conn, username, userId };
}

const cleanup = async () => {
  await db.delete(users).where(like(users.email, `%${TEST_DOMAIN}`)); // cascades to members + messages
  await db.delete(rooms).where(eq(rooms.name, ROOM_NAME));
};

beforeAll(async () => {
  await app.ready();
  await cleanup();
  const [room] = await db.insert(rooms).values({ type: "group", name: ROOM_NAME }).returning({ id: rooms.id });
  roomId = room?.id ?? "";
});
afterEach(() => {
  while (openSockets.length) openSockets.pop()?.terminate();
});
afterAll(async () => {
  await cleanup();
  await app.close();
  await pool.end();
});

describe("send tickets (clientId)", () => {
  it("echoes the ticket back with the saved message", async () => {
    const a = await openChat("echo");
    a.sendJson({ type: "join", roomId });
    await a.next();
    a.sendJson({ type: "send", roomId, content: "with ticket", clientId: `tkt_${run}_echo` });
    const echo = await a.next();
    expect(echo.type).toBe("message");
    expect(echo.clientId).toBe(`tkt_${run}_echo`);
    expect(echo.message.content).toBe("with ticket");
  });

  it("a retry with the same ticket saves ONCE, and only the sender hears the second answer", async () => {
    const a = await openChat("retry_a");
    const b = await openChat("retry_b");
    for (const u of [a, b]) {
      u.sendJson({ type: "join", roomId });
      await u.next();
    }
    const clientId = `tkt_${run}_retry`;
    a.sendJson({ type: "send", roomId, content: "once only", clientId });
    const first = await a.next();
    expect((await b.next()).message.id).toBe(first.message.id); // everyone got it the first time

    a.sendJson({ type: "send", roomId, content: "once only", clientId }); // the retry
    const second = await a.next();
    expect(second.type).toBe("message");
    expect(second.message.id).toBe(first.message.id); // the SAME message
    expect(second.clientId).toBe(clientId);

    // Prove nothing else was posted: a marker message arrives next for b, with nothing in between.
    a.sendJson({ type: "send", roomId, content: "marker" });
    expect((await b.next()).message.content).toBe("marker");

    const saved = await db.select({ content: messages.content }).from(messages).where(eq(messages.userId, a.userId));
    expect(saved.filter((m) => m.content === "once only")).toHaveLength(1);
  });

  it("two people may use the same ticket text without clashing (it is per sender)", async () => {
    const a = await openChat("same_a");
    const b = await openChat("same_b");
    for (const u of [a, b]) {
      u.sendJson({ type: "join", roomId });
      await u.next();
    }
    const clientId = `tkt_${run}_shared`;
    a.sendJson({ type: "send", roomId, content: "from a", clientId });
    await a.next();
    await b.next();
    b.sendJson({ type: "send", roomId, content: "from b", clientId });
    const echo = await b.next();
    expect(echo.message.content).toBe("from b"); // not mistaken for a's message
  });

  it("saveMessage itself is safe against a racing duplicate (same ticket twice)", async () => {
    const a = await openChat("race");
    const clientId = `tkt_${run}_race`;
    const input = { roomId, userId: a.userId, username: a.username, content: "race", clientId };
    const [one, two] = await Promise.all([saveMessage(input), saveMessage(input)]);
    expect(one.id).toBe(two.id);
  });

  it("a send that fails carries the ticket in the error, so the screen knows WHICH message failed", async () => {
    const a = await openChat("fail");
    // A room this user is not in.
    const [room] = await db.insert(rooms).values({ type: "group", name: `vitest_ticket_${run}` }).returning({ id: rooms.id });
    const privateId = room?.id ?? "";
    try {
      a.sendJson({ type: "send", roomId: privateId, content: "nope", clientId: `tkt_${run}_fail` });
      const err = await a.next();
      expect(err.type).toBe("error");
      expect(err.code).toBe("not_a_member");
      expect(err.clientId).toBe(`tkt_${run}_fail`);
    } finally {
      await db.delete(roomMembers).where(eq(roomMembers.roomId, privateId));
      await db.delete(rooms).where(eq(rooms.id, privateId));
    }
  });

  it("rejects a malformed ticket", async () => {
    const a = await openChat("bad");
    a.sendJson({ type: "send", roomId, content: "x", clientId: "no spaces allowed!" });
    const err = await a.next();
    expect(err.type).toBe("error");
    expect(err.code).toBe("bad_message");
  });
});
