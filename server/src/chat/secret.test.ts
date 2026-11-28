import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { like } from "drizzle-orm";
import type { WebSocket } from "ws";
import { buildApp } from "../app.js";
import { db, pool } from "../db/client.js";
import { rooms, users } from "../db/schema.js";

// SECRET messages ("hide this from Sam"): the guest list must hold at EVERY door. Each test plays
// Sam (the person left out) and tries to see the secret by a different route.
// Its own email domain and room-name prefix, so parallel test files never touch our data.
const TEST_DOMAIN = "@secret.vitest.invalid";
const run = randomBytes(4).toString("hex");
const NAME_PREFIX = `vitest_sec_${run}`;
const app = buildApp();
const openSockets: WebSocket[] = [];

async function register(name: string) {
  const username = `sc_${name}_${run}`;
  const res = await app.inject({
    method: "POST",
    url: "/auth/register",
    payload: { username, email: `${name}_${run}${TEST_DOMAIN}`, password: "correcthorse1" },
  });
  if (res.statusCode !== 201) throw new Error(`register(${username}) failed: ${res.statusCode} ${res.body}`);
  const token = res.cookies.find((c) => c.name === "token")?.value ?? "";
  return { username, token, id: res.json().user.id as string };
}
type Person = Awaited<ReturnType<typeof register>>;

