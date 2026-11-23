import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, inArray, like } from "drizzle-orm";
import { buildApp } from "../app.js";
import { db, pool } from "../db/client.js";
import { messages, roomMembers, rooms, users } from "../db/schema.js";

// Its own email domain and room-name prefix, so parallel test files never touch our data.
const TEST_DOMAIN = "@groupadmin.vitest.invalid";
const run = randomBytes(4).toString("hex");
const NAME_PREFIX = `vitest_ga_${run}`;
const app = buildApp();

async function register(name: string) {
  const username = `ga_${name}_${run}`;
  const res = await app.inject({
    method: "POST",
    url: "/auth/register",
    payload: { username, email: `${name}_${run}${TEST_DOMAIN}`, password: "correcthorse1" },
  });
  const token = res.cookies.find((c) => c.name === "token")?.value ?? "";
  return { username, token, id: res.json().user.id as string };
}

type Person = Awaited<ReturnType<typeof register>>;

const send = (method: "GET" | "POST" | "PATCH" | "DELETE", who: Person, url: string, payload?: object) =>
  app.inject({ method, url, payload, cookies: { token: who.token } });
const post = (who: Person, url: string, payload: object) => send("POST", who, url, payload);
const patch = (who: Person, url: string, payload: object) => send("PATCH", who, url, payload);
const get = (who: Person, url: string) => send("GET", who, url);
const del = (who: Person, url: string) => send("DELETE", who, url);

type RoomView = {
  id: string;
  type: string;
  name: string | null;
  description: string | null;
  isSystem: boolean;
  isOwner: boolean;
  canManage: boolean;
};
const roomsOf = async (who: Person) => (await get(who, "/rooms")).json().rooms as RoomView[];
const roomFor = async (who: Person, roomId: string) => (await roomsOf(who)).find((r) => r.id === roomId);

// A group owned by `owner`, with everyone in `guests` added as a regular member.
async function makeGroup(owner: Person, suffix: string, guests: Person[] = []) {
  const res = await post(owner, "/rooms", { name: `${NAME_PREFIX}_${suffix}` });
  expect(res.statusCode).toBe(201);
  const roomId = res.json().room.id as string;
  for (const guest of guests) {
    expect((await post(owner, `/rooms/${roomId}/members`, { username: guest.username })).statusCode).toBe(201);
  }
  return roomId;
}

const makeAdmin = async (owner: Person, roomId: string, who: Person) =>
  expect((await patch(owner, `/rooms/${roomId}/members/${who.id}`, { role: "admin" })).statusCode).toBe(200);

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

