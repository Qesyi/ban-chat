import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, inArray, like } from "drizzle-orm";
import { buildApp } from "../app.js";
import { db, pool } from "../db/client.js";
import { messages, roomMembers, rooms, users } from "../db/schema.js";

// History paging and search. Own email domain + room-name prefix so other files can't interfere.
const TEST_DOMAIN = "@history.vitest.invalid";
const run = randomBytes(4).toString("hex");
const PREFIX = `vitest_history_${run}`;
const app = buildApp();

async function register(name: string) {
  const username = `h_${name}_${run}`;
  const reg = await app.inject({
    method: "POST",
    url: "/auth/register",
    payload: { username, email: `${name}_${run}${TEST_DOMAIN}`, password: "correcthorse1" },
  });
  const token = reg.cookies.find((c) => c.name === "token")?.value ?? "";
  return { token, username, userId: (reg.json() as { user: { id: string } }).user.id };
}
type Person = Awaited<ReturnType<typeof register>>;

async function makeGroup(suffix: string, members: Person[]) {
  const [room] = await db.insert(rooms).values({ type: "group", name: `${PREFIX}_${suffix}` }).returning({ id: rooms.id });
  await db.insert(roomMembers).values(members.map((m) => ({ roomId: room!.id, userId: m.userId })));
  return room!.id;
}

async function addMessages(roomId: string, userId: string, contents: string[]) {
  const rows = await db.insert(messages).values(contents.map((content) => ({ roomId, userId, content }))).returning({ id: messages.id });
  return rows.map((r) => r.id);
}

const get = (p: Person | null, url: string) =>
  app.inject({ method: "GET", url, cookies: p ? { token: p.token } : {} });

const cleanup = async () => {
  const dms = await db
    .select({ id: rooms.id })
    .from(rooms)
    .innerJoin(roomMembers, eq(roomMembers.roomId, rooms.id))
    .innerJoin(users, eq(users.id, roomMembers.userId))
    .where(and(eq(rooms.type, "direct"), like(users.email, `%${TEST_DOMAIN}`)));
  if (dms.length > 0) await db.delete(rooms).where(inArray(rooms.id, dms.map((r) => r.id)));
  await db.delete(rooms).where(like(rooms.name, `${PREFIX}%`));
  await db.delete(users).where(like(users.email, `%${TEST_DOMAIN}`));
};

beforeAll(async () => {
  await app.ready();
  await cleanup();
});
afterAll(async () => {
  await cleanup();
  await app.close();
  await pool.end();
});

describe("GET /rooms/:id/messages (older history)", () => {
  it("pages backwards in order, with no gaps and no repeats, until hasMore is false", async () => {
    const alice = await register("p_alice");
    const roomId = await makeGroup("paging", [alice]);
    const ids = await addMessages(roomId, alice.userId, Array.from({ length: 120 }, (_, i) => `message ${i}`));

    const seen: number[] = [];
    let before = ids[ids.length - 1]! + 1; // "older than the newest": like loading from the top
    let pages = 0;
    for (;;) {
      const res = await get(alice, `/rooms/${roomId}/messages?before=${before}`);
      expect(res.statusCode).toBe(200);
      const body = res.json() as { messages: { id: number }[]; hasMore: boolean };
      const got = body.messages.map((m) => m.id);
      expect(got).toEqual([...got].sort((a, b) => a - b)); // oldest-first inside a page
      seen.unshift(...got);
      pages++;
      if (!body.hasMore) break;
      expect(got).toHaveLength(50);
      before = got[0]!;
    }
    expect(pages).toBe(3); // 50 + 50 + 20
    expect(seen).toEqual(ids); // every message exactly once, in order
  });

  it("limit can fetch many at once (used when jumping to an old message)", async () => {
    const alice = await register("l_alice");
    const roomId = await makeGroup("limit", [alice]);
    const ids = await addMessages(roomId, alice.userId, Array.from({ length: 80 }, (_, i) => `m${i}`));
    const res = await get(alice, `/rooms/${roomId}/messages?before=${ids[79]! + 1}&limit=1000`);
    const body = res.json() as { messages: { id: number }[]; hasMore: boolean };
    expect(body.messages.map((m) => m.id)).toEqual(ids);
    expect(body.hasMore).toBe(false);
    expect((await get(alice, `/rooms/${roomId}/messages?before=5&limit=5000`)).statusCode).toBe(400);
  });

  it("404 for outsiders, 401 without login, 400 for a bad cursor", async () => {
    const alice = await register("o_alice");
    const eve = await register("o_eve");
    const roomId = await makeGroup("outsider", [alice]);
    await addMessages(roomId, alice.userId, ["secret"]);
    expect((await get(eve, `/rooms/${roomId}/messages?before=999999999`)).statusCode).toBe(404);
    expect((await get(null, `/rooms/${roomId}/messages?before=999999999`)).statusCode).toBe(401);
    expect((await get(alice, `/rooms/${roomId}/messages?before=abc`)).statusCode).toBe(400);
    expect((await get(alice, `/rooms/${roomId}/messages`)).statusCode).toBe(400);
  });

  it("never reveals messages from before the point where I deleted the chat", async () => {
    const alice = await register("c_alice");
    const roomId = await makeGroup("cleared", [alice]);
    const ids = await addMessages(roomId, alice.userId, ["old 1", "old 2", "new 1", "new 2"]);
    await db
      .update(roomMembers)
      .set({ clearedBeforeId: ids[1]! })
      .where(and(eq(roomMembers.roomId, roomId), eq(roomMembers.userId, alice.userId)));

    const res = await get(alice, `/rooms/${roomId}/messages?before=${ids[3]! + 1}`);
    const body = res.json() as { messages: { content: string }[]; hasMore: boolean };
    expect(body.messages.map((m) => m.content)).toEqual(["new 1", "new 2"]);
    expect(body.hasMore).toBe(false);
  });
});