const call = (method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", who: Person, url: string, payload?: object) =>
  app.inject({ method, url, payload, cookies: { token: who.token } });

// A live connection. `next()` waits for the next note; `quiet()` proves nothing else arrived.
async function connect(who: Person) {
  const inbox: any[] = [];
  let wake: (() => void) | undefined;
  const ws = await app.injectWS("/ws", { headers: { cookie: `token=${who.token}` } }, {
    onInit: (socket) =>
      socket.on("message", (data) => {
        inbox.push(JSON.parse(data.toString()));
        wake?.();
      }),
  });
  openSockets.push(ws);
  const next = async () => {
    while (inbox.length === 0) await new Promise<void>((r) => (wake = r));
    return inbox.shift();
  };
  const sendJson = (payload: unknown) => ws.send(JSON.stringify(payload));
  await next(); // welcome
  return { next, sendJson, inbox };
}
type Conn = Awaited<ReturnType<typeof connect>>;

// Everything that follows the "joined" note until a given marker text, so a test can say
// "between these two messages, nothing else reached me".
const untilMarker = async (c: Conn, marker: string) => {
  const seen: any[] = [];
  for (;;) {
    const note = await c.next();
    seen.push(note);
    if (note.type === "message" && note.message.content === marker) return seen;
  }
};

let counter = 0;
// Alice (owner), Bob and Sam in one group; all three connected and joined.
async function scene() {
  const [alice, bob, sam] = await Promise.all([register(`a${++counter}`), register(`b${counter}`), register(`s${counter}`)]);
  const made = await call("POST", alice, "/rooms", { name: `${NAME_PREFIX}_${counter}`, memberIds: [bob.id, sam.id] });
  const roomId = made.json().room.id as string;
  // Each person object also carries their live connection (next / sendJson).
  const withConn = async (who: Person) => ({ ...who, ...(await connect(who)) });
  const people = { alice: await withConn(alice), bob: await withConn(bob), sam: await withConn(sam) };
  for (const p of Object.values(people)) {
    p.sendJson({ type: "join", roomId });
    expect((await p.next()).type).toBe("joined");
  }
  return { ...people, roomId };
}

const cleanup = async () => {
  await db.delete(rooms).where(like(rooms.name, `${NAME_PREFIX}%`));
  await db.delete(users).where(like(users.email, `%${TEST_DOMAIN}`));
};
beforeAll(async () => {
  await app.ready();
  await cleanup();
});
afterEach(() => {
  while (openSockets.length) openSockets.pop()?.terminate();
});
afterAll(async () => {
  await cleanup();
  await app.close();
  await pool.end();
});

const rooms_ = async (who: Person) => (await call("GET", who, "/rooms")).json().rooms as any[];

describe("secret messages: live delivery", () => {
  it("reaches the others (with the label), never Sam; the guest list is not leaked", async () => {
    const s = await scene();
    s.alice.sendJson({ type: "send", roomId: s.roomId, content: "surprise party plan", hideFrom: [s.sam.id], clientId: `tkt_${run}_live1` });
    const echo = await s.alice.next();
    expect(echo.clientId).toBe(`tkt_${run}_live1`);
    expect(echo.message.hiddenFrom).toEqual([{ id: s.sam.id, username: s.sam.username }]);

    const atBob = await s.bob.next();
    expect(atBob.message.content).toBe("surprise party plan");
    expect(atBob.message.hiddenFrom).toEqual([{ id: s.sam.id, username: s.sam.username }]);
    expect(atBob).not.toHaveProperty("audience"); // the guest list never goes out to clients

    // Sam hears nothing about it: the very next thing he receives is the normal marker.
    s.alice.sendJson({ type: "send", roomId: s.roomId, content: "marker" });
    const samSaw = await untilMarker(s.sam, "marker");
    expect(samSaw).toHaveLength(1);
  });

  it("a normal message still reaches everyone", async () => {
    const s = await scene();
    s.alice.sendJson({ type: "send", roomId: s.roomId, content: "hello all" });
    for (const c of [s.alice, s.bob, s.sam]) {
      const note = await c.next();
      expect(note.message.content).toBe("hello all");
      expect(note.message.hiddenFrom).toEqual([]);
    }
  });

  it("typing hints skip the hidden people too", async () => {
    const s = await scene();
    s.alice.sendJson({ type: "typing", roomId: s.roomId, hideFrom: [s.sam.id] });
    const hint = await s.bob.next();
    expect(hint).toMatchObject({ type: "typing", username: s.alice.username });
    expect(hint).not.toHaveProperty("audience");
    // Sam's connection stays silent: the next thing he hears is the marker.
    s.alice.sendJson({ type: "send", roomId: s.roomId, content: "marker" });
    expect(await untilMarker(s.sam, "marker")).toHaveLength(1);
  });
});

describe("secret messages: every other door", () => {
  it("history (join + paging), search, chat-list preview and unread count never show it to Sam", async () => {
    const s = await scene();
    s.alice.sendJson({ type: "send", roomId: s.roomId, content: "normal one" });
    for (const c of [s.alice, s.bob, s.sam]) await c.next();
    s.alice.sendJson({ type: "send", roomId: s.roomId, content: "narwhal secret", hideFrom: [s.sam.id] });
    await s.alice.next();
    const secretId = (await s.bob.next()).message.id as number;

    // joining again (fresh history)
    s.sam.sendJson({ type: "join", roomId: s.roomId });
    const joinedSam = await s.sam.next();
    expect(joinedSam.history.map((m: any) => m.content)).toEqual(["normal one"]);
    s.bob.sendJson({ type: "join", roomId: s.roomId });
    expect((await s.bob.next()).history.map((m: any) => m.content)).toEqual(["normal one", "narwhal secret"]);

    // paging older history
    const paged = (await call("GET", s.sam, `/rooms/${s.roomId}/messages?before=${secretId + 100}`)).json();
    expect(paged.messages.map((m: any) => m.content)).toEqual(["normal one"]);
    const pagedBob = (await call("GET", s.bob, `/rooms/${s.roomId}/messages?before=${secretId + 100}`)).json();
    expect(pagedBob.messages.map((m: any) => m.content)).toEqual(["normal one", "narwhal secret"]);

    // search
    expect((await call("GET", s.sam, "/search?q=narwhal")).json().results).toHaveLength(0);
    expect((await call("GET", s.bob, "/search?q=narwhal")).json().results).toHaveLength(1);

    // chat-list preview + unread badge
    const samRoom = (await rooms_(s.sam)).find((r) => r.id === s.roomId);
    expect(samRoom.lastMessage.content).toBe("normal one");
    expect(samRoom.unreadCount).toBe(1);
    const bobRoom = (await rooms_(s.bob)).find((r) => r.id === s.roomId);
    expect(bobRoom.lastMessage.content).toBe("narwhal secret");
    expect(bobRoom.unreadCount).toBe(2);
  });

  it("Sam can't react to, edit, delete or reply to it: it simply does not exist for him", async () => {
    const s = await scene();
    s.alice.sendJson({ type: "send", roomId: s.roomId, content: "hidden text", hideFrom: [s.sam.id] });
    await s.alice.next();
    const id = (await s.bob.next()).message.id as number;
    const url = `/rooms/${s.roomId}/messages/${id}`;

    expect((await call("PUT", s.sam, `${url}/reaction`, { emoji: "❤️" })).statusCode).toBe(404);
    expect((await call("DELETE", s.sam, `${url}/reaction`)).statusCode).toBe(404);
    expect((await call("PATCH", s.sam, url, { content: "x" })).statusCode).toBe(404);
    expect((await call("DELETE", s.sam, url)).statusCode).toBe(404);

    s.sam.sendJson({ type: "send", roomId: s.roomId, content: "replying", replyTo: id });
    expect((await s.sam.next()).code).toBe("bad_reply");
  });

  it("edits, reactions and deletes of a secret reach only the guest list", async () => {
    const s = await scene();
    s.alice.sendJson({ type: "send", roomId: s.roomId, content: "first draft", hideFrom: [s.sam.id] });
    await s.alice.next();
    const id = (await s.bob.next()).message.id as number;
    const url = `/rooms/${s.roomId}/messages/${id}`;

    expect((await call("PATCH", s.alice, url, { content: "second draft" })).statusCode).toBe(200);
    expect((await call("PUT", s.bob, `${url}/reaction`, { emoji: "❤️" })).statusCode).toBe(200);
    expect((await call("DELETE", s.alice, url)).statusCode).toBe(204);

    // Bob (and Alice) get all three updates...
    const atBob = [await s.bob.next(), await s.bob.next(), await s.bob.next()];
    expect(atBob.every((n) => n.type === "message_updated")).toBe(true);
    expect(atBob.every((n) => !("audience" in n))).toBe(true);
    // ...Sam gets none of them.
    s.alice.sendJson({ type: "send", roomId: s.roomId, content: "marker" });
    expect(await untilMarker(s.sam, "marker")).toHaveLength(1);
  });

  it("a reply to a secret keeps the same guest list", async () => {
    const s = await scene();
    s.alice.sendJson({ type: "send", roomId: s.roomId, content: "who brings the cake?", hideFrom: [s.sam.id] });
    await s.alice.next();
    const id = (await s.bob.next()).message.id as number;

    s.bob.sendJson({ type: "send", roomId: s.roomId, content: "me!", replyTo: id }); // no hideFrom given
    const reply = await s.bob.next();
    expect(reply.message.hiddenFrom).toEqual([{ id: s.sam.id, username: s.sam.username }]);
    expect((await s.alice.next()).message.content).toBe("me!");

    s.alice.sendJson({ type: "send", roomId: s.roomId, content: "marker" });
    expect(await untilMarker(s.sam, "marker")).toHaveLength(1); // Sam never heard the reply
    const samHistory = (await call("GET", s.sam, `/rooms/${s.roomId}/messages?before=${reply.message.id + 100}`)).json();
    // Sam's history holds the normal marker only: neither the secret nor the reply to it.
    expect(samHistory.messages.map((m: any) => m.content)).toEqual(["marker"]);
  });

  it("someone who joins the group LATER never sees an old secret (history or live updates)", async () => {
    const s = await scene();
    s.alice.sendJson({ type: "send", roomId: s.roomId, content: "old secret", hideFrom: [s.sam.id] });
    await s.alice.next();
    const id = (await s.bob.next()).message.id as number;

    const dave = await register(`d${counter}`);
    expect((await call("POST", s.alice, `/rooms/${s.roomId}/members`, { username: dave.username })).statusCode).toBeLessThan(300);
    const d = await connect(dave);
    d.sendJson({ type: "join", roomId: s.roomId });
    expect((await d.next()).history).toEqual([]); // nothing from before he arrived

    // An edit of the old secret must not reach him either.
    await call("PATCH", s.alice, `/rooms/${s.roomId}/messages/${id}`, { content: "old secret v2" });
    s.alice.sendJson({ type: "send", roomId: s.roomId, content: "marker" });
    expect(await untilMarker(d, "marker")).toHaveLength(1);
    expect((await call("GET", dave, "/search?q=old secret")).json().results).toHaveLength(0);
  });
});

describe("secret messages: rules", () => {
  it("rejects DMs, #general, strangers, hiding from yourself, and hiding from everybody", async () => {
    const s = await scene();
    const dm = await call("POST", s.alice, "/dms", { username: s.bob.username });
    const dmId = dm.json().room.id as string;
    const general = (await rooms_(s.alice)).find((r) => r.isSystem)!.id as string;
    const outsider = await register(`o${counter}`);

    // Each check uses a DIFFERENT connection: one connection that fires many sends quickly trips the
    // server's flood protection ("rate_limited"), which is a different rule from the one tested here.
    const tryHide = async (who: Conn, roomId: string, hideFrom: string[]) => {
      // Other notes (like "room_added" for the DM I just created) may arrive first: skip to the one we want.
      const nextOfType = async (type: string) => {
        for (;;) {
          const note = await who.next();
          if (note.type === type) return note;
        }
      };
      who.sendJson({ type: "join", roomId });
      await nextOfType("joined");
      who.sendJson({ type: "send", roomId, content: "nope", hideFrom });
      return (await nextOfType("error")).code as string;
    };
    expect(await tryHide(s.alice, dmId, [s.bob.id])).toBe("bad_audience"); // DMs: no secrets
    expect(await tryHide(s.bob, general, [s.alice.id])).toBe("bad_audience"); // #general: no secrets
    expect(await tryHide(s.sam, s.roomId, [outsider.id])).toBe("bad_audience"); // not a member
    expect(await tryHide(s.alice, s.roomId, [s.alice.id])).toBe("bad_audience"); // yourself
    expect(await tryHide(s.bob, s.roomId, [s.alice.id, s.sam.id])).toBe("no_recipients"); // nobody left to read it
  });
});
