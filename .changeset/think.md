---
"agents": minor
"@cloudflare/think": minor
---

Think.

- Scheduled tasks from `getScheduledTasks()` move to new storage, and existing task rows migrate forward on first start. `getScheduledTasksScope()` is removed: a sub-agent now arms its own declared tasks, and its root wakes it. See [Scheduled tasks](https://developers.cloudflare.com/agents/api-reference/think/#scheduled-tasks).
- Experimental `agents/context`: `freezeSystemPrompt`, `refreshSystemPrompt` and `reminder` moved from `ContextBlocks` to the new `Context`, `ContextBlocks` no longer takes a prompt store, prompt stores are only read, turns keep their first system prompt, and `set_context` blocks are not echoed back. In Think, `this.context` is that `Context`: it takes every call `ContextBlocks` took, so code that annotated it as `ContextBlocks` changes the annotation to `Context`.
- Messenger replies: `messengerReplySnapshot`, `parseMessengerReplySnapshot`, `MessengerReplySnapshot`, `MESSENGER_REPLY_FIBER_NAME`, `DeliveryTag` and `defaultDeliveryTag` are removed, `messengerReplyRecoveryMode()` takes a stage, `ThinkMessengerRuntime` no longer has `handleFiberRecovery()`, `hasLiveReply()`, `initialReplySnapshot()` or `executeLiveReply()`, and `deliverMessengerReply()` takes `onStage` instead of `checkpoint`, `fiber` and `snapshotThread`; a reply cut off by a reset answers again or apologizes, and replies a reset left open in think@0.24.0 are carried forward.
- `submitMessages` stores messages whole up to 16 MiB.
- `deliverNotice` works before the first webhook.
- Sandboxed extensions work in sub-agents and enforce `permissions.network` when the Worker re-exports `HostBridgeLoopback` (#3173).
- With `contextOverflow.proactive` on AI SDK 6, the steps after the guard compacted send the compacted history.
- `@cloudflare/think/extensions` no longer exports `createBridgeProvider`, `ExtensionContextBridge` or `ExtensionWritableBridge`, and `ExtensionManager.getHookSubscribers()` now throws an error telling the caller to delete the call, because Think runs an extension's hooks itself on every turn.
- A durable-pause action whose async `approval` predicate takes longer than its `timeoutMs` leaves no unhandled promise rejection behind.
- A submission whose `onChatRecovery` throws after a restart ends `error`.
- New: a tool marked `recovery: "rerun"` runs again when a restart cut its call off. Without it a cut-off call is reported to the model as interrupted and is not run again, as in 0.24. See [A server tool a restart cut off](https://developers.cloudflare.com/agents/api-reference/think/#a-server-tool-a-restart-cut-off).
- A reply that continued after a client tool result, an approval or a durable pause's outcome is stored as one assistant message; it was stored as two, and the text no longer moves to a second message when the turn ends.
- A tool that finishes after the tab that started it closed keeps its result; it was stored as interrupted.
- A recovered turn keeps its request id and ends once: a client is sent one final frame for it, under the id it sent.
- A submission waiting behind a running turn reads `pending` until its own turn starts, as documented.
- `cancelSubmission()` reports `messagesApplied: false` for a submission that wrote nothing, also when a message with the same id was already in the conversation.
- After an upgrade in the middle of a streaming reply, Think keeps the text already streamed and continues the reply under the same request id; a submission's reply continues under its submission id.
- `StepConfig` (what `beforeStep` returns) is typed with every field of a step again: `providerOptions`, `toolChoice`, `activeTools`, `messages` and the rest. With AI SDK v7 the type held only `model`, so returning the others did not typecheck although they worked.
- `beforeToolCall` is given the step's index as `stepNumber`.
- The upgrade path for the workflow-notification table that 0.20.0 had already retired is removed, as 0.24.0 planned. An agent last started before 0.20.0 must start once on a release from 0.20.0 to 0.24.0 before this one, or its undelivered workflow notifications are not sent.
- A recovered turn that continues a cut-off reply is traced with `continuation: true` and the request id the client sent.
- A `Think` trace no longer has the `clear_previous_chat_state`, `load_chat_history`, `persist_chat_request_context`, `schedule_agent_alarm`, `initialize_fiber`, `persist_fiber_snapshot` and `finalize_fiber` spans (their steps are gone); `prepare_agent` is beside `chat_turn`, not under it, and no span carries `cloudflare.agents.turn.status`. See [What a Think trace shows](https://github.com/cloudflare/agents/blob/main/docs/agents/observability.md#what-a-think-trace-shows).
- A chat that holds a stored system message answers again: the message is sent to the model with the agent's instructions (`saveMessages` with a system message on Think, `session.reset(handoff)` on `ThinkHarness`). A browser request that carries a system message is refused.
- After a restart in the middle of a reply, the tab that sent the request shows the whole recovered reply; it lost the part streamed before the restart, and a sub-agent's tab stayed `streaming`.
- `inspectSubmission()` reads `completed` or `aborted` as soon as the submission's turn has ended, also while `onChatResponse` still runs.
- A `chat()` call whose model call fails before it streams and is tried again inside the turn ends with `onDone` and the reply; it ended with `onInterrupted` and the caller never got the reply. `onInterrupted` still follows a reply cut after part of it was streamed. See [Sub-agents](https://developers.cloudflare.com/agents/api-reference/think/sub-agents/).
- A chat request delivered a second time under the same request id while its reply still streams no longer starts a second reply. One delivered after the reply ended is answered again, as before.
- When recovery gives a reply up, `onChatError` and `onChatResponse` are called, with the provider's last error or, when no model call failed, the configured `terminalMessage`.
- A messenger reply posted after a restart (the rest of the answer, or the apology for an interrupted one) whose post the platform fails is still not sent again, but the thread now gets the messenger's error text once instead of nothing.
- An agent reset (not a deploy) in the middle of a `ThinkWorkflow` `step.prompt()` turn no longer leaves the workflow waiting: the turn finishes after the reset and the workflow is told. A workflow 0.24.0 already left waiting this way is not repaired by the upgrade.
- A durable pause that has waited for its approval longer than `actionPendingApprovalTtlMs` (30 days by default) is dropped when the agent starts; 0.24 kept such a pause across a restart.
- A generator tool that throws after yielding progress is stored with its error only; 0.24 also kept the last progress value on the stored part.
