// After the service build, run from app/: node --test packages/agent-service/scripts/outbound-flow.test.mjs
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { AgentService } from "../dist/agents.js";
import { pingSocket, sendJson, SseSubscribers } from "../dist/outbound-flow.js";
import { TerminalHistory } from "../dist/terminal-history.js";
import { TerminalService } from "../dist/terminal.js";
import { startHeartbeat } from "../dist/websocket-heartbeat.js";

const wsLimit = 16 * 1024 * 1024;
const sseLimit = 1024 * 1024;

class Socket extends EventEmitter {
  readyState = 1;
  OPEN = 1;
  bufferedAmount = 0;
  sent = [];
  pings = 0;
  terminations = 0;
  send(frame) { this.sent.push(frame); }
  ping() { this.pings++; }
  // Delay the close event and keep readyState OPEN to exercise the termination guard.
  terminate() { this.terminations++; }
}

test("WebSocket limits use UTF-8 bytes and allow an exact fit; termination suppresses later serialization", () => {
  const socket = new Socket();
  const message = { text: "漢😀" };
  const frame = JSON.stringify(message);
  socket.bufferedAmount = wsLimit - Buffer.byteLength(frame);
  assert.equal(sendJson(socket, message), true);
  socket.bufferedAmount++;
  assert.equal(sendJson(socket, message), false);
  assert.deepEqual(socket.sent, [frame]);
  let calls = 0;
  const payload = { toJSON() { calls++; return message; } };
  socket.bufferedAmount = 0;
  assert.equal(sendJson(socket, payload), false);
  assert.equal(socket.terminations, 1);
  const full = new Socket();
  full.bufferedAmount = wsLimit;
  assert.equal(sendJson(full, payload), false);
  assert.equal(full.terminations, 1);
  assert.equal(calls, 0);
});

test("an empty WebSocket accepts a large snapshot while a pending byte prevents another", () => {
  const socket = new Socket();
  const snapshot = { text: "x".repeat(wsLimit) };
  assert.equal(sendJson(socket, snapshot), true);
  assert.ok(socket.sent[0].length > wsLimit);
  socket.bufferedAmount = 1;
  assert.equal(sendJson(socket, snapshot), false);
  assert.equal(socket.sent.length, 1);
  assert.equal(socket.terminations, 1);
});

class BufferedSocket extends Socket {
  callbacks = [];
  send(frame, callback) {
    const bytes = Buffer.byteLength(frame);
    this.sent.push(bytes);
    this.bufferedAmount += bytes;
    if (callback) this.callbacks.push(callback);
  }
  ping() { this.bufferedAmount += 2; super.ping(); }
}

const oversizedSnapshot = { text: "x".repeat(wsLimit) };

test("an oversized snapshot leaves one normal queue for message_start and heartbeat while its callback waits", () => {
  const socket = new BufferedSocket();
  const snapshot = { text: "漢".repeat(Math.ceil(wsLimit / 3)) };
  assert.equal(sendJson(socket, snapshot), true);
  const reserved = socket.bufferedAmount;
  assert.ok(reserved > wsLimit);
  assert.equal(sendJson(socket, { type: "message_start" }), true);
  assert.equal(pingSocket(socket), true);
  assert.equal(sendJson(socket, { type: "ping" }), true);
  assert.equal(socket.callbacks.length, 1);
  const delta = { text: "😀" };
  socket.bufferedAmount = reserved + wsLimit - Buffer.byteLength(JSON.stringify(delta));
  assert.equal(sendJson(socket, delta), true);
  assert.equal(socket.bufferedAmount, reserved + wsLimit);
  assert.equal(sendJson(socket, delta), false);
  assert.equal(socket.terminations, 1);
});

test("an outstanding oversized write cannot reserve a second oversized frame", () => {
  const socket = new BufferedSocket();
  assert.equal(sendJson(socket, oversizedSnapshot), true);
  assert.equal(sendJson(socket, oversizedSnapshot), false);
  assert.equal(socket.callbacks.length, 1);
  assert.equal(socket.sent.length, 1);
  assert.equal(socket.terminations, 1);
});

test("the oversized callback restores the normal limit even when other bytes remain pending", () => {
  const socket = new BufferedSocket();
  assert.equal(sendJson(socket, oversizedSnapshot), true);
  assert.equal(sendJson(socket, { type: "message_start" }), true);
  socket.bufferedAmount -= socket.sent[0];
  socket.callbacks[0]();
  assert.equal(sendJson(socket, { type: "delta" }), true);
  socket.bufferedAmount = wsLimit;
  assert.equal(sendJson(socket, { type: "delta" }), false);
  assert.equal(socket.terminations, 1);
});

test("draining permits a new reservation, and a late callback cannot release it", () => {
  const socket = new BufferedSocket();
  assert.equal(sendJson(socket, oversizedSnapshot), true);
  socket.bufferedAmount = 0;
  assert.equal(sendJson(socket, oversizedSnapshot), true);
  socket.callbacks[0]();
  assert.equal(sendJson(socket, { type: "message_start" }), true);
  socket.callbacks[1](new Error("write failed"));
  assert.equal(socket.terminations, 1);
  socket.bufferedAmount = 0;
  assert.equal(sendJson(socket, { type: "delta" }), false);
  assert.equal(pingSocket(socket), false);
});

