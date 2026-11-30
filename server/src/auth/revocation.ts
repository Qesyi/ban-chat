import { Redis } from "ioredis";

type Logger = { warn: (obj: object, msg?: string) => void };

// ELI5: every login ticket (token) gets its own serial number (`jti`). When someone logs out we
// write that serial number on a "cancelled tickets" board in Redis. The doorman (requireAuth)
// checks the board on every visit. The note on the board expires when the ticket would have
// expired anyway, so the board never fills up with old junk.
//
// Redis down? We let the ticket through (fail OPEN) and log it: a Redis outage must not lock
// everybody out of the app. Chat itself needs Redis, so the window is short.
export function createRevocations(opts: { redisUrl: string; prefix: string; log: Logger }) {
  const redis = new Redis(opts.redisUrl, { commandTimeout: 3000 });
  redis.on("error", (err) => opts.log.warn({ err }, "revocation redis error"));

  const key = (jti: string) => `${opts.prefix}revoked:${jti}`;

  // Cancel a ticket for `ttlSeconds` (its remaining life).
  async function revoke(jti: string, ttlSeconds: number): Promise<void> {
    await redis.set(key(jti), "1", "EX", Math.max(1, Math.ceil(ttlSeconds)));
  }

  async function isRevoked(jti: string): Promise<boolean> {
    try {
      return (await redis.exists(key(jti))) === 1;
    } catch (err) {
      opts.log.warn({ err }, "revocation check failed; letting the token through");
      return false;
    }
  }

  async function close() {
    await redis.quit().catch(() => undefined);
    redis.disconnect();
  }

  return { revoke, isRevoked, close };
}

export type Revocations = ReturnType<typeof createRevocations>;
