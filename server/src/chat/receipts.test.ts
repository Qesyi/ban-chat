import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, inArray, like } from "drizzle-orm";
import { buildApp } from "../app.js";
import { db, pool } from "../db/client.js";
import { roomMembers, rooms, users } from "../db/schema.js";
import { saveMessage } from "./service.js";

// Its own email domain and room-name prefix, so parallel test files never touch our data.
const TEST_DOMAIN = "@receipts.vitest.invalid";
const run = randomBytes(4).toString("hex");
const NAME_PREFIX = `vitest_rc_${run}`;
const app = buildApp();

async function register(name: string) {
  const username = `rc_${name}_${run}`;
  const res = await app.inject({
    method: "POST",
    url: "/auth/register",
    payload: { username, email: `${name}_${run}${TEST_DOMAIN}`, password: "correcthorse1" },
  });
  const token = res.cookies.find((c) => c.name === "token")?.value ?? "";
  return { username, token, id: res.json().user.id as string };
}

type Person = Awaited<ReturnType<typeof register>>;
type RoomView = {
  id: string;
  unreadCount: number;
  otherDeliveredUpTo: number | null;
  otherReadUpTo: number | null;
};

const post = (who: Person, url: string, payload: object) =>
  app.inject({ method: "POST", url, payload, cookies: { token: who.token } });
const view = async (who: Person, roomId: string) => {
  const res = await app.inject({ method: "GET", url: "/rooms", cookies: { token: who.token } });
  return (res.json().rooms as RoomView[]).find((r) => r.id === roomId);
};
const say = (roomId: string, who: Person, content = "hi") =>
  saveMessage({ roomId, userId: who.id, username: who.username, content });

async function openDm(a: Person, b: Person) {
  const dm = await post(a, "/dms", { username: b.username });
  expect(dm.statusCode).toBe(201);
  return dm.json().room.id as string;
}

const cleanup = async () => {
  const dms = await db
    .select({ id: rooms.id })
    .from(rooms)
    .innerJoin(roomMembers, eq(roomMembers.roomId, rooms.id))
    .innerJoin(users, eq(users.id, roomMembers.userId))
    .where(and(eq(rooms.type, "direct"), like(users.email, `%${TEST_DOMAIN}`)));
  if (dms.length > 0) await db.delete(rooms).where(inArray(rooms.id, dms.map((r) => r.id)));
  await db.delete(rooms).where(like(rooms.name, `${NAME_PREFIX}%`));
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

describe("delivered and read markers (the ticks)", () => {
  it("shows the sender how far the other person has received and read, and read implies received", async () => {
    const ann = await register("tick_ann");
    const ben = await register("tick_ben");
    const roomId = await openDm(ann, ben);
    const m1 = await say(roomId, ann, "one");
    const m2 = await say(roomId, ann, "two");

    expect(await view(ann, roomId)).toMatchObject({ otherDeliveredUpTo: 0, otherReadUpTo: 0 });

    // Ben's device receives the first message.
    expect((await post(ben, `/rooms/${roomId}/receipts`, { delivered: m1.id })).statusCode).toBe(204);
    expect(await view(ann, roomId)).toMatchObject({ otherDeliveredUpTo: m1.id, otherReadUpTo: 0 });

    // Ben reads up to the second: that also counts as received.
    expect((await post(ben, `/rooms/${roomId}/receipts`, { read: m2.id })).statusCode).toBe(204);
    expect(await view(ann, roomId)).toMatchObject({ otherDeliveredUpTo: m2.id, otherReadUpTo: m2.id });

    // Markers only move forward: a late, older report changes nothing.
    await post(ben, `/rooms/${roomId}/receipts`, { delivered: m1.id });
    expect(await view(ann, roomId)).toMatchObject({ otherDeliveredUpTo: m2.id, otherReadUpTo: m2.id });
  });

  it("'received' does not mark anything as read (the unread badge stays)", async () => {
    const ann = await register("rcv_ann");
    const ben = await register("rcv_ben");
    const roomId = await openDm(ann, ben);
    const m1 = await say(roomId, ann, "hey");

    await post(ben, `/rooms/${roomId}/receipts`, { delivered: m1.id });
    expect((await view(ben, roomId))?.unreadCount).toBe(1);
    await post(ben, `/rooms/${roomId}/receipts`, { read: m1.id });
    expect((await view(ben, roomId))?.unreadCount).toBe(0);
  });

  it("can't claim to have received messages that don't exist yet", async () => {
    const ann = await register("fut_ann");
    const ben = await register("fut_ben");
    const roomId = await openDm(ann, ben);
    const m1 = await say(roomId, ann, "now");

    await post(ben, `/rooms/${roomId}/receipts`, { delivered: Number.MAX_SAFE_INTEGER });
    expect(await view(ann, roomId)).toMatchObject({ otherDeliveredUpTo: m1.id });
    const m2 = await say(roomId, ann, "later"); // arrives AFTER the bogus claim
    expect((await view(ann, roomId))?.otherDeliveredUpTo).toBeLessThan(m2.id);
  });

  it("has no ticks in groups, and rejects a report that reports nothing", async () => {
    const ann = await register("grp_ann");
    const ben = await register("grp_ben");
    const made = await post(ann, "/rooms", { name: `${NAME_PREFIX}_group` });
    const roomId = made.json().room.id as string;
    await post(ann, `/rooms/${roomId}/members`, { username: ben.username });

    expect(await view(ann, roomId)).toMatchObject({ otherDeliveredUpTo: null, otherReadUpTo: null });
    expect((await post(ben, `/rooms/${roomId}/receipts`, {})).statusCode).toBe(400);
    expect((await post(ben, `/rooms/${roomId}/receipts`, { delivered: -1 })).statusCode).toBe(400);
  });
});
