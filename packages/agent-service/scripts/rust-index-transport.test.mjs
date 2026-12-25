// After the service build: node --test packages/agent-service/scripts/rust-index-transport.test.mjs
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { RustSourceLookup } from "../dist/rust-session-source.js";

const deadline = { timeout: 3_000 }; // Finish before the transport timeout.
const path = fileURLToPath(import.meta.url);
const sessionId = "会话🚀";
const status = { path, sessionId, entryId: "e", messageId: "m", leafEntryId: "leaf" };
const active = '{"cache":"hit","status":"active"}\n';
const frame = rows => JSON.stringify({ cache: "miss", rows }) + "\n";
const limit = 1024 * 1024;

function fixture(t) {
  const sent = new EventEmitter();
  const workers = [];
  const lookup = new RustSourceLookup(() => {
    const worker = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), killed: false,
      kill() { this.killed = true; return true; },
    });
    worker.stdin.on("data", bytes => sent.emit("request", worker, bytes.toString()));
    workers.push(worker);
    return worker;
  });
  t.after(() => lookup.close());
  async function begin(op = "index") {
    const written = once(sent, "request");
    const result = op === "index" ? lookup.index(path, sessionId) : lookup.query(status);
    const [worker, line] = await written;
    assert.ok(line.endsWith("\n"));
    assert.deepEqual(JSON.parse(line), op === "index" ? { op, path, sessionId } : status);
    return { worker, result };
  }
  return { workers, lookup, begin };
}

test("index and status share a single flight, including file checks and split UTF-8 replies", deadline, async t => {
  const { lookup, begin, workers } = fixture(t);
  const first = begin();
  assert.equal(await lookup.query(status), undefined);
  const { worker, result } = await first;
  const id = '🚀 界:"\\\n';
  const rows = [[id, "later", 5, 3, 1], ["later", "absent", 10, 8 * limit, 0]];
  const bytes = Buffer.from(frame(rows));
  const split = bytes.indexOf("🚀") + 2;
  worker.stdout.write(bytes.subarray(0, split));
  assert.equal(await lookup.index(path, sessionId), undefined);
  worker.stdout.write(bytes.subarray(split));
  assert.deepEqual(await result, rows);
  const second = await begin("status");
  assert.equal(await lookup.index(path, sessionId), undefined);
  worker.stdout.write(active);
  assert.equal(await second.result, "active");
  const third = await begin();
  worker.stdout.write('{"cache":"hit","rows":[]}\n');
  assert.deepEqual(await third.result, []);
  assert.equal(workers.length, 1);
});

test("an unsupported projection retains the worker for a status hit and resets idle expiry", deadline, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { begin } = fixture(t);
  const first = await begin();
  first.worker.stdout.write('{"status":"fallback"}\n');
  assert.equal(await first.result, undefined);
  t.mock.timers.tick(29_999);
  const next = await begin("status");
  assert.equal(next.worker, first.worker);
  next.worker.stdout.write(active);
  assert.equal(await next.result, "active");
  t.mock.timers.tick(30_000);
  assert.equal(next.worker.killed, true);
});

test("invalid and oversized index requests bypass the worker", deadline, async t => {
  const { lookup, workers } = fixture(t);
  for (const args of [["", sessionId], [path, ""], [path, null], [path, "界".repeat(22_000)], [path, "\n".repeat(32_768)]]) {
    assert.equal(await lookup.index(...args), undefined);
  }
  assert.equal(workers.length, 0);
});

test("index permits exactly 1 MiB before LF and status still rejects more than 1 KiB", deadline, async t => {
  const { begin } = fixture(t);
  const { worker, result } = await begin();
  const row = ["🚀", null, 0, 1, 0];
  row[0] += "x".repeat(limit + 1 - Buffer.byteLength(frame([row])));
  const bytes = Buffer.from(frame([row]));
  assert.equal(bytes.length, limit + 1);
  for (let i = 0; i < limit; i += 4096) worker.stdout.write(bytes.subarray(i, i + 4096));
  worker.stdout.write("\n");
  assert.deepEqual(await result, [row]);
  const next = await begin("status");
  worker.stdout.write(active.padStart(1026));
  assert.equal(await next.result, undefined);
  assert.equal(worker.killed, true);
});

test("the row limit permits a full forward chain and rejects one additional row", deadline, async t => {
  const { begin } = fixture(t);
  const rows = Array.from({ length: 8192 }, (_, i) => [String(i), String(i + 1), 2 * i, 1, 1]);
  const { worker, result } = await begin();
  worker.stdout.write(frame(rows));
  assert.deepEqual(await result, rows);
  rows.push(["8192", null, 16_384, 1, 0]);
  const next = await begin();
  worker.stdout.write(frame(rows));
  assert.equal(await next.result, undefined);
  assert.equal(worker.killed, true);
});

