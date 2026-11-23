import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, like } from "drizzle-orm";
import { buildApp } from "../app.js";
import { db, pool } from "../db/client.js";
import { roomMembers, rooms, users } from "../db/schema.js";

// Its own email domain, so parallel test files never delete each other's users.
const TEST_DOMAIN = "@rooms.vitest.invalid";
const run = randomBytes(4).toString("hex");
const SECRET_ROOM_NAME = `vitest_secret_${run}`;
const app = buildApp();

const cleanup = async () => {
  await db.delete(users).where(like(users.email, `%${TEST_DOMAIN}`));
  await db.delete(rooms).where(eq(rooms.name, SECRET_ROOM_NAME));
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

describe("GET /rooms", () => {
  it("requires login", async () => {
    const res = await app.inject({ method: "GET", url: "/rooms" });
    expect(res.statusCode).toBe(401);
  });

  it("lists only the rooms I am a member of", async () => {
    const reg = await app.inject({
      method: "POST",
      url: "/auth/register",
      payload: { username: `r_${run}`, email: `me_${run}${TEST_DOMAIN}`, password: "correcthorse1" },
    });
    const token = reg.cookies.find((c) => c.name === "token")?.value ?? "";

    // A room that exists but that this user is NOT on the guest list for.
    await db.insert(rooms).values({ type: "group", name: SECRET_ROOM_NAME });

    const res = await app.inject({ method: "GET", url: "/rooms", cookies: { token } });
    expect(res.statusCode).toBe(200);

    const names = res.json().rooms.map((r: { name: string }) => r.name);
    expect(names).toContain("general"); // register put me there
    expect(names).not.toContain(SECRET_ROOM_NAME);
  });
});
