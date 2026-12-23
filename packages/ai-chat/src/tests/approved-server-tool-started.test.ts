import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { getAgentByName } from "agents";
import type { UIMessage as ChatMessage } from "ai";
import { MessageType, type OutgoingMessage } from "../types";
import { connectChatWS, isUseChatResponseMessage } from "./test-utils";

/**
 * A double run (rv-2's probe). An approved tool the SERVER runs had
 * started when its reply failed, and the stream held only its start: the
 * host cannot tell that from a reply in which nothing ran. The tool must
 * still run only once.
 */
describe("an approved server tool that had started when its reply failed", () => {
  it("is not run a second time by the next turn", async () => {
    const room = crypto.randomUUID();
    const { ws } = await connectChatWS(`/agents/slow-stream-agent/${room}`);
    const seen: OutgoingMessage[] = [];
    ws.addEventListener("message", (event) => {
      seen.push(JSON.parse(event.data as string) as OutgoingMessage);
    });
    const agent = await getAgentByName(env.SlowStreamAgent, room);
    const stored = async () =>
      (await agent.getPersistedMessages()) as ChatMessage[];
    const call = async () =>
      (await stored())
        .flatMap((message) => message.parts)
        .find(
          (part) =>
            (part as { toolCallId?: string }).toolCallId === "call-location"
        ) as { state?: string } | undefined;
    const ends = () =>
      seen.filter((m) => isUseChatResponseMessage(m) && m.done).length;
    const ask = (id: string, text: string) =>
      ws.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_USE_CHAT_REQUEST,
          id,
          init: {
            method: "POST",
            body: JSON.stringify({
              messages: [
                {
                  id: `user-${id}`,
                  role: "user",
                  parts: [{ type: "text", text }]
                }
              ],
              rv2Server: true
            })
          }
        })
      );
    ask("ask", "Where am I?");
    await expect
      .poll(async () => (await call())?.state)
      .toBe("approval-requested");
    await agent.waitForIdleForTest();
    const before = ends();
    ws.send(
      JSON.stringify({
        type: MessageType.CF_AGENT_TOOL_APPROVAL,
        toolCallId: "call-location",
        approved: true,
        autoContinue: true
      })
    );
    await expect.poll(() => ends()).toBeGreaterThan(before);
    await agent.waitForIdleForTest();
    const afterFail = {
      runs: await agent.rv2Runs(),
      state: (await call())?.state
    };
    const b2 = ends();
    ask("again", "and now?");
    await expect.poll(() => ends(), { timeout: 10000 }).toBeGreaterThan(b2);
    await agent.waitForIdleForTest();
    const afterNext = {
      runs: await agent.rv2Runs(),
      state: (await call())?.state
    };
    ws.close(1000);
    // The stream held nothing of the tool's run, so the call is still
    // approved after the failure, as on the previous release. The next
    // turn settles it as interrupted and does not run the tool again.
    expect(afterFail).toEqual({ runs: 1, state: "approval-responded" });
    expect(afterNext).toEqual({ runs: 1, state: "output-error" });
  });
});