describe("PATCH /rooms/:id (rename and description)", () => {
  it("lets the owner rename and describe the group; members see it; empty clears the description", async () => {
    const owner = await register("ed_owner");
    const guest = await register("ed_guest");
    const roomId = await makeGroup(owner, "edit1", [guest]);

    const res = await patch(owner, `/rooms/${roomId}`, {
      name: `  ${NAME_PREFIX}_Edited  `,
      description: "  our little club  ",
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().room).toMatchObject({ name: `${NAME_PREFIX}_edited`, description: "our little club" });

    const seen = await roomFor(guest, roomId);
    expect(seen?.name).toBe(`${NAME_PREFIX}_edited`);
    expect(seen?.description).toBe("our little club");

    // Only the description changes when only the description is sent.
    const cleared = await patch(owner, `/rooms/${roomId}`, { description: "" });
    expect(cleared.statusCode).toBe(200);
    const after = await roomFor(guest, roomId);
    expect(after?.description).toBeNull();
    expect(after?.name).toBe(`${NAME_PREFIX}_edited`);
  });

  it("lets an admin edit, refuses a regular member (403) and answers an outsider with 404", async () => {
    const owner = await register("ed2_owner");
    const helper = await register("ed2_helper");
    const plain = await register("ed2_plain");
    const outsider = await register("ed2_outsider");
    const roomId = await makeGroup(owner, "edit2", [helper, plain]);
    await makeAdmin(owner, roomId, helper);

    expect((await patch(helper, `/rooms/${roomId}`, { description: "by admin" })).statusCode).toBe(200);
    expect((await patch(plain, `/rooms/${roomId}`, { description: "nope" })).statusCode).toBe(403);
    expect((await patch(outsider, `/rooms/${roomId}`, { description: "nope" })).statusCode).toBe(404);
  });

  it("rejects bad input", async () => {
    const owner = await register("ed3_owner");
    const roomId = await makeGroup(owner, "edit3");

    expect((await patch(owner, `/rooms/${roomId}`, {})).statusCode).toBe(400);
    expect((await patch(owner, `/rooms/${roomId}`, { name: "x" })).statusCode).toBe(400);
    expect((await patch(owner, `/rooms/${roomId}`, { name: "General" })).statusCode).toBe(400);
    expect((await patch(owner, `/rooms/${roomId}`, { description: "x".repeat(201) })).statusCode).toBe(400);
    expect((await patch(owner, `/rooms/${roomId}`, { description: "x".repeat(200) })).statusCode).toBe(200);
  });

  it("never edits #general or a DM", async () => {
    const owner = await register("ed4_owner");
    const other = await register("ed4_other");
    const general = (await roomsOf(owner)).find((r) => r.isSystem);
    expect(general).toBeDefined();
    expect((await patch(owner, `/rooms/${general?.id}`, { description: "mine now" })).statusCode).toBe(400);

    const dm = await post(owner, "/dms", { username: other.username });
    const dmId = dm.json().room.id as string;
    expect((await patch(owner, `/rooms/${dmId}`, { description: "hi" })).statusCode).toBe(404);
  });
});

describe("admins", () => {
  it("the owner promotes and demotes; everyone's list shows the right buttons", async () => {
    const owner = await register("ad_owner");
    const helper = await register("ad_helper");
    const plain = await register("ad_plain");
    const roomId = await makeGroup(owner, "admins1", [helper, plain]);

    await makeAdmin(owner, roomId, helper);

    const members = (await get(owner, `/rooms/${roomId}/members`)).json().members as {
      id: string;
      role: string;
      isOwner: boolean;
    }[];
    expect(members.find((m) => m.id === owner.id)).toMatchObject({ role: "owner", isOwner: true });
    expect(members.find((m) => m.id === helper.id)).toMatchObject({ role: "admin", isOwner: false });
    expect(members.find((m) => m.id === plain.id)).toMatchObject({ role: "member", isOwner: false });

    expect(await roomFor(owner, roomId)).toMatchObject({ isOwner: true, canManage: true });
    expect(await roomFor(helper, roomId)).toMatchObject({ isOwner: false, canManage: true });
    expect(await roomFor(plain, roomId)).toMatchObject({ isOwner: false, canManage: false });

    expect((await patch(owner, `/rooms/${roomId}/members/${helper.id}`, { role: "member" })).statusCode).toBe(200);
    expect(await roomFor(helper, roomId)).toMatchObject({ canManage: false });
  });

  it("only the owner changes roles; the owner's own role is fixed; the target must be a member", async () => {
    const owner = await register("ad2_owner");
    const helper = await register("ad2_helper");
    const plain = await register("ad2_plain");
    const outsider = await register("ad2_outsider");
    const roomId = await makeGroup(owner, "admins2", [helper, plain]);
    await makeAdmin(owner, roomId, helper);

    expect((await patch(helper, `/rooms/${roomId}/members/${plain.id}`, { role: "admin" })).statusCode).toBe(403);
    expect((await patch(plain, `/rooms/${roomId}/members/${plain.id}`, { role: "admin" })).statusCode).toBe(403);
    expect((await patch(outsider, `/rooms/${roomId}/members/${plain.id}`, { role: "admin" })).statusCode).toBe(404);
    expect((await patch(owner, `/rooms/${roomId}/members/${owner.id}`, { role: "member" })).statusCode).toBe(400);
    expect((await patch(owner, `/rooms/${roomId}/members/${outsider.id}`, { role: "admin" })).statusCode).toBe(404);
    expect((await patch(owner, `/rooms/${roomId}/members/${plain.id}`, { role: "boss" })).statusCode).toBe(400);
  });

  it("an admin can add and remove regular members, but not the owner or another admin", async () => {
    const owner = await register("ad3_owner");
    const helper = await register("ad3_helper");
    const helper2 = await register("ad3_helper2");
    const plain = await register("ad3_plain");
    const newbie = await register("ad3_newbie");
    const roomId = await makeGroup(owner, "admins3", [helper, helper2, plain]);
    await makeAdmin(owner, roomId, helper);
    await makeAdmin(owner, roomId, helper2);

    expect((await post(helper, `/rooms/${roomId}/members`, { username: newbie.username })).statusCode).toBe(201);
    expect((await del(helper, `/rooms/${roomId}/members/${plain.id}`)).statusCode).toBe(204);
    expect((await del(helper, `/rooms/${roomId}/members/${owner.id}`)).statusCode).toBe(403);
    expect((await del(helper, `/rooms/${roomId}/members/${helper2.id}`)).statusCode).toBe(403);

    // A regular member can do neither.
    expect((await post(newbie, `/rooms/${roomId}/members`, { username: plain.username })).statusCode).toBe(403);
    expect((await del(newbie, `/rooms/${roomId}/members/${helper2.id}`)).statusCode).toBe(403);

    // The owner can remove an admin.
    expect((await del(owner, `/rooms/${roomId}/members/${helper2.id}`)).statusCode).toBe(204);
  });
});

describe("handing the group over, and leaving", () => {
  it("transfers ownership: the old owner becomes an admin and can then leave", async () => {
    const owner = await register("tr_owner");
    const next = await register("tr_next");
    const outsider = await register("tr_outsider");
    const roomId = await makeGroup(owner, "transfer1", [next]);

    expect((await post(next, `/rooms/${roomId}/transfer`, { userId: next.id })).statusCode).toBe(403);
    expect((await post(owner, `/rooms/${roomId}/transfer`, { userId: owner.id })).statusCode).toBe(400);
    expect((await post(owner, `/rooms/${roomId}/transfer`, { userId: outsider.id })).statusCode).toBe(404);
    expect((await post(outsider, `/rooms/${roomId}/transfer`, { userId: next.id })).statusCode).toBe(404);

    expect((await post(owner, `/rooms/${roomId}/transfer`, { userId: next.id })).statusCode).toBe(200);
    expect(await roomFor(next, roomId)).toMatchObject({ isOwner: true, canManage: true });
    expect(await roomFor(owner, roomId)).toMatchObject({ isOwner: false, canManage: true }); // an admin now

    const members = (await get(next, `/rooms/${roomId}/members`)).json().members as { id: string; role: string }[];
    expect(members.find((m) => m.id === next.id)?.role).toBe("owner");
    expect(members.find((m) => m.id === owner.id)?.role).toBe("admin");

    expect((await del(owner, `/rooms/${roomId}/members/${owner.id}`)).statusCode).toBe(204);
    expect(await roomFor(owner, roomId)).toBeUndefined();
    expect(await roomFor(next, roomId)).toBeDefined();
  });

  it("the last person in a group closes it down by leaving", async () => {
    const owner = await register("solo_owner");
    const roomId = await makeGroup(owner, "solo");
    expect((await del(owner, `/rooms/${roomId}/members/${owner.id}`)).statusCode).toBe(204);
    expect(await db.select().from(rooms).where(eq(rooms.id, roomId))).toHaveLength(0);
  });
});

describe("DELETE /rooms/:id", () => {
  it("lets only the owner delete, for everyone, messages included", async () => {
    const owner = await register("del_owner");
    const helper = await register("del_helper");
    const plain = await register("del_plain");
    const outsider = await register("del_outsider");
    const roomId = await makeGroup(owner, "delete1", [helper, plain]);
    await makeAdmin(owner, roomId, helper);
    await db.insert(messages).values({ roomId, userId: owner.id, content: "remember this?" });

    expect((await del(helper, `/rooms/${roomId}`)).statusCode).toBe(403);
    expect((await del(plain, `/rooms/${roomId}`)).statusCode).toBe(403);
    expect((await del(outsider, `/rooms/${roomId}`)).statusCode).toBe(404);
    expect(await roomFor(owner, roomId)).toBeDefined(); // all those attempts changed nothing

    expect((await del(owner, `/rooms/${roomId}`)).statusCode).toBe(204);
    for (const person of [owner, helper, plain]) expect(await roomFor(person, roomId)).toBeUndefined();
    expect(await db.select().from(rooms).where(eq(rooms.id, roomId))).toHaveLength(0);
    expect(await db.select().from(messages).where(eq(messages.roomId, roomId))).toHaveLength(0);
  });

  it("never deletes #general or a DM", async () => {
    const someone = await register("del2_someone");
    const other = await register("del2_other");
    const general = (await roomsOf(someone)).find((r) => r.isSystem);
    expect((await del(someone, `/rooms/${general?.id}`)).statusCode).toBe(400);
    expect(await roomFor(someone, general?.id ?? "")).toBeDefined();

    const dm = await post(someone, "/dms", { username: other.username });
    expect((await del(someone, `/rooms/${dm.json().room.id as string}`)).statusCode).toBe(404);
  });
});
