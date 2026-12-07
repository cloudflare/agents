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
  it("stays approved, and the tab's result continues the reply once", () =>
    approveThenAnswer({ declared: false, continueAtApproval: true }));

  // A tool the tab declared, approved as `useAgentChat` sends it: a tool the
  // page runs is approved without asking to continue, because the page's
  // result continues the reply. The server continues nothing at the
  // approval, so the SDK refuses nothing and the tab is sent no error.
  it("waits for the result of a tool the tab declared, with no error", () =>
    approveThenAnswer({ declared: true, continueAtApproval: false }));

  // A raw client (or an older hook) that approves a tool the tab declared
  // and asks to continue: the approved call waits on the tab's result, so
  // the server drops the continuation instead of asking the model (which
  // the SDK would refuse). The tab is told nothing streams and is sent the
  // dropped continuation's end, `skipped`, with no error. The test waits for
  // that end rather than asserting before it could arrive.
  it("waits on the tab when a raw client asks to continue at the approval of a tool it declared, with no error", () =>
    approveThenAnswer({ declared: true, continueAtApproval: true }));

  // One reply with two approved calls: a tool the SERVER runs and a tool
  // the TAB runs. The continuation runs the server's tool, and the SDK then
  // refuses the request (the tab's call has no result). The server's call
  // keeps its output; the tab's call, which did not start, stays approved,
  // and the tab's result continues the reply once. The server's tool runs
  // once.
  it("leaves the tab's approved call as it was when a server tool ran beside it", async () => {
    const room = crypto.randomUUID();
    const { ws } = await connectChatWS(`/agents/slow-stream-agent/${room}`);
    const agent = await getAgentByName(env.SlowStreamAgent, room);
    const stored = async () =>
      (await agent.getPersistedMessages()) as ChatMessage[];
    const call = async (id: string) =>
      (await stored())
        .flatMap((message) => message.parts)
        .find((part) => (part as { toolCallId?: string }).toolCallId === id) as
        | { state?: string; output?: unknown }
        | undefined;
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
            realApprovalTool: true,
            mixed: true
          })
        }
      })
    );
    await expect
      .poll(async () => (await call("call-account"))?.state)
      .toBe("approval-requested");
    await agent.waitForIdleForTest();
    // The first approval asks for nothing yet: the other call still waits.
    ws.send(
      JSON.stringify({
        type: MessageType.CF_AGENT_TOOL_APPROVAL,
        toolCallId: "call-account",
        approved: true,
        autoContinue: true
      })
    );
    ws.send(
      JSON.stringify({
        type: MessageType.CF_AGENT_TOOL_APPROVAL,
        toolCallId: "call-location",
        approved: true,
        autoContinue: true
      })
    );
    await expect.poll(() => agent.realToolRunsForTest()).toBe(1);
    await expect
      .poll(async () => (await call("call-account"))?.state)
      .toBe("output-available");
    await agent.waitForIdleForTest();
    expect(await call("call-account")).toMatchObject({
      output: { plan: "pro" }
    });
    expect((await call("call-location"))?.state).toBe("approval-responded");
    expect(await agent.realModelCallsForTest()).toBe(1);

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
    expect((await call("call-location"))?.state).toBe("output-available");
    expect(await agent.realModelCallsForTest()).toBe(2);
    expect(await agent.realToolRunsForTest()).toBe(1);
  });

  // A reply that held the MODEL's output before it failed is not one in
  // which nothing ran: the app may have run the approved call. It is
  // settled as interrupted, as before.
  it("settles an approved call when the failed reply held the model's text", async () => {
    const room = crypto.randomUUID();
    const { ws } = await connectChatWS(`/agents/slow-stream-agent/${room}`);
    const agent = await getAgentByName(env.SlowStreamAgent, room);
    const call = async () =>
      ((await agent.getPersistedMessages()) as ChatMessage[])
        .flatMap((message) => message.parts)
        .find(
          (part) =>
            (part as { toolCallId?: string }).toolCallId === "call-location"
        ) as { state?: string } | undefined;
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
    await expect
      .poll(async () => (await call())?.state)
      .toBe("approval-requested");
    await agent.waitForIdleForTest();
    await agent.failNextAfterTextForTest();
    ws.send(
      JSON.stringify({
        type: MessageType.CF_AGENT_TOOL_APPROVAL,
        toolCallId: "call-location",
        approved: true,
        autoContinue: true
      })
    );
    await expect.poll(async () => (await call())?.state).toBe("output-error");
    await agent.waitForIdleForTest();
    ws.close(1000);
  });

  // The other side of the rule: a continuation in which the approved tool
  // RAN (the server's `execute`) and that then failed is not one in which
  // nothing ran. The call keeps its result: put back to approved, the next
  // continuation would run the tool a second time.
  it("keeps the result of an approved server tool whose continuation then fails", async () => {
    const room = crypto.randomUUID();
    const { ws } = await connectChatWS(`/agents/slow-stream-agent/${room}`);
    const agent = await getAgentByName(env.SlowStreamAgent, room);
    const call = async () =>
      ((await agent.getPersistedMessages()) as ChatMessage[])
        .flatMap((message) => message.parts)
        .find(
          (part) =>
            (part as { toolCallId?: string }).toolCallId === "call-location"
        ) as { state?: string; output?: unknown } | undefined;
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
            realApprovalTool: true,
            serverRuns: true
          })
        }
      })
    );
    await expect
      .poll(async () => (await call())?.state)
      .toBe("approval-requested");
    await agent.waitForIdleForTest();
    ws.send(
      JSON.stringify({
        type: MessageType.CF_AGENT_TOOL_APPROVAL,
        toolCallId: "call-location",
        approved: true,
        autoContinue: true
      })
    );
    // The tool ran, then the model failed.
    await expect.poll(() => agent.realModelCallsForTest()).toBe(2);
    await agent.waitForIdleForTest();
    expect(await agent.realToolRunsForTest()).toBe(1);
    // A further turn over the same chat does not run the tool again.
    ws.send(
      JSON.stringify({
        type: MessageType.CF_AGENT_USE_CHAT_REQUEST,
        id: "ask-again",
        init: {
          method: "POST",
          body: JSON.stringify({
            messages: [
              ...((await agent.getPersistedMessages()) as ChatMessage[]),
              {
                id: "user-2",
                role: "user",
                parts: [{ type: "text", text: "And now?" }]
              }
            ],
            realApprovalTool: true,
            serverRuns: true
          })
        }
      })
    );
    await expect.poll(() => agent.realModelCallsForTest()).toBe(3);
    await agent.waitForIdleForTest();
    ws.close(1000);
    expect(await agent.realToolRunsForTest()).toBe(1);
    expect(await call()).toMatchObject({
      state: "output-available",
      output: { city: "Lisbon" }
    });
  });

  async function approveThenAnswer({
    declared,
    continueAtApproval
  }: {
    /** The tab declared the tool in the request's `clientTools`. */
    declared: boolean;
    /** The approval asks the reply to go on (`autoContinue`). */
    continueAtApproval: boolean;
  }) {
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
    // The ends of the continuations, not of the request that asked: that
    // one's end can reach the socket after the agent is idle.
    const ends = () =>
      seen.filter(
        (m) => isUseChatResponseMessage(m) && m.done && m.id !== "ask"
      ).length;
    const errors = () =>
      seen.filter((m) => isUseChatResponseMessage(m) && m.error).length;
    const approvedSent = () =>
      seen.some(
        (m) =>
          m.type === MessageType.CF_AGENT_MESSAGE_UPDATED &&
          m.message.parts.some(
            (part) =>
              (part as { toolCallId?: string }).toolCallId ===
                "call-location" &&
              (part as { state?: string }).state === "approval-responded"
          )
      );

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
            realApprovalTool: true,
            clientTools: declared ? [{ name: "getUserLocation" }] : undefined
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
    // The tab has the request's end before it approves.
    await expect
      .poll(() =>
        seen.some(
          (m) => isUseChatResponseMessage(m) && m.id === "ask" && m.done
        )
      )
      .toBe(true);

    // The user approves.
    const before = ends();
    ws.send(
      JSON.stringify({
        type: MessageType.CF_AGENT_TOOL_APPROVAL,
        toolCallId: "call-location",
        approved: true,
        autoContinue: continueAtApproval
      })
    );
    if (continueAtApproval) {
      // The continuation asked for ends. Its end is waited for, not raced
      // (it starts only after the server's continuation coalesce window).
      await expect.poll(() => ends()).toBe(before + 1);
      await agent.waitForIdleForTest();
      if (declared) {
        // It waits on the tab: dropped, not run. Nothing is offered and
        // nothing failed.
        expect(
          seen.filter((m) => m.type === MessageType.CF_AGENT_STREAM_RESUMING)
        ).toEqual([]);
        expect(
          seen.filter(
            (m) => isUseChatResponseMessage(m) && m.done && m.id !== "ask"
          )
        ).toMatchObject([{ outcome: "skipped", continuation: true }]);
        expect(errors()).toBe(0);
      }
    } else {
      // The approval is settled once the agent has stored it and told the
      // tabs. Nothing was asked to continue, so no turn was started: none
      // is offered, none ended, none failed.
      await expect.poll(approvedSent).toBe(true);
      await agent.waitForIdleForTest();
      expect(
        seen.filter((m) => m.type === MessageType.CF_AGENT_STREAM_RESUMING)
      ).toEqual([]);
      expect(ends()).toBe(before);
      expect(errors()).toBe(0);
    }
    const afterApproval = ends();
    // The model was not asked again at the approval (a continuation of a
    // tool the tab did not declare was refused before it), and the approved
    // call is still approved: not settled as failed.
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
    // The result's continuation is the one more request that ended, read
    // from the socket before it closes.
    await expect.poll(() => ends()).toBe(afterApproval + 1);
    if (declared) expect(errors()).toBe(0);
    ws.close(1000);
    expect((await call())?.state).toBe("output-available");
    expect(await agent.realModelCallsForTest()).toBe(2);
  }
});
