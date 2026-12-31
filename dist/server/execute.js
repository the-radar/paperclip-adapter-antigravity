import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import {
  ADAPTER_TYPE,
  DEFAULT_GRACE_SEC,
  DEFAULT_MODE,
  DEFAULT_MODEL,
  DEFAULT_TIMEOUT_SEC,
} from "../shared/constants.js";
import { buildAgyPath, resolveAgyCommand } from "./test.js";

const cacheBust = new URL(import.meta.url).search;
const { createSubagentTracker, fileUriToPath, parseInvokeSubagentOutput } = await import(`./subagents.js${cacheBust}`);

function asRecord(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? v : {};
}

function asString(v, fallback = "") {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : fallback;
}

function asNumber(v, fallback = 0) {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}

function asBoolean(v, fallback = false) {
  return typeof v === "boolean" ? v : fallback;
}

function asStringArray(v) {
  return Array.isArray(v) ? v.filter((x) => typeof x === "string" && x.trim().length > 0) : [];
}

function readTaskSessionMapEntry(taskId, config) {
  if (!taskId) return null;
  const mapPath =
    asString(config.sessionMapPath) ||
    path.join(os.homedir(), ".paperclip", "task-session-map.json");
  if (!fs.existsSync(mapPath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(mapPath, "utf-8"));
    const entry = raw && typeof raw === "object" ? raw[taskId] : null;
    return entry && typeof entry === "object" ? entry : null;
  } catch {
    return null;
  }
}

/**
 * Reads thinking prose from Antigravity's local conversation transcript log when
 * a step completes, because `agy --output-format stream-json` reports
 * `thinking_tokens` counts on `step_update` while writing the actual thinking
 * content to `~/.gemini/antigravity/brain/<conversationId>/.system_generated/logs/transcript.jsonl`.
 */
function resolveBrainLogsDir(conversationId, brainDirs) {
  if (!conversationId) return null;
  const dirs = Array.isArray(brainDirs) ? brainDirs : [brainDirs];
  for (const base of dirs) {
    if (!base) continue;
    const logsDir = path.join(base, conversationId, ".system_generated", "logs");
    if (fs.existsSync(path.join(logsDir, "transcript.jsonl"))) {
      return logsDir;
    }
  }
  return null;
}

function readStepTranscriptDetails(conversationId, stepIndex, brainDirs) {
  if (!conversationId || typeof stepIndex !== "number") return null;
  const logsDir = resolveBrainLogsDir(conversationId, brainDirs);
  if (!logsDir) return null;
  const compactPath = path.join(logsDir, "transcript.jsonl");
  const fullPath = path.join(logsDir, "transcript_full.jsonl");

  const findEntry = (filePath) => {
    try {
      const content = fs.readFileSync(filePath, "utf-8");
      const lines = content.split(/\r?\n/);
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const line = lines[i].trim();
        if (!line.startsWith("{")) continue;
        if (!line.includes(`"step_index":${stepIndex}`) && !line.includes(`"step_index": ${stepIndex}`)) {
          continue;
        }
        try {
          const parsed = JSON.parse(line);
          if (parsed.step_index === stepIndex && parsed.type === "PLANNER_RESPONSE") {
            return parsed;
          }
        } catch {
          // ignore partial/malformed line
        }
      }
    } catch {
      return null;
    }
    return null;
  };

  let entry = findEntry(compactPath);
  if (!entry) return null;

  const truncated = Array.isArray(entry.truncated_fields) ? entry.truncated_fields : [];
  if ((truncated.includes("thinking") || truncated.includes("content")) && fs.existsSync(fullPath)) {
    const fullEntry = findEntry(fullPath);
    if (fullEntry) entry = fullEntry;
  }

  return {
    thinking: typeof entry.thinking === "string" ? entry.thinking.trim() : "",
    content: typeof entry.content === "string" ? entry.content.trim() : "",
  };
}

/**
 * Extracts a concise bounded continuation summary from a prior Antigravity
 * Desktop conversation's transcript.jsonl when headless `agy --conversation <id>`
 * reports that the Desktop `.db` trajectory is not directly resumable by CLI.
 */
