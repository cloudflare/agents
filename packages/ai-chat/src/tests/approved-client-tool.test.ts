import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { getAgentByName } from "agents";
import type { UIMessage as ChatMessage } from "ai";
import { MessageType, type OutgoingMessage } from "../types";
import { connectChatWS, isUseChatResponseMessage } from "./test-utils";

/**
 * A tool the tab runs that needs the user's approval, with the real AI SDK.
 * The SDK refuses a request that holds an approved call with no result, so
 * a reply continued at the approval fails before the model is asked. The
 * approved call must stay as it was: the tab's result then continues the
 * reply, once.
 */
describe("an approved client tool whose continuation the AI SDK refuses", () => {
  it("stays approved, and the tab's result continues the reply once", async () => {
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
        ) as { state?: string; approval?: { id: string } } | undefined;
    const ends = () =>
      seen.filter((m) => isUseChatResponseMessage(m) && m.done).length;

    ws.send(
      JSON.stringify({
        type: MessageType.CF_AGENT_USE_CHAT_REQUEST,
        id: "ask",
        init: {
          method: "POST",
          body: JSON.stringify({
            messages: [
              {
                id: "user-1",
                role: "user",
                parts: [{ type: "text", text: "Where am I?" }]
              }
            ],
            realApprovalTool: true
          })
        }
      })
    );
    // The model called the tool, and the SDK asked for the approval.
    await expect
      .poll(async () => (await call())?.state)
      .toBe("approval-requested");
    await agent.waitForIdleForTest();
    expect(await agent.realModelCallsForTest()).toBe(1);

    // The user approves, and the tab asks for the reply to go on.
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
    // The SDK refused the continuation before the model was asked, and the
    // approved call is still approved: not settled as failed.
    expect(await agent.realModelCallsForTest()).toBe(1);
    expect((await call())?.state).toBe("approval-responded");

    // The tab's result arrives: the reply continues, once.
    ws.send(
      JSON.stringify({
        type: MessageType.CF_AGENT_TOOL_RESULT,
        toolCallId: "call-location",
        toolName: "getUserLocation",
        output: { city: "Lisbon" },
        autoContinue: true
      })
    );
    await expect
      .poll(async () => JSON.stringify(await stored()), { timeout: 10_000 })
      .toContain("You are in Lisbon.");
    await agent.waitForIdleForTest();
    ws.close(1000);
    expect((await call())?.state).toBe("output-available");
    expect(await agent.realModelCallsForTest()).toBe(2);
  });
});
