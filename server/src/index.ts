import { buildApp } from "./app.js";
import { env } from "./config.js";
import { ensureGeneralRoom } from "./chat/general.js";

const app = buildApp();

try {
  await ensureGeneralRoom();
  await app.listen({ port: env.PORT, host: "0.0.0.0" });
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
