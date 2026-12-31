"use strict";

function asRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : null;
}

function asNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function safeJsonParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function formatToolResult(toolInfo, durationSec) {
  const parts = [];
  if (toolInfo.error && typeof toolInfo.error === "object") {
    const errType = typeof toolInfo.error.type === "string" ? toolInfo.error.type : "error";
    const errMsg =
      typeof toolInfo.error.message === "string"
        ? toolInfo.error.message
        : JSON.stringify(toolInfo.error);
    parts.push(`${errType}: ${errMsg}`);
  }
  if (typeof toolInfo.output === "string" && toolInfo.output.trim().length > 0) {
    parts.push(toolInfo.output.trim());
  }
  if (parts.length === 0 && typeof durationSec === "number" && Number.isFinite(durationSec)) {
    parts.push(`Completed in ${durationSec.toFixed(2)}s`);
  }
  return parts.join("\n\n");
}

function normalizeToolInput(toolName, rawParams) {
  const params = asRecord(rawParams);
  if (!params) return {};
  if (toolName === "run_command" && typeof params.CommandLine === "string") {
    return { command: params.CommandLine, ...params };
  }
  if (typeof params.Path === "string") {
    return { path: params.Path, ...params };
  }
  if (typeof params.SearchPath === "string" && typeof params.Query === "string") {
    return { pattern: params.Query, path: params.SearchPath, ...params };
  }
  return params;
}

