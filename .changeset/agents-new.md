---
"agents": minor
---

New and changed APIs. See [the docs](https://github.com/cloudflare/agents/tree/main/docs/agents).

- Experimental `ThinkHarness` (`agents/harness/think`) replaces `AiSdkHarness`, which is removed; it takes `extensions` (Code Mode) and a `tracing` option.
- Experimental `agents/tasks`: `state` is now `status`, `failed` is `error`, `cancelled` is `aborted`, `waiting` is `pending`; stored runs migrate.
- Tasks, Sessions and `agents/streams` take an optional `name`, for more than one in an object.
- Experimental `agents/context`: `freezeSystemPrompt`, `refreshSystemPrompt` and `reminder` move from `ContextBlocks` to the new `Context`.
- Sessions: `addCompaction()` throws on an anchor that can never apply, and a read from the root throws past 200,000 visible messages.
- Browser: `CdpConnection` has `on()` and `waitFor()`, `send()` is typed, and `Browser` takes a `hostObserver`.
- One SQLite row holds up to 8 MB (was 2 MB); `ROW_MAX_BYTES` and `enforceRowSizeLimit` are removed from `agents/chat` (use `ROW_VALUE_BYTES`).
- `getAgentToolChunks` answers a page at a time: pass the last `afterSequence` until a call returns no chunks.
- Agent tools: `eventDelivery: "terminal"` works for detached runs, and `Think.startAgentToolRun` takes a `signal`.
- On connect a tab is sent at most 10,000 stored chunks of finished agent-tool runs, after the handshake; a longer run shows its status and summary.
- Experimental `agents/observability/pi`: `piTracing()` records a Pi harness's runs as OpenTelemetry GenAI spans.
- Pi harness: the peer ranges are `~1.8.0`; the Pi session store migrates when it opens, so roll forward.
- OpenCode harness: opencode 2.4.3; upgrade `@opencode/sdk` and `@opencode/plugin` to 2.2.3 or later with it.
- `useAgent` and `AgentClient` wait up to 15 s for the handshake (was 4 s).
- A Worker that extends Think bundles without `just-bash`; install it only for Bash skill scripts.
