import "@fastify/jwt";

declare module "@fastify/jwt" {
  interface FastifyJWT {
    payload: { sub: string }; // what we put INTO the token
    user: { sub: string; iat: number; exp: number }; // what we get back after verifying
  }
}
