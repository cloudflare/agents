import { env, exports } from "cloudflare:workers";
import { getAgentByName, getSubAgentByName } from "agents";
import { describe, expect, it, vi } from "vitest";
import { ThinkClientToolsAgent } from "./agents/client-tools";

type Agent = {
  setSlowClientToolStreamMode(
    enabled: boolean,
    delayMs?: number,
    trailingGaps?: number
  ): Promise<void>;
  getSlowClientToolPromptTailsForTest(): Promise<string[]>;
  slowStoppedResponseForTest(ms: number): Promise<void>;
};

type Frame = {
  type?: string;
  id?: string;
  done?: boolean;
  body?: string;
};

/**
 * A reply calls a client tool and keeps streaming. The tab stops the
 * request, is told it ended, and answers the call at once: the answer came
 * after the stop, so it continues the reply (think@0.24.0 and AIChatAgent
 * do; verify-2's CT-1).
 */
describe("a client tool answered right after the tab's stop", () => {
  for (const where of ["root", "sub-agent"] as const) {
    it(`continues the reply (${where})`, async () => {
      const parentRoom = crypto.randomUUID();
      const room = crypto.randomUUID();
      const parent = await getAgentByName(
        env.ThinkClientToolsAgent,
        parentRoom
      );
      // Each stub is cast before the choice: the union of the two stub
      // types is too deep for the compiler.
      const agent =
        where === "root"
          ? ((await getAgentByName(
              env.ThinkClientToolsAgent,
              room
            )) as unknown as Agent)
          : ((await getSubAgentByName(
              parent,
              ThinkClientToolsAgent,
              room
            )) as unknown as Agent);
      await agent.setSlowClientToolStreamMode(true, 25, 40);
      // The stopped turn takes a while to end (its `onChatResponse`
      // does some work): the answer arrives meanwhile.
      await agent.slowStoppedResponseForTest(300);
      const path =
        where === "root"
          ? `/agents/think-client-tools-agent/${room}`
          : `/agents/think-client-tools-agent/${parentRoom}/sub/think-client-tools-agent/${room}`;
      const res = await exports.default.fetch(`http://example.com${path}`, {
        headers: { Upgrade: "websocket" }
      });
      expect(res.status).toBe(101);
      const ws = res.webSocket as WebSocket;
      ws.accept();
      const frames: Frame[] = [];
      let toolCallId: string | undefined;
      let ended!: () => void;
      const done = new Promise<void>((resolve) => (ended = resolve));
      ws.addEventListener("message", (event: MessageEvent) => {
        const frame = JSON.parse(String(event.data)) as Frame;
        frames.push(frame);
        if (frame.type !== "cf_agent_use_chat_response" || frame.id !== "req-1")
          return;
        if (frame.done) {
          ended();
          return;
        }
        const chunk = frame.body
          ? (JSON.parse(frame.body) as { type?: string; toolCallId?: string })
          : {};
        if (chunk.type === "tool-input-available" && !toolCallId) {
          toolCallId = chunk.toolCallId;
          // The stop, then the answer, one after the other.
          ws.send(
            JSON.stringify({
              type: "cf_agent_chat_request_cancel",
              id: "req-1"
            })
          );
          ws.send(
            JSON.stringify({
              type: "cf_agent_tool_result",
              toolCallId,
              toolName: "client_action",
              output: "late",
              autoContinue: true
            })
          );
        }
      });
      try {
        ws.send(
          JSON.stringify({
            type: "cf_agent_use_chat_request",
            id: "req-1",
            init: {
              method: "POST",
              body: JSON.stringify({
                messages: [
                  {
                    id: "u-1",
                    role: "user",
                    parts: [{ type: "text", text: "do the thing" }]
                  }
                ],
                clientTools: [
                  { name: "client_action", description: "A client tool" }
                ]
              })
            }
          })
        );
        await done;
        // The continuation's model call follows the answer.
        await vi.waitFor(
          async () =>
            expect(
              await agent.getSlowClientToolPromptTailsForTest()
            ).toHaveLength(2),
          { timeout: 8000, interval: 50 }
        );
      } finally {
        ws.close();
      }
    }, 20_000);
  }
});