export function buildDesktopTranscriptHandoff(conversationId, brainDirs, options = {}) {
  if (!conversationId) return "";
  const maxTurns = options.maxTurns ?? 12;
  const maxChars = options.maxChars ?? 16_000;
  const logsDir = resolveBrainLogsDir(conversationId, brainDirs);
  if (!logsDir) return "";
  const compactPath = path.join(logsDir, "transcript.jsonl");
  const fullPath = path.join(logsDir, "transcript_full.jsonl");

  try {
    const stat = fs.statSync(compactPath);
    const tailBytes = Math.min(stat.size, 1_500_000);
    const fd = fs.openSync(compactPath, "r");
    const buf = Buffer.alloc(tailBytes);
    fs.readSync(fd, buf, 0, tailBytes, stat.size - tailBytes);
    fs.closeSync(fd);

    const lines = buf.toString("utf-8").split(/\r?\n/);
    if (tailBytes < stat.size && lines.length > 1) lines.shift();

    const rawEntries = [];
    const needFull = new Set();
    for (const ln of lines) {
      const t = ln.trim();
      if (!t.startsWith("{")) continue;
      let obj;
      try {
        obj = JSON.parse(t);
      } catch {
        continue;
      }
      if (obj.type !== "USER_INPUT" && obj.type !== "PLANNER_RESPONSE") continue;
      if (obj.type === "PLANNER_RESPONSE" && !obj.content) continue;
      rawEntries.push(obj);
      if (
        Array.isArray(obj.truncated_fields) &&
        obj.truncated_fields.includes("content") &&
        typeof obj.step_index === "number"
      ) {
        needFull.add(obj.step_index);
      }
    }

    const fullByStep = new Map();
    if (needFull.size > 0 && fs.existsSync(fullPath)) {
      try {
        const fstat = fs.statSync(fullPath);
        const ftBytes = Math.min(fstat.size, 2_000_000);
        const ffd = fs.openSync(fullPath, "r");
        const fbuf = Buffer.alloc(ftBytes);
        fs.readSync(ffd, fbuf, 0, ftBytes, fstat.size - ftBytes);
        fs.closeSync(ffd);
        for (const ln of fbuf.toString("utf-8").split(/\r?\n/)) {
          const t = ln.trim();
          if (!t.startsWith("{")) continue;
          try {
            const fo = JSON.parse(t);
            if (typeof fo.step_index === "number" && needFull.has(fo.step_index) && typeof fo.content === "string") {
              fullByStep.set(fo.step_index, fo.content);
            }
          } catch {
            // ignore
          }
        }
      } catch {
        // ignore full transcript fallback errors
      }
    }

    const turns = [];
    for (const obj of rawEntries) {
      const rawText =
        (typeof obj.step_index === "number" ? fullByStep.get(obj.step_index) : undefined) ||
        (typeof obj.content === "string" ? obj.content : "");
      if (!rawText.trim()) continue;
      if (obj.type === "USER_INPUT") {
        const m = rawText.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
        const clean = (m ? m[1] : rawText.replace(/<ADDITIONAL_METADATA>[\s\S]*/, "")).trim();
        if (clean) turns.push({ role: "User", text: clean });
      } else {
        turns.push({ role: "Assistant", text: rawText.trim() });
      }
    }

    const recent = turns.slice(-maxTurns);
    if (recent.length === 0) return "";

    const formatted = [];
    let used = 0;
    for (let i = recent.length - 1; i >= 0; i -= 1) {
      const t = recent[i];
      const clipped = t.text.length > 3_000 ? `${t.text.slice(0, 3_000)}…` : t.text;
      const block = `[${t.role}]\n${clipped}`;
      if (used + block.length > maxChars && formatted.length > 0) break;
      formatted.unshift(block);
      used += block.length + 2;
    }

    return [
      `## Prior Antigravity Conversation Context (${conversationId})`,
      "You are continuing this prior Antigravity session in a fresh headless CLI trajectory. Preserve continuity with the recent turns below and fulfill the latest user request directly.",
      "",
      ...formatted,
    ].join("\n\n");
  } catch {
    return "";
  }
}

