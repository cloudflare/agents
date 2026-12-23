import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { getAgentByName } from "agents";
import type { UIMessage as ChatMessage } from "ai";
import { MessageType } from "../types";
import { connectChatWS, waitUntilHandled } from "./test-utils";

// A readonly connection cannot answer a tool call: its approvals, tool
// results and pushed transcripts change nothing and continue nothing. A
// writable one's do.

async function room(role: "viewer" | "editor") {
  const name = crypto.randomUUID();
  const { ws } = await connectChatWS(
    `/agents/test-chat-agent/${name}?role=${role}`
  );
  const agent = await getAgentByName(env.TestChatAgent, name);
  const stateOf = async (toolCallId: string) => {
    const messages = (await agent.getPersistedMessages()) as ChatMessage[];
    const part = messages
      .flatMap((message) => message.parts)
      .find(
        (candidate) =>
          (candidate as { toolCallId?: string }).toolCallId === toolCallId
      ) as { state?: string } | undefined;
    return part?.state;
  };
  return { ws, agent, stateOf };
}

describe("a tool answer from a readonly connection", () => {
  it.each([
    ["viewer", "approval-requested"],
    ["editor", "approval-responded"]
  ] as const)(
    "an approval from a %s leaves the call %s",
    async (role, expected) => {
      const { ws, agent, stateOf } = await room(role);
      await agent.testPersistApprovalRequest("pending", "chooseOption");
      ws.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_TOOL_APPROVAL,
          toolCallId: "call_pending",
          approved: true,
          autoContinue: true
        })
      );
      await waitUntilHandled(agent, MessageType.CF_AGENT_TOOL_APPROVAL, 1);
      await agent.waitUntilStableForTest({ timeout: 5000 });
      expect(await stateOf("call_pending")).toBe(expected);
      ws.close(1000);
    }
  );

  it.each([
    ["viewer", "input-available"],
    ["editor", "output-available"]
  ] as const)(
    "a tool result from a %s leaves the call %s",
    async (role, expected) => {
      const { ws, agent, stateOf } = await room(role);
      await agent.persistMessages([
        {
          id: "pending",
          role: "assistant",
          parts: [
            {
              type: "tool-chooseOption",
              toolCallId: "call_pending",
              state: "input-available",
              input: { choice: "A" }
            }
          ] as ChatMessage["parts"]
        }
      ]);
      ws.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_TOOL_RESULT,
          toolCallId: "call_pending",
          toolName: "chooseOption",
          output: { choice: "A" },
          autoContinue: true
        })
      );
      await waitUntilHandled(agent, MessageType.CF_AGENT_TOOL_RESULT, 1);
      await agent.waitUntilStableForTest({ timeout: 5000 });
      expect(await stateOf("call_pending")).toBe(expected);
      ws.close(1000);
    }
  );

  it.each([
    ["viewer", "approval-requested"],
    ["editor", "approval-responded"]
  ] as const)(
    "a transcript a %s pushes leaves the call %s",
    async (role, expected) => {
      const { ws, agent, stateOf } = await room(role);
      const pending = (await agent.testPersistApprovalRequest(
        "pending",
        "chooseOption"
      )) as ChatMessage;
      const approved = {
        ...pending,
        parts: [
          {
            ...pending.parts[0],
            state: "approval-responded",
            approval: { id: "approval_pending", approved: true }
          }
        ]
      };
      ws.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_CHAT_MESSAGES,
          messages: [approved]
        })
      );
      await waitUntilHandled(agent, MessageType.CF_AGENT_CHAT_MESSAGES, 1);
      expect(await stateOf("call_pending")).toBe(expected);
      ws.close(1000);
    }
  );
});
