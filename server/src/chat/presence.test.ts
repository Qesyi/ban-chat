import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { and, eq, inArray, like } from "drizzle-orm";
import type { WebSocket } from "ws";
import { buildApp } from "../app.js";
import { db, pool } from "../db/client.js";
import { roomMembers, rooms, users } from "../db/schema.js";

// Typing indicators, online status and last seen. Own email domain so other files can't interfere.
const TEST_DOMAIN = "@presence.vitest.invalid";
const run = randomBytes(4).toString("hex");

// Two apps = two "servers" sharing only Postgres and Redis: presence must work across them.
const serverA = buildApp();
const serverB = buildApp();
type App = ReturnType<typeof buildApp>;
const openSockets: WebSocket[] = [];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function register(app: App, name: string) {
  const username = `p_${name}_${run}`;
  const reg = await app.inject({
    method: "POST",
    url: "/auth/register",
    payload: { username, email: `${name}_${run}${TEST_DOMAIN}`, password: "correcthorse1" },
  });
  const token = reg.cookies.find((c) => c.name === "token")?.value ?? "";
  const userId = (reg.json() as { user: { id: string } }).user.id;
  return { app, token, username, userId };
}
type Person = Awaited<ReturnType<typeof register>>;

// Open one WebSocket tab for this person. Resolves after the server said "welcome".
async function openTab(person: Person) {
  const inbox: any[] = [];
  const ws = await person.app.injectWS("/ws", { headers: { cookie: `token=${person.token}` } }, {
    onInit: (socket) => socket.on("message", (data) => inbox.push(JSON.parse(data.toString()))),
  });
  openSockets.push(ws);
  for (let i = 0; i < 100 && !inbox.some((m) => m.type === "welcome"); i++) await sleep(20);
  expect(inbox.some((m) => m.type === "welcome")).toBe(true);

  return {
    ws,
    inbox,
    sendJson: (payload: unknown) => ws.send(JSON.stringify(payload)),
    // Wait for a message matching the test (default 3 s); returns it, or undefined.
    waitFor: async (pred: (m: any) => boolean, ms = 3000) => {
      for (let i = 0; i < ms / 25; i++) {
        const hit = inbox.find(pred);
        if (hit) return hit;
        await sleep(25);
      }
      return undefined;
    },
  };
}
type Tab = Awaited<ReturnType<typeof openTab>>;

const isPresenceOf = (userId: string) => (m: any) => m.type === "presence" && m.userId === userId;

async function makeDm(a: Person, b: Person) {
  const res = await a.app.inject({
    method: "POST",
    url: "/dms",
    payload: { username: b.username },
    cookies: { token: a.token },
  });
  expect(res.statusCode).toBe(201);
  return (res.json() as { room: { id: string } }).room.id;
}

async function makeGroup(members: Person[]) {
  const [room] = await db
    .insert(rooms)
    .values({ type: "group", name: `vitest_presence_${run}` })
    .returning({ id: rooms.id });
  await db.insert(roomMembers).values(members.map((m) => ({ roomId: room!.id, userId: m.userId })));
  return room!.id;
}

async function joinRoom(tab: Tab, roomId: string) {
  tab.sendJson({ type: "join", roomId });
  expect(await tab.waitFor((m) => m.type === "joined" && m.roomId === roomId)).toBeDefined();
}

const getRooms = async (p: Person) =>
  ((await p.app.inject({ method: "GET", url: "/rooms", cookies: { token: p.token } })).json() as { rooms: any[] })
    .rooms;

const cleanup = async () => {
  const dms = await db
    .select({ id: rooms.id })
    .from(rooms)
    .innerJoin(roomMembers, eq(roomMembers.roomId, rooms.id))
    .innerJoin(users, eq(users.id, roomMembers.userId))
    .where(and(eq(rooms.type, "direct"), like(users.email, `%${TEST_DOMAIN}`)));
  if (dms.length > 0) await db.delete(rooms).where(inArray(rooms.id, dms.map((r) => r.id)));
  await db.delete(users).where(like(users.email, `%${TEST_DOMAIN}`));
  await db.delete(rooms).where(like(rooms.name, `vitest_presence_${run}%`));
};

