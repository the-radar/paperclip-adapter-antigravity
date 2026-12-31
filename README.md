# paperclip-adapter-antigravity

External [Paperclip](https://github.com/paperclipai/paperclip) adapter plugin (`antigravity_local`) for the local Google Antigravity CLI (`agy`).

Zero runtime dependencies. Works directly with your installed `agy` CLI without downloading a separate pinned ACP closure.

## Features

- **Live `stream-json` transcripts**: streams `init`, `thinking` (full prose from `~/.gemini/antigravity-cli/brain/` or `~/.gemini/antigravity/brain/`), `tool_call`, `tool_result`, `text_delta`, and token usage events directly into Paperclip's UI via a self-contained `ui-parser.cjs` (`paperclip.adapterUiParser: "1.0.0"`).
- **Live child subagent cards**: tails every `invoke_subagent` child's `transcript.jsonl` in real time and emits Paperclip `provider_activity` (`family: "delegation"`) updates plus nested `parentToolUseId` child tool calls so subagent role, model, live progress, nested tools, and final results render as expandable subagent cards in Task Chat and Run Transcript views.
- **Multi-turn conversation continuity**: resumes the same CLI conversation across heartbeats via `--conversation <id>`.
- **Automatic Desktop `.db` recovery**: when given an Antigravity Desktop conversation ID that headless `agy --conversation` cannot load (`trajectory not found`), automatically extracts recent turns from `~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript.jsonl` as a handoff, starts a fresh resumable CLI trajectory, and saves the new ID to Paperclip.
- **Reliable reply posting**: marks final output via Paperclip's `finalResponse` contract and joins multiple queued wake comments in chronological order.
- **Hot-reload safe**: propagates ESM cache-bust query parameters across internal modules so `POST /api/adapters/antigravity_local/reload` reloads cleanly without restarting Paperclip.

## Install into a local Paperclip instance

Clone this repository and install by local path:

```bash
git clone https://github.com/the-radar/paperclip-adapter-antigravity.git
curl -X POST http://127.0.0.1:3100/api/adapters/install \
  -H 'Content-Type: application/json' \
  -d '{"packageName": "/abs/path/to/paperclip-adapter-antigravity", "isLocalPath": true}'
```

Then configure an agent with `"adapterType": "antigravity_local"`:

```json
{
  "adapterType": "antigravity_local",
  "adapterConfig": {
    "command": "agy",
    "model": "gemini-4-neon-high",
    "mode": "auto",
    "dangerouslySkipPermissions": true,
    "persistSession": true,
    "timeoutSec": 0
  }
}
```

## Note on Paperclip's UI parser sandbox

In Paperclip builds prior to [paperclipai/paperclip#24278](https://github.com/paperclipai/paperclip/pull/24278), Paperclip's sandboxed parser Web Worker assigns `self.caches = _undefined` under `"use strict"`, which throws a `TypeError` on modern Chromium/WebKit (`WorkerGlobalScope.caches` is getter-only) and causes all external `ui-parser.cjs` modules to fall back to raw `STDOUT`. Upgrade to a Paperclip build including `#24278` (or guard getter-only globals with `Object.defineProperty` inside `try/catch`) for full rendered transcript cards.

## Development & Tests

```bash
npm test
```

## License

MIT