function isUnresumableTrajectoryError(text) {
  if (typeof text !== "string" || !text.trim()) return false;
  return /trajectory not found|conversation not found|not_found.*trajectory/i.test(text);
}

async function fetchLatestUserComments(apiUrl, taskId, commentId, apiKey) {
  if (!apiUrl || !taskId) return "";
  const base = apiUrl.replace(/\/+$/, "").endsWith("/api")
    ? apiUrl.replace(/\/+$/, "")
    : `${apiUrl.replace(/\/+$/, "")}/api`;
  const headers = { "User-Agent": "paperclip-adapter-antigravity/0.1.0" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  try {
    const res = await fetch(`${base}/issues/${taskId}/comments`, {
      headers,
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return "";
    const data = await res.json();
    const list = Array.isArray(data) ? data : Array.isArray(data?.comments) ? data.comments : [];
    const sorted = [...list].sort((a, b) =>
      String(a?.createdAt || "").localeCompare(String(b?.createdAt || "")),
    );

    // Collect all trailing consecutive user messages after the last agent reply
    // so queued follow-ups are never lost.
    const trailingUser = [];
    for (let i = sorted.length - 1; i >= 0; i -= 1) {
      const c = sorted[i];
      if (c?.authorAgentId) break;
      if (c?.authorType === "user" || (c?.authorUserId && !c?.authorAgentId)) {
        if (typeof c.body === "string" && c.body.trim()) {
          trailingUser.unshift(c.body.trim());
        }
      }
    }
    if (trailingUser.length > 0) {
      return trailingUser.join("\n\n");
    }

    if (commentId) {
      const exact = sorted.find((c) => c?.id === commentId);
      if (exact && typeof exact.body === "string" && exact.body.trim()) {
        return exact.body.trim();
      }
    }
  } catch {
    return "";
  }
  return "";
}

function renderSimpleTemplate(template, vars) {
  return template.replace(/\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g, (_, key) => {
    const val = vars[key];
    return typeof val === "string" ? val : "";
  });
}

async function buildPrompt(ctx, resumedSession) {
  const config = asRecord(ctx.config);
  const context = asRecord(ctx.context);
  const wake = asRecord(context.paperclipWake);
  const issue = asRecord(wake.issue);
  const comments = Array.isArray(wake.comments) ? wake.comments : [];

  const taskId = asString(context.issueId) || asString(context.taskId) || asString(issue.id);
  const taskTitle = asString(issue.title) || asString(context.taskTitle);
  const taskBody = asString(issue.description) || asString(context.taskBody);
  const commentId = asString(context.commentId) || asString(wake.latestCommentId);

  let latestCommentBody = "";
  if (comments.length > 0) {
    const bodies = comments
      .map((c) => asString(asRecord(c).body))
      .filter(Boolean);
    if (bodies.length > 0) {
      latestCommentBody = bodies.join("\n\n");
    }
  }
  if (!latestCommentBody && (commentId || taskId)) {
    latestCommentBody = await fetchLatestUserComments(
      asString(process.env.PAPERCLIP_API_URL) || "http://127.0.0.1:3100",
      taskId,
      commentId,
      asString(ctx.authToken),
    );
  }

  const promptTemplate = asString(config.promptTemplate);
  if (promptTemplate) {
    return renderSimpleTemplate(promptTemplate, {
      agentId: asString(ctx.agent?.id),
      agentName: asString(ctx.agent?.name),
      companyId: asString(ctx.agent?.companyId),
      runId: asString(ctx.runId),
      taskId,
      taskTitle,
      taskBody,
      commentBody: latestCommentBody,
    }).trim();
  }

  // When resuming an existing Antigravity conversation on new comments, pass the
  // user's message(s) directly so conversation history stays natural and clean.
  if (resumedSession && latestCommentBody) {
    return latestCommentBody;
  }

  const parts = [];
  const instructionsPath = asString(config.instructionsFilePath);
  if (!resumedSession && instructionsPath && fs.existsSync(instructionsPath)) {
    try {
      const text = fs.readFileSync(instructionsPath, "utf-8").trim();
      if (text) parts.push(text);
    } catch {
      // ignore unreadable instructions file
    }
  }

  if (taskTitle) {
    parts.push(`# ${taskTitle}`);
  }
  if (taskBody) {
    parts.push(taskBody);
  }
  if (latestCommentBody && latestCommentBody !== taskBody) {
    parts.push(latestCommentBody);
  }

  if (parts.length === 0) {
    return `You are agent ${asString(ctx.agent?.name, "Antigravity")}. Check your assigned task and respond clearly.`;
  }

  return parts.join("\n\n");
}

function inferProvider(model) {
  const m = (model || "").toLowerCase();
  if (m.startsWith("claude-")) return "anthropic";
  if (m.startsWith("gpt-") || m.startsWith("o1") || m.startsWith("o3")) return "openai";
  return "google";
}

export async function execute(ctx) {
  const config = asRecord(ctx.config);
  const context = asRecord(ctx.context);
  const runtime = asRecord(ctx.runtime);
  const onLog = typeof ctx.onLog === "function" ? ctx.onLog : async () => {};
  const onMeta = typeof ctx.onMeta === "function" ? ctx.onMeta : null;
  const onSpawn = typeof ctx.onSpawn === "function" ? ctx.onSpawn : null;
  const onUsage = typeof ctx.onUsage === "function" ? ctx.onUsage : null;

  const command = resolveAgyCommand(config);
  const model = asString(config.model, DEFAULT_MODEL);
  const mode = asString(config.mode, DEFAULT_MODE);
  const effort = asString(config.effort, "");
  const dangerouslySkipPermissions = asBoolean(config.dangerouslySkipPermissions, true);
  const persistSession = asBoolean(config.persistSession, true);
  const sandbox = asBoolean(config.sandbox, false);
  const timeoutSec = asNumber(config.timeoutSec, DEFAULT_TIMEOUT_SEC);
  const graceSec = Math.max(1, asNumber(config.graceSec, DEFAULT_GRACE_SEC));
  const addDirs = asStringArray(config.addDirs);
  const extraArgs = asStringArray(config.extraArgs);

  const taskId =
    asString(context.issueId) ||
    asString(context.taskId) ||
    asString(asRecord(context.paperclipWake).issue?.id);

  const mapEntry = readTaskSessionMapEntry(taskId, config);

  const forceFreshSession =
    context.forceFreshSession === true ||
    runtime.sessionParams === null;

  const runtimeParams = asRecord(runtime.sessionParams);
  const runtimeSessionId =
    asString(runtimeParams.sessionId) || asString(runtime.sessionId);

  // Never override Paperclip's explicit forceFreshSession with a stale mapped ID.
  const initialSessionId = !persistSession || forceFreshSession
    ? ""
    : runtimeSessionId || asString(mapEntry?.session_id);

  const workspaceCwd = asString(asRecord(context.paperclipWorkspace).cwd);
  const candidateCwds = [
    asString(mapEntry?.cwd),
    asString(config.cwd),
    workspaceCwd,
    process.cwd(),
  ];
  const cwd =
    candidateCwds.find((dir) => dir && fs.existsSync(dir) && fs.statSync(dir).isDirectory()) ||
    os.homedir();

  const configuredBrainDir = asString(config.brainDir);
  const brainDir = configuredBrainDir
    ? [configuredBrainDir]
    : [
        path.join(os.homedir(), ".gemini", "antigravity-cli", "brain"),
        path.join(os.homedir(), ".gemini", "antigravity", "brain"),
      ];

  const baseEnv = {
    ...process.env,
    PATH: buildAgyPath(process.env.PATH || ""),
    HOME: os.homedir(),
  };
  const configEnv = asRecord(config.env);
  for (const [k, v] of Object.entries(configEnv)) {
    if (typeof v === "string") baseEnv[k] = v;
  }
  if (ctx.authToken) baseEnv.PAPERCLIP_API_KEY = ctx.authToken;
  if (ctx.agent?.id) baseEnv.PAPERCLIP_AGENT_ID = ctx.agent.id;
  if (ctx.agent?.companyId) baseEnv.PAPERCLIP_COMPANY_ID = ctx.agent.companyId;
  if (ctx.runId) baseEnv.PAPERCLIP_RUN_ID = ctx.runId;
  if (taskId) baseEnv.PAPERCLIP_TASK_ID = taskId;

  const emitSynthetic = async (obj) => {
    await onLog("stdout", `${JSON.stringify(obj)}\n`);
  };

  const runInvocation = async ({ resumeSessionId, promptText, recordMeta }) => {
    const args = ["-p", promptText, "--output-format", "stream-json", "--mode", mode];
    if (dangerouslySkipPermissions) {
      args.push("--dangerously-skip-permissions");
    }
    if (model) {
      args.push("--model", model);
    }
    if (effort) {
      args.push("--effort", effort);
    }
    if (sandbox) {
      args.push("--sandbox");
    }
    if (resumeSessionId) {
      args.push("--conversation", resumeSessionId);
    }
    for (const dir of addDirs) {
      args.push("--add-dir", dir);
    }
    if (extraArgs.length > 0) {
      args.push(...extraArgs);
    }

    if (recordMeta && onMeta) {
      await onMeta({
        adapterType: ADAPTER_TYPE,
        command,
        cwd,
        commandArgs: args.map((a, idx) => (idx === 1 ? `<prompt:${promptText.length} chars>` : a)),
        commandNotes: resumeSessionId
          ? [`Resuming Antigravity conversation ${resumeSessionId}`]
          : ["Starting new Antigravity conversation"],
        prompt: promptText,
      });
    }

    let conversationId = resumeSessionId;
    let resultPayload = null;
    let finalResponseText = "";
    let totalInputTokens = 0;
    let totalCachedTokens = 0;
    let totalOutputTokens = 0;
    const emittedThinkingSteps = new Set();
    const observedTurnSteps = new Set();
    const pendingInvokeSubagent = new Map();
    const stderrLines = [];
    let timedOut = false;

    const subagentTracker = createSubagentTracker({
      brainDirs: brainDir,
      emitSynthetic,
      getParentConversationId: () => conversationId,
    });

    const child = spawn(command, args, {
      cwd,
      env: baseEnv,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });

    if (onSpawn && typeof child.pid === "number" && child.pid > 0) {
      try {
        await onSpawn({
          pid: child.pid,
          processGroupId: process.platform !== "win32" ? child.pid : null,
          startedAt: new Date().toISOString(),
        });
      } catch {
        // Non-fatal if caller cannot persist child metadata
      }
    }

    const terminateChild = () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      try {
        if (process.platform !== "win32" && child.pid) {
          process.kill(-child.pid, "SIGTERM");
        } else {
          child.kill("SIGTERM");
        }
      } catch {
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
      }
      const killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            if (process.platform !== "win32" && child.pid) {
              process.kill(-child.pid, "SIGKILL");
            } else {
              child.kill("SIGKILL");
            }
          } catch {
            // ignore
          }
        }
      }, graceSec * 1000);
      killTimer.unref?.();
    };

    let timeoutTimer = null;
    if (timeoutSec > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        terminateChild();
      }, timeoutSec * 1000);
      timeoutTimer.unref?.();
    }

    const onAbort = () => terminateChild();
    if (ctx.signal) {
      if (ctx.signal.aborted) {
        terminateChild();
      } else {
        ctx.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    const stdoutDone = new Promise((resolve) => {
      const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      let chain = Promise.resolve();

      rl.on("line", (line) => {
        chain = chain.then(async () => {
          if (!line.trim()) return;
          let parsed = null;
          try {
            parsed = JSON.parse(line);
          } catch {
            await onLog("stdout", `${line}\n`);
            return;
          }

          const eventType = typeof parsed?.event === "string" ? parsed.event : "";

          if (eventType === "init") {
            const cid = asString(parsed.conversation_id) || asString(parsed.init?.conversation_id);
            if (cid) conversationId = cid;
            const enriched = {
              ...parsed,
              model: asString(parsed.model) || model,
            };
            await onLog("stdout", `${JSON.stringify(enriched)}\n`);
            return;
          }

          if (eventType === "step_update") {
            const su = asRecord(parsed.step_update);
            const cid = asString(su.conversation_id);
            if (cid) conversationId = cid;
            if (typeof su.step_index === "number") {
              observedTurnSteps.add(su.step_index);
            }

            if (su.step_type === "agent_response" && su.state === "DONE" && typeof su.step_index === "number") {
              if (!emittedThinkingSteps.has(su.step_index)) {
                const details = conversationId
                  ? readStepTranscriptDetails(conversationId, su.step_index, brainDir)
                  : null;
                if (details?.thinking) {
                  emittedThinkingSteps.add(su.step_index);
                  await emitSynthetic({
                    event: "thinking",
                    conversation_id: conversationId,
                    step_index: su.step_index,
                    text: details.thinking,
                  });
                } else {
                  const thinkTokens = asNumber(su.usage?.thinking_tokens, 0);
                  if (thinkTokens > 0) {
                    emittedThinkingSteps.add(su.step_index);
                    const dur = asNumber(su.duration_seconds, 0);
                    const durLabel = dur > 0 ? ` for ${dur.toFixed(1)}s` : "";
                    await emitSynthetic({
                      event: "thinking",
                      conversation_id: conversationId,
                      step_index: su.step_index,
                      text: `Reasoned${durLabel} (${thinkTokens} thinking tokens)`,
                    });
                  }
                }
              }
            }

            await onLog("stdout", `${line}\n`);

            if (su.step_type === "subagent") {
              const subInfo = asRecord(su.subagent_info);
              const subList = Array.isArray(subInfo.subagents) ? subInfo.subagents : [];
              if (su.state === "DONE") {
                for (const item of subList) {
                  const subRec = asRecord(item);
                  const subCid = asString(subRec.conversation_id) || asString(subRec.conversationId);
                  if (!subCid) continue;
                  const logUri = asString(subRec.log_uri) || asString(subRec.logAbsoluteUri);
                  await subagentTracker.registerSpawn({
                    conversationId: subCid,
                    logPath: fileUriToPath(logUri),
                    role: asString(subRec.role),
                    typeName: asString(subRec.type_name) || asString(subRec.typeName),
                    model: asString(subRec.model),
                    prompt: asString(subRec.initial_prompt) || asString(subRec.prompt),
                  });
                }
              }
            } else if (su.step_type === "system_message" && su.state === "DONE") {
              await subagentTracker.pollNow();
            } else if (su.step_type === "tool") {
              const toolInfo = asRecord(su.tool_info);
              const toolName = asString(su.tool_name) || asString(toolInfo.name);
              const stepIdx = typeof su.step_index === "number" ? su.step_index : -1;
              if (toolName === "invoke_subagent") {
                if (su.state === "ACTIVE") {
                  const params = asRecord(toolInfo.parameters);
                  pendingInvokeSubagent.set(stepIdx, {
                    role: asString(params.Role),
                    typeName: asString(params.TypeName),
                    model: asString(params.Model),
                    prompt: asString(params.Prompt),
                  });
                } else if (su.state === "DONE") {
                  const meta = pendingInvokeSubagent.get(stepIdx) || {};
                  pendingInvokeSubagent.delete(stepIdx);
                  const parsedSub = parseInvokeSubagentOutput(asString(toolInfo.output));
                  if (parsedSub?.conversationId) {
                    const params = asRecord(toolInfo.parameters);
                    await subagentTracker.registerSpawn({
                      conversationId: parsedSub.conversationId,
                      logPath: parsedSub.logPath,
                      role: meta.role || asString(params.Role),
                      typeName: meta.typeName || asString(params.TypeName),
                      model: meta.model || asString(params.Model),
                      prompt: meta.prompt || asString(params.Prompt),
                    });
                  }
                }
              } else if (toolName === "manage_subagents" && su.state === "DONE") {
                const params = asRecord(toolInfo.parameters);
                const action = asString(params.Action).toLowerCase();
                if (action === "kill") {
                  const ids = asStringArray(params.ConversationIds);
                  if (ids.length > 0) await subagentTracker.markKilled(ids);
                } else if (action === "kill_all") {
                  await subagentTracker.markKilled(null);
                }
              }
            }

            if (su.usage && typeof su.usage === "object") {
              const u = su.usage;
              const inp = asNumber(u.input_tokens, 0);
              const cached = asNumber(u.cache_read_tokens, 0);
              const out = asNumber(u.output_tokens, 0) + asNumber(u.thinking_tokens, 0);
              if (inp > 0 || out > 0) {
                totalInputTokens += inp;
                totalCachedTokens += cached;
                totalOutputTokens += out;
                if (onUsage) {
                  await onUsage({
                    usage: {
                      inputTokens: totalInputTokens,
                      cachedInputTokens: totalCachedTokens,
                      outputTokens: totalOutputTokens,
                    },
                    usageBasis: "per_run",
                    provider: inferProvider(model),
                    biller: "google-antigravity",
                    billingType: "subscription",
                    model,
                    complete: false,
                  });
                }
              }
            }
            return;
          }

          if (eventType === "result") {
            const res = asRecord(parsed.result);
            resultPayload = res;
            const cid = asString(res.conversation_id) || asString(parsed.conversation_id);
            if (cid) conversationId = cid;
            if (typeof res.response === "string") {
              finalResponseText = res.response.trim();
            }
            if (res.usage && typeof res.usage === "object") {
              const u = res.usage;
              totalInputTokens = asNumber(u.input_tokens, totalInputTokens);
              totalCachedTokens = asNumber(u.cache_read_tokens, totalCachedTokens);
              totalOutputTokens =
                asNumber(u.output_tokens, 0) + asNumber(u.thinking_tokens, 0) || totalOutputTokens;
            }

            // Only pull thinking for steps that actually executed in this run on success
            const resStatus = asString(res.status, "").toUpperCase();
            if (resStatus === "SUCCESS" && asNumber(res.num_turns, 0) > 0 && conversationId) {
              for (const stepIdx of observedTurnSteps) {
                if (emittedThinkingSteps.has(stepIdx)) continue;
                const details = readStepTranscriptDetails(conversationId, stepIdx, brainDir);
                if (details?.thinking) {
                  emittedThinkingSteps.add(stepIdx);
                  await emitSynthetic({
                    event: "thinking",
                    conversation_id: conversationId,
                    step_index: stepIdx,
                    text: details.thinking,
                  });
                }
              }
            }

            await subagentTracker.flushAndClose();
            await onLog("stdout", `${line}\n`);
            return;
          }

          await onLog("stdout", `${line}\n`);
        });
      });

      rl.on("close", () => {
        chain.finally(() => resolve());
      });
    });

    const stderrDone = new Promise((resolve) => {
      const rl = readline.createInterface({ input: child.stderr, crlfDelay: Infinity });
      let chain = Promise.resolve();
      rl.on("line", (line) => {
        stderrLines.push(line);
        if (stderrLines.length > 200) stderrLines.shift();
        chain = chain.then(() => onLog("stderr", `${line}\n`));
      });
      rl.on("close", () => {
        chain.finally(() => resolve());
      });
    });

    const exitResult = await new Promise((resolve) => {
      child.on("error", (err) => {
        resolve({ exitCode: 1, signal: null, spawnError: err });
      });
      child.on("close", (code, sig) => {
        resolve({ exitCode: code ?? 0, signal: sig ?? null, spawnError: null });
      });
    });

    await Promise.all([stdoutDone, stderrDone]);
    await subagentTracker.flushAndClose();

    if (timeoutTimer) clearTimeout(timeoutTimer);
    if (ctx.signal) ctx.signal.removeEventListener("abort", onAbort);

    return {
      exitCode: exitResult.exitCode,
      signal: exitResult.signal,
      spawnError: exitResult.spawnError,
      timedOut,
      conversationId,
      resultPayload,
      finalResponseText,
      totalInputTokens,
      totalCachedTokens,
      totalOutputTokens,
      stderrLines,
    };
  };

  let basePrompt = await buildPrompt(ctx, Boolean(initialSessionId));
  // If Paperclip forced a fresh session on a task originally imported from an
  // Antigravity Desktop `.db` session, carry forward the recent transcript turns
  // once so the new CLI trajectory preserves continuity.
  if (!initialSessionId && mapEntry?.session_id) {
    const handoff = buildDesktopTranscriptHandoff(asString(mapEntry.session_id), brainDir);
    if (handoff) {
      basePrompt = `${handoff}\n\n## Latest User Request\n\n${basePrompt}`;
    }
  }
  let attempt = await runInvocation({
    resumeSessionId: initialSessionId,
    promptText: basePrompt,
    recordMeta: true,
  });

  // Seamless recovery when resuming an Antigravity Desktop `.db` conversation ID
  // that headless `agy --conversation` cannot load (`trajectory not found`).
  const errCombined = [
    asString(attempt.resultPayload?.error),
    ...attempt.stderrLines,
  ].join("\n");
  const numTurns = asNumber(attempt.resultPayload?.num_turns, 0);

  if (
    initialSessionId &&
    !attempt.timedOut &&
    !attempt.spawnError &&
    numTurns === 0 &&
    isUnresumableTrajectoryError(errCombined)
  ) {
    const handoff = buildDesktopTranscriptHandoff(initialSessionId, brainDir);
    await onLog(
      "stdout",
      `[antigravity] Conversation "${initialSessionId}" is not resumable by headless agy CLI (Desktop .db session). Starting a fresh CLI conversation${handoff ? " with recent transcript context" : ""}.\n`,
    );
    const freshPrompt = handoff
      ? `${handoff}\n\n## Latest User Request\n\n${basePrompt}`
      : await buildPrompt(ctx, false);
    attempt = await runInvocation({
      resumeSessionId: "",
      promptText: freshPrompt,
      recordMeta: false,
    });
  }

  // If Paperclip forced a fresh session on a mapped Desktop conversation, seed
  // the handoff proactively when no prior turns exist in the prompt.
  const exitCode = attempt.exitCode;
  const signal = attempt.signal;
  const statusStr = asString(attempt.resultPayload?.status, "").toUpperCase();
  const isErrorResult =
    Boolean(attempt.spawnError) ||
    attempt.timedOut ||
    exitCode !== 0 ||
    (statusStr && statusStr !== "SUCCESS");

  let errorMessage;
  if (attempt.spawnError) {
    errorMessage = `Failed to start Antigravity CLI (${command}): ${attempt.spawnError.message}`;
  } else if (attempt.timedOut) {
    errorMessage = `Antigravity run timed out after ${timeoutSec}s`;
  } else if (isErrorResult) {
    const stderrSnippet = attempt.stderrLines.filter((l) => l.trim()).slice(-3).join(" | ").slice(0, 400);
    errorMessage =
      asString(attempt.resultPayload?.error) ||
      (stderrSnippet ? `Antigravity exited ${exitCode}: ${stderrSnippet}` : `Antigravity exited with code ${exitCode}`);
  }

  const usage = {
    inputTokens: attempt.totalInputTokens,
    cachedInputTokens: attempt.totalCachedTokens,
    outputTokens: attempt.totalOutputTokens,
  };

  return {
    exitCode,
    signal,
    timedOut: attempt.timedOut,
    ...(errorMessage ? { errorMessage } : {}),
    usage,
    usageBasis: "per_run",
    provider: inferProvider(model),
    biller: "google-antigravity",
    billingType: "subscription",
    model,
    ...(attempt.conversationId && !isErrorResult
      ? {
          sessionId: attempt.conversationId,
          sessionParams: { sessionId: attempt.conversationId },
          sessionDisplayId: attempt.conversationId.slice(0, 16),
        }
      : {}),
    resultJson: {
      ...(attempt.resultPayload ?? {}),
      conversationId: attempt.conversationId || undefined,
      model,
      ...(attempt.finalResponseText
        ? {
            result: attempt.finalResponseText,
            summary: attempt.finalResponseText,
            finalResponse: { disposition: "final", text: attempt.finalResponseText },
          }
        : {}),
    },
    summary: attempt.finalResponseText,
  };
}
