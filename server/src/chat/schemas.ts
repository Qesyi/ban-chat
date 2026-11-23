import { z } from "zod";

// Same style as usernames: lowercase, no spaces, so "General" and "general" can't coexist.
const roomName = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9_-]{3,32}$/, "3-32 characters: lowercase letters, numbers, _ or -");

// Usernames are stored lowercase, so we look them up lowercase.
const username = z.string().trim().toLowerCase().min(1, "Username is required").max(32);

export const createRoomSchema = z.object({ name: roomName });
// Editing a group: send only what you want to change. An empty description clears it.
export const updateRoomSchema = z
  .object({
    name: roomName.optional(),
    description: z.string().trim().max(200, "Description must be at most 200 characters").optional(),
  })
  .refine((v) => v.name !== undefined || v.description !== undefined, { message: "Nothing to change" });
export const setRoleSchema = z.object({ role: z.enum(["member", "admin"]) });
// "I have received / read up to message N." Send either or both.
const messageId = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const receiptSchema = z
  .object({ read: messageId.optional(), delivered: messageId.optional() })
  .refine((v) => v.read !== undefined || v.delivered !== undefined, { message: "Nothing to report" });
export const transferSchema = z.object({ userId: z.uuid() });
export const addMemberSchema = z.object({ username });
export const createDmSchema = z.object({ username });
export const roomParamsSchema = z.object({ id: z.uuid() });
export const memberParamsSchema = z.object({ id: z.uuid(), userId: z.uuid() });
