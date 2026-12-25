import type { WebSocket } from "ws";
import { pingSocket, sendJson, terminateSocket } from "./outbound-flow.js";

export const heartbeatIntervalMs = 15_000;

/**
 * Keeps a WebSocket connection observable for both sides. The protocol ping makes the client answer with a pong, and the optional `ping` message lets the browser detect a connection that stopped delivering data.
 */
export function startHeartbeat(socket: WebSocket, options: { notice?: boolean; intervalMs?: number } = {}): () => void {
  const intervalMs = options.intervalMs ?? heartbeatIntervalMs;
  let answered = true;
  const timer = setInterval(() => {
    if (!answered) {
      stop();
      terminateSocket(socket);
      return;
    }
    answered = false;
    if (!pingSocket(socket) || (options.notice && !sendJson(socket, { type: "ping" }))) stop();
  }, intervalMs);
  const onPong = () => { answered = true; };
  const stop = () => {
    clearInterval(timer);
    socket.off("pong", onPong);
    socket.off("close", stop);
  };
  socket.on("pong", onPong);
  socket.once("close", stop);
  return stop;
}
