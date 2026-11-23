import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, like } from "drizzle-orm";
import { buildApp } from "../app.js";
import { db, pool } from "../db/client.js";
import { messageReactions, rooms, users } from "../db/schema.js";
import { REACTION_EMOJIS } from "./reactions.js";
import { recentMessages, replyTargetExists, resolveMentions, saveMessage } from "./service.js";

// Its own email domain and room-name prefix, so parallel test files never touch our data.
const TEST_DOMAIN = "@social.vitest.invalid";
const run = randomBytes(4).toString("hex");
const NAME_PREFIX = `vitest_so_${run}`;
const app = buildApp();

async function register(name: string) {
  const username = `so_${name}_${run}`;
  const res = await app.inject({
    method: "POST",
    url: "/auth/register",
    payload: { username, email: `${name}_${run}${TEST_DOMAIN}`, password: "correcthorse1" },
  });
  const token = res.cookies.find((c) => c.name === "token")?.value ?? "";
  return { username, token, id: res.json().user.id as string };
}

type Person = Awaited<ReturnType<typeof register>>;

const call = (method: "POST" | "PUT" | "PATCH" | "DELETE", who: Person, url: string, payload?: object) =>
  app.inject({ method, url, payload, cookies: { token: who.token } });

async function makeGroup(owner: Person, suffix: string, guests: Person[] = []) {
  const made = await call("POST", owner, "/rooms", { name: `${NAME_PREFIX}_${suffix}` });
  const roomId = made.json().room.id as string;
  for (const guest of guests) await call("POST", owner, `/rooms/${roomId}/members`, { username: guest.username });
  return roomId;
}

const say = (roomId: string, who: Person, content: string, replyToId?: number) =>
  saveMessage({ roomId, userId: who.id, username: who.username, content, replyToId });
const history = (roomId: string, who: Person) => recentMessages(roomId, who.id);
const react = (who: Person, roomId: string, messageId: number, emoji: string) =>
  call("PUT", who, `/rooms/${roomId}/messages/${messageId}/reaction`, { emoji });
const unreact = (who: Person, roomId: string, messageId: number) =>
  call("DELETE", who, `/rooms/${roomId}/messages/${messageId}/reaction`);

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

describe("replies", () => {
  it("carry a short preview of the original, which notices when the original is deleted", async () => {
    const ann = await register("rp_ann");
    const ben = await register("rp_ben");
    const roomId = await makeGroup(ann, "reply1", [ben]);
    const original = await say(roomId, ann, "x".repeat(150));

    const reply = await say(roomId, ben, "agreed", original.id);
    expect(reply.replyTo).toMatchObject({ id: original.id, username: ann.username, deleted: false });
    expect(reply.replyTo?.content).toHaveLength(100); // preview only, not the whole text

    expect((await history(roomId, ann)).find((m) => m.id === reply.id)?.replyTo?.id).toBe(original.id);

    expect((await call("DELETE", ann, `/rooms/${roomId}/messages/${original.id}`)).statusCode).toBe(204);
    const after = (await history(roomId, ben)).find((m) => m.id === reply.id);
    expect(after?.replyTo).toMatchObject({ id: original.id, content: "", deleted: true });
  });

  it("may only point at a message of the SAME room", async () => {
    const ann = await register("rp2_ann");
    const roomA = await makeGroup(ann, "reply2a");
    const roomB = await makeGroup(ann, "reply2b");
    const inA = await say(roomA, ann, "in room A");

    expect(await replyTargetExists(roomA, inA.id)).toBe(true);
    expect(await replyTargetExists(roomB, inA.id)).toBe(false);
    expect(await replyTargetExists(roomA, inA.id + 999999)).toBe(false);
  });
});

