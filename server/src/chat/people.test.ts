import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, inArray, like } from "drizzle-orm";
import { buildApp } from "../app.js";
import { db, pool } from "../db/client.js";
import { roomMembers, rooms, users } from "../db/schema.js";
import { ensureGeneralRoom } from "./general.js";

// People search ("phonebook") and creating a group together with its first members.
// Own email domain + room-name prefix so other test files can't interfere.
const TEST_DOMAIN = "@people.vitest.invalid";
const run = randomBytes(4).toString("hex");
const PREFIX = `vitest_people_${run}`;
const app = buildApp();

async function register(name: string, exactUsername?: string) {
  const username = exactUsername ?? `ppl_${name}_${run}`;
  const reg = await app.inject({
    method: "POST",
    url: "/auth/register",
    payload: { username, email: `${name}_${run}${TEST_DOMAIN}`, password: "correcthorse1" },
  });
  // If signing up fails, say WHY (status + the server's answer) instead of a vague crash later.
  if (reg.statusCode !== 201) throw new Error(`register(${username}) failed: ${reg.statusCode} ${reg.body}`);
  const token = reg.cookies.find((c) => c.name === "token")?.value ?? "";
  return { token, username, userId: (reg.json() as { user: { id: string } }).user.id };
}
type Person = Awaited<ReturnType<typeof register>>;

const get = (p: Person | null, url: string) =>
  app.inject({ method: "GET", url, cookies: p ? { token: p.token } : {} });
const post = (p: Person, url: string, payload: unknown) =>
  app.inject({ method: "POST", url, cookies: { token: p.token }, payload: payload as object });

type Found = { id: string; username: string; about: string };
const names = (res: { json: () => unknown }) => (res.json() as { users: Found[] }).users.map((u) => u.username);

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

describe("GET /users", () => {
  it("needs a login", async () => {
    expect((await get(null, "/users")).statusCode).toBe(401);
  });

  it("with no search text lists only people I share a chat with (#general does not count)", async () => {
    const alice = await register("k_alice");
    const bob = await register("k_bob");
    const carol = await register("k_carol"); // shares nothing with alice except #general
    const made = await post(alice, "/rooms", { name: `${PREFIX}_known`, memberIds: [bob.userId] });
    expect(made.statusCode).toBe(201);

    const list = names(await get(alice, "/users"));
    expect(list).toContain(bob.username);
    expect(list).not.toContain(carol.username);
    expect(list).not.toContain(alice.username); // never myself
  });

  it("searches everyone by part of a name, case-insensitively, starts-with first, never myself", async () => {
    const alice = await register("s_alice");
    // Same text, different position: one name STARTS with it, the other merely CONTAINS it.
    const contains = await register("s_contains", `a_zq${run}`);
    const starts = await register("s_starts", `zq${run}_b`);

    const res = await get(alice, `/users?q=ZQ${run.toUpperCase()}`); // upper case on purpose
    expect(res.statusCode).toBe(200);
    expect(names(res)).toEqual([starts.username, contains.username]);

    // Searching for my own name finds nothing (I am never in my own phonebook).
    const mine = await get(alice, `/users?q=${encodeURIComponent(alice.username)}`);
    expect(names(mine)).toEqual([]);
  });

  it("returns only id, username and about (no email, no password hash)", async () => {
    const alice = await register("f_alice");
    const bob = await register("f_bob");
    const res = await get(alice, `/users?q=${encodeURIComponent(bob.username)}`);
    const [found] = (res.json() as { users: Record<string, unknown>[] }).users;
    expect(found).toBeDefined();
    expect(Object.keys(found!).sort()).toEqual(["about", "id", "username"]);
  });

  it("treats % and _ as plain characters, not wildcards", async () => {
    const alice = await register("w_alice");
    await register("w_bob", `zq${run}x1`);
    expect(names(await get(alice, "/users?q=%25"))).toEqual([]); // "%" must not match everything
    // If "_" were a wildcard, "zq<run>_1" would match "zq<run>x1". It must not.
    expect(names(await get(alice, `/users?q=zq${run}_1`))).toEqual([]);
    expect(names(await get(alice, `/users?q=zq${run}x1`))).toEqual([`zq${run}x1`]);
  });

  it("returns at most 20 search results and rejects very long text", async () => {
    const alice = await register("m_alice");
    const res = await get(alice, "/users?q=a");
    expect((res.json() as { users: Found[] }).users.length).toBeLessThanOrEqual(20);
    expect((await get(alice, `/users?q=${"x".repeat(33)}`)).statusCode).toBe(400);
  });
});

