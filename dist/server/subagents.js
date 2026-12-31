import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

function asRecord(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? v : {};
}

function asString(v, fallback = "") {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : fallback;
}

function parseJsonValue(raw) {
  if (typeof raw !== "string") return raw;
  const t = raw.trim();
  if (!t) return "";
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]"))) {
    try {
      return JSON.parse(t);
    } catch {
      return raw;
    }
  }
  return raw;
}

function normalizeTranscriptArgs(rawArgs) {
  const rec = asRecord(rawArgs);
  const out = {};
  for (const [k, v] of Object.entries(rec)) {
    out[k] = parseJsonValue(v);
  }
  return out;
}

function firstSentence(text, maxLen = 160) {
  if (typeof text !== "string") return "";
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  const dot = cleaned.search(/[.!?]\s/);
  const candidate = dot > 12 && dot < maxLen ? cleaned.slice(0, dot + 1) : cleaned;
  return candidate.length > maxLen ? `${candidate.slice(0, maxLen - 1)}…` : candidate;
}

function stripGenericTimestamps(content) {
  if (typeof content !== "string") return "";
  return content
    .replace(/^Created At:.*\n?/gm, "")
    .replace(/^Completed At:.*\n?/gm, "")
    .trim();
}

export function fileUriToPath(uri) {
  if (typeof uri !== "string" || !uri.trim()) return "";
  const trimmed = uri.trim();
  if (trimmed.startsWith("file://")) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return trimmed.slice("file://".length);
    }
  }
  return trimmed;
}

/**
 * Extracts `{ conversationId, logPath }` from `invoke_subagent`'s tool output.
 */
export function parseInvokeSubagentOutput(outputText) {
  if (typeof outputText !== "string" || !outputText.trim()) return null;
  let conversationId = "";
  let logAbsoluteUri = "";

  const jsonMatch = outputText.match(/\{[\s\S]*?"conversationId"[\s\S]*?\}/);
  if (jsonMatch) {
    try {
      const obj = JSON.parse(jsonMatch[0]);
      conversationId = asString(obj.conversationId) || asString(obj.conversation_id);
      logAbsoluteUri = asString(obj.logAbsoluteUri) || asString(obj.log_uri);
    } catch {
      // fall through to regex
    }
  }
  if (!conversationId) {
    const idMatch = outputText.match(/"conversation(?:Id|_id)"\s*:\s*"([0-9a-fA-F-]+)"/);
    if (idMatch) conversationId = idMatch[1];
  }
  if (!logAbsoluteUri) {
    const uriMatch = outputText.match(/"log(?:AbsoluteUri|_uri)"\s*:\s*"([^"]+)"/);
    if (uriMatch) logAbsoluteUri = uriMatch[1];
  }
  if (!conversationId) return null;

  return { conversationId, logPath: fileUriToPath(logAbsoluteUri) };
}

/**
 * Tails Antigravity child subagent `transcript.jsonl` files in real time and
 * emits structured `subagent_update`, `subagent_tool_call`, and
 * `subagent_tool_result` NDJSON events for Paperclip's native `subagent_group` UI.
 */
