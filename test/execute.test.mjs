import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execute } from "../dist/server/execute.js";

test("execute streams init, transcript thinking, tool events, result, and proper onSpawn object", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-adapter-test-"));
  const convId = "11111111-2222-3333-4444-555555555555";
  const brainDir = path.join(tmpDir, "brain");
  const logsDir = path.join(brainDir, convId, ".system_generated", "logs");
  fs.mkdirSync(logsDir, { recursive: true });

  fs.writeFileSync(
    path.join(logsDir, "transcript.jsonl"),
    JSON.stringify({
      type: "PLANNER_RESPONSE",
      step_index: 2,
      thinking: "I should run echo ok and report back.",
      content: "",
    }) + "\n",
  );

  const fakeAgy = path.join(tmpDir, "fake-agy.mjs");
  fs.writeFileSync(
    fakeAgy,
    `#!/usr/bin/env node
const lines = [
  { event: "init", conversation_id: "${convId}", init: { cwd: process.cwd(), tools: ["run_command"] } },
  { event: "step_update", step_update: { conversation_id: "${convId}", step_index: 2, state: "DONE", step_type: "agent_response", usage: { input_tokens: 10, output_tokens: 5, thinking_tokens: 12, cache_read_tokens: 4 } } },
  { event: "step_update", step_update: { conversation_id: "${convId}", step_index: 3, state: "ACTIVE", step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command", parameters: { CommandLine: "echo ok" } } } },
  { event: "step_update", step_update: { conversation_id: "${convId}", step_index: 3, state: "DONE", step_type: "tool", tool_name: "run_command", duration_seconds: 0.1, tool_info: { name: "run_command", output: "ok\\n" } } },
  { event: "result", result: { conversation_id: "${convId}", status: "SUCCESS", num_turns: 1, response: "Command output: ok.", usage: { input_tokens: 20, output_tokens: 8, thinking_tokens: 12, cache_read_tokens: 4 } } }
];
for (const l of lines) process.stdout.write(JSON.stringify(l) + "\\n");
`,
    { mode: 0o755 },
  );

  const logs = [];
  let spawnArg = null;
  const result = await execute({
    runId: "run-1",
    agent: { id: "agent-1", name: "Antigravity", companyId: "co-1" },
    config: {
      command: fakeAgy,
      model: "gemini-4-neon-high",
      cwd: tmpDir,
      brainDir,
      timeoutSec: 30,
    },
    context: {
      issueId: "issue-1",
      paperclipWake: {
        issue: { id: "issue-1", title: "Test", description: "Run echo ok" },
      },
    },
    runtime: {},
    onSpawn: async (payload) => {
      spawnArg = payload;
    },
    onLog: async (stream, chunk) => {
      logs.push({ stream, chunk });
    },
  });

  assert.equal(result.exitCode, 0);
  assert.equal(result.sessionId, convId);
  assert.deepEqual(result.sessionParams, { sessionId: convId });
  assert.equal(result.summary, "Command output: ok.");
  assert.deepEqual(result.resultJson.finalResponse, {
    disposition: "final",
    text: "Command output: ok.",
  });
  assert.equal(typeof spawnArg?.pid, "number");
  assert.equal(typeof spawnArg?.startedAt, "string");
  assert.ok("processGroupId" in spawnArg);

  const stdoutEvents = logs
    .filter((l) => l.stream === "stdout")
    .map((l) => JSON.parse(l.chunk.trim()));
  assert.ok(stdoutEvents.some((e) => e.event === "init" && e.model === "gemini-4-neon-high"));
  assert.ok(
    stdoutEvents.some(
      (e) => e.event === "thinking" && e.text === "I should run echo ok and report back.",
    ),
  );
  assert.ok(stdoutEvents.some((e) => e.event === "result"));

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("execute recovers automatically from Desktop trajectory-not-found with transcript handoff and multi-comment prompt", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fallback-test-"));
  const oldConvId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const newConvId = "99999999-8888-7777-6666-555555555555";
  const brainDir = path.join(tmpDir, "brain");
  const logsDir = path.join(brainDir, oldConvId, ".system_generated", "logs");
  fs.mkdirSync(logsDir, { recursive: true });

  fs.writeFileSync(
    path.join(logsDir, "transcript.jsonl"),
    [
      JSON.stringify({
        type: "USER_INPUT",
        step_index: 1,
        content: "<USER_REQUEST>\nBuild the Antigravity adapter.\n</USER_REQUEST>",
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 2,
        thinking: "Old historical thinking that must not leak on error.",
        content: "Done, built paperclip-adapter-antigravity.",
      }),
    ].join("\n") + "\n",
  );

  const capturedArgsFile = path.join(tmpDir, "captured-args.json");
  const fakeAgy = path.join(tmpDir, "fake-agy-fallback.mjs");
  fs.writeFileSync(
    fakeAgy,
    `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
const prev = fs.existsSync(${JSON.stringify(capturedArgsFile)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(capturedArgsFile)}, "utf8")) : [];
prev.push(args);
fs.writeFileSync(${JSON.stringify(capturedArgsFile)}, JSON.stringify(prev));
if (args.includes("--conversation")) {
  process.stderr.write("error: failed to send message: not_found: trajectory not found: ${oldConvId}: not found\\n");
  process.stdout.write(JSON.stringify({ event: "result", result: { conversation_id: "${oldConvId}", status: "ERROR", num_turns: 0, response: "", error: "failed to send message: not_found: trajectory not found: ${oldConvId}: not found" } }) + "\\n");
  process.exit(1);
}
process.stdout.write(JSON.stringify({ event: "init", conversation_id: "${newConvId}", init: { cwd: process.cwd() } }) + "\\n");
process.stdout.write(JSON.stringify({ event: "result", result: { conversation_id: "${newConvId}", status: "SUCCESS", num_turns: 1, response: "Continued seamlessly with prior context.", usage: { input_tokens: 50, output_tokens: 15, thinking_tokens: 0, cache_read_tokens: 0 } } }) + "\\n");
`,
    { mode: 0o755 },
  );

  const logs = [];
  const result = await execute({
    runId: "run-2",
    agent: { id: "agent-1", name: "Antigravity", companyId: "co-1" },
    config: {
      command: fakeAgy,
      model: "gemini-4-neon-high",
      cwd: tmpDir,
      brainDir,
      timeoutSec: 30,
    },
    context: {
      issueId: "issue-2",
      paperclipWake: {
        issue: { id: "issue-2", title: "Agent Desktop Chaos" },
        comments: [
          { body: "Please deploy the staging build." },
          { body: "Did it finish?" },
        ],
      },
    },
    runtime: { sessionParams: { sessionId: oldConvId } },
    onLog: async (stream, chunk) => logs.push({ stream, chunk }),
  });

  assert.equal(result.exitCode, 0);
  assert.equal(result.sessionId, newConvId);
  assert.equal(result.summary, "Continued seamlessly with prior context.");

  // Ensure old historical thinking was NOT leaked during the failed first attempt
  assert.ok(!logs.some((l) => l.chunk.includes("Old historical thinking")));

  // Ensure the second call omitted --conversation, included prior context, AND included BOTH user comments
  const invocations = JSON.parse(fs.readFileSync(capturedArgsFile, "utf8"));
  assert.equal(invocations.length, 2);
  assert.ok(invocations[0].includes("--conversation"));
  assert.ok(!invocations[1].includes("--conversation"));
  const retryPrompt = invocations[1][invocations[1].indexOf("-p") + 1];
  assert.match(retryPrompt, /Done, built paperclip-adapter-antigravity/);
  assert.match(retryPrompt, /Please deploy the staging build/);
  assert.match(retryPrompt, /Did it finish/);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
