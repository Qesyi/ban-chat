import { and, desc, eq, gt } from "drizzle-orm";
import { db } from "../db/client.js";
import { messages, roomMembers, users } from "../db/schema.js";

export const HISTORY_LIMIT = 50;

// What clients receive. Dates are ISO strings because JSON has no Date type.
export type ChatMessage = {
  id: number;
  roomId: string;
  userId: string;
  username: string;
  content: string;
  createdAt: string;
};

// THE guest-list check. Primary key (roomId, userId) makes this a fast lookup.
export async function isMember(roomId: string, userId: string): Promise<boolean> {
  const rows = await db
    .select({ userId: roomMembers.userId })
    .from(roomMembers)
    .where(and(eq(roomMembers.roomId, roomId), eq(roomMembers.userId, userId)))
    .limit(1);
  return rows.length > 0;
}

// The database assigns the id (the order) and the timestamp. We never invent them.
export async function saveMessage(input: {
  roomId: string;
  userId: string;
  username: string;
  content: string;
}): Promise<ChatMessage> {
  const rows = await db
    .insert(messages)
    .values({ roomId: input.roomId, userId: input.userId, content: input.content })
    .returning({ id: messages.id, createdAt: messages.createdAt });
  const row = rows[0];
  if (!row) throw new Error("Insert returned no row");
  return { ...input, id: row.id, createdAt: row.createdAt.toISOString() };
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

// Newest N messages THIS PERSON may see, returned oldest-first so a screen can render them top to
// bottom. "May see" = newer than the point where they last pressed "Clear chat" (if ever).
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

  const rows = await db
    .select({
      id: messages.id,
      roomId: messages.roomId,
      userId: messages.userId,
      username: users.username,
      content: messages.content,
      createdAt: messages.createdAt,
    })
    .from(messages)
    .innerJoin(users, eq(users.id, messages.userId))
    .where(and(eq(messages.roomId, roomId), gt(messages.id, clearedBefore)))
    .orderBy(desc(messages.id))
    .limit(limit);
  return rows.reverse().map((r) => ({ ...r, createdAt: r.createdAt.toISOString() }));
}
