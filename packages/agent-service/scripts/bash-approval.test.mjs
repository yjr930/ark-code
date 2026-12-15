import assert from "node:assert/strict";
import test from "node:test";
import { createDeleteApprovalExtension } from "../dist/agent-tools/tool-approval.js";

const command = "echo ready\nrm example\n";
const stdin = { action: "input", execution_id: "job", input: command, eof: true };
const ctx = { sessionManager: { getSessionId: () => "session" }, signal: new AbortController().signal };

function approval(deleteCommands, request = assert.fail) {
  let handler;
  const load = async () => ({ deleteCommands, deleteCommandsDenyMessage: "Blocked by settings" });
  createDeleteApprovalExtension(request, load)({
    on(name, callback) {
      assert.equal(name, "tool_call");
      handler = callback;
    },
  });
  return (input, metadata = {}) => handler({ type: "tool_call", toolName: "bash", toolCallId: "call", input, ...metadata }, ctx);
}

test("deny blocks legacy commands, explicit starts and stdin using the configured reason", async () => {
  const check = approval("deny");
  for (const input of [{ command }, { action: "start", command }, stdin]) {
    const result = await check(input);
    assert.equal(result.block, true);
    assert.match(result.reason, /Blocked by settings/);
    assert.ok(result.reason.endsWith(command));
  }
});

test("codemode stdin approval preserves nested call identity and honors rejection", async () => {
  const check = approval("on", async (request) => {
    assert.deepEqual(request, {
      sessionId: "session", toolCallId: "script/1", parentToolCallId: "script",
      command, matched: "rm", signal: ctx.signal,
    });
    return { approved: false, reason: "Rejected" };
  });
  assert.deepEqual(await check(stdin, { toolCallId: "script/1", parentToolCallId: "script" }), { block: true, reason: "Rejected" });
});

test("approval permits stdin and off skips the request", async () => {
  let requested = false;
  const check = approval("on", async () => {
    requested = true;
    return { approved: true };
  });
  assert.equal(await check({ ...stdin, eof: false }), undefined);
  assert.equal(requested, true);
  assert.equal(await approval("off")(stdin), undefined);
});

test("ordinary stdin, EOF alone and control actions skip approval", async () => {
  const check = approval("on");
  assert.equal(await check({ ...stdin, input: "yes\n" }), undefined);
  assert.equal(await check({ action: "input", execution_id: "job", eof: true }), undefined);
  for (const action of ["wait", "status", "stop", "list"]) {
    assert.equal(await check({ action, command, input: command }), undefined);
  }
});
