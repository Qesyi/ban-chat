import { z } from "zod";

export const MAX_MESSAGE_LENGTH = 2000;

export const clientMessageSchema = z.discriminatedUnion("type", [
  // "I want to listen to this room (and show me recent history)"
  z.object({ type: z.literal("join"), roomId: z.uuid() }),
  // "Post this to the room"
  z.object({
    type: z.literal("send"),
    roomId: z.uuid(),
    content: z.string().trim().min(1).max(MAX_MESSAGE_LENGTH),
    // Optional: "this is a reply to message N"
    replyTo: z.number().int().positive().optional(),
    // Optional: a random ticket for THIS send. Retrying with the same ticket can never post twice,
    // and the echo carries it back so the sender's screen can swap "sending..." for the real message.
    clientId: z
      .string()
      .regex(/^[A-Za-z0-9_-]{8,64}$/)
      .optional(),
  }),
  // "I'm typing in this room" (never stored; the client repeats it every few seconds while typing)
  z.object({ type: z.literal("typing"), roomId: z.uuid() }),
]);

export type ClientMessage = z.infer<typeof clientMessageSchema>;
