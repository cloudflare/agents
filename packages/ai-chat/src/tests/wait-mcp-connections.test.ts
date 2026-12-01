import { env } from "cloudflare:workers";
import { describe, it, expect } from "vitest";
import { getAgentByName } from "agents";
import { MessageType } from "../types";
import { connectChatWS } from "./test-utils";
import type { UIMessage as ChatMessage } from "ai";

/**
 * `waitForMcpConnections` on AIChatAgent: a tab's request waits for the MCP
 * connections before `onChatMessage` is called, with the configured timeout.
 * The waiting itself is tested with MCPClientManager.
 */
describe("waitForMcpConnections config", () => {
  async function sendChatAndWaitForDone(
    agentPath: string,
    room: string = crypto.randomUUID()
  ) {
    const { ws } = await connectChatWS(`/agents/${agentPath}/${room}`);

    const messages: unknown[] = [];
    let resolvePromise: (value: boolean) => void;
    const donePromise = new Promise<boolean>((res) => {
      resolvePromise = res;
    });

    const timeout = setTimeout(() => resolvePromise(false), 5000);

    ws.addEventListener("message", (e: MessageEvent) => {
      const data = JSON.parse(e.data as string);
      messages.push(data);

      if (data.type === MessageType.CF_AGENT_USE_CHAT_RESPONSE && data.done) {
        clearTimeout(timeout);
        resolvePromise(true);
      }
    });

    const chatMessage: ChatMessage = {
      id: "msg1",
      role: "user",
      parts: [{ type: "text", text: "Hello" }]
    };

    ws.send(
      JSON.stringify({
        type: MessageType.CF_AGENT_USE_CHAT_REQUEST,
        id: "req1",
        init: {
          method: "POST",
          body: JSON.stringify({ messages: [chatMessage] })
        }
      })
    );

    const done = await donePromise;
    ws.close();
    return { done, messages };
  }

  it("waits for the MCP connections before the turn when it is true", async () => {
    const room = crypto.randomUUID();
    const { done } = await sendChatAndWaitForDone("wait-mcp-true-agent", room);
    expect(done).toBe(true);
    const agent = await getAgentByName(env.WaitMcpTrueAgent, room);
    expect(await agent.getMcpWaitsForTest()).toEqual({
      waits: [{ timeout: null }],
      seenByTurn: 1
    });
  });

  it("waits with the configured timeout", async () => {
    const room = crypto.randomUUID();
    const { done } = await sendChatAndWaitForDone(
      "wait-mcp-timeout-agent",
      room
    );
    expect(done).toBe(true);
    const agent = await getAgentByName(env.WaitMcpTimeoutAgent, room);
    expect(await agent.getMcpWaitsForTest()).toEqual({
      waits: [{ timeout: 1000 }],
      seenByTurn: 1
    });
  });

  it("does not wait when it is false", async () => {
    const room = crypto.randomUUID();
    const { done } = await sendChatAndWaitForDone("wait-mcp-false-agent", room);
    expect(done).toBe(true);
    const agent = await getAgentByName(env.WaitMcpFalseAgent, room);
    expect(await agent.getMcpWaitsForTest()).toEqual({
      waits: [],
      seenByTurn: 0
    });
  });
});
