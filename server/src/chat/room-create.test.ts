import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, inArray, like } from "drizzle-orm";
import { buildApp } from "../app.js";
import { db, pool } from "../db/client.js";
import { roomMembers, rooms, users } from "../db/schema.js";

// Its own email domain and room-name prefix, so parallel test files never touch our data.
const TEST_DOMAIN = "@roomapi.vitest.invalid";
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
  return { username, token };
}

type Person = Awaited<ReturnType<typeof register>>;

const post = (who: Person, url: string, payload: unknown) =>
  app.inject({ method: "POST", url, payload: payload as object, cookies: { token: who.token } });

async function myRooms(who: Person) {
  const res = await app.inject({ method: "GET", url: "/rooms", cookies: { token: who.token } });
  return res.json().rooms as {
    id: string;
    type: string;
    name: string | null;
    otherUsername: string | null;
    isCreator: boolean;
  }[];
}

async function makeGroup(owner: Person, suffix: string) {
  const res = await post(owner, "/rooms", { name: `${NAME_PREFIX}_${suffix}` });
  expect(res.statusCode).toBe(201);
  return res.json().room.id as string;
}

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

describe("POST /rooms", () => {
  it("requires login", async () => {
    const res = await app.inject({ method: "POST", url: "/rooms", payload: { name: "whatever" } });
    expect(res.statusCode).toBe(401);
  });

  it("creates a group and puts the creator on the guest list", async () => {
    const alice = await register("alice");
    const res = await post(alice, "/rooms", { name: `  ${NAME_PREFIX}_Club  ` }); // messy on purpose
    expect(res.statusCode).toBe(201);
    expect(res.json().room.name).toBe(`${NAME_PREFIX}_club`); // trimmed + lowercased

    const mine = await myRooms(alice);
    const club = mine.find((r) => r.name === `${NAME_PREFIX}_club`);
    expect(club).toBeDefined();
    expect(club?.otherUsername).toBeNull(); // groups have no "other person"
    expect(club?.isCreator).toBe(true);
  });

  it("rejects bad names", async () => {
    const alice = await register("badname");
    for (const name of ["ab", "has space", "UPPER!", "x".repeat(33), ""]) {
      const res = await post(alice, "/rooms", { name });
      expect(res.statusCode, `name ${JSON.stringify(name)}`).toBe(400);
    }
  });

  it("lets different people use the same group name (names are just labels)", async () => {
    const alice = await register("fam1");
    const bob = await register("fam2");
    const a = await post(alice, "/rooms", { name: `${NAME_PREFIX}_family` });
    const b = await post(bob, "/rooms", { name: `${NAME_PREFIX}_FAMILY` }); // capitals are normalised
    expect(a.statusCode).toBe(201);
    expect(b.statusCode).toBe(201);
    expect(a.json().room.id).not.toBe(b.json().room.id);

    // Each person sees only their own "family".
    const mine = (await myRooms(alice)).filter((r) => r.name === `${NAME_PREFIX}_family`);
    expect(mine.map((r) => r.id)).toEqual([a.json().room.id]);
  });

  it("refuses the reserved name 'general', so there stays exactly one #general", async () => {
    const alice = await register("resv");
    for (const name of ["general", "  General  "]) {
      const res = await post(alice, "/rooms", { name });
      expect(res.statusCode, `name ${JSON.stringify(name)}`).toBe(400);
    }
    const generals = await db.select({ id: rooms.id }).from(rooms).where(eq(rooms.name, "general"));
    expect(generals).toHaveLength(1);
  });
});

