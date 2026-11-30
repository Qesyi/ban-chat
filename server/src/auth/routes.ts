import { randomUUID } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import bcrypt from "bcrypt";
import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { env } from "../config.js";
import { roomMembers, users } from "../db/schema.js";
import { ensureGeneralRoom } from "../chat/general.js";
import { loginSchema, registerSchema, updateProfileSchema } from "./schemas.js";
import { clearAuthCookie, setAuthCookie } from "./cookies.js";
import { requireAuth } from "./guard.js";
import type { Presence } from "../chat/presence.js";
import { userTopic, type RoomBus } from "../chat/bus.js";
import { isUniqueViolation, validationError } from "../http-errors.js";

// Settings handed to us by app.ts (so tests can change the limit).
type AuthRoutesOptions = { rateLimit: { max: number; timeWindow: string }; presence: Presence; bus: RoomBus };

// Higher = slower for attackers (and for us). Tests use the minimum (4), because hashing
// at 12 makes the test suite crawl, and CPU-heavy tests time out when the PC is busy.
const BCRYPT_ROUNDS = env.NODE_ENV === "test" ? 4 : 12;

// A real bcrypt hash of a throwaway string. If someone logs in with an email that
// doesn't exist, we still compare against this, so "no such user" takes the same
// time as "wrong password" and attackers can't tell the difference by timing.
const DUMMY_HASH = await bcrypt.hash("not-a-real-password", BCRYPT_ROUNDS);

export const authRoutes: FastifyPluginAsync<AuthRoutesOptions> = async (app, opts) => {
  // ---------- REGISTER ----------
  app.post("/auth/register", { config: { rateLimit: opts.rateLimit } }, async (request, reply) => {
    const parsed = registerSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send(validationError(parsed.error.issues));
    }
    const { username, email, password } = parsed.data;

    const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);

    try {
      // One transaction = all or nothing: a user can never exist without being in #general.
      const user = await db.transaction(async (tx) => {
        const rows = await tx
          .insert(users)
          .values({ username, email, passwordHash })
          .returning({
            id: users.id,
            username: users.username,
            email: users.email,
            about: users.about,
            showPresence: users.showPresence,
          });
        const created = rows[0];
        if (!created) throw new Error("Insert returned no row");

        const generalId = await ensureGeneralRoom(tx);
        await tx.insert(roomMembers).values({ roomId: generalId, userId: created.id });
        return created;
      });

      setAuthCookie(reply, app.jwt.sign({ sub: user.id }, { expiresIn: "7d", jti: randomUUID() }));
      return reply.status(201).send({ user });
    } catch (err) {
      if (isUniqueViolation(err)) {
        return reply.status(409).send({ error: "Username or email is already in use" });
      }
      throw err;
    }
  });

  // ---------- LOGIN ----------
  app.post("/auth/login", { config: { rateLimit: opts.rateLimit } }, async (request, reply) => {
    const parsed = loginSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send(validationError(parsed.error.issues));
    }
    const { email, password } = parsed.data;

    const rows = await db.select().from(users).where(eq(users.email, email)).limit(1);
    const user = rows[0];

    // Always run bcrypt, even when the user doesn't exist (see DUMMY_HASH above).
    const passwordOk = await bcrypt.compare(password, user?.passwordHash ?? DUMMY_HASH);

    if (!user || !passwordOk) {
      // Same message for both cases: don't reveal which emails have accounts.
      return reply.status(401).send({ error: "Invalid email or password" });
    }

    setAuthCookie(reply, app.jwt.sign({ sub: user.id }, { expiresIn: "7d", jti: randomUUID() }));
    return {
      user: {
        id: user.id,
        username: user.username,
        email: user.email,
        about: user.about,
        showPresence: user.showPresence,
      },
    };
  });

  // ---------- WHO AM I? ----------
  app.get("/auth/me", { preHandler: requireAuth }, async (request, reply) => {
    const rows = await db
      .select({
        id: users.id,
        username: users.username,
        email: users.email,
        about: users.about,
        showPresence: users.showPresence,
        createdAt: users.createdAt,
      })
      .from(users)
      .where(eq(users.id, request.user.sub))
      .limit(1);
    const user = rows[0];

    if (!user) {
      // Valid wristband, but the person no longer exists (account deleted).
      clearAuthCookie(reply);
      return reply.status(401).send({ error: "Not authenticated" });
    }
    return { user };
  });

  // ---------- EDIT MY PROFILE ----------
  // The id comes from the verified wristband, never from the request body, so you can only ever
  // edit YOUR OWN row.
  app.patch("/auth/me", { preHandler: requireAuth }, async (request, reply) => {
    const parsed = updateProfileSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send(validationError(parsed.error.issues));
    }

    // Only change what was sent.
    const changes: { about?: string; showPresence?: boolean } = {};
    if (parsed.data.about !== undefined) changes.about = parsed.data.about;
    if (parsed.data.showPresence !== undefined) changes.showPresence = parsed.data.showPresence;

    const rows = await db
      .update(users)
      .set(changes)
      .where(eq(users.id, request.user.sub))
      .returning({
        id: users.id,
        username: users.username,
        email: users.email,
        about: users.about,
        showPresence: users.showPresence,
      });
    const user = rows[0];
    if (!user) {
      clearAuthCookie(reply);
      return reply.status(401).send({ error: "Not authenticated" });
    }
    // Flipping the privacy switch changes what my DM partners should see right now.
    if (parsed.data.showPresence !== undefined) await opts.presence.announce(user.id);
    return { user };
  });

  // ---------- LOGOUT ----------
  // Cancels THIS login ticket only (other devices keep theirs) and hangs up this ticket's live
  // connections on every server. Always ends with the cookie cleared and a 204, even when the
  // ticket was already bad or Redis hiccups: the person asked to leave, so they leave.
  app.post("/auth/logout", async (request, reply) => {
    try {
      await request.jwtVerify();
      const { sub, jti, exp } = request.user;
      if (jti) {
        await app.revocations.revoke(jti, exp - Math.floor(Date.now() / 1000));
        await opts.bus.publish(userTopic(sub), { type: "session_revoked", jti });
      }
    } catch (err) {
      request.log.warn({ err }, "logout: could not revoke the token");
    }
    clearAuthCookie(reply);
    return reply.status(204).send();
  });
};
