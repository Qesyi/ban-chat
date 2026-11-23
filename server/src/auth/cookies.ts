import type { FastifyReply } from "fastify";
import { env } from "../config.js";

export const COOKIE_NAME = "token";
const COOKIE_MAX_AGE_SECONDS = 7 * 24 * 60 * 60; // 7 days

const baseOptions = {
  httpOnly: true, // JavaScript on the page can't read it
  sameSite: "lax" as const, // basic protection against CSRF
  secure: env.NODE_ENV === "production", // HTTPS-only in production
  path: "/",
};

export function setAuthCookie(reply: FastifyReply, token: string) {
  reply.setCookie(COOKIE_NAME, token, { ...baseOptions, maxAge: COOKIE_MAX_AGE_SECONDS });
}

export function clearAuthCookie(reply: FastifyReply) {
  reply.clearCookie(COOKIE_NAME, baseOptions);
}
