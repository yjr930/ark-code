// After the service build, run from app/: node --test packages/agent-service/scripts/bash-actions.test.mjs
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createSessionBash } from "../dist/agent-tools/bash.js";

function bashTest(name, body) {
  test(name, async () => {
    const notifications = [];
    const session = await createSessionBash(process.cwd(), (id, status) => notifications.push([id, status]));
    let callId = 0;
    const call = (args, signal, update) => session.tool.execute(`bash-test-${++callId}`, args, signal, update);
    try {
      await body({ session, call, notifications });
    } finally {
      await session.dispose();
    }
  });
}

function result(response, status) {
  const data = response.structuredContent;
  assert.equal(data?.status, status, response.content[0]?.text);
  assert.equal(Boolean(response.isError), ["failed", "stopped", "timed_out"].includes(status));
  return data;
}

function invalid(response, reason) {
  assert.equal(response.isError, true);
  assert.match(response.content[0].text, reason);
}

bashTest("legacy start and explicit start preserve foreground text and codemode fields", async ({ call, notifications }) => {
  const success = await call({ command: "printf ok", timeout: 4 });
  const ok = result(success, "completed");
  assert.equal(success.content[0].text, "ok");
  assert.equal(ok.output, "ok");
  assert.equal(ok.exit_code, 0);
  assert.equal(ok.truncated, false);
  assert.ok(Number.isFinite(ok.wall_time_seconds) && ok.wall_time_seconds >= 0);

  const failure = await call({ action: "start", command: "printf problem >&2; exit 7", timeout: 4 });
  const failed = result(failure, "failed");
  assert.match(failure.content[0].text, /exited with code 7/);
  assert.equal(failed.output, "problem");
  assert.equal(failed.exit_code, 7);
  assert.equal(failed.truncated, false);
  assert.ok(Number.isFinite(failed.wall_time_seconds) && failed.wall_time_seconds >= 0);
  assert.ok(failed.execution_id && failed.execution_id !== ok.execution_id);
  const cached = await call({ action: "status", execution_id: failed.execution_id });
  assert.deepEqual(result(cached, "failed"), failed);
  assert.deepEqual(notifications, []);
});

bashTest("invalid actions and argument combinations fail before starting a job", async ({ call }) => {
  const id = { execution_id: "unknown" };
  for (const [args, reason] of [
    [{ action: "restart" }, /unknown bash action/i],
    [{ command: "  " }, /command/],
    [{ action: "start", command: "printf ok", timeout: 0 }, /timeout/],
    [{ command: "printf ok", ...id }, /execution_id/],
    [{ action: "wait" }, /requires execution_id/],
    [{ action: "wait", ...id, wait_ms: 300_001 }, /wait_ms/],
    [{ action: "status", ...id, wait_ms: 10 }, /wait_ms/],
    [{ action: "input", ...id, eof: false }, /text or eof/],
    [{ action: "input", ...id, input: "é".repeat(32_769) }, /64 KiB/],
    [{ action: "stop", ...id, command: "printf ok" }, /command/],
    [{ action: "list", ...id }, /execution_id/],
  ]) invalid(await call(args), reason);
  assert.deepEqual(result(await call({ action: "list" }), "list").executions, []);
});

// Wait for actual shell output before cancelling, rather than racing process startup.
for (const method of ["abort", "stopAll", "dispose"]) {
  bashTest(`${method} ends active foreground work`, async ({ session, call, notifications }) => {
    const controller = new AbortController();
    const jobs = Array.from({ length: method === "stopAll" ? 2 : 1 }, () => {
      let markReady;
      const ready = new Promise(resolve => { markReady = resolve; });
      const done = call({ command: "printf ready; read -r line", timeout: 8 }, controller.signal, update => {
        if (update.content[0]?.text.includes("ready")) markReady();
      });
      return { done, started: Promise.race([ready, done]) };
    });
    await Promise.all(jobs.map(job => job.started));
    assert.equal(session.hasRunning(), true);
    if (method === "abort") controller.abort();
    else await session[method]();
    for (const job of jobs) assert.match(result(await job.done, "stopped").output, /ready/);
    assert.equal(session.hasRunning(), false);
    assert.deepEqual(notifications, []);
    if (method === "dispose") invalid(await call({ action: "list" }), /disposed/);
    if (method === "stopAll") result(await call({ command: "printf reused", timeout: 4 }), "completed");
  });
}

