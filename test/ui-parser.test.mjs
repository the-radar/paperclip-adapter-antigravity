import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { createServerAdapter, models, type } from "../dist/index.js";

const require = createRequire(import.meta.url);
const { parseStdoutLine } = require("../ui-parser.cjs");

const TS = "2026-12-30T16:00:00.000Z";

test("exports valid Paperclip external adapter module", () => {
  assert.equal(type, "antigravity_local");
  assert.ok(Array.isArray(models) && models.length > 0);
  const adapter = createServerAdapter();
  assert.equal(adapter.type, "antigravity_local");
  assert.equal(typeof adapter.execute, "function");
  assert.equal(typeof adapter.testEnvironment, "function");
  assert.equal(typeof adapter.sessionCodec.deserialize, "function");
  assert.equal(typeof adapter.sessionCodec.serialize, "function");
  assert.equal(typeof adapter.getConfigSchema, "function");
  assert.deepEqual(adapter.sessionCodec.deserialize({ conversation_id: "abc-123" }), {
    sessionId: "abc-123",
  });
});

test("ui-parser parses init, thinking, tool_call, tool_result, and result", () => {
  const initEntries = parseStdoutLine(
    JSON.stringify({
      event: "init",
      conversation_id: "conv-1",
      model: "gemini-4-neon-high",
      init: { cwd: "/tmp" },
    }),
    TS,
  );
  assert.deepEqual(initEntries, [
    { kind: "init", ts: TS, model: "gemini-4-neon-high", sessionId: "conv-1" },
  ]);

  const thinkingEntries = parseStdoutLine(
    JSON.stringify({ event: "thinking", step_index: 2, text: "Check git status first." }),
    TS,
  );
  assert.deepEqual(thinkingEntries, [
    { kind: "thinking", ts: TS, text: "Check git status first." },
  ]);

  const callEntries = parseStdoutLine(
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 3,
        state: "ACTIVE",
        step_type: "tool",
        tool_name: "run_command",
        tool_info: {
          name: "run_command",
          parameters: { CommandLine: "echo hi", WaitMsBeforeAsync: 5000 },
        },
      },
    }),
    TS,
  );
  assert.equal(callEntries.length, 1);
  assert.equal(callEntries[0].kind, "tool_call");
  assert.equal(callEntries[0].name, "run_command");
  assert.equal(callEntries[0].toolUseId, "agy-step-3");
  assert.equal(callEntries[0].input.command, "echo hi");

  const doneEntries = parseStdoutLine(
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 3,
        state: "DONE",
        step_type: "tool",
        tool_name: "run_command",
        duration_seconds: 0.42,
        tool_info: { name: "run_command", output: "hi\n" },
      },
    }),
    TS,
  );
  assert.deepEqual(doneEntries, [
    { kind: "tool_result", ts: TS, toolUseId: "agy-step-3", content: "hi", isError: false },
  ]);

  const errEntries = parseStdoutLine(
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 4,
        state: "ERROR",
        step_type: "tool",
        tool_name: "run_command",
        tool_info: {
          name: "run_command",
          error: { type: "denied", message: "Permission denied" },
        },
      },
    }),
    TS,
  );
  assert.equal(errEntries[0].kind, "tool_result");
  assert.equal(errEntries[0].isError, true);
  assert.match(errEntries[0].content, /Permission denied/);

  const deltaEntries = parseStdoutLine(
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 5,
        state: "ACTIVE",
        step_type: "agent_response",
        text_delta: "Done.",
      },
    }),
    TS,
  );
  assert.deepEqual(deltaEntries, [{ kind: "assistant", ts: TS, text: "Done.", delta: true }]);

  const resEntries = parseStdoutLine(
    JSON.stringify({
      event: "result",
      result: {
        conversation_id: "conv-1",
        status: "SUCCESS",
        response: "Done.",
        usage: { input_tokens: 100, output_tokens: 20, thinking_tokens: 30, cache_read_tokens: 50 },
      },
    }),
    TS,
  );
  assert.equal(resEntries.length, 1);
  assert.equal(resEntries[0].kind, "result");
  assert.equal(resEntries[0].inputTokens, 100);
  assert.equal(resEntries[0].outputTokens, 50);
  assert.equal(resEntries[0].cachedTokens, 50);
  assert.equal(resEntries[0].isError, false);
});

test("ui-parser maps subagent_update and child tool events into native Paperclip delegation cards", () => {
  const spawnEntries = parseStdoutLine(
    JSON.stringify({
      event: "subagent_update",
      delegationId: "child-conv-1",
      action: "spawn",
      status: "running",
      role: "Codebase Researcher",
      model: "gemini-4-neon-high",
      summary: "Inspect auth middleware",
      activitySummary: "Scanning middleware directory",
      prompt: "Audit src/auth",
    }),
    TS,
  );
  assert.equal(spawnEntries.length, 1);
  assert.equal(spawnEntries[0].kind, "provider_activity");
  assert.equal(spawnEntries[0].family, "delegation");
  assert.equal(spawnEntries[0].eventType, "delegation.started");
  assert.equal(spawnEntries[0].payload.delegationId, "child-conv-1");
  assert.equal(spawnEntries[0].payload.children[0].role, "Codebase Researcher");
  assert.equal(spawnEntries[0].payload.children[0].status, "running");

  const childTool = parseStdoutLine(
    JSON.stringify({
      event: "subagent_tool_call",
      delegationId: "child-conv-1",
      toolUseId: "agy-sub-child-conv-1-2-0",
      name: "read_file",
      input: { Path: "/repo/src/auth.ts" },
    }),
    TS,
  );
  assert.equal(childTool[0].kind, "tool_call");
  assert.equal(childTool[0].parentToolUseId, "child-conv-1");
  assert.equal(childTool[0].input.path, "/repo/src/auth.ts");

  const childRes = parseStdoutLine(
    JSON.stringify({
      event: "subagent_tool_result",
      delegationId: "child-conv-1",
      toolUseId: "agy-sub-child-conv-1-2-0",
      content: "export function verify() {}",
      isError: false,
    }),
    TS,
  );
  assert.deepEqual(childRes, [
    {
      kind: "tool_result",
      ts: TS,
      toolUseId: "agy-sub-child-conv-1-2-0",
      content: "export function verify() {}",
      isError: false,
    },
  ]);
});
