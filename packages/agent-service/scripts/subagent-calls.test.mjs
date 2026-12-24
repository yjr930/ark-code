// After the service build, run from app/: node --test packages/agent-service/scripts/subagent-calls.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { SubagentService } from "../dist/subagents.js";

const record = { id: "run", parentSessionId: "parent", toolCallId: "call", tasks: [] };

function run(service, toolCallId = record.toolCallId) {
  return service.run({ path: "workspace" }, { sessionId: record.parentSessionId }, {}, toolCallId, [{}]);
}

function controlledCall() {
  const service = new SubagentService();
  const early = Promise.withResolvers();
  const continuation = Promise.withResolvers();
  service.execute = (...args) => {
    const settle = args.at(-1);
    settle(continuation.promise);
    return early.promise;
  };
  return { service, early, continuation };
}

test("in-flight duplicates share a call and completed retries consult the store", async () => {
  const service = new SubagentService();
  let loads = 0;
  service.store.load = async () => {
    loads++;
    return new Map([[record.id, record]]);
  };
  const first = run(service);
  assert.equal(run(service), first);
  assert.equal(service.pendingCallCount, 1);
  assert.deepEqual(await first, { run: record, status: "settled" });
  await nextTurn();
  assert.equal(service.pendingCallCount, 0);
  assert.equal(loads, 1);
  assert.equal((await run(service)).run, record);
  assert.equal(loads, 2);
  await nextTurn();
  assert.equal(service.pendingCallCount, 0);
});

test("failure before a continuation is supplied releases the call", async () => {
  const service = new SubagentService();
  service.store.load = async () => { throw new Error("load failed"); };
  await assert.rejects(run(service), /load failed/);
  await nextTurn();
  assert.equal(service.pendingCallCount, 0);
});

test("a finished continuation waits for the tool outcome", async () => {
  const { service, early, continuation } = controlledCall();
  const first = run(service);
  continuation.resolve(record);
  await nextTurn();
  assert.equal(service.pendingCallCount, 1);
  assert.equal(run(service), first);
  early.resolve({ run: record, status: "settled" });
  await first;
  await nextTurn();
  assert.equal(service.pendingCallCount, 0);
});

test("an early failure preserves an already supplied continuation", async () => {
  const { service, early, continuation } = controlledCall();
  const first = run(service);
  early.reject(new Error("publish failed"));
  await assert.rejects(first, /publish failed/);
  await nextTurn();
  assert.equal(service.pendingCallCount, 1);
  continuation.resolve(record);
  await nextTurn();
  assert.equal(service.pendingCallCount, 0);
});

test("a detached rejection releases the call even without a caller awaiting the continuation", async () => {
  const { service, early, continuation } = controlledCall();
  const first = run(service);
  early.resolve({ run: record, status: "running" });
  await first;
  await nextTurn();
  assert.equal(service.pendingCallCount, 1);
  assert.equal(run(service), first);
  continuation.reject(new Error("detached failure"));
  await nextTurn();
  assert.equal(service.pendingCallCount, 0);
});

test("dispose waits for detached work and rejects new calls", async () => {
  const { service, early, continuation } = controlledCall();
  const first = run(service);
  early.resolve({ run: record, status: "running" });
  await first;
  await nextTurn();
  let disposed = false;
  const shutdown = service.dispose().then(() => { disposed = true; });
  await assert.rejects(run(service, "another"), /shutting down/);
  await nextTurn();
  assert.equal(disposed, false);
  assert.equal(service.pendingCallCount, 1);
  continuation.resolve(record);
  await shutdown;
  assert.equal(service.pendingCallCount, 0);
});
