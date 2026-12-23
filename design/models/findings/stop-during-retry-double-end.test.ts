import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import type { Connection } from "agents";
import type { UIMessageChunk } from "ai";
import type { ChatTurnHostObject } from "../capabilities/chat-turn";
import {
  chatDispatch,
  replayTurn,
  resumeChat
} from "../../chat/chat-functions";
import type { ChatHooks } from "../../chat/chat-host";

type Frame = Record<string, unknown>;
function recordingTab(id: string, sent: Frame[]) {
  return {
    id,
    readyState: 1,
    send: (text: string) => sent.push(JSON.parse(text))
  } as unknown as Connection;
}
const ends = (frames: Frame[], id: string) =>
  frames.filter(
    (f) =>
      f.type === "cf_agent_use_chat_response" && f.id === id && f.done === true
  );

// design/models/ReplyEnd.tla, the counterexample of the configuration that is
// the code today (AtMostOneEnd). A reference test: it fails until the end sent
// for a request that waits out its retry marks the tabs as send() does.
// Copy to packages/agents/src/tests/chat-host/ to run it.
// Start, Chunk, Resume(b), RetryFail, Stop(a), Ack(b).
describe("a stop while a request waits out its retry", () => {
  it("tells a tab that was offered the stream, and acknowledges late, the end once", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const hooks = instance.host.hooks;
      (instance.host as { hooks?: ChatHooks }).hooks = {
        ...hooks,
        classifyError: () => "transient"
      };
      // The model streams some text, waits, then fails with an error the
      // turn tries again after.
      let fail!: () => void;
      const failing = new Promise<void>((resolve) => (fail = resolve));
      let first = true;
      instance.host.respond = async () => {
        if (!first) return new ReadableStream<UIMessageChunk>({ start() {} });
        first = false;
        return new ReadableStream<UIMessageChunk>({
          async start(controller) {
            controller.enqueue({ type: "start", messageId: "a1" });
            controller.enqueue({ type: "text-start", id: "t1" });
            controller.enqueue({ type: "text-delta", id: "t1", delta: "Part" });
            await failing;
            controller.enqueue({ type: "error", errorText: "overloaded" });
            controller.close();
          }
        });
      };
      const a: Frame[] = [];
      const b: Frame[] = [];
      const tabA = recordingTab("tab-a", a);
      const tabB = recordingTab("tab-b", b);
      instance.tabs.push(tabA);
      await chatDispatch(
        instance.deps,
        instance.lane,
        tabA,
        JSON.stringify({
          type: "cf_agent_use_chat_request",
          id: "r1",
          init: {
            method: "POST",
            body: JSON.stringify({
              messages: [
                {
                  id: "u1",
                  role: "user",
                  parts: [{ type: "text", text: "one" }]
                }
              ]
            })
          }
        })
      );
      // The reply streams: tab a has its first text.
      await vi.waitFor(() =>
        expect(a.some((f) => String(f.body ?? "").includes("Part"))).toBe(true)
      );
      // Tab b connects and asks what streams: it is offered the stream.
      instance.tabs.push(tabB);
      await resumeChat(instance.deps, instance.lane, tabB);
      expect(b).toEqual([{ type: "cf_agent_stream_resuming", id: "r1" }]);
      // Before b's acknowledgement arrives, the model's call fails and the
      // request waits to be tried again.
      fail();
      await vi.waitFor(() =>
        expect(instance.tasks.peek("r1")).toMatchObject({
          status: "pending",
          waitReason: "retry"
        })
      );
      // Tab a presses stop: every tab is told the request ended.
      await chatDispatch(
        instance.deps,
        instance.lane,
        tabA,
        JSON.stringify({ type: "cf_agent_chat_request_cancel", id: "r1" })
      );
      expect(ends(a, "r1")).toHaveLength(1);
      expect(ends(b, "r1")).toHaveLength(1);
      // b's acknowledgement of the offer arrives now.
      await replayTurn(instance.deps, tabB, "r1", instance.lane);
      expect(ends(b, "r1")).toHaveLength(1);
    });
  });
});