test("malformed index envelopes, invalid UTF-8, extra frames and oversize replies retire the worker", deadline, async t => {
  const { begin } = fixture(t);
  const badBytes = Buffer.from(frame([["!", null, 0, 1, 0]]));
  badBytes[badBytes.indexOf("!")] = 0xff;
  for (const chunks of [
    [badBytes], ["{\n"], [active], ['{"cache":"other","rows":[]}\n'], ['{"rows":[]}\n'],
    ['{"cache":"hit","rows":[],"extra":0}\n'], ['{"cache":"miss","cache":"hit","rows":[]}\n'],
    ['{"cache":"hit","rows":[],"r\\u006fws":[]}\n'], ['{"status":"fallback","status":"fallback"}\n'],
    ['{"status":"fallback","cache":"miss"}\n'], [frame(null)], [frame({})],
    [frame([]) + frame([])], [frame([]), active], [" ".repeat(limit), " "],
    [frame([["界".repeat(Math.ceil(limit / 3)), null, 0, 1, 1]])],
  ]) {
    const { worker, result } = await begin();
    for (const chunk of chunks) worker.stdout.write(chunk);
    assert.equal(await result, undefined);
    assert.equal(worker.killed, true);
  }
});

test("index validates row tuples, ranges, identifiers and cycles on every branch", deadline, async t => {
  const { begin } = fixture(t);
  const row = ["a", null, 4, 2, 1];
  for (const rows of [
    [null], [row.slice(0, 4)], [[...row, 0]], [["", null, 0, 1, 1]], [[7, null, 0, 1, 1]],
    [["a", "", 0, 1, 1]], [["a", 0, 0, 1, 1]], [["\ud800", null, 0, 1, 1]],
    [["a", null, -1, 1, 1]], [["a", null, 0.5, 1, 1]], [["a", null, Number.MAX_SAFE_INTEGER, 1, 1]],
    [["a", null, 0, 0, 1]], [["a", null, 0, 1.5, 1]], [["a", null, 0, 8 * limit + 1, 1]],
    [["a", null, 0, 1, true]], [["a", null, 0, 1, 2]], [row, ["b", null, 5, 1, 1]],
    [row, ["b", null, 1, 1, 1]], [row, ["a", null, 7, 1, 1]], [["a", "a", 0, 1, 1]],
    [row, ["b", "c", 7, 1, 1], ["c", "b", 9, 1, 1], ["d", null, 11, 1, 0]],
  ]) {
    const { worker, result } = await begin();
    worker.stdout.write(frame(rows));
    assert.equal(await result, undefined, JSON.stringify(rows));
    assert.equal(worker.killed, true);
  }
});

test("close and timeout discard partial indexes; stale events cannot affect the new worker", deadline, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { lookup, begin } = fixture(t);
  const checking = lookup.index(path, sessionId);
  lookup.close();
  assert.equal(await checking, undefined);
  const first = await begin();
  first.worker.stdout.write('{"cache":');
  lookup.close();
  assert.equal(await first.result, undefined);
  assert.equal(first.worker.killed, true);
  const stalled = await begin();
  stalled.worker.stdout.write("{");
  t.mock.timers.tick(5000);
  assert.equal(await stalled.result, undefined);
  assert.equal(stalled.worker.killed, true);
  const retry = await begin("status");
  first.worker.stdout.emit("data", Buffer.from(frame([])));
  stalled.worker.emit("exit", 1);
  retry.worker.stdout.write(active);
  assert.equal(await retry.result, "active");
});

test("file identity changes invalidate an in-flight index and a cached fallback", deadline, async t => {
  let ino = 1n;
  const stat = t.mock.method(fs, "stat", async () => ({ isFile: () => true, ino }));
  syncBuiltinESMExports();
  t.after(() => { stat.mock.restore(); syncBuiltinESMExports(); });
  const { begin } = fixture(t);
  const first = await begin();
  ino++;
  first.worker.stdout.write(frame([]));
  assert.equal(await first.result, undefined);
  assert.equal(first.worker.killed, true);
  const next = await begin();
  next.worker.stdout.write('{"status":"fallback"}\n');
  assert.equal(await next.result, undefined);
  ino++;
  const retry = await begin("status");
  assert.equal(next.worker.killed, true);
  assert.notEqual(next.worker, retry.worker);
  retry.worker.stdout.write(active);
  assert.equal(await retry.result, "active");
});