// Overlap the real five-second yield windows. Each test owns one child and a separate session.
describe("background Bash actions", { concurrency: 4 }, () => {
  bashTest("yield, status, list, wait and piped input retain one session-local execution", async ({ session, call, notifications }) => {
    const command = `printf ready; IFS= read -r line || exit 2; if read -r extra; then exit 3; fi; printf ':%s:eof' "$line"`;
    const started = performance.now();
    const initial = await call({ action: "start", command, timeout: 12 });
    const elapsed = performance.now() - started;
    const first = result(initial, "running");
    assert.ok(elapsed >= 4_700 && elapsed < 9_000, `initial yield took ${elapsed} ms`);
    assert.ok(first.wall_time_seconds >= 4.7);
    assert.equal(first.output, "ready");
    assert.equal(first.total_output_bytes, Buffer.byteLength(first.output));
    assert.ok(Number.isInteger(first.last_output_ms_ago) && first.last_output_ms_ago >= 0);
    assert.equal(first.truncated, false);
    assert.match(first.execution_id, /\S/);
    assert.ok(initial.content[0].text.includes(first.execution_id));
    assert.ok(Number.isInteger(first.pid) && first.pid > 0);
    assert.equal(first.performance.command.pid, first.pid);
    const host = first.performance.host;
    assert.ok(host.logicalCpus > 0 && host.totalMiB > 0);
    assert.ok(host.usedMiB >= 0 && host.usedMiB <= host.totalMiB);
    assert.equal(session.hasRunning(), true);

    const execution_id = first.execution_id;
    const other = await createSessionBash(process.cwd());
    try {
      invalid(await other.tool.execute("foreign", { action: "stop", execution_id }), /unknown or expired/i);
      assert.deepEqual(result(await other.tool.execute("isolated", { action: "list" }), "list").executions, []);
    } finally {
      await other.dispose();
    }
    const active = result(await call({ action: "list" }), "list").executions;
    assert.equal(active.length, 1);
    assert.equal(active[0].command, command);
    assert.equal(active[0].status, "running");
    assert.equal(active[0].execution_id, execution_id);
    assert.equal(active[0].pid, first.pid);
    for (const args of [{ action: "status" }, { action: "wait", wait_ms: 30 }]) {
      const poll = result(await call({ ...args, execution_id }), "running");
      assert.equal(poll.execution_id, execution_id);
      assert.equal(poll.pid, first.pid);
      assert.equal(poll.output, "");
      assert.equal(poll.total_output_bytes, first.total_output_bytes);
      assert.ok(Number.isInteger(poll.last_output_ms_ago) && poll.last_output_ms_ago >= first.last_output_ms_ago);
      if (args.action === "wait") assert.ok(poll.last_output_ms_ago > first.last_output_ms_ago);
    }

    const waiting = call({ action: "wait", execution_id, wait_ms: 4_000 });
    invalid(await call({ action: "wait", execution_id, wait_ms: 10 }), /another call/i);
    result(await call({ action: "input", execution_id, input: "  a\\b  \n" }), "running");
    result(await call({ action: "input", execution_id, eof: true }), "running");
    const final = result(await waiting, "completed");
    assert.equal(final.output, "ready:  a\\b  :eof");
    assert.equal(final.exit_code, 0);
    assert.equal(final.execution_id, execution_id);
    assert.equal(final.pid, first.pid);
    assert.equal(session.hasRunning(), false);
    const recent = result(await call({ action: "list" }), "list").executions;
    assert.equal(recent.length, 1);
    assert.equal(recent[0].execution_id, execution_id);
    assert.equal(recent[0].status, "completed");
    assert.equal(recent[0].exit_code, 0);
    invalid(await call({ action: "input", execution_id, input: "late" }), /finished/);
    assert.deepEqual(notifications, []);
  });

  bashTest("stop after yield suppresses notification and retains output beyond the clipped preview", async ({ call, notifications }) => {
    // Exceed the 16 KiB progress buffer while staying below Pi's temp-file threshold.
    const first = result(await call({ command: "printf '%020000dEND' 0; read -r line", timeout: 12 }), "running");
    assert.equal(first.truncated, true);
    assert.equal(first.output.length, 16 * 1024);
    assert.equal(first.total_output_bytes, 20_003);
    assert.ok(first.output.endsWith("END"));
    const execution_id = first.execution_id;
    const poll = result(await call({ action: "status", execution_id }), "running");
    assert.equal(poll.truncated, false);
    assert.equal(poll.output, "");
    const stopped = result(await call({ action: "stop", execution_id }), "stopped");
    assert.equal(stopped.output, "0".repeat(20_000) + "END");
    assert.deepEqual(result(await call({ action: "status", execution_id }), "stopped"), stopped);
    assert.deepEqual(notifications, []);
  });

  bashTest("hard timeout continues after yield and reaches the waiting caller", async ({ call, notifications }) => {
    const first = result(await call({ command: "printf pending; read -r line", timeout: 7 }), "running");
    const execution_id = first.execution_id;
    const timedOut = result(await call({ action: "wait", execution_id, wait_ms: 5_000 }), "timed_out");
    assert.equal(timedOut.execution_id, execution_id);
    assert.equal(timedOut.output, "pending");
    assert.match(timedOut.error, /timed out/i);
    assert.ok(timedOut.wall_time_seconds >= 6.9);
    assert.deepEqual(notifications, []);
  });

  bashTest("split input is screened and unattended completion notifies once", async ({ call, notifications }) => {
    const first = result(await call({ command: `read -r line && printf '%s' "$line"`, timeout: 12 }), "running");
    const execution_id = first.execution_id;
    assert.equal(first.total_output_bytes, 0);
    assert.equal(first.last_output_ms_ago, null);
    // Only read -r consumes stdin. Rejected fragments must leave the accepted prefix intact.
    result(await call({ action: "input", execution_id, input: "r" }), "running");
    invalid(await call({ action: "input", execution_id, input: "m\n" }), /split delete command blocked/i);
    invalid(await call({ action: "input", execution_id, input: "\\\nm\n" }), /split delete command blocked/i);
    result(await call({ action: "input", execution_id, input: "eady\n", eof: true }), "running");
    const deadline = performance.now() + 4_000;
    while (!notifications.length && performance.now() < deadline) await delay(25);
    assert.deepEqual(notifications, [[execution_id, "completed"]]);
    for (const action of ["status", "wait"]) {
      const final = result(await call({ action, execution_id }), "completed");
      assert.equal(final.output, "ready");
      assert.equal(final.total_output_bytes, Buffer.byteLength(final.output));
      assert.equal(final.exit_code, 0);
    }
    assert.equal(notifications.length, 1);
  });
});
