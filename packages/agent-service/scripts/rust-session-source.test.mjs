// After the service build, run from app/: node --test packages/agent-service/scripts/rust-session-source.test.mjs
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import { appendFile, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createRustSourceLookup, RustSourceLookup } from "../dist/rust-session-source.js";

// A real request timeout must never make a fallback assertion pass.
const deadline = { timeout: 3_000 };
const active = '{"cache":"miss","status":"active"}\n';
const historical = '{"cache":"hit","status":"historical"}\n';

function fakeWorker() {
  return Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    killed: false,
    kill() { this.killed = true; return true; },
  });
}

async function fixture(t, spawn = fakeWorker) {
  const now = new Date().toISOString();
  const directory = join(fileURLToPath(new URL("../../../../.onetime/", import.meta.url)), now.slice(0, 10));
  await mkdir(directory, { recursive: true });
  const folder = await mkdtemp(join(directory, `${now.slice(11, 19).replaceAll(":", "")}-rust-session-source-`));
  const path = join(folder, "session.jsonl");
  await writeFile(path, '{"type":"session","id":"session","version":3}\n');
  const request = { path, sessionId: "session", entryId: "entry", messageId: "message", leafEntryId: "leaf" };
  const sent = new EventEmitter();
  const workers = [];
  const lines = [];
  const lookup = new RustSourceLookup(() => {
    const worker = spawn();
    workers.push(worker);
    let buffer = "";
    worker.stdin.setEncoding("utf8").on("data", chunk => {
      buffer += chunk;
      while (buffer.includes("\n")) {
        const end = buffer.indexOf("\n");
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        lines.push(line);
        sent.emit("request", worker, line);
      }
    });
    return worker;
  });
  t.after(() => lookup.close());

  // Wait for the actual request, including the asynchronous file check, before replying.
  async function begin(patch = {}) {
    const expected = { ...request, ...patch };
    const written = once(sent, "request");
    const result = lookup.query(expected);
    const event = await Promise.race([written, result]);
    assert.ok(Array.isArray(event), "lookup settled before sending a request");
    const [worker, line] = event;
    assert.deepEqual(JSON.parse(line), expected);
    return { worker, result };
  }
  return { request, lookup, workers, lines, begin };
}

test("the factory requires both opt-ins and a local worker binary", deadline, t => {
  // Simulate binary availability even on hosts that have never built Rust.
  const env = process.env;
  const exists = t.mock.method(fs, "existsSync", () => true);
  t.after(() => {
    process.env = env;
    exists.mock.restore();
    syncBuiltinESMExports();
  });
  syncBuiltinESMExports();
  process.env = { ...env };
  delete process.env.ARKCODE_SOURCE_MODE;
  delete process.env.ARKCODE_RUST_SESSION_SOURCE;
  assert.equal(createRustSourceLookup(), undefined);
  process.env.ARKCODE_SOURCE_MODE = "1";
  assert.equal(createRustSourceLookup(), undefined);
  delete process.env.ARKCODE_SOURCE_MODE;
  process.env.ARKCODE_RUST_SESSION_SOURCE = "1";
  assert.equal(createRustSourceLookup(), undefined);
  for (const [mode, optIn] of [["0", "0"], ["0", "1"], ["1", "0"], ["1", "true"], ["true", "1"]]) {
    process.env.ARKCODE_SOURCE_MODE = mode;
    process.env.ARKCODE_RUST_SESSION_SOURCE = optIn;
    assert.equal(createRustSourceLookup(), undefined);
  }
  process.env.ARKCODE_SOURCE_MODE = "1";
  process.env.ARKCODE_RUST_SESSION_SOURCE = "1";
  const enabled = createRustSourceLookup();
  assert.ok(enabled instanceof RustSourceLookup);
  enabled.close();
  exists.mock.mockImplementation(() => false);
  assert.equal(createRustSourceLookup(), undefined);
});

test("a split reply completes one request and the same worker handles later lookups", deadline, async t => {
  const { begin, workers, lines } = await fixture(t);
  const first = await begin();
  first.worker.stdout.write(active.slice(0, 7));
  first.worker.stdout.write(active.slice(7, -1));
  first.worker.stdout.write("\n");
  assert.equal(await first.result, "active");
  const second = await begin({ leafEntryId: "old" });
  second.worker.stdout.write(historical);
  assert.equal(await second.result, "historical");
  const third = await begin({ entryId: "absent" });
  third.worker.stdout.write('{"status":"missing","cache":"hit"}\n');
  assert.equal(await third.result, "missing");
  assert.equal(workers.length, 1);
  assert.equal(lines.length, 3);
});

test("concurrent queries fall back during file checks and while waiting for a reply", deadline, async t => {
  const { begin, lookup, request, workers, lines } = await fixture(t);
  const first = begin();
  assert.equal(await lookup.query(request), undefined);
  const { worker, result } = await first;
  assert.equal(await lookup.query({ ...request, entryId: "other" }), undefined);
  worker.stdout.write(active);
  assert.equal(await result, "active");
  assert.equal(workers.length, 1);
  assert.equal(lines.length, 1);
});

