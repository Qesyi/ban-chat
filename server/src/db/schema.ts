import { sql } from "drizzle-orm";
import {
  pgTable,
  pgEnum,
  uuid,
  varchar,
  text,
  timestamp,
  bigserial,
  index,
  primaryKey,
  check,
  boolean,
  uniqueIndex,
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
    // Who made this group. Only they may add members (for now). NULL for rooms the system
    // made (#general) and for DMs. If that person deletes their account the room survives.
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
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
    content: text("content").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // "Show me the latest messages in room X" is THE query this app runs constantly.
    index("messages_room_id_id_idx").on(t.roomId, t.id),
  ],
);

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
export type Room = typeof rooms.$inferSelect;
export type RoomMember = typeof roomMembers.$inferSelect;
export type Message = typeof messages.$inferSelect;