describe("mentions", () => {
  it("count only real members of the room, ignoring strangers, typos and e-mail addresses", async () => {
    const ann = await register("mn_ann");
    const ben = await register("mn_ben");
    const cat = await register("mn_cat");
    const dan = await register("mn_dan"); // registered, but NOT in the room
    const roomId = await makeGroup(ann, "mention1", [ben, cat]);

    const content = `hey @${ben.username} and @${dan.username} @nobody_here mail${cat.username}@x.com @${cat.username.toUpperCase()}`;
    expect(await resolveMentions(roomId, content)).toEqual([ben.username, cat.username].sort());
    expect(await resolveMentions(roomId, "no mentions here")).toEqual([]);

    const saved = await say(roomId, ann, `ping @${ben.username}`);
    expect(saved.mentions).toEqual([ben.username]);
    expect((await history(roomId, cat)).find((m) => m.id === saved.id)?.mentions).toEqual([ben.username]);
  });

  it("are worked out again when the message is edited, and cleared when it is deleted", async () => {
    const ann = await register("mn2_ann");
    const ben = await register("mn2_ben");
    const cat = await register("mn2_cat");
    const roomId = await makeGroup(ann, "mention2", [ben, cat]);
    const saved = await say(roomId, ann, `hi @${ben.username}`);
    const url = `/rooms/${roomId}/messages/${saved.id}`;

    const edited = await call("PATCH", ann, url, { content: `hi @${cat.username} only` });
    expect(edited.json().message.mentions).toEqual([cat.username]);

    await call("DELETE", ann, url);
    expect((await history(roomId, ben)).find((m) => m.id === saved.id)?.mentions).toEqual([]);
  });
});

describe("reactions", () => {
  it("are one per person (a new one replaces the old), counted per emoji, and removable", async () => {
    const ann = await register("rx_ann");
    const ben = await register("rx_ben");
    const roomId = await makeGroup(ann, "react1", [ben]);
    const m = await say(roomId, ann, "good news");

    const first = await react(ben, roomId, m.id, "👍");
    expect(first.statusCode).toBe(200);
    expect(first.json().message.reactions).toEqual([{ emoji: "👍", users: [ben.id] }]);

    await react(ann, roomId, m.id, "👍");
    let seen = (await history(roomId, ann)).find((x) => x.id === m.id);
    expect(seen?.reactions).toEqual([{ emoji: "👍", users: [ben.id, ann.id] }]);

    // Ben changes his mind: his reaction MOVES, it is not added.
    await react(ben, roomId, m.id, "❤️");
    seen = (await history(roomId, ann)).find((x) => x.id === m.id);
    expect(seen?.reactions).toEqual(
      expect.arrayContaining([
        { emoji: "👍", users: [ann.id] },
        { emoji: "❤️", users: [ben.id] },
      ]),
    );
    expect(seen?.reactions).toHaveLength(2);

    expect((await unreact(ben, roomId, m.id)).json().message.reactions).toEqual([{ emoji: "👍", users: [ann.id] }]);
    expect((await unreact(ben, roomId, m.id)).statusCode).toBe(200); // again: nothing to remove, still fine
  });

  it("accepts the whole fixed set, and nothing else", async () => {
    const ann = await register("rx2_ann");
    const roomId = await makeGroup(ann, "react2");
    const m = await say(roomId, ann, "pick one");

    for (const emoji of REACTION_EMOJIS) expect((await react(ann, roomId, m.id, emoji)).statusCode).toBe(200);
    expect((await react(ann, roomId, m.id, "💩")).statusCode).toBe(400);
    expect((await react(ann, roomId, m.id, "")).statusCode).toBe(400);
    expect((await call("PUT", ann, `/rooms/${roomId}/messages/${m.id}/reaction`, {})).statusCode).toBe(400);
  });

  it("answer outsiders with 404, refuse deleted messages, and vanish when the message is deleted", async () => {
    const ann = await register("rx3_ann");
    const eve = await register("rx3_eve");
    const roomId = await makeGroup(ann, "react3");
    const m = await say(roomId, ann, "careful");

    expect((await react(eve, roomId, m.id, "👍")).statusCode).toBe(404);
    expect((await unreact(eve, roomId, m.id)).statusCode).toBe(404);

    await react(ann, roomId, m.id, "😂");
    await call("DELETE", ann, `/rooms/${roomId}/messages/${m.id}`);
    expect(await db.select().from(messageReactions).where(eq(messageReactions.messageId, m.id))).toHaveLength(0);
    expect((await react(ann, roomId, m.id, "👍")).statusCode).toBe(409);
  });
});
