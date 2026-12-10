# Chat Layer Improvements: Status

This started as a plan of non-breaking improvements to `@cloudflare/ai-chat` (`AIChatAgent` and `useAgentChat`) and a list of code to extract into `agents/chat` so `AIChatAgent` and `Think` could share it. Most of it has shipped. This page records what landed, what did not, and where each piece lives now. The shared layer itself is described in [chat-shared-layer.md](./chat-shared-layer.md).

Related:

- [chat-api.md](./chat-api.md) — the API analysis that motivated these items
- [chat-shared-layer.md](./chat-shared-layer.md) — the `agents/chat` modules
- [think.md](./think.md) — Think's current design

## Non-breaking additions

| Item                                   | Status      | Notes                                                                         |
| -------------------------------------- | ----------- | ----------------------------------------------------------------------------- |
| `fallbackMessages` on `useAgentChat`   | Not shipped |                                                                               |
| Client `onChatError` on `useAgentChat` | Not shipped | Think has a server-side `onChatError` hook; there is no client equivalent     |
| Server `isStreaming` on `AIChatAgent`  | Not shipped | The client hook returns `isStreaming`, `isServerStreaming` and `isRecovering` |

## Deprecations

| Item                                                                                                                                  | Status               | Notes                                                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `onFinish` parameter on `onChatMessage`                                                                                               | Not deprecated       | Still part of the `AIChatAgent.onChatMessage(onFinish, options)` signature                                               |
| Tool output naming                                                                                                                    | Resolved differently | The plan proposed renaming away from `addToolOutput`. Instead `addToolResult` is deprecated in favour of `addToolOutput` |
| Legacy client options (`toolsRequiringConfirmation`, `experimental_automaticToolResolution`, `autoSendAfterAllConfirmationsResolved`) | Deprecated           | Each logs a one-time warning pointing at `needsApproval`, `onToolCall` or `sendAutomaticallyWhen`                        |
| `Response` return type of `onChatMessage`                                                                                             | Not marked           | No deprecation signal has been added                                                                                     |

## History

- Written as a four-wave plan: quick wins, client DX, shared extraction, deprecation prep. The extraction wave landed first because Think needed it.
- The React hook and transport later moved from `@cloudflare/ai-chat` into `agents/chat` (#1801), which made the client items shared by both products.
- Rewritten as a status record once most items had shipped. The original per-item proposals are in git history.
