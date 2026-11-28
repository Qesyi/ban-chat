import { sql } from "drizzle-orm";
import {
  pgTable,
  pgEnum,
  uuid,
  varchar,
  text,
  timestamp,
  bigserial,
  bigint,
  index,
  primaryKey,
  check,
  boolean,
  uniqueIndex,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";

// USERS: one row per person.
export const users = pgTable("users", {
  id: uuid("id").primaryKey().defaultRandom(),
  username: varchar("username", { length: 32 }).notNull().unique(),
  email: varchar("email", { length: 255 }).notNull().unique(),
  // bcrypt hash, NEVER the real password
  passwordHash: varchar("password_hash", { length: 255 }).notNull(),
  // The short "about" line on someone's profile (like WhatsApp's "Hey there! I am using...").
  // Empty string = nothing written yet. 139 characters is WhatsApp's limit too.
  about: varchar("about", { length: 139 }).notNull().default(""),
  // Privacy switch (like WhatsApp's "last seen & online"): false = I show nobody when I'm online
  // or when I was last seen, and I don't see theirs either.
  showPresence: boolean("show_presence").notNull().default(true),
  // When my last connection closed. Updated only on disconnect (not on every heartbeat).
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

// Two kinds of rooms. A DM is just a tiny private room with exactly two members.
export const roomType = pgEnum("room_type", ["group", "direct"]);

// ROOMS: a place where messages live (group chats AND direct messages).
export const rooms = pgTable(
  "rooms",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    type: roomType("type").notNull().default("group"),
    // Groups have a name. DMs don't (the UI shows the other person's name).
    // NOT unique: two different people may both have a "family" group. The room's id is its
    // identity; the name is only a label. (The one exception is the system room, see below.)
    name: varchar("name", { length: 64 }),
    // DMs only: both user ids, sorted, joined with ":". The UNIQUE constraint makes it
    // impossible for two people to end up with two separate DM rooms, even if both
    // click "message" at the same instant.
    dmKey: varchar("dm_key", { length: 73 }).unique(),
    // Who OWNS this group right now (the master key). It starts as the person who made it, and
    // can be handed to someone else. NULL for rooms the system made (#general) and for DMs.
    // If the owner deletes their account the room survives (admins can still run it).
    ownerId: uuid("owner_id").references(() => users.id, { onDelete: "set null" }),
    // Optional blurb shown under the group's name (groups only).
    description: varchar("description", { length: 200 }),
    // True only for rooms the SYSTEM owns (#general). Nobody may leave or remove people from
    // them, and their name stays unique (see the partial index below).
    isSystem: boolean("is_system").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // Uniqueness ONLY among system rooms. This is what stops two people signing up at the same
    // instant from creating two #general rooms, without forcing every group name to be unique.
    uniqueIndex("rooms_system_name_unique").on(t.name).where(sql`${t.isSystem}`),
    // The database itself enforces: groups need a name and no dmKey; DMs need a dmKey and no name.
    check(
      "rooms_type_fields_chk",
      sql`(${t.type} = 'group' AND ${t.name} IS NOT NULL AND ${t.dmKey} IS NULL)
       OR (${t.type} = 'direct' AND ${t.dmKey} IS NOT NULL AND ${t.name} IS NULL)`,
    ),
  ],
);

// A helper's badge. The OWNER is not stored here: it is whoever rooms.owner_id points at.
export const memberRole = pgEnum("member_role", ["member", "admin"]);

// ROOM_MEMBERS: the guest list. Who is allowed in which room.
export const roomMembers = pgTable(
  "room_members",
  {
    roomId: uuid("room_id")
      .notNull()
      .references(() => rooms.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    joinedAt: timestamp("joined_at", { withTimezone: true }).notNull().defaultNow(),
    // "admin" helpers may add/remove regular members and edit the group. Everyone starts as "member".
    role: memberRole("role").notNull().default("member"),
    // "Delete chat" (for ME only): this chat is hidden from my list, and I only see messages
    // newer than clearedBeforeId (the newest message when I deleted it). Nothing is really
    // deleted, so everyone else keeps their chat. A new message flips `hidden` back to false.
    hidden: boolean("hidden").notNull().default(false),
    // "I have read up to here": the id of the newest message this person has seen in this room.
    // The unread badge = messages after this (and after clearedBeforeId) that others wrote.
    // It only ever moves FORWARD.
    lastReadId: bigint("last_read_id", { mode: "number" }).notNull().default(0),
    // "My device has received up to here": drives the sender's double tick. Reading implies it.
    lastDeliveredId: bigint("last_delivered_id", { mode: "number" }).notNull().default(0),
    clearedBeforeId: bigint("cleared_before_id", { mode: "number" }),
  },
  (t) => [
    // A person can be on a room's guest list only once.
    primaryKey({ columns: [t.roomId, t.userId] }),
    // "Which rooms is this user in?" (to build their chat list)
    index("room_members_user_id_idx").on(t.userId),
  ],
);

// MESSAGES: one row per chat message.
export const messages = pgTable(
  "messages",
  {
    // bigserial = auto-counting number; gives a cheap, stable order for paging history
    id: bigserial("id", { mode: "number" }).primaryKey(),
    roomId: uuid("room_id")
      .notNull()
      .references(() => rooms.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    // Emptied ("") when the author deletes the message for everyone: the text is really gone.
    content: text("content").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    // Set when the author edits the text. The screen shows "edited".
    editedAt: timestamp("edited_at", { withTimezone: true }),
    // Set when the author deletes the message for everyone. The row stays (so order, and later
    // replies to it, still make sense) but the screen shows "This message was deleted".
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    // "This is a reply to message N" (same room). If that message row ever disappears, the reply stays.
    replyToId: bigint("reply_to_id", { mode: "number" }).references((): AnyPgColumn => messages.id, {
      onDelete: "set null",
    }),
    // Usernames @-mentioned in the text who were members of the room when it was written/edited.
    // (Usernames can't change, so storing them is safe and saves a lookup on every history load.)
    mentions: text("mentions").array().notNull().default([]),
    // A random "ticket number" the sender's browser attaches to each send. If the same ticket
    // arrives twice (a retry after a dropped connection), the message is saved only once.
    // (Rows without a ticket never conflict: Postgres treats NULLs as different.)
    clientId: varchar("client_id", { length: 64 }),
    // "Secret" message: only the people on its guest list (message_audience, allowed = true) may
    // see it. false = a normal message that every member of the room sees.
    restricted: boolean("restricted").notNull().default(false),
  },
  (t) => [
    uniqueIndex("messages_user_client_id_unique").on(t.userId, t.clientId),
    // "Show me the latest messages in room X" is THE query this app runs constantly.
    index("messages_room_id_id_idx").on(t.roomId, t.id),
  ],
);

// MESSAGE_REACTIONS: an emoji stamp on a message. One row per (message, person): each person has at
// most ONE reaction per message, which they can change or remove.
export const messageReactions = pgTable(
  "message_reactions",
  {
    messageId: bigint("message_id", { mode: "number" })
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    emoji: varchar("emoji", { length: 16 }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.messageId, t.userId] })],
);

// MESSAGE_AUDIENCE: the guest list of a SECRET message (messages.restricted = true).
// One row per person who was in the room when it was sent: allowed = true (may see it) or
// false (left out on purpose; this is what the "Hidden from Sam" label reads). Someone with NO
// row (e.g. who joined the group later) is NOT allowed: the list is an allow-list, so a mistake
// hides a message instead of leaking it.
export const messageAudience = pgTable(
  "message_audience",
  {
    messageId: bigint("message_id", { mode: "number" })
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    allowed: boolean("allowed").notNull(),
  },
  (t) => [primaryKey({ columns: [t.messageId, t.userId] })],
);

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
export type Room = typeof rooms.$inferSelect;
export type RoomMember = typeof roomMembers.$inferSelect;
export type Message = typeof messages.$inferSelect;
