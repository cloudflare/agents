/**
 * A tab that closes while its turn's tool runs does not stop the tool: it
 * finishes, and its result is in the stored reply.
 */
import { env, exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { getAgentByName, getSubAgentByName } from "agents";
import type { UIMessage } from "ai";
import { ThinkTestAgent } from "./agents/think-session";

type Stub = {
  callToolThatWaitsForTest(): Promise<void>;
  releaseSlowToolForTest(): Promise<void>;
  slowToolRunsForTest(): Promise<number>;
  stableWithinForTest(timeout: number): Promise<boolean>;
  getMessages(): Promise<UIMessage[]>;
};

const places = [
  {
    where: "at the root",
    open(name: string) {
      return {
        agent: async () =>
          (await getAgentByName(env.ThinkTestAgent, name)) as unknown as Stub,
        path: `/agents/think-test-agent/${name}`
      };
    }
  },
  {
    where: "in a sub-agent",
    open(name: string) {
      return {
        agent: async () =>
          (await getSubAgentByName(
            (await getAgentByName(env.ThinkTestAgent, name)) as never,
            ThinkTestAgent,
            "kid"
          )) as unknown as Stub,
        path: `/agents/think-test-agent/${name}/sub/think-test-agent/kid`
      };
    }
  }
];

describe.each(places)(
  "a tab that closes while its turn's tool runs, $where",
  ({ open }) => {
    it("lets the tool finish, and stores its result", async () => {
      const { agent, path } = open(`mid-tool-${crypto.randomUUID()}`);
      await (await agent()).callToolThatWaitsForTest();

      const res = await exports.default.fetch(`http://example.com${path}`, {
        headers: { Upgrade: "websocket" }
      });
      const ws = res.webSocket;
      if (!ws) throw new Error("no socket");
      ws.accept();
      ws.send(
        JSON.stringify({
          type: "cf_agent_use_chat_request",
          id: "req-mid-tool",
          init: {
            method: "POST",
            body: JSON.stringify({
              messages: [
                {
                  id: "u-mid-tool",
                  role: "user",
                  parts: [{ type: "text", text: "run the tool" }]
                }
              ]
            })
          }
        })
      );
      // The tool is running; then its tab goes.
      await vi.waitFor(
        async () => expect(await (await agent()).slowToolRunsForTest()).toBe(1),
        { timeout: 10_000, interval: 20 }
      );
      ws.close();

      // The tool is let return, with no tab connected.
      await (await agent()).releaseSlowToolForTest();
      expect(await (await agent()).stableWithinForTest(10_000)).toBe(true);

      const call = (await (await agent()).getMessages())
        .filter((message) => message.role === "assistant")
        .flatMap((message) => message.parts)
        .find((part) => part.type === "tool-slowTool") as
        | { state?: string; output?: unknown }
        | undefined;
      expect(call).toMatchObject({
        state: "output-available",
        output: { done: true }
      });
      // It ran once.
      expect(await (await agent()).slowToolRunsForTest()).toBe(1);
    });
  }
);