beforeAll(async () => {
  await Promise.all([serverA.ready(), serverB.ready()]);
  await cleanup();
});

afterEach(async () => {
  while (openSockets.length) openSockets.pop()?.terminate();
  await sleep(150); // let the "went offline" bookkeeping finish before the next test
});

afterAll(async () => {
  await sleep(300);
  await cleanup();
  await Promise.all([serverA.close(), serverB.close()]);
  await pool.end();
});

describe("typing indicator", () => {
  it("reaches the other members (across servers) and never anyone outside the room", async () => {
    const alice = await register(serverA, "t_alice");
    const bob = await register(serverB, "t_bob");
    const eve = await register(serverB, "t_eve"); // not in the room
    const roomId = await makeGroup([alice, bob]);
    const a = await openTab(alice);
    const b = await openTab(bob);
    const e = await openTab(eve);
    await joinRoom(a, roomId);
    await joinRoom(b, roomId);

    a.sendJson({ type: "typing", roomId });
    const note = await b.waitFor((m) => m.type === "typing");
    expect(note).toEqual({ type: "typing", roomId, userId: alice.userId, username: alice.username });

    await sleep(300);
    expect(e.inbox.some((m) => m.type === "typing")).toBe(false);
  });

  it("is dropped silently when the sender is not a member", async () => {
    const alice = await register(serverA, "n_alice");
    const bob = await register(serverA, "n_bob");
    const eve = await register(serverA, "n_eve");
    const roomId = await makeGroup([alice, bob]);
    const b = await openTab(bob);
    await joinRoom(b, roomId);
    const e = await openTab(eve);

    e.sendJson({ type: "typing", roomId });
    await sleep(400);
    expect(b.inbox.some((m) => m.type === "typing")).toBe(false);
    expect(e.inbox.some((m) => m.type === "error")).toBe(false); // and no error: it is just a hint
  });

  it("is throttled: a burst of typing notes becomes one", async () => {
    const alice = await register(serverA, "f_alice");
    const bob = await register(serverA, "f_bob");
    const roomId = await makeGroup([alice, bob]);
    const a = await openTab(alice);
    const b = await openTab(bob);
    await joinRoom(a, roomId);
    await joinRoom(b, roomId);

    for (let i = 0; i < 5; i++) a.sendJson({ type: "typing", roomId });
    await sleep(600);
    expect(b.inbox.filter((m) => m.type === "typing")).toHaveLength(1);
  });
});

