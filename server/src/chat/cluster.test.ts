import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { eq, like } from "drizzle-orm";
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

const cleanup = async () => {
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
