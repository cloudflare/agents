---
"agents": patch
"@cloudflare/ai-chat": patch
"@cloudflare/think": patch
---

Chat recovery.

- Recovery work units (`maxRecoveryWork`, `ctx.work`) now count ten stored chunks each. See [Recovery work units](https://developers.cloudflare.com/agents/api-reference/chat-agents/#recovery-work-units).
- Rate-limit, transient and overflow errors are recognised without `classifyChatError`, and recovery honours `Retry-After` (up to 60 s). For an `AIChatAgent` this needs the provider's error to fail the stream: a response from `toUIMessageStreamResponse()` with its default error text still ends the turn, and so does an error thrown out of `onChatMessage`, as in 0.12. See [Stream recovery](https://developers.cloudflare.com/agents/api-reference/chat-agents/#stream-recovery).
- An interrupted turn is skipped if the conversation moved on, else answered or continued once, and requests behind it run afterwards in order (#2922).
- An interrupted turn that left no reply answers the latest question when later questions were stored behind its own, where recovery skipped it and left every one of them unanswered.
- A reply `AIChatAgent` continues after a mid-stream cut is no longer repeated from the start by OpenAI and Workers AI models, or refused by Claude 4.6 and later: for that turn `this.messages` ends in a user message (id `cf_continue_checkpoint`) asking the model to carry on, which is never stored or sent to a tab.
- Long conversations are no longer sealed with `work_budget_exceeded` (#3055).
- A stop during recovery always ends the request `aborted`, and the next message no longer waits out its backoff (#3027).
- A rebuilt reply no longer repeats parts, and a tool that only reported progress before a reset is reported interrupted (#2979).
- An agent-tool run on a sub-agent whose chat recovery gave up before running a turn ends `error`.
- `chatRecovery.stableTimeoutMs` is deprecated and has no effect: a recovered turn is the next attempt of the turn's own run, so there is no wait for a stable chat before it continues.
- An `AIChatAgent` turn that is recovered keeps its request id and ends once: a tab gets one end for it.
- `saveMessages` and `continueLastTurn` resolve once recovery has finished the turn, with how it ended, instead of with `reason: "interrupted"`.
- `onError` hears of an `onChatMessage` failure once per turn, where a recovered `continueLastTurn` reported it twice.
- Recovery no longer calls an overridden `continueLastTurn` or `waitUntilStable`: an interrupted turn is retried or continued as attempts of its own run, and `AIChatAgent` warns once at start when a subclass overrides `continueLastTurn` (decide recovery in `onChatRecovery`).
- When a recovered `AIChatAgent` reply is waiting on a client tool or approval, its recovery ends at once with `chat:recovery:skipped` and reason `awaiting_client_interaction`, and the client's answer starts an ordinary continuation.
- In that case tabs are sent `cf_agent_chat_recovering` off before `cf_agent_message_updated`.
- A stalled `AIChatAgent` stream whose recovery `onChatRecovery` declines sends tabs `cf_agent_chat_recovering` on and then off.
- A turn cut off before the upgrade is carried onto the new chat module under its request id, with the recovery budget of a new turn.
- A stopped reply that was waiting to be retried is stored before the next request's question, and every tab is told the request ended.
- A `Think` turn that makes no progress for `chatRecovery.noProgressTimeoutMs` during recovery is given up with `no_progress_timeout`.
- A clear while a request waits to be tried again ends that request on every tab, with outcome `aborted`.
- A recovery that a clear of the chat ends is reported as `chat:recovery:skipped` with reason `cleared`; the previous release reported it as `chat:recovery:failed`, or as `chat:recovery:skipped` with reason `conversation_changed` when the clear came right after a reset had cut the recovery attempt.
- A message queued behind a streaming `AIChatAgent` reply is answered after a deploy or restart cuts that reply; on 0.12 it was stored and never got a reply of its own. A message queued on 0.12 at the moment the upgrade lands is still stored without a reply.
- Think: a client tool's result or an approval that the tab sends just after its reply stalled is kept, also when the agent restarts again before the reply is recovered, and the recovered reply continues with it, where the call stayed open and the reply was not continued.
- An approval or a denial sent while the reply that asked for it is still streaming is kept when the agent restarts before that reply is stored, where it was lost: the call went back to waiting for approval, or (Think, sometimes) ended as an error, and the tool never ran.