export function createSubagentTracker({ brainDirs, emitSynthetic, getParentConversationId }) {
  const dirs = Array.isArray(brainDirs) ? brainDirs : [brainDirs].filter(Boolean);
  const children = new Map();
  let pollTimer = null;
  let polling = false;

  const resolveChildTranscriptPath = (child) => {
    if (child.logPath && fs.existsSync(child.logPath)) return child.logPath;
    for (const base of dirs) {
      const candidate = path.join(base, child.id, ".system_generated", "logs", "transcript.jsonl");
      if (fs.existsSync(candidate)) {
        child.logPath = candidate;
        return candidate;
      }
    }
    return "";
  };

  const emitChildState = async (child, action) => {
    await emitSynthetic({
      event: "subagent_update",
      delegationId: child.id,
      action,
      status: child.status,
      role: child.role,
      model: child.model || undefined,
      summary: child.summary,
      activitySummary: child.activitySummary || undefined,
      prompt: child.prompt || undefined,
      result: child.result || undefined,
    });
  };

  const readNewSteps = async (child) => {
    const tpath = resolveChildTranscriptPath(child);
    if (!tpath) return;
    let stat;
    try {
      stat = fs.statSync(tpath);
    } catch {
      return;
    }
    if (stat.size === child.lastSize && child.lastSize > 0) return;
    child.lastSize = stat.size;

    let raw;
    try {
      raw = fs.readFileSync(tpath, "utf-8");
    } catch {
      return;
    }

    const lines = raw.split(/\r?\n/);
    for (const ln of lines) {
      const trimmed = ln.trim();
      if (!trimmed.startsWith("{")) continue;
      let entry;
      try {
        entry = JSON.parse(trimmed);
      } catch {
        continue;
      }
      const stepIdx = typeof entry.step_index === "number" ? entry.step_index : -1;
      if (stepIdx <= child.lastStepIndex) continue;
      child.lastStepIndex = stepIdx;

      const etype = asString(entry.type);

      if (etype === "PLANNER_RESPONSE") {
        const model = asString(entry.model);
        if (model) child.model = model;

        const thinking = asString(entry.thinking);
        const content = asString(entry.content);
        const toolCalls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];

        if (thinking) {
          child.activitySummary = firstSentence(thinking, 160);
          await emitChildState(child, "update");
        }

        for (let k = 0; k < toolCalls.length; k += 1) {
          const tc = asRecord(toolCalls[k]);
          const tcName = asString(tc.name, "tool");
          const tcArgs = normalizeTranscriptArgs(tc.args);
          const toolUseId = `agy-sub-${child.id}-${stepIdx}-${k}`;

          // Detect explicit report back to parent via send_message
          if (tcName === "send_message") {
            const recipient = asString(tcArgs.Recipient);
            const msg = asString(tcArgs.Message);
            const parentId = getParentConversationId?.() || "";
            if (msg && (!parentId || recipient === parentId)) {
              child.result = msg.slice(0, 4000);
            }
          }

          child.pendingToolIds.push({ toolUseId, name: tcName });
          child.activitySummary = `Running ${tcName}`;
          await emitSynthetic({
            event: "subagent_tool_call",
            delegationId: child.id,
            toolUseId,
            name: tcName,
            input: tcArgs,
          });
        }

        if (toolCalls.length > 0) {
          await emitChildState(child, "update");
        } else if (content) {
          child.lastAssistantContent = content.slice(0, 4000);
          if (!child.result) child.result = child.lastAssistantContent;
          child.status = "completed";
          child.activitySummary = firstSentence(child.result || content, 160);
          await emitChildState(child, "complete");
        }
      } else if (etype === "GENERIC") {
        const pending = child.pendingToolIds.shift();
        if (pending) {
          const isError =
            asString(entry.status).toUpperCase() === "ERROR" ||
            Boolean(entry.error) ||
            (typeof entry.exit_code === "number" && entry.exit_code !== 0);
          const rawOut = stripGenericTimestamps(asString(entry.content));
          const errStr = asString(entry.error);
          const outText = errStr ? (rawOut ? `${errStr}\n${rawOut}` : errStr) : rawOut;
          await emitSynthetic({
            event: "subagent_tool_result",
            delegationId: child.id,
            toolUseId: pending.toolUseId,
            content: outText.slice(0, 2000),
            isError,
          });
        }
      }
    }
  };

  const pollAll = async () => {
    if (polling) return;
    polling = true;
    try {
      for (const child of children.values()) {
        if (child.status === "running") {
          await readNewSteps(child);
        }
      }
    } finally {
      polling = false;
    }
  };

  const ensurePolling = () => {
    if (pollTimer) return;
    pollTimer = setInterval(() => {
      void pollAll();
    }, 400);
    pollTimer.unref?.();
  };

  return {
    async registerSpawn({ conversationId, logPath, role, typeName, model, prompt }) {
      if (!conversationId || children.has(conversationId)) return;
      const displayRole = asString(role) || asString(typeName) || "Subagent";
      const promptText = asString(prompt);
      const child = {
        id: conversationId,
        logPath: asString(logPath),
        role: displayRole,
        model: asString(model),
        summary: promptText ? firstSentence(promptText, 120) : displayRole,
        activitySummary: "Starting subagent…",
        prompt: promptText ? promptText.slice(0, 2000) : "",
        result: "",
        lastAssistantContent: "",
        status: "running",
        lastSize: 0,
        lastStepIndex: -1,
        pendingToolIds: [],
      };
      children.set(conversationId, child);
      await emitChildState(child, "spawn");
      await readNewSteps(child);
      ensurePolling();
    },

    async pollNow() {
      await pollAll();
    },

    async markKilled(conversationIds) {
      const targets = Array.isArray(conversationIds) ? conversationIds : [...children.keys()];
      for (const id of targets) {
        const child = children.get(id);
        if (!child || child.status !== "running") continue;
        await readNewSteps(child);
        child.status = "interrupted";
        child.activitySummary = "Stopped by parent";
        await emitChildState(child, "complete");
      }
    },

    async flushAndClose() {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      for (const child of children.values()) {
        await readNewSteps(child);
        if (child.status === "running") {
          if (child.result || child.lastAssistantContent) {
            child.result = child.result || child.lastAssistantContent;
            child.status = "completed";
            child.activitySummary = firstSentence(child.result, 160);
          } else {
            child.status = "completed";
            child.activitySummary = "Finished";
          }
          await emitChildState(child, "complete");
        }
      }
    },
  };
}