test("AgentService isolates failing peers and keeps delivering to a drained peer and a minimal socket", () => {
  const service = Object.create(AgentService.prototype);
  const slow = new Socket();
  slow.bufferedAmount = wsLimit;
  const failed = new Socket();
  failed.send = () => { throw new Error("write failed"); };
  failed.terminate = () => { failed.terminations++; throw new Error("termination failed"); };
  const healthy = new Socket();
  healthy.bufferedAmount = wsLimit - 128;
  const minimal = { sent: [], send(frame) { this.sent.push(frame); } };
  const handle = { clients: new Map([slow, failed, healthy, minimal].map((peer) => [peer, {}])) };
  service.broadcast(handle, { seq: 1 });
  healthy.bufferedAmount = 0;
  service.broadcast(handle, { seq: 2 });
  assert.equal(slow.terminations, 1);
  assert.equal(failed.terminations, 1);
  assert.deepEqual(healthy.sent, ['{"seq":1}', '{"seq":2}']);
  assert.deepEqual(minimal.sent, healthy.sent);
  service.sendSnapshot(handle, slow); // The overloaded client must not request a display projection.
});

test("TerminalService skips subscriptions on a failed replay and resumes a replacement socket by offset", () => {
  const terminals = Object.create(TerminalService.prototype);
  terminals.workspaces = { get() {} };
  const history = new TerminalHistory(32);
  history.append("terminal");
  const handle = { info: { status: "running" }, history, subscriptions: new Map() };
  terminals.handles = new Map([["workspace", new Map([["id", handle]])]]);
  const slow = new Socket();
  slow.bufferedAmount = wsLimit - 1;
  terminals.connect("workspace", "id", slow);
  assert.equal(slow.terminations, 1);
  assert.equal(slow.listenerCount("message"), 0);
  assert.equal(handle.subscriptions.size, 0);
  const replacement = new Socket();
  terminals.connect("workspace", "id", replacement, 4);
  assert.equal(JSON.parse(replacement.sent[0]).data, "inal");
  replacement.bufferedAmount = wsLimit;
  replacement.emit("message", Buffer.from("{}"));
  assert.equal(replacement.terminations, 1);
  replacement.emit("close");
  assert.equal(handle.subscriptions.size, 0);
  assert.equal(replacement.listenerCount("message"), 0);
});

test("heartbeat preserves ping, notice, pong and missed-pong behavior and stops after overflow", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const socket = new Socket();
  startHeartbeat(socket, { intervalMs: 5, notice: true });
  const slow = new Socket();
  slow.bufferedAmount = wsLimit;
  startHeartbeat(slow, { intervalMs: 5 });
  const notice = new Socket();
  notice.bufferedAmount = wsLimit - 2;
  startHeartbeat(notice, { intervalMs: 5, notice: true });
  t.mock.timers.tick(5);
  assert.deepEqual(socket.sent, ['{"type":"ping"}']);
  assert.equal(slow.pings, 0);
  assert.equal(notice.pings, 1);
  assert.deepEqual(notice.sent, []);
  socket.emit("pong");
  t.mock.timers.tick(5);
  assert.equal(socket.pings, 2);
  assert.equal(socket.terminations, 0);
  t.mock.timers.tick(5);
  for (const peer of [socket, slow, notice]) {
    assert.equal(peer.terminations, 1);
    assert.equal(peer.listenerCount("pong"), 0);
    assert.equal(peer.listenerCount("close"), 0);
  }
});

class Response extends EventEmitter {
  request = new EventEmitter();
  writableLength = 0;
  frames = [];
  destroys = 0;
  write(frame) { this.frames.push(frame); return false; }
  destroy() { this.destroys++; }
}

test("SSE uses the complete event size, isolates failed writes and preserves subscribers after drain", () => {
  const subscribers = new SseSubscribers();
  const slow = new Response();
  const failed = new Response();
  const healthy = new Response();
  for (const peer of [slow, failed, healthy]) subscribers.attach(peer.request, peer);
  failed.write = () => { throw new Error("write failed"); };
  const frame = 'event: changed\ndata: "漢😀"\n\n';
  healthy.writableLength = sseLimit - Buffer.byteLength(frame);
  slow.writableLength = healthy.writableLength + 1;
  subscribers.broadcast("changed", "漢😀");
  assert.equal(subscribers.size, 1);
  for (const peer of [slow, failed]) {
    assert.equal(peer.destroys, 1);
    assert.deepEqual(peer.frames, [": connected\n\n"]);
    assert.equal(peer.request.listenerCount("close"), 0);
    assert.equal(peer.listenerCount("close"), 0);
    assert.equal(peer.listenerCount("error"), 0);
  }
  healthy.writableLength = 0;
  subscribers.broadcast("changed", "漢😀");
  assert.deepEqual(healthy.frames, [": connected\n\n", frame, frame]);
  healthy.request.emit("close");
  assert.equal(subscribers.size, 0);
});

test("SSE controls connection comments, oversized events, lazy serialization and heartbeat cleanup", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const subscribers = new SseSubscribers();
  const full = new Response();
  full.writableLength = sseLimit;
  subscribers.attach(full.request, full);
  assert.equal(full.destroys, 1);
  assert.deepEqual(full.frames, []);
  const peer = new Response();
  subscribers.attach(peer.request, peer);
  subscribers.broadcast("big", "x".repeat(sseLimit));
  assert.ok(peer.frames[1].length > sseLimit);
  peer.writableLength = sseLimit;
  let serialized = false;
  subscribers.broadcast("changed", { toJSON() { serialized = true; } });
  assert.equal(serialized, false);
  assert.equal(peer.destroys, 1);
  const idle = new Response();
  subscribers.attach(idle.request, idle);
  t.mock.timers.tick(15_000);
  assert.deepEqual(idle.frames, [": connected\n\n", ": heartbeat\n\n"]);
  idle.writableLength = sseLimit - 1;
  t.mock.timers.tick(15_000);
  assert.equal(idle.destroys, 1);
  assert.equal(subscribers.size, 0);
  assert.equal(idle.listenerCount("close"), 0);
});