describe("GET /search", () => {
  type Hit = { messageId: number; roomId: string; roomType: string; roomName: string | null; otherUsername: string | null; username: string; snippet: string };
  const search = async (p: Person | null, q: string) => {
    const res = await get(p, `/search?q=${encodeURIComponent(q)}`);
    return { status: res.statusCode, hits: ((res.json() as { results?: Hit[] }).results ?? []) };
  };

  it("finds messages in my chats, case-insensitively, newest first, with a snippet", async () => {
    const alice = await register("s_alice");
    const roomId = await makeGroup("search", [alice]);
    const [first, second] = await addMessages(roomId, alice.userId, ["Pizza tonight?", "no pizza for me", "unrelated"]);

    const { status, hits } = await search(alice, "PIZZA");
    expect(status).toBe(200);
    expect(hits.map((h) => h.messageId)).toEqual([second, first]);
    expect(hits[0]).toMatchObject({ roomId, roomType: "group", username: alice.username });
    expect(hits[0]!.snippet).toContain("pizza");
  });

  it("never searches other people's rooms", async () => {
    const alice = await register("x_alice");
    const bob = await register("x_bob");
    const alicesRoom = await makeGroup("private", [alice]);
    await addMessages(alicesRoom, alice.userId, ["zebra crossing secret"]);
    expect((await search(alice, "zebra crossing")).hits).toHaveLength(1);
    expect((await search(bob, "zebra crossing")).hits).toHaveLength(0);
  });

  it("treats % and _ as plain characters, not wildcards", async () => {
    const alice = await register("w_alice");
    const roomId = await makeGroup("wild", [alice]);
    await addMessages(roomId, alice.userId, ["100% sure", "100 percent sure", "a_b", "axb"]);
    expect((await search(alice, "0% s")).hits.map((h) => h.snippet)).toEqual(["100% sure"]);
    expect((await search(alice, "a_b")).hits.map((h) => h.snippet)).toEqual(["a_b"]);
  });

  it("skips deleted messages, messages before my clear point, and chats I deleted from my list", async () => {
    const alice = await register("d_alice");
    const bob = await register("d_bob");
    const roomId = await makeGroup("skip", [alice]);
    const [deleted, old, kept] = await addMessages(roomId, alice.userId, ["walrus deleted", "walrus old", "walrus kept"]);
    await db.update(messages).set({ content: "", deletedAt: new Date() }).where(eq(messages.id, deleted!));
    // I "cleared the chat" at `old`: it and everything before it is no longer mine to see.
    await db
      .update(roomMembers)
      .set({ clearedBeforeId: old! })
      .where(and(eq(roomMembers.roomId, roomId), eq(roomMembers.userId, alice.userId)));
    expect((await search(alice, "walrus")).hits.map((h) => h.messageId)).toEqual([kept]);

    // A DM that I deleted from my list is not searchable (but Bob can still search it).
    const dm = await app.inject({ method: "POST", url: "/dms", payload: { username: bob.username }, cookies: { token: alice.token } });
    const dmId = (dm.json() as { room: { id: string } }).room.id;
    await addMessages(dmId, bob.userId, ["narwhal from bob"]);
    const hit = (await search(alice, "narwhal")).hits;
    expect(hit).toHaveLength(1);
    expect(hit[0]).toMatchObject({ roomType: "direct", otherUsername: bob.username });
    await app.inject({ method: "POST", url: `/rooms/${dmId}/hide`, payload: {}, cookies: { token: alice.token } });
    expect((await search(alice, "narwhal")).hits).toHaveLength(0);
    expect((await search(bob, "narwhal")).hits).toHaveLength(1);
  });

  it("needs login and a query of at least 2 characters", async () => {
    const alice = await register("v_alice");
    expect((await search(null, "hello")).status).toBe(401);
    expect((await search(alice, "a")).status).toBe(400);
    expect((await search(alice, "   ")).status).toBe(400);
  });
});

describe("GET /rooms lastMessage (the preview under a chat's name)", () => {
  type RoomRow = { id: string; lastMessage: null | { content: string; username: string; deleted: boolean } };
  const listRooms = async (p: Person) => ((await get(p, "/rooms")).json() as { rooms: RoomRow[] }).rooms;

  it("shows the newest message, hides deleted text, and respects my clear point", async () => {
    const alice = await register("lm_alice");
    const quiet = await makeGroup("lm_quiet", [alice]);
    const busy = await makeGroup("lm_busy", [alice]);
    const ids = await addMessages(busy, alice.userId, ["first", "second", "third"]);

    let rows = await listRooms(alice);
    expect(rows.find((r) => r.id === quiet)?.lastMessage).toBeNull();
    expect(rows.find((r) => r.id === busy)?.lastMessage).toMatchObject({ content: "third", username: alice.username, deleted: false });

    // Delete the newest: the preview keeps its place but shows no text.
    await db.update(messages).set({ content: "", deletedAt: new Date() }).where(eq(messages.id, ids[2]!));
    rows = await listRooms(alice);
    expect(rows.find((r) => r.id === busy)?.lastMessage).toMatchObject({ content: "", deleted: true });

    // Clear everything: nothing to preview any more.
    await db
      .update(roomMembers)
      .set({ clearedBeforeId: ids[2]! })
      .where(and(eq(roomMembers.roomId, busy), eq(roomMembers.userId, alice.userId)));
    rows = await listRooms(alice);
    expect(rows.find((r) => r.id === busy)?.lastMessage).toBeNull();
  });
});
