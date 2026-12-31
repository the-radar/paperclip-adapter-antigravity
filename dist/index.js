import { ADAPTER_LABEL, ADAPTER_TYPE, ANTIGRAVITY_MODELS } from "./shared/constants.js";

const cacheBust = new URL(import.meta.url).search;
const { execute, getConfigSchema, resolveAgyCommand, sessionCodec, testEnvironment } =
  await import(`./server/index.js${cacheBust}`);

export const type = ADAPTER_TYPE;
export const label = ADAPTER_LABEL;
export const models = ANTIGRAVITY_MODELS;

const sessionManagement = {
  supportsSessionResume: true,
  nativeContextManagement: "confirmed",
  defaultSessionCompaction: {
    enabled: false,
    maxSessionRuns: 0,
    maxRawInputTokens: 0,
    maxSessionAgeHours: 0,
  },
};

function getRuntimeCommandSpec(config) {
  const command = resolveAgyCommand(config);
  return {
    command,
    detectCommand: command,
    installCommand: null,
  };
}

export const agentConfigurationDoc = `# Google Antigravity CLI Adapter

Runs the local Google Antigravity CLI (\`agy\`) in headless \`stream-json\` mode with live thinking, tool calls, file edits, token accounting, and \`--conversation\` session continuity.

## Prerequisites

- Google Antigravity CLI (\`agy\`) installed and signed in (\`agy login\`)
- Node.js 20+

## Core Configuration

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| command | string | \`agy\` | Binary name or absolute path to \`agy\` |
| model | string | \`gemini-4-neon-high\` | Model ID from \`agy models\` |
| mode | string | \`auto\` | Antigravity mode: \`auto\`, \`accept-edits\`, or \`plan\` |
| effort | string | (default) | Optional reasoning effort: \`none\`, \`low\`, \`medium\`, \`high\`, \`xhigh\`, \`max\` |
| dangerouslySkipPermissions | boolean | \`true\` | Pass \`--dangerously-skip-permissions\` for autonomous headless execution |
| persistSession | boolean | \`true\` | Resume the same Antigravity conversation across Paperclip runs |
| timeoutSec | number | \`0\` | Execution timeout in seconds (\`0\` = no limit) |
| cwd | string | (task workspace) | Working directory override |
| extraArgs | string[] | \`[]\` | Additional CLI flags passed to \`agy\` |
`;

export function createServerAdapter() {
  return {
    type,
    execute,
    testEnvironment,
    sessionCodec,
    sessionManagement,
    models,
    supportsLocalAgentJwt: true,
    supportsInstructionsBundle: true,
    instructionsPathKey: "instructionsFilePath",
    requiresMaterializedRuntimeSkills: false,
    getRuntimeCommandSpec,
    agentConfigurationDoc,
    getConfigSchema,
  };
}