function parseStdoutLine(line, ts) {
  const trimmed = typeof line === "string" ? line.trim() : "";
  if (!trimmed) return [];

  const parsed = asRecord(safeJsonParse(trimmed));
  if (!parsed) {
    if (trimmed.startsWith("[antigravity]") || trimmed.startsWith("[paperclip]")) {
      return [{ kind: "system", ts, text: trimmed }];
    }
    return [{ kind: "stdout", ts, text: line }];
  }

  const event = typeof parsed.event === "string" ? parsed.event : "";

  if (event === "init") {
    const init = asRecord(parsed.init) || {};
    const sessionId =
      (typeof parsed.conversation_id === "string" && parsed.conversation_id) ||
      (typeof init.conversation_id === "string" && init.conversation_id) ||
      "";
    const model =
      (typeof parsed.model === "string" && parsed.model) ||
      (typeof init.model === "string" && init.model) ||
      "antigravity";
    return [{ kind: "init", ts, model, sessionId }];
  }

  if (event === "thinking") {
    const text = typeof parsed.text === "string" ? parsed.text.trim() : "";
    return text ? [{ kind: "thinking", ts, text }] : [];
  }

  if (event === "assistant_note") {
    const text = typeof parsed.text === "string" ? parsed.text.trim() : "";
    return text ? [{ kind: "assistant", ts, text }] : [];
  }

  if (event === "subagent_update") {
    const delegationId = typeof parsed.delegationId === "string" ? parsed.delegationId.trim() : "";
    if (!delegationId) return [];
    const action = typeof parsed.action === "string" ? parsed.action : "update";
    const status = typeof parsed.status === "string" ? parsed.status : "running";
    const role = typeof parsed.role === "string" && parsed.role.trim() ? parsed.role.trim() : "Subagent";
    const model = typeof parsed.model === "string" && parsed.model.trim() ? parsed.model.trim() : undefined;
    const summary = typeof parsed.summary === "string" && parsed.summary.trim() ? parsed.summary.trim() : role;
    const activitySummary =
      typeof parsed.activitySummary === "string" && parsed.activitySummary.trim()
        ? parsed.activitySummary.trim()
        : undefined;
    const prompt = typeof parsed.prompt === "string" && parsed.prompt.trim() ? parsed.prompt.trim() : undefined;
    const result = typeof parsed.result === "string" && parsed.result.trim() ? parsed.result.trim() : undefined;
    const eventType =
      action === "spawn"
        ? "delegation.started"
        : action === "complete"
          ? "delegation.completed"
          : "delegation.updated";

    return [
      {
        kind: "provider_activity",
        ts,
        family: "delegation",
        eventType,
        status,
        title: role,
        summary: activitySummary || summary,
        payload: {
          delegationId,
          action,
          status,
          children: [
            {
              childId: delegationId,
              role,
              status,
              model,
              summary,
              activitySummary,
              prompt,
              result,
            },
          ],
        },
      },
    ];
  }

  if (event === "subagent_tool_call") {
    const delegationId = typeof parsed.delegationId === "string" ? parsed.delegationId.trim() : "";
    const toolName = typeof parsed.name === "string" && parsed.name.trim() ? parsed.name.trim() : "tool";
    const toolUseId = typeof parsed.toolUseId === "string" && parsed.toolUseId.trim()
      ? parsed.toolUseId.trim()
      : `agy-sub-${delegationId || "tool"}`;
    return [
      {
        kind: "tool_call",
        ts,
        name: toolName,
        toolUseId,
        ...(delegationId ? { parentToolUseId: delegationId } : {}),
        input: normalizeToolInput(toolName, parsed.input),
      },
    ];
  }

  if (event === "subagent_tool_result") {
    const toolUseId = typeof parsed.toolUseId === "string" ? parsed.toolUseId.trim() : "";
    if (!toolUseId) return [];
    return [
      {
        kind: "tool_result",
        ts,
        toolUseId,
        content: typeof parsed.content === "string" ? parsed.content : "",
        isError: parsed.isError === true,
      },
    ];
  }

  if (event === "step_update") {
    const su = asRecord(parsed.step_update);
    if (!su) return [];
    const stepType = typeof su.step_type === "string" ? su.step_type : "";
    const state = typeof su.state === "string" ? su.state : "";
    const stepIndex = typeof su.step_index === "number" ? su.step_index : 0;
    const toolUseId = `agy-step-${stepIndex}`;

    if (stepType === "tool") {
      const toolInfo = asRecord(su.tool_info) || {};
      const toolName =
        (typeof su.tool_name === "string" && su.tool_name) ||
        (typeof toolInfo.name === "string" && toolInfo.name) ||
        "tool";

      // Suppress duplicate flat invoke_subagent tool row once subagent_update cards
      // are active; keep other tool calls as standard native tool blocks.
      if (state === "ACTIVE") {
        return [
          {
            kind: "tool_call",
            ts,
            name: toolName,
            toolUseId,
            input: normalizeToolInput(toolName, toolInfo.parameters),
          },
        ];
      }

      if (state === "DONE" || state === "ERROR") {
        const isError = state === "ERROR" || Boolean(toolInfo.error);
        const content = formatToolResult(toolInfo, su.duration_seconds);
        return [
          {
            kind: "tool_result",
            ts,
            toolUseId,
            content,
            isError,
          },
        ];
      }
    }

    if (stepType === "agent_response" && typeof su.text_delta === "string" && su.text_delta.length > 0) {
      return [{ kind: "assistant", ts, text: su.text_delta, delta: true }];
    }

    return [];
  }

  if (event === "result") {
    const res = asRecord(parsed.result) || {};
    const text = typeof res.response === "string" ? res.response.trim() : "";
    const usage = asRecord(res.usage) || {};
    const status = typeof res.status === "string" ? res.status : "SUCCESS";
    const isError = status.toUpperCase() !== "SUCCESS";
    const errors = [];
    if (typeof res.error === "string" && res.error.trim()) {
      errors.push(res.error.trim());
    }
    return [
      {
        kind: "result",
        ts,
        text,
        inputTokens: asNumber(usage.input_tokens),
        outputTokens: asNumber(usage.output_tokens) + asNumber(usage.thinking_tokens),
        cachedTokens: asNumber(usage.cache_read_tokens),
        costUsd: 0,
        subtype: status.toLowerCase(),
        isError,
        errors,
      },
    ];
  }

  return [{ kind: "stdout", ts, text: line }];
}

module.exports = { parseStdoutLine };
