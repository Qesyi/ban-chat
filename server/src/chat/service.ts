import { and, desc, eq, gt, inArray, lt, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "../db/client.js";
import { messageAudience, messageReactions, messages, roomMembers, rooms, users } from "../db/schema.js";

export const HISTORY_LIMIT = 50;

// THE BOUNCER for secret messages. A message is visible to `me` if it is a normal message, or if
// I am on its guest list (message_audience, allowed = true). Someone with no row (for example a
// person who joined the group later) is NOT on the list: a mistake hides, it never leaks.
// EVERY query that hands messages to a person must include this; the leak tests check each door.
export const visibleTo = (me: string) => sql`(
  ${messages.restricted} = false
  or exists (
    select 1 from ${messageAudience}
    where ${messageAudience.messageId} = ${messages.id}
      and ${messageAudience.userId} = ${me}
      and ${messageAudience.allowed} = true
  )
)`;

// Who a secret message goes to / who was left out (both are people who were members when it was sent).
export type Audience = { allowedIds: string[]; hiddenIds: string[] };

// A small preview of the message being replied to. Built when the message is loaded, so an edit
// or delete of the original shows up in later loads.
export type ReplyPreview = {
  id: number;
  userId: string;
  username: string;
  content: string; // first 100 characters; "" if the original was deleted
  deleted: boolean;
};

// "These people reacted with this emoji" (user ids; the client counts them).
export type Reaction = { emoji: string; users: string[] };

// What clients receive. Dates are ISO strings because JSON has no Date type.
export type ChatMessage = {
  id: number;
  roomId: string;
  userId: string;
  username: string;
  content: string; // "" once deleted
  createdAt: string;
  editedAt: string | null;
  deletedAt: string | null;
  replyTo: ReplyPreview | null;
  mentions: string[]; // usernames mentioned in the text (members of the room)
  reactions: Reaction[];
  // People this message was hidden from ("Hidden from Sam"). Empty for a normal message. Only
  // people who may see the message ever receive it, so this tells nobody what they shouldn't know.
  hiddenFrom: { id: string; username: string }[];
};

// The original message (for a reply) and its author: the same two tables again, under other names.
const parent = alias(messages, "parent");
const parentAuthor = alias(users, "parent_author");

const messageColumns = {
  id: messages.id,
  roomId: messages.roomId,
  userId: messages.userId,
  username: users.username,
  content: messages.content,
  createdAt: messages.createdAt,
  editedAt: messages.editedAt,
  deletedAt: messages.deletedAt,
  mentions: messages.mentions,
  replyToId: messages.replyToId,
  parentUserId: parent.userId,
  parentUsername: parentAuthor.username,
  parentContent: sql<string | null>`left(${parent.content}, 100)`,
  parentDeletedAt: parent.deletedAt,
  restricted: messages.restricted,
};

type MessageRow = {
  id: number;
  roomId: string;
  userId: string;
  username: string;
  content: string;
  createdAt: Date;
  editedAt: Date | null;
  deletedAt: Date | null;
  mentions: string[];
  replyToId: number | null;
  parentUserId: string | null;
  parentUsername: string | null;
  parentContent: string | null;
  parentDeletedAt: Date | null;
  restricted: boolean;
};

// The same query shape everywhere: a message, its author, and (if it is a reply) the original.
const selectMessages = () =>
  db
    .select(messageColumns)
    .from(messages)
    .innerJoin(users, eq(users.id, messages.userId))
    .leftJoin(parent, eq(parent.id, messages.replyToId))
    .leftJoin(parentAuthor, eq(parentAuthor.id, parent.userId));

// Database rows -> what clients receive (dates become ISO strings, reactions are attached).
async function toChatMessages(rows: MessageRow[]): Promise<ChatMessage[]> {
  if (rows.length === 0) return [];

  const reactionRows = await db
    .select({ messageId: messageReactions.messageId, emoji: messageReactions.emoji, userId: messageReactions.userId })
    .from(messageReactions)
    .where(inArray(messageReactions.messageId, rows.map((r) => r.id)))
    .orderBy(messageReactions.createdAt);
  const byMessage = new Map<number, Map<string, string[]>>();
  for (const r of reactionRows) {
    const perEmoji = byMessage.get(r.messageId) ?? new Map<string, string[]>();
    perEmoji.set(r.emoji, [...(perEmoji.get(r.emoji) ?? []), r.userId]);
    byMessage.set(r.messageId, perEmoji);
  }

  // For secret messages: who was left out (for the "Hidden from ..." label).
  const secretIds = rows.filter((r) => r.restricted).map((r) => r.id);
  const hiddenByMessage = new Map<number, { id: string; username: string }[]>();
  if (secretIds.length > 0) {
    const hiddenRows = await db
      .select({ messageId: messageAudience.messageId, id: users.id, username: users.username })
      .from(messageAudience)
      .innerJoin(users, eq(users.id, messageAudience.userId))
      .where(and(inArray(messageAudience.messageId, secretIds), eq(messageAudience.allowed, false)))
      .orderBy(users.username);
    for (const h of hiddenRows) {
      hiddenByMessage.set(h.messageId, [...(hiddenByMessage.get(h.messageId) ?? []), { id: h.id, username: h.username }]);
    }
  }

  return rows.map((r) => ({
    id: r.id,
    roomId: r.roomId,
    userId: r.userId,
    username: r.username,
    content: r.content,
    createdAt: r.createdAt.toISOString(),
    editedAt: r.editedAt?.toISOString() ?? null,
    deletedAt: r.deletedAt?.toISOString() ?? null,
    mentions: r.mentions,
    replyTo:
      r.replyToId === null
        ? null
        : {
            id: r.replyToId,
            userId: r.parentUserId ?? "",
            username: r.parentUsername ?? "",
            content: r.parentDeletedAt ? "" : (r.parentContent ?? ""),
            deleted: r.parentDeletedAt !== null,
          },
    reactions: [...(byMessage.get(r.id) ?? new Map<string, string[]>())].map(([emoji, userIds]) => ({
      emoji,
      users: userIds,
    })),
    hiddenFrom: hiddenByMessage.get(r.id) ?? [],
  }));
}

// One message, in the shape clients receive (or undefined if it is not in that room).
export async function loadMessage(roomId: string, messageId: number): Promise<ChatMessage | undefined> {
  const rows = await selectMessages()
    .where(and(eq(messages.id, messageId), eq(messages.roomId, roomId)))
    .limit(1);
  return (await toChatMessages(rows))[0];
}

// THE guest-list check. Primary key (roomId, userId) makes this a fast lookup.
export async function isMember(roomId: string, userId: string): Promise<boolean> {
  const rows = await db
    .select({ userId: roomMembers.userId })
    .from(roomMembers)
    .where(and(eq(roomMembers.roomId, roomId), eq(roomMembers.userId, userId)))
    .limit(1);
  return rows.length > 0;
}

// The message a reply would point at: it must exist in THIS room and (if a viewer is given) be one
// that person may see. Returns whether it is a secret message (replies to secrets inherit the guest list).
export async function replyTarget(
  roomId: string,
  messageId: number,
  viewerId?: string,
): Promise<{ restricted: boolean } | undefined> {
  const rows = await db
    .select({ restricted: messages.restricted })
    .from(messages)
    .where(
      and(
        eq(messages.id, messageId),
        eq(messages.roomId, roomId),
        viewerId === undefined ? undefined : visibleTo(viewerId),
      ),
    )
    .limit(1);
  return rows[0];
}

// Does this message exist in this room?
export async function replyTargetExists(roomId: string, messageId: number): Promise<boolean> {
  return (await replyTarget(roomId, messageId)) !== undefined;
}

export async function listMemberIds(roomId: string): Promise<string[]> {
  const rows = await db.select({ userId: roomMembers.userId }).from(roomMembers).where(eq(roomMembers.roomId, roomId));
  return rows.map((r) => r.userId);
}

// Who may receive this message RIGHT NOW? null = everybody in the room (a normal message),
// otherwise the guest list. Live delivery of edits, deletes and reactions uses this too.
export async function getAudience(messageId: number): Promise<string[] | null> {
  const m = await db.select({ restricted: messages.restricted }).from(messages).where(eq(messages.id, messageId)).limit(1);
  if (!m[0]?.restricted) return null;
  const rows = await db
    .select({ userId: messageAudience.userId })
    .from(messageAudience)
    .where(and(eq(messageAudience.messageId, messageId), eq(messageAudience.allowed, true)));
  return rows.map((r) => r.userId);
}

type AudienceResult =
  | { ok: true; audience?: Audience } // no audience = a normal message
  | { ok: false; code: "bad_audience" | "no_recipients"; message: string };

// Work out the guest list for a new message. `hideFrom` is what the sender picked. A reply to a
// secret message keeps that secret's guest list (it can only get SMALLER), so a quote can't leak it.
export async function resolveAudience(input: {
  roomId: string;
  senderId: string;
  hideFrom: string[];
  replyTo?: { id: number; restricted: boolean };
}): Promise<AudienceResult> {
  const hide = [...new Set(input.hideFrom)];
  const parentSecret = input.replyTo?.restricted === true;
  if (hide.length === 0 && !parentSecret) return { ok: true };

  const roomRows = await db.select({ type: rooms.type, isSystem: rooms.isSystem }).from(rooms).where(eq(rooms.id, input.roomId)).limit(1);
  const room = roomRows[0];
  if (!room || room.type !== "group" || room.isSystem) {
    return { ok: false, code: "bad_audience", message: "Secret messages only work in normal groups" };
  }

  const members = await listMemberIds(input.roomId);
  const memberSet = new Set(members);
  if (hide.includes(input.senderId) || hide.some((id) => !memberSet.has(id))) {
    return { ok: false, code: "bad_audience", message: "You can only hide a message from other members of this group" };
  }

  let base = members;
  if (parentSecret && input.replyTo) {
    const rows = await db
      .select({ userId: messageAudience.userId })
      .from(messageAudience)
      .where(and(eq(messageAudience.messageId, input.replyTo.id), eq(messageAudience.allowed, true)));
    const parentAllowed = new Set(rows.map((r) => r.userId));
    base = members.filter((id) => parentAllowed.has(id));
  }
  const hideSet = new Set(hide);
  const allowedIds = base.filter((id) => !hideSet.has(id));
  if (!allowedIds.includes(input.senderId)) {
    return { ok: false, code: "bad_audience", message: "You can't see the message you are replying to" };
  }
  if (allowedIds.length < 2) {
    return { ok: false, code: "no_recipients", message: "A secret message needs at least one other person to receive it" };
  }
  const allowedSet = new Set(allowedIds);
  return { ok: true, audience: { allowedIds, hiddenIds: members.filter((id) => !allowedSet.has(id)) } };
}

// "@name" in the text -> which of those names are really members of this room? Anything else
// (strangers, typos, "email@host.com") is ignored, so you can't tag outsiders.
const MENTION_PATTERN = /(?:^|[^a-z0-9_])@([a-z0-9_]{3,32})/gi;
const MAX_MENTIONS = 20;
export async function resolveMentions(roomId: string, content: string): Promise<string[]> {
  const wanted = new Set<string>();
  for (const match of content.matchAll(MENTION_PATTERN)) {
    if (match[1]) wanted.add(match[1].toLowerCase());
    if (wanted.size >= MAX_MENTIONS) break;
  }
  if (wanted.size === 0) return [];

  const rows = await db
    .select({ username: users.username })
    .from(roomMembers)
    .innerJoin(users, eq(users.id, roomMembers.userId))
    .where(and(eq(roomMembers.roomId, roomId), inArray(users.username, [...wanted])));
  return rows.map((r) => r.username).sort();
}

// "Did I already save a message with this ticket?" (A retry after a dropped connection asks this.)
export async function findByClientId(userId: string, clientId: string): Promise<ChatMessage | undefined> {
  const rows = await db
    .select({ id: messages.id, roomId: messages.roomId })
    .from(messages)
    .where(and(eq(messages.userId, userId), eq(messages.clientId, clientId)))
    .limit(1);
  const hit = rows[0];
  return hit ? await loadMessage(hit.roomId, hit.id) : undefined;
}

// The database assigns the id (the order) and the timestamp. We never invent them.
export async function saveMessage(input: {
  roomId: string;
  userId: string;
  username: string;
  content: string;
  replyToId?: number;
  clientId?: string;
  // Set = a SECRET message: only these people may see it (see resolveAudience).
  audience?: Audience;
}): Promise<ChatMessage> {
  const mentions = await resolveMentions(input.roomId, input.content);
  const audience = input.audience;
  // The message and its guest list are saved together or not at all (a secret with no guest
  // list would be hidden from everybody, a guest list with no message would be junk).
  const row = await db.transaction(async (tx) => {
    const rows = await tx
      .insert(messages)
      .values({
        roomId: input.roomId,
        userId: input.userId,
        content: input.content,
        replyToId: input.replyToId ?? null,
        mentions,
        clientId: input.clientId ?? null,
        restricted: audience !== undefined,
      })
      // The same ticket twice = the same message: do nothing, then hand back the one we have.
      .onConflictDoNothing({ target: [messages.userId, messages.clientId] })
      .returning({ id: messages.id, createdAt: messages.createdAt });
    const inserted = rows[0];
    if (inserted && audience) {
      await tx.insert(messageAudience).values([
        ...audience.allowedIds.map((userId) => ({ messageId: inserted.id, userId, allowed: true })),
        ...audience.hiddenIds.map((userId) => ({ messageId: inserted.id, userId, allowed: false })),
      ]);
    }
    return inserted;
  });
  if (!row) {
    const existing = input.clientId ? await findByClientId(input.userId, input.clientId) : undefined;
    if (!existing) throw new Error("Insert returned no row");
    return existing;
  }

  // A reply needs the original's preview, so load it back; a plain message is built directly.
  if (input.replyToId !== undefined || audience) {
    const full = await loadMessage(input.roomId, row.id);
    if (full) return full;
  }
  return {
    id: row.id,
    roomId: input.roomId,
    userId: input.userId,
    username: input.username,
    content: input.content,
    createdAt: row.createdAt.toISOString(),
    editedAt: null,
    deletedAt: null,
    replyTo: null,
    mentions,
    reactions: [],
    hiddenFrom: [],
  };
}

// A chat someone deleted from their list comes back when a new message arrives.
// Returns who it came back for (so we can tell their screens).
export async function unhideRoom(roomId: string): Promise<string[]> {
  const rows = await db
    .update(roomMembers)
    .set({ hidden: false })
    .where(and(eq(roomMembers.roomId, roomId), eq(roomMembers.hidden, true)))
    .returning({ userId: roomMembers.userId });
  return rows.map((r) => r.userId);
}

// The point where this person last deleted the chat (0 = never): older messages are not theirs to see.
async function clearedBeforeFor(roomId: string, userId: string): Promise<number> {
  const rows = await db
    .select({ clearedBeforeId: roomMembers.clearedBeforeId })
    .from(roomMembers)
    .where(and(eq(roomMembers.roomId, roomId), eq(roomMembers.userId, userId)))
    .limit(1);
  return rows[0]?.clearedBeforeId ?? 0;
}

// One page of OLDER history: up to `limit` messages with an id below `beforeId`, oldest-first, plus
// whether even older ones exist. Paging by "older than id N" (not "page 3") stays correct while new
// messages keep arriving.
export async function olderMessages(
  roomId: string,
  userId: string,
  beforeId: number,
  limit = HISTORY_LIMIT,
): Promise<{ messages: ChatMessage[]; hasMore: boolean }> {
  const clearedBefore = await clearedBeforeFor(roomId, userId);
  const rows = await selectMessages()
    .where(and(eq(messages.roomId, roomId), gt(messages.id, clearedBefore), lt(messages.id, beforeId), visibleTo(userId)))
    .orderBy(desc(messages.id))
    .limit(limit + 1); // one extra row only to learn "is there more?"
  const hasMore = rows.length > limit;
  return { messages: await toChatMessages(rows.slice(0, limit).reverse()), hasMore };
}

// Newest N messages THIS PERSON may see, returned oldest-first so a screen can render them top to
// bottom. "May see" = newer than the point where they last deleted the chat (if ever).
// Uses the (roomId, id) index we built in Phase 2.
export async function recentMessages(
  roomId: string,
  userId: string,
  limit = HISTORY_LIMIT,
): Promise<ChatMessage[]> {
  const markerRows = await db
    .select({ clearedBeforeId: roomMembers.clearedBeforeId })
    .from(roomMembers)
    .where(and(eq(roomMembers.roomId, roomId), eq(roomMembers.userId, userId)))
    .limit(1);
  const clearedBefore = markerRows[0]?.clearedBeforeId ?? 0;

  const rows = await selectMessages()
    .where(and(eq(messages.roomId, roomId), gt(messages.id, clearedBefore), visibleTo(userId)))
    .orderBy(desc(messages.id))
    .limit(limit);
  return toChatMessages(rows.reverse());
}
