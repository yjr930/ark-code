// After the service build, run from app/: node --test packages/agent-service/scripts/codemode-tools.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { createCodemodeExtension } from "@earendil-works/pi-coding-agent";
import { createQuestionTools } from "../dist/agent-tools/question.js";
import { createSubagentTool } from "../dist/agent-tools/subagent.js";

const toolNames = ["question", "question_background", "subagent"];

function createTools(dispatch) {
  return [
    ...createQuestionTools(dispatch, dispatch),
    createSubagentTool(dispatch, {
      preset: { id: "test", name: "Test" },
      tiers: [{ name: "default", description: "Test tier" }],
    }),
  ];
}

test("question tools and subagent instruct the model to call them directly", () => {
  const tools = createTools(assert.fail);
  assert.deepEqual(tools.map((tool) => tool.name).sort(), toolNames);
  for (const tool of tools) {
    assert.equal(tool.exposure, "model-only", tool.name);
    assert.match(tool.description, /Call this tool directly, never from codemode\./, tool.name);
    const names = tool.name === "subagent" ? "subagent" : "question and question_background";
    assert.ok(tool.promptGuidelines.includes(`Call ${names} directly, never from codemode.`), tool.name);
  }
});

async function runScript(t, code) {
  const dispatch = t.mock.fn(() => assert.fail("Unexpected tool dispatch"));
  const tools = createTools(dispatch);
  let codemode;
  createCodemodeExtension({ models: false })({
    registerTool(tool) { codemode = tool; },
    getAllTools: () => tools,
    getSettings: () => ({}),
    appendEntry: assert.fail,
  });
  assert.equal(codemode.name, "codemode");
  const result = await codemode.execute("test", { code }, undefined, undefined, {
    tools: [],
    sessionManager: { getBranch: () => [] },
    executeTool: dispatch,
  });
  assert.equal(dispatch.mock.callCount(), 0);
  const text = result.content.filter((item) => item.type === "text").map((item) => item.text).join("\n");
  return { result, text };
}

for (const name of toolNames) {
  test(`codemode rejects tools.${name} before dispatch`, async (t) => {
    const { result, text } = await runScript(t, `await tools.${name}({});`);
    assert.equal(result.isError, true, text);
    assert.ok(text.includes(`codemode cannot call ${name}. Call ${name} directly`), text);
  });
}

test("a script cannot hide a denied computed tool call with try/catch", async (t) => {
  const { result, text } = await runScript(t, `
    const name = ["question", "background"].join("_");
    try { await tools[name]({}); } catch { return "handled"; }
  `);
  assert.equal(result.isError, true, text);
  assert.ok(text.includes("codemode cannot call question_background. Call question_background directly"), text);
});

test("codemode allows tool names in comments and strings", async (t) => {
  const { result, text } = await runScript(t, `
    // await tools.question({}); await tools.question_background({});
    const example = "tools.subagent({})";
    return example + ": " + (6 * 7);
  `);
  assert.notEqual(result.isError, true, text);
  assert.ok(text.includes("tools.subagent({}): 42"), text);
});
