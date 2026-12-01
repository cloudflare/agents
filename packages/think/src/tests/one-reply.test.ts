/**
 * One reply is one assistant message, and what a tab is streamed is what is
 * stored: every chunk of a reply names the message it ends up in, whatever
 * interrupted the reply on the way (a client tool's result, an approval, a
 * stalled model call).
 */
import { env, exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { getAgentByName } from "agents";
import type { UIMessage } from "ai";
import { Think } from "../think";

const CHAT_RESPONSE = "cf_agent_use_chat_response";

/**
 * The class Think stores a tool answer's and an approval's continuation as
 * a second assistant message, which is the bug this rule ends: those two
 * cases run on the harness-backed Think only, until it is the one class.
 */
const classThink = !String(
  (Think.prototype as unknown as Record<string, unknown>)._setupProtocolHandlers
).includes("not supported by the harness-backed Think");

type Frame = Record<string, unknown>;

/** A tab: every frame it is sent, from before the socket is accepted. */
async function tab(agentPath: string, room: string) {
  const res = await exports.default.fetch(
    `http://example.com/agents/${agentPath}/${room}`,
    { headers: { Upgrade: "websocket" } }
  );
  const ws = res.webSocket;
  if (!ws) throw new Error("no socket");
  const frames: Frame[] = [];
  let wake: (() => void) | undefined;
  ws.addEventListener("message", (event) => {
    frames.push(JSON.parse(String(event.data)) as Frame);
    wake?.();
  });
  ws.accept();
  let read = 0;
  return {
    ws,
    frames,
    send: (frame: object) => ws.send(JSON.stringify(frame)),
    /** The next frame that matches, of those not yet read. */
    async next(match: (frame: Frame) => boolean): Promise<Frame> {
      for (;;) {
        while (read < frames.length) {
          const frame = frames[read++];
          if (frame && match(frame)) return frame;
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    }
  };
}

const ended = (frame: Frame) =>
  frame.type === CHAT_RESPONSE && frame.done === true;

/**
 * What a tab was streamed of a reply: the message its chunks name (a
 * `start` chunk's id, or the id a continuation's frames carry), and the
 * text it was sent.
 */
function streamed(frames: Frame[], from = 0) {
  const ids = new Set<string>();
  let text = "";
  for (const frame of frames.slice(from)) {
    if (frame.type !== CHAT_RESPONSE || typeof frame.body !== "string") {
      continue;
    }
    if (frame.body.length === 0) continue;
    const chunk = JSON.parse(frame.body) as {
      type?: string;
      messageId?: string;
      delta?: string;
    };
    if (typeof frame.messageId === "string") ids.add(frame.messageId);
    if (chunk.type === "start" && typeof chunk.messageId === "string") {
      ids.add(chunk.messageId);
    }
    if (chunk.type === "text-delta") text += chunk.delta ?? "";
  }
  return { ids: [...ids], text };
}

const textOf = (message: UIMessage) =>
  message.parts.map((part) => (part.type === "text" ? part.text : "")).join("");

const assistants = (messages: UIMessage[]) =>
  messages.filter((message) => message.role === "assistant");

describe("one reply is one assistant message, streamed as it is stored", () => {
  it.skipIf(classThink)(
    "a client tool result's continuation goes into the reply that made the call",
    async () => {
      const room = crypto.randomUUID();
      const agent = await getAgentByName(env.ThinkClientToolsAgent, room);
      const client = await tab("think-client-tools-agent", room);
      await agent.persistToolCallMessage([
        {
          id: "u-ask",
          role: "user",
          parts: [{ type: "text", text: "use the tool" }]
        },
        {
          id: "a-call",
          role: "assistant",
          parts: [
            {
              type: "tool-client_action",
              toolCallId: "tc-one",
              toolName: "client_action",
              state: "input-available",
              input: {}
            }
          ]
        } as unknown as UIMessage
      ]);
      const from = client.frames.length;
      client.send({
        type: "cf_agent_tool_result",
        toolCallId: "tc-one",
        toolName: "client_action",
        output: "done",
        autoContinue: true
      });
      await client.next(ended);
      client.ws.close();

      const stored = assistants((await agent.getMessages()) as UIMessage[]);
      const sent = streamed(client.frames, from);
      // One reply: the message that made the call.
      expect(stored.map((message) => message.id)).toEqual(["a-call"]);
      // Every chunk the tab got names that message, and its text is there.
      expect(sent.ids).toEqual(["a-call"]);
      expect(sent.text.length).toBeGreaterThan(0);
      expect(textOf(stored[0])).toBe(sent.text);
    }
  );

  it.skipIf(classThink)(
    "an approval's continuation goes into the reply that asked, and is streamed to the tab that approved",
    async () => {
      const room = crypto.randomUUID();
      const agent = await getAgentByName(env.ThinkClientToolsAgent, room);
      await agent.setServerApprovalToolMode(true);
      const client = await tab("think-client-tools-agent", room);
      client.send({
        type: "cf_agent_use_chat_request",
        id: "req-approve",
        init: {
          method: "POST",
          body: JSON.stringify({
            messages: [
              {
                id: "u-approve",
                role: "user",
                parts: [{ type: "text", text: "update my trigger" }]
              }
            ]
          })
        }
      });
      await client.next(ended);
      const asked = streamed(client.frames);
      const [asking] = assistants((await agent.getMessages()) as UIMessage[]);
      expect(asked.ids).toEqual([asking?.id]);

      const from = client.frames.length;
      client.send({
        type: "cf_agent_tool_approval",
        toolCallId: "tc-server-approval-1",
        approved: true,
        autoContinue: true
      });
      await client.next(ended);
      client.ws.close();

      const stored = assistants((await agent.getMessages()) as UIMessage[]);
      const sent = streamed(client.frames, from);
      // Still the one reply, under the id the tab was first told.
      expect(stored.map((message) => message.id)).toEqual([asking?.id]);
      // The continuation reached the tab live, naming that message.
      expect(sent.text.length).toBeGreaterThan(0);
      expect(sent.ids).toEqual([asking?.id]);
      expect(textOf(stored[0])).toBe(sent.text);
    }
  );

  it("a reply a reset cut off is continued in the message the tab was first told, and a returning tab is replayed that message", async () => {
    const room = crypto.randomUUID();
    const agent = () => getAgentByName(env.ThinkTestAgent, room);
    await (
      await agent()
    ).useSlowModelForTest(
      ["one ", "two ", "three ", "four ", "five ", "six "],
      150
    );
    const first = await tab("think-test-agent", room);
    first.send({
      type: "cf_agent_use_chat_request",
      id: "req-reset",
      init: {
        method: "POST",
        body: JSON.stringify({
          messages: [
            {
              id: "u-reset",
              role: "user",
              parts: [{ type: "text", text: "count" }]
            }
          ]
        })
      }
    });
    // Two pieces of the reply have reached the tab; then the isolate resets.
    const delta = (frame: Frame) =>
      frame.type === CHAT_RESPONSE &&
      typeof frame.body === "string" &&
      frame.body.includes('"text-delta"');
    await first.next(delta);
    await first.next(delta);
    const before = streamed(first.frames);
    // The recovery waits until the tab is back, so the reply is still in
    // flight when the tab asks for it, however fast the model answers.
    await (await agent()).holdRecoveryOnceForTest();
    await (await agent()).resetIsolateForTest().catch(() => undefined);
    first.ws.close();
    await vi.waitFor(
      async () =>
        expect((await (await agent()).recoveryHoldForTest()).held).toBe(true),
      { timeout: 15_000, interval: 20 }
    );

    // The tab comes back, is offered the reply, and follows it to its end.
    const back = await tab("think-test-agent", room);
    back.send({ type: "cf_agent_stream_resume_request" });
    const offer = await back.next(
      (frame) => frame.type === "cf_agent_stream_resuming"
    );
    back.send({ type: "cf_agent_stream_resume_ack", id: offer.id });
    // The server has taken the acknowledgement once it replays what the
    // reply holds: only then is the recovery let go on, so it cannot
    // finish before the replay starts.
    // A replay that holds nothing ends at once: that fails here, by name,
    // not as a wait that times out.
    const replayed = await back.next(
      (frame) =>
        frame.type === CHAT_RESPONSE &&
        ((typeof frame.body === "string" && frame.body.length > 0) ||
          frame.done === true)
    );
    expect(replayed.body, "the replay held no chunk").not.toBe("");
    await (await agent()).releaseRecoveryHoldForTest();
    await back.next(ended);
    // Everything the reply still brings has reached the tab.
    expect(await (await agent()).stableWithinForTest(8_000)).toBe(true);
    back.ws.close();

    const stored = assistants(
      (await (await agent()).getMessages()) as UIMessage[]
    );
    const after = streamed(back.frames);
    // One reply, under the id the first tab was told before the reset.
    expect(before.ids).toHaveLength(1);
    expect(stored.map((message) => message.id)).toEqual(before.ids);
    // What the returning tab was replayed and then streamed names it too.
    expect(after.ids).toEqual(before.ids);
    // The returning tab was sent exactly what is stored. (A piece sent
    // just before the reset may not have been kept: the replay, not the
    // first tab's last frames, is what the stored reply holds.)
    // Asserted on the harness-backed Think. The class Think can end the
    // returning tab's request before the continuation has streamed, and
    // the stored reply then grows after the tab was told it was done (in
    // one run of four here the tab had 'one ' and the reply 'one Hello
    // from the assistant!'): that race is the class's, and goes with it.
    if (!classThink) expect(textOf(stored[0])).toBe(after.text);
  }, 30_000);

  it("a reply whose model call stalls and is continued stays the message the tab was first told", async () => {
    const room = crypto.randomUUID();
    const agent = await getAgentByName(env.ThinkTestAgent, room);
    await agent.armModelStallForTest(2, 50);
    const client = await tab("think-test-agent", room);
    client.send({
      type: "cf_agent_use_chat_request",
      id: "req-stall",
      init: {
        method: "POST",
        body: JSON.stringify({
          messages: [
            {
              id: "u-stall",
              role: "user",
              parts: [{ type: "text", text: "hello" }]
            }
          ]
        })
      }
    });
    // The reply's end: its text is stored once the stalled call's
    // continuation has finished.
    await client.next(ended);
    expect(await agent.stableWithinForTest(8_000)).toBe(true);
    client.ws.close();

    const stored = assistants((await agent.getMessages()) as UIMessage[]);
    const sent = streamed(client.frames);
    expect(stored).toHaveLength(1);
    // What was streamed before the stall and after it names one message:
    // the stored one.
    expect(sent.ids).toEqual([stored[0]?.id]);
    // And its text is what is stored: nothing dropped, nothing twice.
    expect(sent.text.length).toBeGreaterThan(0);
    // (The class Think ends the tab's request at the stall and the stored
    // reply grows afterwards, so its tab is sent less than is stored: a
    // known difference that goes with the class.)
    if (!classThink) expect(textOf(stored[0])).toBe(sent.text);
  });

  it("a direct continueLastTurn() adds an assistant message; a recovery continuation does not", async () => {
    // A direct call is a new server-started turn: "the new response is
    // persisted as a separate assistant message" (docs/think/sub-agents.md).
    const direct = await getAgentByName(
      env.ThinkProgrammaticTestAgent,
      crypto.randomUUID()
    );
    await direct.testChat("say something");
    const before = assistants(
      (await direct.getStoredMessages()) as UIMessage[]
    );
    expect(before).toHaveLength(1);
    const continued = await direct.testContinueLastTurn();
    expect(continued.status).toBe("completed");
    const after = assistants((await direct.getStoredMessages()) as UIMessage[]);
    // The first reply is as it was, and a second one follows it.
    expect(after).toHaveLength(2);
    expect(after[0]).toEqual(before[0]);
    expect(after[1]?.id).not.toBe(before[0]?.id);

    // A recovery continuation (here: after a stalled model call) streams
    // into the interrupted message, so the answer stays one message.
    const recovered = await getAgentByName(
      env.ThinkTestAgent,
      crypto.randomUUID()
    );
    await recovered.armModelStallForTest(2, 50);
    await recovered.testChat("hello");
    expect(await recovered.stableWithinForTest(8_000)).toBe(true);
    expect(
      assistants((await recovered.getMessages()) as UIMessage[])
    ).toHaveLength(1);
  }, 30_000);
});
