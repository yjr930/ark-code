import { Buffer } from "node:buffer";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { WebSocket } from "ws";

const socketLimit = 16 * 1024 * 1024;
const sseLimit = 1024 * 1024;

// A full snapshot may exceed the limit on an empty transport. Once bytes are pending,
// disconnect before skipping an incremental frame so the client can resynchronize.
function fits(pending: number, limit: number, frame: string | number): boolean {
  return pending === 0 || pending + (typeof frame === "string" ? Buffer.byteLength(frame) : frame) <= limit;
}

// Termination can precede the close event and the removal of subscriptions.
const terminated = new WeakSet<WebSocket>();
// Keep one oversized write separate from the normal queue until ws finishes writing it.
// The identity of the reservation distinguishes a late callback from a newer write.
const oversized = new WeakMap<WebSocket, { bytes: number }>();

export function terminateSocket(socket: WebSocket): void {
  if (terminated.has(socket)) return;
  terminated.add(socket);
  oversized.delete(socket);
  try { socket.terminate?.(); } catch { /* Keep other subscribers independent of transport failures. */ }
}

export function closeSocket(socket: WebSocket, code?: number, reason?: string): void {
  if (terminated.has(socket)) return;
  try { socket.close(code, reason); } catch { terminateSocket(socket); }
}

// Every JSON frame takes at least one byte. Check that before generating it.
export function canSendSocket(socket: WebSocket, bytes = 1): boolean {
  if (terminated.has(socket)) return false;
  try {
    if (socket.readyState !== undefined && socket.readyState !== (socket.OPEN ?? 1)) return false;
    const pending = socket.bufferedAmount ?? 0;
    if (pending === 0) {
      oversized.delete(socket);
      return true;
    }
    const reservation = oversized.get(socket);
    if (reservation) reservation.bytes = Math.min(reservation.bytes, pending);
    if (bytes <= socketLimit && fits(pending, socketLimit + (reservation?.bytes ?? 0), bytes)) return true;
  } catch { /* A transport that cannot report its state cannot accept another frame. */ }
  terminateSocket(socket);
  return false;
}

export function sendJson(socket: WebSocket, payload: unknown): boolean {
  if (!canSendSocket(socket)) return false;
  try {
    const frame = JSON.stringify(payload);
    const bytes = Buffer.byteLength(frame);
    if (!canSendSocket(socket, bytes)) return false;
    if (bytes <= socketLimit) {
      socket.send(frame);
      return true;
    }
    const reservation = { bytes };
    oversized.set(socket, reservation);
    socket.send(frame, (error) => {
      if (oversized.get(socket) === reservation) oversized.delete(socket);
      if (error) terminateSocket(socket);
    });
    return !terminated.has(socket);
  } catch {
    terminateSocket(socket);
    return false;
  }
}

export function pingSocket(socket: WebSocket): boolean {
  if (!canSendSocket(socket, 2)) return false; // Unmasked server ping with an empty payload.
  try {
    socket.ping();
    return true;
  } catch {
    terminateSocket(socket);
    return false;
  }
}

export class SseSubscribers {
  private readonly subscribers = new Map<ServerResponse, () => void>();

  get size(): number { return this.subscribers.size; }

  attach(request: IncomingMessage, response: ServerResponse): void {
    const heartbeat = setInterval(() => this.write(response, ": heartbeat\n\n"), 15_000);
    heartbeat.unref();
    const cleanup = () => {
      clearInterval(heartbeat);
      this.subscribers.delete(response);
      request.off("close", cleanup);
      response.off("close", cleanup);
      response.off("error", cleanup);
    };
    this.subscribers.set(response, cleanup);
    request.once("close", cleanup);
    response.once("close", cleanup);
    response.once("error", cleanup);
    this.write(response, ": connected\n\n");
  }

  broadcast(event: string, data: unknown): void {
    let frame: string | undefined;
    const encode = () => frame ??= `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const response of this.subscribers.keys()) this.write(response, encode);
  }

  private write(response: ServerResponse, frame: string | (() => string)): void {
    const cleanup = this.subscribers.get(response);
    if (!cleanup) return;
    try {
      if (response.writableEnded || response.destroyed) return cleanup();
      const pending = response.writableLength ?? 0;
      if (pending < sseLimit) {
        const text = typeof frame === "string" ? frame : frame();
        if (fits(pending, sseLimit, text)) {
          // A false return still means Node accepted the frame. Check writableLength on the next write.
          response.write(text);
          return;
        }
      }
    } catch { /* Disconnect this subscriber on a synchronous write failure. */ }
    cleanup();
    try { response.destroy(); } catch { /* The subscriber has already been removed. */ }
  }
}
