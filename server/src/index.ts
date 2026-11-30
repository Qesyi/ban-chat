import { buildApp } from "./app.js";
import { env } from "./config.js";
import { ensureGeneralRoom } from "./chat/general.js";

const app = buildApp();

// Polite shutdown: when Docker (or Ctrl+C) says "stop", stop taking new visitors, close the
// connections properly (browsers reconnect by themselves) and only then exit. If that takes too
// long we give up and leave anyway.
let stopping = false;
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    app.log.info({ signal }, "shutting down");
    setTimeout(() => process.exit(1), 10_000).unref();
    app
      .close()
      .then(() => process.exit(0))
      .catch((err) => {
        app.log.error(err);
        process.exit(1);
      });
  });
}

try {
  await ensureGeneralRoom();
  await app.listen({ port: env.PORT, host: "0.0.0.0" });
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
