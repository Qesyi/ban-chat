import "dotenv/config";
import { z } from "zod";

// "Who may we believe about the visitor's address?" (Fastify's trustProxy.)
//   false         = nobody: the address is whoever connected (right on your own PC)
//   true          = believe the X-Forwarded-For header (ONLY safe when the server can be reached
//                   solely through your own reverse proxy, e.g. Caddy inside Docker)
//   10.0.0.0/8,.. = believe it only when the connection comes from these addresses
function parseTrustProxy(value: string): boolean | string[] {
  const v = value.trim();
  if (v === "" || v.toLowerCase() === "false") return false;
  if (v.toLowerCase() === "true") return true;
  return v.split(",").map((part) => part.trim()).filter(Boolean);
}

// Check the "settings" once at startup. If something is missing, crash NOW
// with a clear message instead of failing mysteriously later.
const envSchema = z
  .object({
    DATABASE_URL: z.string().min(1),
    REDIS_URL: z.string().min(1).default("redis://localhost:6379"),
    JWT_SECRET: z.string().min(32, "JWT_SECRET must be at least 32 characters"),
    PORT: z.coerce.number().default(3000),
    CLIENT_ORIGIN: z
      .string()
      .url()
      .default("http://localhost:5173")
      .transform((u) => new URL(u).origin),
    NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
    // Put this behind Caddy (or any proxy)? Then set it, or every visitor looks like the proxy.
    TRUST_PROXY: z.string().default("false").transform(parseTrustProxy),
  })
  // Rules that only make sense for a REAL deployment: a mistake here must stop the server from
  // starting, not quietly weaken it.
  .superRefine((v, ctx) => {
    if (v.NODE_ENV !== "production") return;
    if (/replace_me|change_me|changeme|secret_here/i.test(v.JWT_SECRET)) {
      ctx.addIssue({ code: "custom", path: ["JWT_SECRET"], message: "JWT_SECRET still looks like the .env.example placeholder: generate a real random one" });
    }
    const url = new URL(v.CLIENT_ORIGIN);
    const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    if (url.protocol !== "https:" && !local) {
      ctx.addIssue({ code: "custom", path: ["CLIENT_ORIGIN"], message: "In production CLIENT_ORIGIN must be an https:// address (the login cookie is HTTPS-only)" });
    }
  });

// A function (not only a constant) so a test can try different settings.
export const parseEnv = (source: NodeJS.ProcessEnv) => envSchema.parse(source);
export const env = parseEnv(process.env);