describe("POST /rooms with memberIds", () => {
  it("creates the group with everyone in it, and ignores duplicates and myself", async () => {
    const alice = await register("c_alice");
    const bob = await register("c_bob");
    const carol = await register("c_carol");
    const res = await post(alice, "/rooms", {
      name: `${PREFIX}_all`,
      memberIds: [bob.userId, carol.userId, bob.userId, alice.userId],
    });
    expect(res.statusCode).toBe(201);
    const roomId = (res.json() as { room: { id: string } }).room.id;

    const rows = await db.select({ userId: roomMembers.userId }).from(roomMembers).where(eq(roomMembers.roomId, roomId));
    expect(rows.map((r) => r.userId).sort()).toEqual([alice.userId, bob.userId, carol.userId].sort());

    // Bob really is a member: the room shows in HIS list.
    const bobRooms = (await get(bob, "/rooms")).json() as { rooms: { id: string }[] };
    expect(bobRooms.rooms.some((r) => r.id === roomId)).toBe(true);
  });

  it("still works with no members at all (just me)", async () => {
    const alice = await register("e_alice");
    const res = await post(alice, "/rooms", { name: `${PREFIX}_solo` });
    expect(res.statusCode).toBe(201);
  });

  it("refuses an unknown person, and then creates NO room at all", async () => {
    const alice = await register("u_alice");
    const res = await post(alice, "/rooms", {
      name: `${PREFIX}_ghost`,
      memberIds: ["00000000-0000-4000-8000-000000000000"],
    });
    expect(res.statusCode).toBe(400);
    const left = await db.select({ id: rooms.id }).from(rooms).where(eq(rooms.name, `${PREFIX}_ghost`));
    expect(left).toHaveLength(0);
  });

  it("rejects a bad id and an over-long list", async () => {
    const alice = await register("v_alice");
    expect((await post(alice, "/rooms", { name: `${PREFIX}_bad`, memberIds: ["nope"] })).statusCode).toBe(400);
    const many = Array.from({ length: 51 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
    expect((await post(alice, "/rooms", { name: `${PREFIX}_many`, memberIds: many })).statusCode).toBe(400);
  });
});

describe("GET /users/:id (profile card)", () => {
  type Profile = {
    user: { id: string; username: string; about: string };
    commonGroups: { id: string; name: string }[];
    dmRoomId: string | null;
  };

  it("needs a login and a valid id", async () => {
    expect((await get(null, "/users/00000000-0000-4000-8000-000000000000")).statusCode).toBe(401);
    const alice = await register("pr_alice");
    expect((await get(alice, "/users/not-a-uuid")).statusCode).toBe(400);
  });

  it("shows the person, the groups we share (never #general) and no DM yet", async () => {
    const alice = await register("pr_a");
    const bob = await register("pr_b");
    const made = await post(alice, "/rooms", { name: `${PREFIX}_common`, memberIds: [bob.userId] });
    const roomId = (made.json() as { room: { id: string } }).room.id;

    const res = await get(alice, `/users/${bob.userId}`);
    expect(res.statusCode).toBe(200);
    const profile = res.json() as Profile;
    expect(profile.user.username).toBe(bob.username);
    expect(Object.keys(profile.user).sort()).toEqual(["about", "id", "username"]); // never the email
    expect(profile.commonGroups).toEqual([{ id: roomId, name: `${PREFIX}_common` }]);
    expect(profile.dmRoomId).toBeNull();
  });

  it("reports my DM with them, and forgets it once I delete that chat", async () => {
    const alice = await register("pd_a");
    const bob = await register("pd_b");
    const dm = await post(alice, "/dms", { username: bob.username });
    const dmId = (dm.json() as { room: { id: string } }).room.id;
    expect(((await get(alice, `/users/${bob.userId}`)).json() as Profile).dmRoomId).toBe(dmId);

    await post(alice, `/rooms/${dmId}/hide`, {});
    expect(((await get(alice, `/users/${bob.userId}`)).json() as Profile).dmRoomId).toBeNull();
  });

  it("answers 404 for someone I share no room with (same as 'no such user')", async () => {
    const alice = await register("ps_a");
    const stranger = await register("ps_s");
    // Everybody joins #general at sign-up; take the stranger out so nothing is shared.
    const generalId = await ensureGeneralRoom();
    await db.delete(roomMembers).where(and(eq(roomMembers.roomId, generalId), eq(roomMembers.userId, stranger.userId)));
    expect((await get(alice, `/users/${stranger.userId}`)).statusCode).toBe(404);
    expect((await get(alice, "/users/00000000-0000-4000-8000-000000000000")).statusCode).toBe(404);
  });
});

describe("GET /rooms memberNames (for the group avatar collage)", () => {
  type Row = { id: string; type: string; memberNames: string[] };

  it("lists up to 4 members of a group, nothing for DMs and #general", async () => {
    const alice = await register("cl_alice");
    // One after another (not Promise.all): signups all join #general, and doing five at the same
    // instant can race each other.
    const others: Person[] = [];
    for (const n of ["cl_b", "cl_c", "cl_d", "cl_e", "cl_f"]) others.push(await register(n));
    const res = await post(alice, "/rooms", { name: `${PREFIX}_collage`, memberIds: others.map((o) => o.userId) });
    const roomId = (res.json() as { room: { id: string } }).room.id;
    await post(alice, "/dms", { username: others[0]!.username });

    const rows = ((await get(alice, "/rooms")).json() as { rooms: Row[] }).rooms;
    const group = rows.find((r) => r.id === roomId);
    expect(group?.memberNames).toHaveLength(4);
    expect(group?.memberNames).toContain(alice.username); // oldest member = the creator
    expect(rows.filter((r) => r.type === "direct").every((r) => r.memberNames.length === 0)).toBe(true);
    const general = await ensureGeneralRoom();
    expect(rows.find((r) => r.id === general)?.memberNames).toEqual([]);
  });
});
