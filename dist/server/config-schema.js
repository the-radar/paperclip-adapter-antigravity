import {
  ANTIGRAVITY_EFFORTS,
  ANTIGRAVITY_MODES,
  DEFAULT_GRACE_SEC,
  DEFAULT_MODE,
  DEFAULT_TIMEOUT_SEC,
} from "../shared/constants.js";

export function getConfigSchema() {
  return {
    fields: [
      {
        key: "command",
        label: "Antigravity CLI command",
        type: "text",
        default: "agy",
        hint: "Binary name or absolute path to the Google Antigravity CLI (`agy`).",
      },
      {
        key: "mode",
        label: "Execution mode",
        type: "select",
        default: DEFAULT_MODE,
        options: ANTIGRAVITY_MODES.map((m) => ({ value: m, label: m })),
        hint: "Antigravity `--mode` value: auto, accept-edits, or plan.",
      },
      {
        key: "effort",
        label: "Reasoning effort",
        type: "select",
        default: "",
        options: ANTIGRAVITY_EFFORTS.map((e) => ({
          value: e,
          label: e || "Model default",
        })),
        hint: "Optional `--effort` override (none, low, medium, high, xhigh, max).",
      },
      {
        key: "dangerouslySkipPermissions",
        label: "Auto-approve tool permissions",
        type: "toggle",
        default: true,
        hint: "Pass `--dangerously-skip-permissions` so headless runs can execute shell commands and file edits without blocking.",
      },
      {
        key: "persistSession",
        label: "Persist conversation",
        type: "toggle",
        default: true,
        hint: "Resume the same Antigravity conversation ID across Paperclip runs via `--conversation`.",
      },
      {
        key: "sandbox",
        label: "Enable Antigravity sandbox",
        type: "toggle",
        default: false,
        hint: "Pass `--sandbox` to restrict terminal execution.",
      },
      {
        key: "timeoutSec",
        label: "Timeout seconds",
        type: "number",
        default: DEFAULT_TIMEOUT_SEC,
        hint: "0 disables the hard timeout so long runs complete naturally.",
      },
      {
        key: "graceSec",
        label: "Grace seconds",
        type: "number",
        default: DEFAULT_GRACE_SEC,
        hint: "Seconds between SIGTERM and SIGKILL on cancellation or timeout.",
      },
      {
        key: "promptTemplate",
        label: "Prompt template",
        type: "textarea",
        hint: "Optional custom prompt template with {{taskTitle}}, {{taskBody}}, {{commentBody}} placeholders.",
      },
    ],
  };
}
