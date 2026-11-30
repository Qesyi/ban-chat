import "@fastify/jwt";
import type { Revocations } from "./revocation.js";

declare module "@fastify/jwt" {
  interface FastifyJWT {
    payload: { sub: string }; // what we put INTO the token
    user: { sub: string; jti?: string; iat: number; exp: number }; // what we get back after verifying
  }
}

declare module "fastify" {
  interface FastifyInstance {
    revocations: Revocations;
  }
}
