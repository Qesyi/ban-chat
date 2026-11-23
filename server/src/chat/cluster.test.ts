import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { and, eq, inArray, like } from "drizzle-orm";
import { Redis } from "ioredis";
import type { WebSocket } from "ws";
import { buildApp } from "../app.js";
import { env } from "../config.js";
import { db, pool } from "../db/client.js";
import { roomMembers, rooms, users } from "../db/schema.js";

// Its own email domain + its own private room, so no other test file can interfere.
const TEST_DOMAIN = "@cluster.vitest.invalid";
const run = randomBytes(4).toString("hex");
const ROOM_NAME = `vitest_cluster_${run}`;

// Two apps in one process = two "servers" that share only Postgres and Redis.
const serverA = buildApp();
const serverB = buildApp();
const probe = new Redis(env.REDIS_URL); // a spy that can count Redis subscribers
const openSockets: WebSocket[] = [];

type App = ReturnType<typeof buildApp>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function connectTo(app: App, name: string) {
  const reg = await app.inject({
    method: "POST",
    url: "/auth/register",
    payload: { username: `c_${name}_${run}`, email: `${name}_${run}${TEST_DOMAIN}`, password: "correcthorse1" },
  });
  const token = reg.cookies.find((c) => c.name === "token")?.value ?? "";

  const inbox: any[] = [];
  let wake: (() => void) | undefined;
  const ws = await app.injectWS("/ws", { headers: { cookie: `token=${token}` } }, {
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
  const welcome = await next();
  return {
    inbox,
    next,
    token,
    username: `c_${name}_${run}`,
    userId: welcome.user.id as string,
    sendJson: (payload: unknown) => ws.send(JSON.stringify(payload)),
  };
}

async function makeRoom(name: string, userIds: string[]) {
  const [room] = await db.insert(rooms).values({ type: "group", name }).returning({ id: rooms.id });
  const roomId = room!.id;
  await db.insert(roomMembers).values(userIds.map((userId) => ({ roomId, userId })));
  return roomId;
}

async function join(client: Awaited<ReturnType<typeof connectTo>>, roomId: string) {
  client.sendJson({ type: "join", roomId });
  const joined = await client.next();
  expect(joined.type).toBe("joined");
}

// How many servers are listening on this room's Redis channel right now?
async function listeners(roomId: string) {
  const reply = (await probe.pubsub("NUMSUB", `test:room:${roomId}`)) as unknown[];
  return Number(reply[1]);
}

async function waitForListeners(roomId: string, expected: number) {
  for (let i = 0; i < 40; i++) {
    if ((await listeners(roomId)) === expected) return;
    await sleep(50);
  }
  expect(await listeners(roomId)).toBe(expected);
}

async function mailboxListeners(userId: string) {
  const reply = (await probe.pubsub("NUMSUB", `test:user:${userId}`)) as unknown[];
  return Number(reply[1]);
}

async function waitForMailboxListeners(userId: string, expected: number) {
  for (let i = 0; i < 40; i++) {
    if ((await mailboxListeners(userId)) === expected) return;
    await sleep(50);
  }
  expect(await mailboxListeners(userId)).toBe(expected);
}

const postAs = (app: App, token: string, url: string, payload: object) =>
  app.inject({ method: "POST", url, payload, cookies: { token } });

const cleanup = async () => {
  // DM rooms have no name, so find them through our test users before deleting the users.
  const dms = await db
    .select({ id: rooms.id })
    .from(rooms)
    .innerJoin(roomMembers, eq(roomMembers.roomId, rooms.id))
    .innerJoin(users, eq(users.id, roomMembers.userId))
    .where(and(eq(rooms.type, "direct"), like(users.email, `%${TEST_DOMAIN}`)));
  if (dms.length > 0) {
    await db.delete(rooms).where(inArray(rooms.id, dms.map((r) => r.id)));
  }
  await db.delete(users).where(like(users.email, `%${TEST_DOMAIN}`));
  await db.delete(rooms).where(eq(rooms.name, ROOM_NAME));
  await db.delete(rooms).where(like(rooms.name, `vitest_cluster_${run}%`));
};

beforeAll(async () => {
  await Promise.all([serverA.ready(), serverB.ready()]);
  await cleanup();
});

afterEach(() => {
  while (openSockets.length) openSockets.pop()?.terminate();
});

afterAll(async () => {
  await cleanup();
  probe.disconnect();
  await Promise.all([serverA.close(), serverB.close()]);
  await pool.end();
});

describe("two servers sharing Redis", () => {
  it("a message sent on server A reaches a user on server B, and the sender, exactly once", async () => {
    const alice = await connectTo(serverA, "alice");
    const bob = await connectTo(serverB, "bob");
    const roomId = await makeRoom(ROOM_NAME, [alice.userId, bob.userId]);
    await join(alice, roomId);
    await join(bob, roomId);

    alice.sendJson({ type: "send", roomId, content: "hello from A" });

    const atBob = await bob.next();
    const atAlice = await alice.next();
    expect(atBob.type).toBe("message");
    expect(atBob.message.content).toBe("hello from A");
    expect(atAlice.message.id).toBe(atBob.message.id); // the very same saved message

    await sleep(300); // a duplicate delivery would show up by now
    expect(alice.inbox).toHaveLength(0);
    expect(bob.inbox).toHaveLength(0);
  });

  it("works the other way round too (B to A)", async () => {
    const carol = await connectTo(serverA, "carol");
    const dave = await connectTo(serverB, "dave");
    const roomId = await makeRoom(`${ROOM_NAME}_2`, [carol.userId, dave.userId]);
    await join(carol, roomId);
    await join(dave, roomId);

    dave.sendJson({ type: "send", roomId, content: "hello from B" });

    const atCarol = await carol.next();
    const atDave = await dave.next();
    expect(atCarol.message.content).toBe("hello from B");
    expect(atDave.message.id).toBe(atCarol.message.id);

    await sleep(300);
    expect(carol.inbox).toHaveLength(0);
    expect(dave.inbox).toHaveLength(0);
  });

  it("a server listens to a room only while it has someone in it", async () => {
    const erin = await connectTo(serverA, "erin");
    const frank = await connectTo(serverB, "frank");
    const roomId = await makeRoom(`${ROOM_NAME}_3`, [erin.userId, frank.userId]);
    expect(await listeners(roomId)).toBe(0);

    await join(erin, roomId);
    await waitForListeners(roomId, 1); // only server A

    await join(frank, roomId);
    await waitForListeners(roomId, 2); // A and B

    // Frank's connection dies: server B's last local listener leaves, so B hangs up on Redis.
    for (const client of serverB.websocketServer.clients) client.terminate();
    await waitForListeners(roomId, 1);
  });
});

describe("personal mailboxes (live 'you were added' notes)", () => {
  it("tells a user on server B when someone on server A adds them to a group", async () => {
    const mia = await connectTo(serverA, "mia");
    const noah = await connectTo(serverB, "noah");

    const made = await postAs(serverA, mia.token, "/rooms", { name: `${ROOM_NAME}_mb1` });
    expect(made.statusCode).toBe(201);
    const roomId = made.json().room.id as string;
    // The creator's own OTHER tabs hear about it too.
    expect(await mia.next()).toEqual({ type: "room_added", roomId });

    const added = await postAs(serverA, mia.token, `/rooms/${roomId}/members`, { username: noah.username });
    expect(added.statusCode).toBe(201);
    expect(await noah.next()).toEqual({ type: "room_added", roomId });

    // Adding him AGAIN changes nothing, so it must not announce anything.
    const again = await postAs(serverA, mia.token, `/rooms/${roomId}/members`, { username: noah.username });
    expect(again.statusCode).toBe(200);
    await sleep(300);
    expect(noah.inbox).toHaveLength(0);
    expect(mia.inbox).toHaveLength(0);
  });

  it("tells both people (on different servers) when a DM is opened, but only the first time", async () => {
    const olga = await connectTo(serverA, "olga");
    const pete = await connectTo(serverB, "pete");

    const dm = await postAs(serverA, olga.token, "/dms", { username: pete.username });
    expect(dm.statusCode).toBe(201);
    const roomId = dm.json().room.id as string;
    expect(await pete.next()).toEqual({ type: "room_added", roomId });
    expect(await olga.next()).toEqual({ type: "room_added", roomId });

    const again = await postAs(serverA, olga.token, "/dms", { username: pete.username });
    expect(again.statusCode).toBe(200);
    await sleep(300);
    expect(olga.inbox).toHaveLength(0);
    expect(pete.inbox).toHaveLength(0);
  });

  it("a server listens to someone's mailbox only while they are connected to it", async () => {
    const quinn = await connectTo(serverB, "quinn");
    await waitForMailboxListeners(quinn.userId, 1); // open before "welcome" was even sent

    for (const client of serverB.websocketServer.clients) client.terminate();
    await waitForMailboxListeners(quinn.userId, 0);
  });
});

const deleteAs = (app: App, token: string, url: string) =>
  app.inject({ method: "DELETE", url, cookies: { token } });

describe("removing people from a group, live", () => {
  it("a removed person stops hearing the room at once, even on another server", async () => {
    const rita = await connectTo(serverA, "rita");
    const sam = await connectTo(serverB, "sam");

    const made = await postAs(serverA, rita.token, "/rooms", { name: `${ROOM_NAME}_rm1` });
    const roomId = made.json().room.id as string;
    await rita.next(); // her own "room_added"
    await postAs(serverA, rita.token, `/rooms/${roomId}/members`, { username: sam.username });
    await sam.next(); // his "room_added"
    await join(rita, roomId);
    await join(sam, roomId);
    await waitForListeners(roomId, 2); // both servers are listening

    const res = await deleteAs(serverA, rita.token, `/rooms/${roomId}/members/${sam.userId}`);
    expect(res.statusCode).toBe(204);
    expect(await sam.next()).toEqual({ type: "room_removed", roomId });
    await waitForListeners(roomId, 1); // server B has no one left in the room, so it hung up

    // The room goes on without him: he hears nothing...
    rita.sendJson({ type: "send", roomId, content: "still here?" });
    expect((await rita.next()).message.content).toBe("still here?");
    await sleep(300);
    expect(sam.inbox).toHaveLength(0);

    // ...and can't speak in it either.
    sam.sendJson({ type: "send", roomId, content: "let me back in" });
    expect(await sam.next()).toMatchObject({ type: "error", code: "not_a_member" });
  });

  it("the safety-net sweep cuts off a connection whose 'removed' note was lost", async () => {
    // A third server that sweeps every 100 ms (the real one does it every 60 s).
    const sweeper = buildApp({ membershipSweepMs: 100 });
    await sweeper.ready();
    try {
      const vera = await connectTo(serverA, "vera");
      const walt = await connectTo(sweeper, "walt");

      const made = await postAs(serverA, vera.token, "/rooms", { name: `${ROOM_NAME}_rm2` });
      const roomId = made.json().room.id as string;
      await vera.next();
      await postAs(serverA, vera.token, `/rooms/${roomId}/members`, { username: walt.username });
      await walt.next(); // "room_added"
      await join(vera, roomId);
      await join(walt, roomId);
      await waitForListeners(roomId, 2);

      // Simulate a LOST note: remove him straight in the database, skipping the endpoint.
      await db
        .delete(roomMembers)
        .where(and(eq(roomMembers.roomId, roomId), eq(roomMembers.userId, walt.userId)));

      expect(await walt.next()).toEqual({ type: "room_removed", roomId }); // told by the sweep
      await waitForListeners(roomId, 1);

      vera.sendJson({ type: "send", roomId, content: "anyone there?" });
      await vera.next();
      await sleep(300);
      expect(walt.inbox).toHaveLength(0);
    } finally {
      await sweeper.close();
    }
  });

  it("leaving tells your other tabs, and the creator cannot leave", async () => {
    const xena = await connectTo(serverA, "xena");
    const yuri = await connectTo(serverB, "yuri");

    const made = await postAs(serverA, xena.token, "/rooms", { name: `${ROOM_NAME}_rm3` });
    const roomId = made.json().room.id as string;
    await xena.next();
    await postAs(serverA, xena.token, `/rooms/${roomId}/members`, { username: yuri.username });
    await yuri.next();
    await join(yuri, roomId);

    const left = await deleteAs(serverB, yuri.token, `/rooms/${roomId}/members/${yuri.userId}`);
    expect(left.statusCode).toBe(204);
    expect(await yuri.next()).toEqual({ type: "room_removed", roomId });

    // With someone else in the room again, the owner still can't walk out.
    await postAs(serverA, xena.token, `/rooms/${roomId}/members`, { username: yuri.username });
    await yuri.next(); // "room_added" again
    const creatorLeaves = await deleteAs(serverA, xena.token, `/rooms/${roomId}/members/${xena.userId}`);
    expect(creatorLeaves.statusCode).toBe(409);
  });
});

const patchAs = (app: App, token: string, url: string, payload: object) =>
  app.inject({ method: "PATCH", url, payload, cookies: { token } });

describe("editing and deleting a group, live", () => {
  it("everyone hears about a rename, and a deleted group vanishes from everyone's screen", async () => {
    const zed = await connectTo(serverA, "zed");
    const amy = await connectTo(serverB, "amy");

    const made = await postAs(serverA, zed.token, "/rooms", { name: `${ROOM_NAME}_ed1` });
    const roomId = made.json().room.id as string;
    await zed.next(); // his own "room_added"
    await postAs(serverA, zed.token, `/rooms/${roomId}/members`, { username: amy.username });
    await amy.next(); // her "room_added"
    await join(zed, roomId);
    await join(amy, roomId);
    await waitForListeners(roomId, 2);

    const renamed = await patchAs(serverA, zed.token, `/rooms/${roomId}`, { name: `${ROOM_NAME}_ed1b` });
    expect(renamed.statusCode).toBe(200);
    expect(await amy.next()).toEqual({ type: "room_updated", roomId });
    expect(await zed.next()).toEqual({ type: "room_updated", roomId }); // his other tabs too

    const gone = await deleteAs(serverA, zed.token, `/rooms/${roomId}`);
    expect(gone.statusCode).toBe(204);
    expect(await amy.next()).toEqual({ type: "room_removed", roomId });
    expect(await zed.next()).toEqual({ type: "room_removed", roomId });
    await waitForListeners(roomId, 0); // both servers hung up on the dead room
  });

  it("an edit and a delete reach everyone in the room, even on another server", async () => {
    const nora = await connectTo(serverA, "nora");
    const omar = await connectTo(serverB, "omar");

    const made = await postAs(serverA, nora.token, "/rooms", { name: `${ROOM_NAME}_me1` });
    const roomId = made.json().room.id as string;
    await nora.next(); // "room_added"
    await postAs(serverA, nora.token, `/rooms/${roomId}/members`, { username: omar.username });
    await omar.next();
    await join(nora, roomId);
    await join(omar, roomId);
    await waitForListeners(roomId, 2);

    nora.sendJson({ type: "send", roomId, content: "frist post" });
    const sent = (await nora.next()).message as { id: number };
    await omar.next(); // the original message
    const url = `/rooms/${roomId}/messages/${sent.id}`;

    const edited = await patchAs(serverA, nora.token, url, { content: "first post" });
    expect(edited.statusCode).toBe(200);
    for (const person of [nora, omar]) {
      const note = await person.next();
      expect(note.type).toBe("message_updated");
      expect(note.message).toMatchObject({ id: sent.id, content: "first post", deletedAt: null });
      expect(note.message.editedAt).not.toBeNull();
    }

    const gone = await deleteAs(serverB, nora.token, url);
    expect(gone.statusCode).toBe(204);
    for (const person of [nora, omar]) {
      const note = await person.next();
      expect(note.type).toBe("message_updated");
      expect(note.message).toMatchObject({ id: sent.id, content: "" });
      expect(note.message.deletedAt).not.toBeNull();
    }
  });

  it("reading a chat clears the badge on my other tabs, and nobody else hears about it", async () => {
    const pia = await connectTo(serverA, "pia");
    const quin = await connectTo(serverB, "quin");

    const made = await postAs(serverA, pia.token, "/rooms", { name: `${ROOM_NAME}_rd1` });
    const roomId = made.json().room.id as string;
    await pia.next(); // "room_added"
    await postAs(serverA, pia.token, `/rooms/${roomId}/members`, { username: quin.username });
    await quin.next();

    const res = await postAs(serverA, pia.token, `/rooms/${roomId}/receipts`, { read: 0 });
    expect(res.statusCode).toBe(204);
    expect(await pia.next()).toEqual({ type: "room_read", roomId });
    await sleep(300);
    expect(quin.inbox).toHaveLength(0);
  });

  it("ticks: a DM receipt reaches both people live, and only a READ clears badges on my other tabs", async () => {
    const rhea = await connectTo(serverA, "rhea");
    const stan = await connectTo(serverB, "stan");

    const dm = await postAs(serverA, rhea.token, "/dms", { username: stan.username });
    const roomId = dm.json().room.id as string;
    await rhea.next(); // "room_added" for both
    await stan.next();
    await join(rhea, roomId);
    await join(stan, roomId);
    await waitForListeners(roomId, 2);

    rhea.sendJson({ type: "send", roomId, content: "hello?" });
    const sent = (await rhea.next()).message as { id: number };
    await stan.next(); // the message itself

    // Stan's device receives it: both people hear the receipt. His other tabs hear NOTHING (no badge change).
    const got = await postAs(serverB, stan.token, `/rooms/${roomId}/receipts`, { delivered: sent.id });
    expect(got.statusCode).toBe(204);
    const receipt = { type: "receipt", roomId, userId: stan.userId, deliveredUpTo: sent.id, readUpTo: 0 };
    expect(await rhea.next()).toEqual(receipt);
    expect(await stan.next()).toEqual(receipt);
    await sleep(300);
    expect(rhea.inbox).toHaveLength(0);
    expect(stan.inbox).toHaveLength(0);

    // Repeating it changes nothing, so it says nothing.
    await postAs(serverB, stan.token, `/rooms/${roomId}/receipts`, { delivered: sent.id });
    await sleep(300);
    expect(rhea.inbox).toHaveLength(0);

    // Now he READS it: Rhea sees the blue ticks; Stan's other tabs are told to clear the badge.
    await postAs(serverB, stan.token, `/rooms/${roomId}/receipts`, { read: sent.id });
    expect(await rhea.next()).toEqual({ ...receipt, readUpTo: sent.id });
    const stanHeard = [await stan.next(), await stan.next()].map((m) => m.type).sort();
    expect(stanHeard).toEqual(["receipt", "room_read"]);
  });

  it("a reply, its @-mention and a reaction all reach everyone live, even on another server", async () => {
    const uma = await connectTo(serverA, "uma");
    const vic = await connectTo(serverB, "vic");

    const made = await postAs(serverA, uma.token, "/rooms", { name: `${ROOM_NAME}_sc1` });
    const roomId = made.json().room.id as string;
    await uma.next(); // "room_added"
    await postAs(serverA, uma.token, `/rooms/${roomId}/members`, { username: vic.username });
    await vic.next();
    await join(uma, roomId);
    await join(vic, roomId);
    await waitForListeners(roomId, 2);

    uma.sendJson({ type: "send", roomId, content: "who is coming?" });
    const first = (await uma.next()).message as { id: number };
    await vic.next();

    // A reply that also mentions Uma.
    vic.sendJson({ type: "send", roomId, content: `me! @${uma.username}`, replyTo: first.id });
    for (const person of [uma, vic]) {
      const note = await person.next();
      expect(note.message.replyTo).toMatchObject({ id: first.id, content: "who is coming?", deleted: false });
      expect(note.message.mentions).toEqual([uma.username]);
    }

    // A reply to something that does not exist is refused, and nothing is posted.
    vic.sendJson({ type: "send", roomId, content: "ghost", replyTo: first.id + 999999 });
    expect(await vic.next()).toMatchObject({ type: "error", code: "bad_reply" });

    // A reaction goes out as an updated message.
    const res = await serverB.inject({
      method: "PUT",
      url: `/rooms/${roomId}/messages/${first.id}/reaction`,
      payload: { emoji: "👍" },
      cookies: { token: vic.token },
    });
    expect(res.statusCode).toBe(200);
    for (const person of [uma, vic]) {
      const note = await person.next();
      expect(note.type).toBe("message_updated");
      expect(note.message.reactions).toEqual([{ emoji: "👍", users: [vic.userId] }]);
    }
    await sleep(300);
    expect(uma.inbox).toHaveLength(0);
    expect(vic.inbox).toHaveLength(0);
  });

  it("deleting a DM from my list cuts me off from it, and a new message from the other person brings it back", async () => {
    const cleo = await connectTo(serverA, "cleo");
    const dax = await connectTo(serverB, "dax");

    const dm = await postAs(serverA, cleo.token, "/dms", { username: dax.username });
    const roomId = dm.json().room.id as string;
    await cleo.next(); // "room_added" for both
    await dax.next();
    await join(cleo, roomId);
    await join(dax, roomId);
    await waitForListeners(roomId, 2);

    const hidden = await postAs(serverA, cleo.token, `/rooms/${roomId}/hide`, {});
    expect(hidden.statusCode).toBe(204);
    expect(await cleo.next()).toEqual({ type: "room_hidden", roomId });
    await waitForListeners(roomId, 1); // only dax's server is still listening
    await sleep(200);
    expect(dax.inbox).toHaveLength(0); // dax was not told anything

    dax.sendJson({ type: "send", roomId, content: "you there?" });
    expect((await dax.next()).message.content).toBe("you there?");
    expect(await cleo.next()).toEqual({ type: "room_added", roomId }); // the chat comes back
    await sleep(300);
    expect(cleo.inbox).toHaveLength(0); // she did NOT get the message live: she re-joins and reads it
  });
});
