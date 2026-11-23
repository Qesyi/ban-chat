import { z } from "zod";

// bcrypt only reads the first 72 BYTES of a password. Emoji and accented
// letters take more than 1 byte, so we count bytes, not characters.
const passwordRule = z
  .string()
  .min(8, "Password must be at least 8 characters")
  .refine((pw) => Buffer.byteLength(pw, "utf8") <= 72, {
    message: "Password is too long (max 72 bytes)",
  });

export const registerSchema = z.object({
  username: z
    .string()
    .trim()
    .toLowerCase()
    .min(3, "Username must be at least 3 characters")
    .max(32, "Username must be at most 32 characters")
    .regex(/^[a-z0-9_]+$/, "Username can only use letters, numbers, and underscores"),
  email: z.string().trim().toLowerCase().email("Please enter a valid email"),
  password: passwordRule,
});

// Login is deliberately lenient: it only checks "is this the right shape?".
// Whether the password is CORRECT is bcrypt's job, not the bouncer's.
export const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(1, "Password is required"),
});

// Editing your own profile. (Username stays fixed: it is also your handle for "add by username".)
// Send what you want to change: "about", "showPresence", or both (but not neither).
export const updateProfileSchema = z
  .object({
    about: z.string().trim().max(139, "About must be at most 139 characters").optional(),
    showPresence: z.boolean().optional(),
  })
  .refine((v) => v.about !== undefined || v.showPresence !== undefined, {
    message: "Nothing to update",
  });

export type RegisterInput = z.infer<typeof registerSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