describe("POST /rooms/:id/members (creator only)", () => {
  it("lets the creator add someone by username, who then sees the room; twice is fine", async () => {
    const owner = await register("owner");
    const guest = await register("guest");
    const roomId = await makeGroup(owner, "add");

    const first = await post(owner, `/rooms/${roomId}/members`, { username: guest.username.toUpperCase() });
    expect(first.statusCode).toBe(201);
    expect(first.json().added).toBe(true);

    const guestRoom = (await myRooms(guest)).find((r) => r.id === roomId);
    expect(guestRoom).toBeDefined();
    expect(guestRoom?.isCreator).toBe(false); // a guest never sees the "Add person" button

    const again = await post(owner, `/rooms/${roomId}/members`, { username: guest.username });
    expect(again.statusCode).toBe(200);
    expect(again.json().added).toBe(false);
  });

  it("refuses a member who is not the creator (403)", async () => {
    const owner = await register("own2");
    const bob = await register("bob");
    const carol = await register("carol");
    const roomId = await makeGroup(owner, "creatoronly");
    await post(owner, `/rooms/${roomId}/members`, { username: bob.username });

    const res = await post(bob, `/rooms/${roomId}/members`, { username: carol.username });
    expect(res.statusCode).toBe(403);
    expect((await myRooms(carol)).map((r) => r.id)).not.toContain(roomId);
  });

  it("answers 404, not 403, to an outsider (doesn't reveal the room exists)", async () => {
    const owner = await register("own3");
    const outsider = await register("outsider");
    const roomId = await makeGroup(owner, "secret");

    const res = await post(outsider, `/rooms/${roomId}/members`, { username: outsider.username });
    expect(res.statusCode).toBe(404);

    const missing = await post(outsider, "/rooms/00000000-0000-4000-8000-000000000000/members", {
      username: outsider.username,
    });
    expect(missing.statusCode).toBe(404);
  });

  it("answers 404 for an unknown username and 400 for a bad room id", async () => {
    const owner = await register("own4");
    const roomId = await makeGroup(owner, "unknownuser");

    const res = await post(owner, `/rooms/${roomId}/members`, { username: `nobody_${run}` });
    expect(res.statusCode).toBe(404);

    const bad = await post(owner, "/rooms/not-a-uuid/members", { username: owner.username });
    expect(bad.statusCode).toBe(400);
  });

  it("can't add people to a DM", async () => {
    const dana = await register("dana");
    const evan = await register("evan");
    const fay = await register("fay");
    const dm = await post(dana, "/dms", { username: evan.username });
    const dmId = dm.json().room.id as string;

    const res = await post(dana, `/rooms/${dmId}/members`, { username: fay.username });
    expect(res.statusCode).toBe(404);
    expect((await myRooms(fay)).map((r) => r.id)).not.toContain(dmId);
  });
});

describe("POST /dms", () => {
  it("opens one DM per pair, no matter who asks or how often", async () => {
    const gina = await register("gina");
    const hugo = await register("hugo");

    const first = await post(gina, "/dms", { username: hugo.username });
    expect(first.statusCode).toBe(201);
    const roomId = first.json().room.id as string;
    expect(first.json().room.type).toBe("direct");

    const again = await post(gina, "/dms", { username: hugo.username });
    expect(again.statusCode).toBe(200);
    expect(again.json().room.id).toBe(roomId);

    const reverse = await post(hugo, "/dms", { username: gina.username });
    expect(reverse.json().room.id).toBe(roomId);

    // Both of them see it in their chat list, labelled with the OTHER person's name.
    const ginaRoom = (await myRooms(gina)).find((r) => r.id === roomId);
    const hugoRoom = (await myRooms(hugo)).find((r) => r.id === roomId);
    expect(ginaRoom?.otherUsername).toBe(hugo.username);
    expect(hugoRoom?.otherUsername).toBe(gina.username);
    expect(ginaRoom?.name).toBeNull();
  });

  it("survives both people clicking 'message' at the same instant", async () => {
    const iris = await register("iris");
    const jack = await register("jack");

    const [a, b] = await Promise.all([
      post(iris, "/dms", { username: jack.username }),
      post(jack, "/dms", { username: iris.username }),
    ]);
    expect([200, 201]).toContain(a.statusCode);
    expect([200, 201]).toContain(b.statusCode);
    expect(a.json().room.id).toBe(b.json().room.id);

    const dmRooms = (await myRooms(iris)).filter((r) => r.type === "direct");
    expect(dmRooms).toHaveLength(1);
  });

  it("refuses a DM with yourself (400), an unknown user (404), or no login (401)", async () => {
    const kim = await register("kim");
    expect((await post(kim, "/dms", { username: kim.username })).statusCode).toBe(400);
    expect((await post(kim, "/dms", { username: `nobody_${run}` })).statusCode).toBe(404);
    const anon = await app.inject({ method: "POST", url: "/dms", payload: { username: "x" } });
    expect(anon.statusCode).toBe(401);
  });
});