test("invalid fields and oversized UTF-8 or escaped JSON requests bypass the worker", deadline, async t => {
  const { lookup, request, workers } = await fixture(t);
  for (const patch of [
    { path: "" }, { sessionId: null }, { entryId: "" }, { messageId: 1 }, { leafEntryId: undefined },
    { entryId: "x".repeat(65_537) }, { messageId: "界".repeat(22_000) }, { leafEntryId: "\n".repeat(32_768) },
    { path: `${request.path}.absent` },
  ]) assert.equal(await lookup.query({ ...request, ...patch }), undefined);
  assert.equal(workers.length, 0);
});

for (const [name, chunks] of [
  ["malformed JSON", ["{\n"]],
  ["invalid status", ['{"cache":"hit","status":"unknown"}\n']],
  ["invalid cache", ['{"cache":"other","status":"active"}\n']],
  ["missing cache", ['{"status":"active"}\n']],
  ["extra fields", ['{"status":"active","cache":"hit","extra":0}\n']],
  ["duplicate fields", ['{"cache":"miss","status":"missing","status":"active"}\n']],
  ["oversized complete reply", [active.padStart(1_026)]],
  ["oversized unterminated reply", [" ".repeat(1_024), " "]],
  ["multiple replies in one chunk", [active + historical]],
  ["extra reply in a separate chunk", [active, historical]],
]) {
  test(`${name} causes fallback and retires the worker`, deadline, async t => {
    const { begin } = await fixture(t);
    const { worker, result } = await begin();
    for (const chunk of chunks) worker.stdout.write(chunk);
    assert.equal(await result, undefined);
    assert.equal(worker.killed, true);
  });
}

test("a broken pipe reported by the write callback causes fallback", deadline, async t => {
  const worker = fakeWorker();
  const write = t.mock.method(worker.stdin, "write", (_line, callback) => {
    queueMicrotask(() => callback(Object.assign(new Error("broken pipe"), { code: "EPIPE" })));
    return false;
  });
  const { lookup, request } = await fixture(t, () => worker);
  assert.equal(await lookup.query(request), undefined);
  assert.equal(write.mock.callCount(), 1);
  assert.equal(worker.killed, true);
});

for (const [name, fail] of [
  ["worker error", worker => worker.emit("error", new Error("spawn failed"))],
  ["stdin error", worker => worker.stdin.destroy(new Error("broken pipe"))],
  ["stdout error", worker => worker.stdout.destroy(new Error("read failed"))],
  ["stdout EOF", worker => worker.stdout.end()],
  ["worker exit", worker => worker.emit("exit", 1, null)],
]) {
  test(`${name} allows retry on a fresh worker`, deadline, async t => {
    const { begin } = await fixture(t);
    const first = await begin();
    first.worker.stdout.write(active.slice(0, 8));
    fail(first.worker);
    assert.equal(await first.result, undefined);
    const retry = await begin();
    assert.notEqual(retry.worker, first.worker);
    retry.worker.stdout.write(active);
    assert.equal(await retry.result, "active");
  });
}

test("close cancels the request and late events cannot affect the replacement worker", deadline, async t => {
  const { lookup, begin } = await fixture(t);
  const first = await begin();
  lookup.close();
  assert.equal(await first.result, undefined);
  assert.equal(first.worker.killed, true);
  const retry = await begin();
  first.worker.stdout.emit("data", Buffer.from(historical));
  first.worker.emit("error", new Error("late error"));
  first.worker.emit("exit", 1, null);
  first.worker.emit("close", 1, null);
  retry.worker.stdout.write(active);
  assert.equal(await retry.result, "active");
  assert.equal(retry.worker.killed, false);
});

test("an unanswered request times out at 5 seconds", deadline, async t => {
  const { begin } = await fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { worker, result } = await begin();
  t.mock.timers.tick(4_999);
  assert.equal(worker.killed, false);
  t.mock.timers.tick(1);
  assert.equal(await result, undefined);
  assert.equal(worker.killed, true);
});

test("each successful request resets the 30 second idle retirement timer", deadline, async t => {
  const { begin } = await fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const first = await begin();
  first.worker.stdout.write(active);
  assert.equal(await first.result, "active");
  t.mock.timers.tick(29_999);
  const next = await begin();
  assert.equal(next.worker, first.worker);
  next.worker.stdout.write(historical);
  assert.equal(await next.result, "historical");
  t.mock.timers.tick(29_999);
  assert.equal(next.worker.killed, false);
  t.mock.timers.tick(1);
  assert.equal(next.worker.killed, true);
});

test("a file change during a query invalidates the reply and the cached worker", deadline, async t => {
  const { request, begin } = await fixture(t);
  const { worker, result } = await begin();
  await appendFile(request.path, '{"type":"message","id":"next","parentId":null}\n');
  worker.stdout.write(active);
  assert.equal(await result, undefined);
  assert.equal(worker.killed, true);
  const retry = await begin();
  assert.notEqual(retry.worker, worker);
  retry.worker.stdout.write(historical);
  assert.equal(await retry.result, "historical");
});
