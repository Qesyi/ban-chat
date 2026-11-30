import type { FastifyRequest } from "fastify";
import { COOKIE_NAME } from "../auth/cookies.js";

// WHO is making the request, for rate limiting: the logged-in PERSON (read from the login cookie),
// otherwise the network address. Counting per person means someone behind a shared address
// (a school, a phone network) is not punished for their neighbours, and a spammer cannot dodge the
// limit just by changing address.
function limitKey(request: FastifyRequest): string {
  const token = request.cookies?.[COOKIE_NAME];
  if (token) {
    try {
      const payload = request.server.jwt.verify<{ sub?: string }>(token);
      if (payload.sub) return `u:${payload.sub}`;
    } catch {
      // bad or expired cookie: treat as anonymous
    }
  }
  return `ip:${request.ip}`;
}

// Route settings for "at most `max` requests per `timeWindow` per person".
export type UserLimit = (max: number, timeWindow: string) => {
  config: { rateLimit: { max: number; timeWindow: string; keyGenerator: (request: FastifyRequest) => string } };
};

// `overrideMax` replaces every limit: tests pass a big number (so many requests don't trip it)
// or a tiny one (to prove the limit works).
export function createUserLimit(overrideMax?: number): UserLimit {
  return (max, timeWindow) => ({
    config: { rateLimit: { max: overrideMax ?? max, timeWindow, keyGenerator: limitKey } },
  });
}

// How much is "normal use" for each kind of action (per person).
export const LIMITS = {
  createRoom: [10, "1 hour"],
  addMember: [60, "1 hour"],
  startDm: [30, "1 hour"],
  receipts: [240, "1 minute"],
  adminAction: [30, "1 minute"], // rename, roles, transfer, remove, hide, delete room
  editMessage: [30, "1 minute"], // edit or delete a message
  react: [60, "1 minute"],
  listRooms: [60, "1 minute"],
  readHistory: [120, "1 minute"],
} as const satisfies Record<string, readonly [number, string]>;
