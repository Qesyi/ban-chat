import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, inArray, like } from "drizzle-orm";
import { buildApp } from "../app.js";
import { db, pool } from "../db/client.js";
import { roomMembers, rooms, users } from "../db/schema.js";
import { recentMessages, saveMessage, unhideRoom } from "./service.js";

// Its own email domain and room-name prefix, so parallel test files never touch our data.
const TEST_DOMAIN = "@members.vitest.invalid";
const run = randomBytes(4).toString("hex");
const NAME_PREFIX = `vitest_mem_${run}`;
const app = buildApp();

async function register(name: string) {
  const username = `mm_${name}_${run}`;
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
const get = (who: Person, url: string) => app.inject({ method: "GET", url, cookies: { token: who.token } });
const del = (who: Person, url: string) => app.inject({ method: "DELETE", url, cookies: { token: who.token } });

async function myRoomIds(who: Person) {
  const res = await get(who, "/rooms");
  return (res.json().rooms as { id: string }[]).map((r) => r.id);
}

// A group owned by `owner`, with everyone in `guests` added.
async function makeGroup(owner: Person, suffix: string, guests: Person[] = []) {
  const res = await post(owner, "/rooms", { name: `${NAME_PREFIX}_${suffix}` });
  expect(res.statusCode).toBe(201);
  const roomId = res.json().room.id as string;
  for (const guest of guests) {
    const added = await post(owner, `/rooms/${roomId}/members`, { username: guest.username });
    expect(added.statusCode).toBe(201);
  }
  return roomId;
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

describe("GET /rooms/:id/members", () => {
  it("shows members (owner marked) to members, and 404 to outsiders", async () => {
    const owner = await register("lister");
    const guest = await register("listed");
    const outsider = await register("nosy");
    const roomId = await makeGroup(owner, "list", [guest]);

    const res = await get(guest, `/rooms/${roomId}/members`);
    expect(res.statusCode).toBe(200);
    const members = res.json().members as { id: string; username: string; isOwner: boolean }[];
    expect(members.map((m) => m.username).sort()).toEqual([owner.username, guest.username].sort());
    expect(members.find((m) => m.id === owner.id)?.isOwner).toBe(true);
    expect(members.find((m) => m.id === guest.id)?.isOwner).toBe(false);

    expect((await get(outsider, `/rooms/${roomId}/members`)).statusCode).toBe(404);
    expect((await get(owner, "/rooms/not-a-uuid/members")).statusCode).toBe(400);
  });
});

describe("DELETE /rooms/:id/members/:userId", () => {
  it("lets the creator remove someone, who then no longer sees the room", async () => {
    const owner = await register("boss");
    const guest = await register("fired");
    const roomId = await makeGroup(owner, "remove", [guest]);
    expect(await myRoomIds(guest)).toContain(roomId);

    const res = await del(owner, `/rooms/${roomId}/members/${guest.id}`);
    expect(res.statusCode).toBe(204);
    expect(await myRoomIds(guest)).not.toContain(roomId);

    // They're gone from the list, and removing them AGAIN is a 404, not a silent success.
    const list = (await get(owner, `/rooms/${roomId}/members`)).json().members as { id: string }[];
    expect(list.map((m) => m.id)).toEqual([owner.id]);
    expect((await del(owner, `/rooms/${roomId}/members/${guest.id}`)).statusCode).toBe(404);
  });

  it("refuses a non-creator removing others (403), but lets anyone leave for themselves", async () => {
    const owner = await register("host");
    const bob = await register("bobby");
    const carol = await register("caro");
    const roomId = await makeGroup(owner, "leave", [bob, carol]);

    expect((await del(bob, `/rooms/${roomId}/members/${carol.id}`)).statusCode).toBe(403);
    expect((await del(bob, `/rooms/${roomId}/members/${owner.id}`)).statusCode).toBe(403);
    expect(await myRoomIds(carol)).toContain(roomId); // nothing happened to her

    expect((await del(bob, `/rooms/${roomId}/members/${bob.id}`)).statusCode).toBe(204);
    expect(await myRoomIds(bob)).not.toContain(roomId);
  });

  it("does not let the owner walk out while others are still in the group", async () => {
    const owner = await register("captain");
    const crew = await register("crew");
    const roomId = await makeGroup(owner, "captain", [crew]);
    const res = await del(owner, `/rooms/${roomId}/members/${owner.id}`);
    expect(res.statusCode).toBe(409);
    expect(await myRoomIds(owner)).toContain(roomId);
  });

  it("does not let anyone leave #general", async () => {
    const someone = await register("stayer");
    const rooms = (await get(someone, "/rooms")).json().rooms as { id: string; name: string | null }[];
    const general = rooms.find((r) => r.name === "general");
    expect(general).toBeDefined();

    const res = await del(someone, `/rooms/${general!.id}/members/${someone.id}`);
    expect(res.statusCode).toBe(400);
    expect(await myRoomIds(someone)).toContain(general!.id);
  });

  it("answers 404 to outsiders and for DMs, and 400 for malformed ids", async () => {
    const owner = await register("keeper");
    const outsider = await register("stranger");
    const friend = await register("friend");
    const roomId = await makeGroup(owner, "private");

    expect((await del(outsider, `/rooms/${roomId}/members/${owner.id}`)).statusCode).toBe(404);
    expect((await del(owner, `/rooms/${roomId}/members/not-a-uuid`)).statusCode).toBe(400);

    const dm = await post(owner, "/dms", { username: friend.username });
    const dmId = dm.json().room.id as string;
    expect((await del(owner, `/rooms/${dmId}/members/${friend.id}`)).statusCode).toBe(404);
    expect((await get(owner, `/rooms/${dmId}/members`)).statusCode).toBe(404);
  });
});

describe("profile about line is visible to the people you chat with", () => {
  it("shows a member's about in the members list and a DM partner's about in /rooms", async () => {
    const owner = await register("aboutowner");
    const guest = await register("aboutguest");
    const roomId = await makeGroup(owner, "about", [guest]);

    const set = await app.inject({
      method: "PATCH",
      url: "/auth/me",
      payload: { about: "busy" },
      cookies: { token: guest.token },
    });
    expect(set.statusCode).toBe(200);

    const members = (await get(owner, `/rooms/${roomId}/members`)).json().members as {
      username: string;
      about: string;
    }[];
    expect(members.find((m) => m.username === guest.username)?.about).toBe("busy");
    expect(members.find((m) => m.username === owner.username)?.about).toBe("");

    expect((await post(owner, "/dms", { username: guest.username })).statusCode).toBe(201);
    const list = (await get(owner, "/rooms")).json().rooms as { type: string; otherAbout: string | null }[];
    expect(list.find((r) => r.type === "direct")?.otherAbout).toBe("busy");
  });
});

describe("POST /rooms/:id/hide (delete a DM from my list, for me only)", () => {
  async function openDm(a: Person, b: Person) {
    const dm = await post(a, "/dms", { username: b.username });
    expect(dm.statusCode).toBe(201);
    return dm.json().room.id as string;
  }
  const listed = async (who: Person, roomId: string) => (await myRoomIds(who)).includes(roomId);

  it("removes the chat from my list only, and a new message brings it back WITHOUT the old ones", async () => {
    const cat = await register("hid_cat");
    const dan = await register("hid_dan");
    const roomId = await openDm(cat, dan);
    const say = (who: Person, content: string) =>
      saveMessage({ roomId, userId: who.id, username: who.username, content });
    const textFor = async (who: Person) => (await recentMessages(roomId, who.id)).map((m) => m.content);

    await say(dan, "old news");
    expect((await post(cat, `/rooms/${roomId}/hide`, {})).statusCode).toBe(204);

    expect(await listed(cat, roomId)).toBe(false); // gone from MY list...
    expect(await listed(dan, roomId)).toBe(true); // ...not from his
    expect(await textFor(dan)).toEqual(["old news"]);

    await say(dan, "you there?");
    expect(await unhideRoom(roomId)).toEqual([cat.id]); // the send path does exactly this
    expect(await unhideRoom(roomId)).toEqual([]); // nothing left to bring back
    expect(await listed(cat, roomId)).toBe(true);
    expect(await textFor(cat)).toEqual(["you there?"]); // only what came AFTER I deleted it
    expect(await textFor(dan)).toEqual(["old news", "you there?"]);
  });

  it("opening the person again brings the chat back, still without the old messages", async () => {
    const eve = await register("hid_eve");
    const fay = await register("hid_fay");
    const roomId = await openDm(eve, fay);
    await saveMessage({ roomId, userId: fay.id, username: fay.username, content: "before" });

    expect((await post(eve, `/rooms/${roomId}/hide`, {})).statusCode).toBe(204);
    expect(await listed(eve, roomId)).toBe(false);

    const again = await post(eve, "/dms", { username: fay.username });
    expect(again.statusCode).toBe(200);
    expect(again.json().room.id).toBe(roomId);
    expect(await listed(eve, roomId)).toBe(true);
    expect(await recentMessages(roomId, eve.id)).toHaveLength(0);
  });

  it("refuses groups (leave instead), and answers outsiders with 404", async () => {
    const gus = await register("hid_gus");
    const hal = await register("hid_hal");
    const ivy = await register("hid_ivy");
    const groupId = await makeGroup(gus, "hide1", [hal]);
    const dmId = await openDm(gus, hal);

    expect((await post(gus, `/rooms/${groupId}/hide`, {})).statusCode).toBe(400);
    expect(await listed(gus, groupId)).toBe(true);
    expect((await post(ivy, `/rooms/${dmId}/hide`, {})).statusCode).toBe(404);
    expect(await listed(hal, dmId)).toBe(true); // the outsider's attempt changed nothing
    expect((await post(gus, "/rooms/not-a-uuid/hide", {})).statusCode).toBe(400);
  });
});