describe("online and last seen", () => {
  it("a DM partner hears 'online' when you connect and 'last seen' when you leave (across servers)", async () => {
    const alice = await register(serverA, "o_alice");
    const bob = await register(serverB, "o_bob");
    await makeDm(alice, bob);
    const a = await openTab(alice);

    const bobTab = await openTab(bob);
    const online = await a.waitFor(isPresenceOf(bob.userId));
    expect(online).toEqual({ type: "presence", userId: bob.userId, online: true, lastSeen: null });

    // GET /rooms agrees (that is what a fresh page load sees).
    const dm = (await getRooms(alice)).find((r) => r.type === "direct");
    expect(dm.otherOnline).toBe(true);
    expect(dm.otherLastSeen).toBeNull();
    expect(dm.otherUserId).toBe(bob.userId);

    a.inbox.length = 0;
    bobTab.ws.terminate();
    const offline = await a.waitFor((m) => isPresenceOf(bob.userId)(m) && m.online === false);
    expect(offline).toBeDefined();
    expect(typeof offline.lastSeen).toBe("string");
    expect(Number.isNaN(Date.parse(offline.lastSeen))).toBe(false);

    const after = (await getRooms(alice)).find((r) => r.type === "direct");
    expect(after.otherOnline).toBe(false);
    expect(typeof after.otherLastSeen).toBe("string");
  });

  it("two tabs: closing one does not make you offline, closing the last one does", async () => {
    const alice = await register(serverA, "m_alice");
    const bob = await register(serverB, "m_bob");
    await makeDm(alice, bob);
    const a = await openTab(alice);

    const tab1 = await openTab(bob);
    expect(await a.waitFor(isPresenceOf(bob.userId))).toBeDefined();
    a.inbox.length = 0;

    const tab2 = await openTab(bob); // already online: no new "online" news
    await sleep(400);
    expect(a.inbox.some(isPresenceOf(bob.userId))).toBe(false);

    tab1.ws.terminate(); // one tab left: still online
    await sleep(500);
    expect(a.inbox.some(isPresenceOf(bob.userId))).toBe(false);
    expect((await getRooms(alice)).find((r) => r.type === "direct").otherOnline).toBe(true);

    tab2.ws.terminate();
    expect(await a.waitFor((m) => isPresenceOf(bob.userId)(m) && m.online === false)).toBeDefined();
  });

  it("people you have no DM with hear nothing about you", async () => {
    const alice = await register(serverA, "x_alice");
    const bob = await register(serverA, "x_bob");
    const roomId = await makeGroup([alice, bob]); // same group, but NO dm
    const a = await openTab(alice);
    await joinRoom(a, roomId);

    await openTab(bob);
    await sleep(500);
    expect(a.inbox.some((m) => m.type === "presence")).toBe(false);
  });

  it("the privacy switch hides you (and hides them from you)", async () => {
    const alice = await register(serverA, "h_alice");
    const bob = await register(serverB, "h_bob");
    await makeDm(alice, bob);
    const a = await openTab(alice);
    await openTab(bob);
    expect(await a.waitFor(isPresenceOf(bob.userId))).toBeDefined();
    a.inbox.length = 0;

    // Bob turns the switch off: Alice is told he is "gone" with no last seen.
    const patched = await serverB.inject({
      method: "PATCH",
      url: "/auth/me",
      payload: { showPresence: false },
      cookies: { token: bob.token },
    });
    expect(patched.statusCode).toBe(200);
    expect((patched.json() as { user: { showPresence: boolean } }).user.showPresence).toBe(false);
    const hidden = await a.waitFor(isPresenceOf(bob.userId));
    expect(hidden).toEqual({ type: "presence", userId: bob.userId, online: false, lastSeen: null });

    // A page load shows nothing for Bob...
    const dm = (await getRooms(alice)).find((r) => r.type === "direct");
    expect(dm.otherOnline).toBeNull();
    expect(dm.otherLastSeen).toBeNull();
    // ...and Bob (switch off) doesn't see Alice's status either.
    const bobsView = (await getRooms(bob)).find((r) => r.type === "direct");
    expect(bobsView.otherOnline).toBeNull();

    // Turning it back on while connected: Alice hears "online" again.
    a.inbox.length = 0;
    await serverB.inject({ method: "PATCH", url: "/auth/me", payload: { showPresence: true }, cookies: { token: bob.token } });
    const back = await a.waitFor(isPresenceOf(bob.userId));
    expect(back.online).toBe(true);
  });
});

describe("PATCH /auth/me", () => {
  it("rejects an empty update and can change 'about' and the switch independently", async () => {
    const alice = await register(serverA, "u_alice");
    const patch = (payload: object) =>
      serverA.inject({ method: "PATCH", url: "/auth/me", payload, cookies: { token: alice.token } });

    expect((await patch({})).statusCode).toBe(400);

    const aboutOnly = (await patch({ about: "hello" })).json() as { user: { about: string; showPresence: boolean } };
    expect(aboutOnly.user.about).toBe("hello");
    expect(aboutOnly.user.showPresence).toBe(true); // untouched

    const switchOnly = (await patch({ showPresence: false })).json() as { user: { about: string; showPresence: boolean } };
    expect(switchOnly.user.showPresence).toBe(false);
    expect(switchOnly.user.about).toBe("hello"); // untouched
  });
});
