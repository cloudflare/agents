---
"agents": minor
---

Experimental harnesses and Channels.

- Remove the experimental `AiSdkHarness` (`agents/harness/ai-sdk`), with its `createSendMessageTool` and AI SDK conversion exports. Use Think or the Pi harness; to serve an agent through Channels, use `ThinkHarness` from `agents/harness/think`, which takes the same `model` and `tools`; existing `AiSdkHarness` transcripts stay in storage and are not carried over.
- `ThinkHarness`: `recovery.maxAttempts` (default 10) counts attempts without progress, `recovery.backoffMs` is removed, a cut-off tool reruns only if marked `recovery: "rerun"`, and tools' `onInputStart`, `onInputDelta` and `onInputAvailable` are no longer called.
- `ThinkHarness` tells the model when its tools changed, answers a cut-off call to a removed tool with an error instead of waiting, and emits `prefix-changed` (#3194).
- `ThinkHarness` takes client tool results only from the turn's owner, runs on AI SDK 6, no longer hangs on an in-band stream error, and no longer corrupts long log entries with emoji (#3054).
- `ThinkHarness`'s `onRecovery` may return `{ continue, persist }` beside `"continue"` and `"abandon"`, where `persist: false` drops the interrupted reply, and its context carries the turn's `stash()` data as `recoveryData`.
- Channels: a surface `key` groups one place's messages, and a reset no longer double-posts an answer (#3145).
- ThinkHarness retries a turn after a platform transient (a lost connection, a storage reset, an error marked retryable) within its recovery budget unless the app's classifier says `fail` (`classifyContextOverflow` now says `retry` for one), finishes a turn whose recovery gives up like any given-up reply, and names the reply an aborted operation kept (`messageId`).
- Channels: a response cut off while a tool's input was still arriving is replaced by its rerun, not posted as cut off.
- `ThinkHarness` takes shipped extensions through its `extensions` option. The first is Code Mode, `codemode()` from the new experimental entry `agents/harness/think/extensions`: the model writes one script, and the other tools become functions it calls, each a recorded step with the tool hooks and approvals. `CodemodeSandbox` and `sandboxExecutor` run the scripts in their own Durable Object.
- A `ThinkHarness` tool whose `execute` resolves to an async iterable, rather than returning one, does not report progress: its last value is the result, as in the AI SDK.
- `ThinkChat` sends its frames to a sub-agent's tabs.
- `ThinkHarness` lets a client tool with the name of a server tool replace it for that turn, as `Think` does.
- `ThinkHarness`: a stop (`abort`) of a turn that holds an approved tool call it has not started leaves the call `approval-responded`.
- `ThinkHarness` traces its model calls and tool runs: new option `tracing` (agent name, span attributes, `storeMessages`, `storeTools`).
- `ThinkHarness` takes two of Think's defaults: `recovery.stallTimeoutMs` is `0` (off; it was 120000), and without a `classifyError` hook a 429, a 408, a 5xx or an "overloaded" error from the provider is tried again within the recovery budget. Set `recovery.stallTimeoutMs` to turn the stall timeout on, and return `fail` from `classifyError` to end the turn on such an error.
- `ThinkHarness`: of two new messages sent under one id in one call, the first is kept.
- `ThinkHarness` ends the turn at a reply whose tool call the model began and did not finish.
- `ThinkChat` serves a `ThinkHarness` app's tabs through the chat module that serves Think and AIChatAgent: a failed request ends with the error's text, a tab that was away is told how its request ended, a tab that reconnects after a restart is replayed what the reply stored, another tab gets one clear, and a tab's request is no longer an operation once it has ended.
