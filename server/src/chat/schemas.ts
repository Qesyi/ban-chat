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
export const addMemberSchema = z.object({ username });
export const createDmSchema = z.object({ username });
export const roomParamsSchema = z.object({ id: z.uuid() });
export const memberParamsSchema = z.object({ id: z.uuid(), userId: z.uuid() });
