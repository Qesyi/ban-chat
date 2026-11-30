import type { FastifyReply, FastifyRequest } from "fastify";

// Put this in front of any route that needs a logged-in user:
//   app.get("/something", { preHandler: requireAuth }, handler)
export async function requireAuth(request: FastifyRequest, reply: FastifyReply) {
  try {
    await request.jwtVerify(); // reads the cookie, checks signature + expiry
  } catch {
    return reply.status(401).send({ error: "Not authenticated" });
  }
  // A correctly signed ticket can still have been cancelled by logging out. (Old tickets
  // without a serial number simply can't be cancelled; they die at their expiry date.)
  const jti = request.user.jti;
  if (jti && (await request.server.revocations.isRevoked(jti))) {
    return reply.status(401).send({ error: "Not authenticated" });
  }
}
