// After the service build, run from app/: node --test packages/agent-service/scripts/memory-diagnostics.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import cookie from "@fastify/cookie";
import Fastify from "fastify";
import { registerMemoryDiagnostics } from "../dist/memory-diagnostics.js";
import { sessionListCacheStats } from "../dist/session-list.js";
import { TerminalHistory } from "../dist/terminal-history.js";
import { TerminalService } from "../dist/terminal.js";

test("terminal stats include temporary and exited handles and count allocated ring bytes", () => {
  // Supply existing handles directly so the test never starts a shell or repairs spawn helpers.
  const terminals = Object.create(TerminalService.prototype);
  const history = new TerminalHistory(16);
  const exited = new TerminalHistory(8);
  terminals.handles = new Map([
    ["first", new Map([["active", { info: { status: "running" }, temporary: true, subscriptions: new Map([[{}, null], [{}, null]]), history }]])],
    ["second", new Map([["done", { info: { status: "exited" }, subscriptions: new Map(), history: exited }]])],
  ]);
  assert.equal(history.allocatedBytes, 0);
  history.append("private");
  exited.append("wrapped history");
  assert.deepEqual(terminals.memoryStats(), { loaded: 2, running: 1, webSockets: 2, historyBufferBytes: 48 });
  history.clear();
  assert.equal(terminals.memoryStats().historyBufferBytes, 16);
  terminals.handles.clear();
  assert.deepEqual(terminals.memoryStats(), { loaded: 0, running: 0, webSockets: 0, historyBufferBytes: 0 });
});

test("memory diagnostics collect counters on demand behind the server cookie hook", async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  await app.register(cookie);
  app.addHook("onRequest", async (request, reply) => {
    if (request.cookies.arkcode_session !== "fixture") return reply.code(401).send();
  });
  let samples = 0;
  const agentStats = { sessions: { loaded: 3 }, subagents: { runs: 1 } };
  const terminalStats = { loaded: 2, running: 1, webSockets: 0, historyBufferBytes: 32 };
  const sseSubscribers = new Set();
  registerMemoryDiagnostics(app, {
    agents: { memoryStats() { samples++; return agentStats; } },
    terminals: { memoryStats: () => terminalStats },
    sseSubscribers,
  });
  const url = "/api/diagnostics/memory";
  const denied = await app.inject({ url, headers: { authorization: "Bearer fixture" } });
  assert.equal(denied.statusCode, 401);
  assert.equal(samples, 0);

  sseSubscribers.add({});
  const response = await app.inject({ url, cookies: { arkcode_session: "fixture" } });
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(samples, 1);
  const { process: usage, ...stats } = response.json();
  assert.deepEqual(Object.keys(usage).sort(), Object.keys(process.memoryUsage()).sort());
  assert.ok(Object.values(usage).every(Number.isFinite));
  assert.deepEqual(stats, { ...agentStats, terminals: terminalStats, sessionList: sessionListCacheStats(), sseSubscribers: 1 });
});
