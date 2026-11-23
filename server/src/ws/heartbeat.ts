import type { FastifyInstance } from "fastify";
import type { WebSocket } from "ws";

// Every `intervalMs`, ask every connection "are you still there?" (a WebSocket "ping").
// Browsers answer automatically with a "pong". Anyone who didn't answer the LAST ask
// is treated as gone and disconnected.
export function registerHeartbeat(app: FastifyInstance, intervalMs: number) {
  let timer: NodeJS.Timeout | undefined;

  app.addHook("onReady", async () => {
    // Connections that have answered since the last check.
    const answered = new WeakSet<WebSocket>();

    app.websocketServer.on("connection", (socket) => {
      answered.add(socket); // brand new, so obviously alive
      socket.on("pong", () => answered.add(socket));
    });

    timer = setInterval(() => {
      for (const socket of app.websocketServer.clients) {
        if (!answered.has(socket)) {
          socket.terminate(); // silent for a whole round: drop it (this also cleans up its rooms)
          continue;
        }
        answered.delete(socket); // must answer again before the next check
        socket.ping();
      }
    }, intervalMs);
    timer.unref(); // a forgotten timer must never keep the process alive
  });

  // Stop the timer when the app closes, or tests would never finish.
  app.addHook("onClose", async () => {
    clearInterval(timer);
  });
}
