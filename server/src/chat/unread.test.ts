import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, like } from "drizzle-orm";
import { buildApp } from "../app.js";
import { db, pool } from "../db/client.js";
import { messages, rooms, users } from "../db/schema.js";
import { saveMessage } from "./service.js";

// Its own email domain and room-name prefix, so parallel test files never touch our data.
const TEST_DOMAIN = "@unread.vitest.invalid";
const run = randomBytes(4).toString("hex");
const NAME_PREFIX = `vitest_ur_${run}`;
const app = buildApp();

async function register(name: string) {
  const username = `ur_${name}_${run}`;
  const res = await app.inject({
    method: "POST",
    url: "/auth/register",
    payload: { username, email: `${name}_${run}${TEST_DOMAIN}`, password: "correcthorse1" },
  });
  const token = res.cookies.find((c) => c.name === "token")?.value ?? "";
  return { username, token, id: res.json().user.id as string };
}

type Person = Awaited<ReturnType<typeof register>>;

const post = (who: Person, url: string, payload: object) =>
  app.inject({ method: "POST", url, payload, cookies: { token: who.token } });

// A group with `owner` and `guest`.
async function makeGroup(owner: Person, guest: Person, suffix: string) {
  const made = await post(owner, "/rooms", { name: `${NAME_PREFIX}_${suffix}` });
  const roomId = made.json().room.id as string;
  await post(owner, `/rooms/${roomId}/members`, { username: guest.username });
  return roomId;
}

const say = (roomId: string, who: Person, content = "hi") =>
  saveMessage({ roomId, userId: who.id, username: who.username, content });

const unreadFor = async (who: Person, roomId: string) => {
  const res = await app.inject({ method: "GET", url: "/rooms", cookies: { token: who.token } });
  const room = (res.json().rooms as { id: string; unreadCount: number }[]).find((r) => r.id === roomId);
  return room?.unreadCount;
};

const read = (who: Person, roomId: string, upTo: number) => post(who, `/rooms/${roomId}/receipts`, { read: upTo });

const cleanup = async () => {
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

describe("unread counts and the read bookmark", () => {
  it("counts other people's messages only, and reading moves the bookmark forward", async () => {
    const ann = await register("cnt_ann");
    const ben = await register("cnt_ben");
    const roomId = await makeGroup(ann, ben, "count1");

    const m1 = await say(roomId, ben, "one");
    const m2 = await say(roomId, ben, "two");
    await say(roomId, ben, "three");
    await say(roomId, ann, "my own"); // my own messages are never "unread"

    expect(await unreadFor(ann, roomId)).toBe(3);
    expect(await unreadFor(ben, roomId)).toBe(1); // Ann's message, from Ben's point of view

    expect((await read(ann, roomId, m2.id)).statusCode).toBe(204);
    expect(await unreadFor(ann, roomId)).toBe(1);

    // An older (late) report can't move the bookmark backwards.
    expect((await read(ann, roomId, m1.id)).statusCode).toBe(204);
    expect(await unreadFor(ann, roomId)).toBe(1);
  });

  it("does not count deleted messages", async () => {
    const ann = await register("del_ann");
    const ben = await register("del_ben");
    const roomId = await makeGroup(ann, ben, "count2");
    const m1 = await say(roomId, ben, "oops");
    await say(roomId, ben, "fine");
    await db.update(messages).set({ content: "", deletedAt: new Date() }).where(eq(messages.id, m1.id));
    expect(await unreadFor(ann, roomId)).toBe(1);
  });

  it("can't be tricked into marking FUTURE messages as read", async () => {
    const ann = await register("fut_ann");
    const ben = await register("fut_ben");
    const roomId = await makeGroup(ann, ben, "count3");
    await say(roomId, ben, "now");

    expect((await read(ann, roomId, Number.MAX_SAFE_INTEGER)).statusCode).toBe(204);
    expect(await unreadFor(ann, roomId)).toBe(0);

    await say(roomId, ben, "later"); // arrives AFTER the bogus claim
    expect(await unreadFor(ann, roomId)).toBe(1);
  });

  it("rejects bad input, and answers outsiders with 404", async () => {
    const ann = await register("bad_ann");
    const ben = await register("bad_ben");
    const eve = await register("bad_eve");
    const roomId = await makeGroup(ann, ben, "count4");

    expect((await read(eve, roomId, 1)).statusCode).toBe(404);
    expect((await post(ann, `/rooms/${roomId}/receipts`, {})).statusCode).toBe(400);
    expect((await post(ann, `/rooms/${roomId}/receipts`, { read: -1 })).statusCode).toBe(400);
    expect((await post(ann, `/rooms/${roomId}/receipts`, { read: 1.5 })).statusCode).toBe(400);
    expect((await post(ann, `/rooms/${roomId}/receipts`, { read: "5" })).statusCode).toBe(400);
    expect((await post(ann, "/rooms/not-a-uuid/receipts", { read: 1 })).statusCode).toBe(400);
  });
});
