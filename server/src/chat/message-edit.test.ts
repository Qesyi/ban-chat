import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, like } from "drizzle-orm";
import { buildApp } from "../app.js";
import { db, pool } from "../db/client.js";
import { messages, rooms, users } from "../db/schema.js";
import { EDIT_WINDOW_MS } from "./message-routes.js";
import { recentMessages, saveMessage } from "./service.js";

// Its own email domain and room-name prefix, so parallel test files never touch our data.
const TEST_DOMAIN = "@msgedit.vitest.invalid";
const run = randomBytes(4).toString("hex");
const NAME_PREFIX = `vitest_me_${run}`;
const app = buildApp();

async function register(name: string) {
  const username = `me_${name}_${run}`;
  const res = await app.inject({
    method: "POST",
    url: "/auth/register",
    payload: { username, email: `${name}_${run}${TEST_DOMAIN}`, password: "correcthorse1" },
  });
  const token = res.cookies.find((c) => c.name === "token")?.value ?? "";
  return { username, token, id: res.json().user.id as string };
}

type Person = Awaited<ReturnType<typeof register>>;

const send = (method: "POST" | "PATCH" | "DELETE", who: Person, url: string, payload?: object) =>
  app.inject({ method, url, payload, cookies: { token: who.token } });

// A group with `owner` plus `guests`, and one message from `author`.
async function setup(suffix: string, owner: Person, guests: Person[], author: Person, content = "hello") {
  const made = await send("POST", owner, "/rooms", { name: `${NAME_PREFIX}_${suffix}` });
  const roomId = made.json().room.id as string;
  for (const guest of guests) await send("POST", owner, `/rooms/${roomId}/members`, { username: guest.username });
  const saved = await saveMessage({ roomId, userId: author.id, username: author.username, content });
  return { roomId, messageId: saved.id, url: `/rooms/${roomId}/messages/${saved.id}` };
}

const seenBy = async (roomId: string, who: Person) => recentMessages(roomId, who.id);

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

describe("PATCH /rooms/:id/messages/:messageId (edit)", () => {
  it("lets the author edit; everyone then sees the new text marked as edited", async () => {
    const ann = await register("ed_ann");
    const ben = await register("ed_ben");
    const { roomId, url } = await setup("edit1", ann, [ben], ann);

    const res = await send("PATCH", ann, url, { content: "  hello, world  " });
    expect(res.statusCode).toBe(200);
    expect(res.json().message).toMatchObject({ content: "hello, world", deletedAt: null });
    expect(res.json().message.editedAt).not.toBeNull();

    const seen = (await seenBy(roomId, ben))[0];
    expect(seen).toMatchObject({ content: "hello, world", deletedAt: null });
    expect(seen?.editedAt).not.toBeNull();
  });

  it("saving the same text again is not an edit", async () => {
    const ann = await register("same_ann");
    const { roomId, url } = await setup("edit2", ann, [], ann, "unchanged");
    const res = await send("PATCH", ann, url, { content: "unchanged" });
    expect(res.statusCode).toBe(200);
    expect((await seenBy(roomId, ann))[0]?.editedAt).toBeNull();
  });

  it("refuses other people (403), answers outsiders and wrong rooms with 404", async () => {
    const ann = await register("who_ann");
    const ben = await register("who_ben");
    const cat = await register("who_cat");
    const { url, roomId } = await setup("edit3", ann, [ben], ann);
    const other = await setup("edit3b", ann, [], ann); // a different room of Ann's

    expect((await send("PATCH", ben, url, { content: "hacked" })).statusCode).toBe(403);
    expect((await send("PATCH", cat, url, { content: "hacked" })).statusCode).toBe(404);
    // Right message id, wrong room: not found.
    expect((await send("PATCH", ann, `/rooms/${other.roomId}/messages/${other.messageId + 999999}`, { content: "x" })).statusCode).toBe(404);
    const messageId = Number(url.split("/").pop());
    expect((await send("PATCH", ann, `/rooms/${other.roomId}/messages/${messageId}`, { content: "x" })).statusCode).toBe(404);
    expect((await seenBy(roomId, ann))[0]?.content).toBe("hello"); // nothing changed
  });

  it("rejects bad input", async () => {
    const ann = await register("bad_ann");
    const { roomId, url } = await setup("edit4", ann, [], ann);
    expect((await send("PATCH", ann, url, { content: "   " })).statusCode).toBe(400);
    expect((await send("PATCH", ann, url, {})).statusCode).toBe(400);
    expect((await send("PATCH", ann, url, { content: "x".repeat(2001) })).statusCode).toBe(400);
    expect((await send("PATCH", ann, `/rooms/${roomId}/messages/abc`, { content: "x" })).statusCode).toBe(400);
    expect((await send("PATCH", ann, `/rooms/not-a-uuid/messages/1`, { content: "x" })).statusCode).toBe(400);
    expect((await send("PATCH", ann, url, { content: "x".repeat(2000) })).statusCode).toBe(200);
  });

  it("only allows edits for 15 minutes, but deleting is always allowed", async () => {
    const ann = await register("old_ann");
    const { roomId, messageId, url } = await setup("edit5", ann, [], ann);
    await db
      .update(messages)
      .set({ createdAt: new Date(Date.now() - EDIT_WINDOW_MS - 60_000) })
      .where(eq(messages.id, messageId));

    expect((await send("PATCH", ann, url, { content: "too late" })).statusCode).toBe(403);
    expect((await seenBy(roomId, ann))[0]?.content).toBe("hello");
    expect((await send("DELETE", ann, url)).statusCode).toBe(204);
  });
});

describe("DELETE /rooms/:id/messages/:messageId (delete for everyone)", () => {
  it("really wipes the text, leaves a placeholder for everyone, and is safe to repeat", async () => {
    const ann = await register("del_ann");
    const ben = await register("del_ben");
    const { roomId, messageId, url } = await setup("del1", ann, [ben], ann, "secret plans");

    expect((await send("DELETE", ann, url)).statusCode).toBe(204);

    // Gone from the DATABASE, not just hidden.
    const row = (await db.select().from(messages).where(eq(messages.id, messageId)))[0];
    expect(row?.content).toBe("");
    expect(row?.deletedAt).not.toBeNull();

    for (const person of [ann, ben]) {
      const seen = (await seenBy(roomId, person))[0];
      expect(seen).toMatchObject({ id: messageId, content: "" });
      expect(seen?.deletedAt).not.toBeNull();
    }

    expect((await send("DELETE", ann, url)).statusCode).toBe(204); // again: fine
    expect((await send("PATCH", ann, url, { content: "undo" })).statusCode).toBe(409); // can't edit a deleted message
  });

  it("refuses other people (403) and answers outsiders with 404", async () => {
    const ann = await register("delw_ann");
    const ben = await register("delw_ben");
    const cat = await register("delw_cat");
    const { roomId, url } = await setup("del2", ann, [ben], ann);

    expect((await send("DELETE", ben, url)).statusCode).toBe(403);
    expect((await send("DELETE", cat, url)).statusCode).toBe(404);
    expect((await seenBy(roomId, ann))[0]?.deletedAt).toBeNull(); // untouched
    // Even the group's owner can't delete someone else's message (no moderation yet).
    const owned = await setup("del3", ben, [ann], ann);
    expect((await send("DELETE", ben, owned.url)).statusCode).toBe(403);
  });
});
