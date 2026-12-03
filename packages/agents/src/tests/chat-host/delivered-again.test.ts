// INT-1 (audit-shell, 4 Dec): a request id delivered again on the SAME socket.
// The request runs again (as on agents@0.34.0), its chunks are sent, and the
// socket must be sent its end again: on main it is not (a socket is told a
// request's end once, #3618), so the tab's request never ends.
// Copy to packages/agents/src/tests/chat-host/ to run it.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import type { Connection } from "agents";
import type { UIMessageChunk } from "ai";
import type { ChatTurnHostObject } from "../capabilities/chat-turn";
import { cancelTurn, chatDispatch, clearChat } from "../../chat/chat-functions";
import { chatTurnStreamId, waitingDeliveriesIn } from "../../chat/chat-host";
import { recordRecentChatTerminal } from "../../chat/recent-terminals";

type Frame = Record<string, unknown>;
const ends = (frames: Frame[], id: string) =>
  frames.filter(
    (f) =>
      f.type === "cf_agent_use_chat_response" && f.id === id && f.done === true
  );
const request = JSON.stringify({
  type: "cf_agent_use_chat_request",
  id: "r1",
  init: {
    method: "POST",
    body: JSON.stringify({
      messages: [
        { id: "u1", role: "user", parts: [{ type: "text", text: "one" }] }
      ]
    })
  }
});

describe("a request id delivered again on the same socket", () => {
  it("ends again on that socket when it runs again", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      let calls = 0;
      instance.host.respond = async () => {
        const n = ++calls;
        return new ReadableStream<UIMessageChunk>({
          start(controller) {
            controller.enqueue({ type: "start", messageId: `a${n}` });
            controller.enqueue({ type: "text-start", id: "t" });
            controller.enqueue({
              type: "text-delta",
              id: "t",
              delta: `reply ${n}`
            });
            controller.enqueue({ type: "text-end", id: "t" });
            controller.enqueue({ type: "finish" });
            controller.close();
          }
        });
      };
      const sent: Frame[] = [];
      const tab = {
        id: "tab-a",
        readyState: 1,
        send: (text: string) => sent.push(JSON.parse(text))
      } as unknown as Connection;
      instance.tabs.push(tab);
      await chatDispatch(instance.deps, instance.lane, tab, request);
      await vi.waitFor(() => expect(ends(sent, "r1")).toHaveLength(1));

      await chatDispatch(instance.deps, instance.lane, tab, request);
      // The second delivery ran: its reply's text reached the socket.
      await vi.waitFor(() =>
        expect(sent.some((f) => String(f.body ?? "").includes("reply 2"))).toBe(
          true
        )
      );
      // And it must end there too.
      await vi.waitFor(() => expect(ends(sent, "r1")).toHaveLength(2), {
        timeout: 3000
      });
    });
  });
});

describe("a request id delivered again on a new socket", () => {
  it("stores the reply of the second delivery and ends it once there", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      let calls = 0;
      instance.host.respond = async () => {
        const n = ++calls;
        return new ReadableStream<UIMessageChunk>({
          start(controller) {
            controller.enqueue({ type: "start" });
            controller.enqueue({ type: "text-start", id: "t" });
            controller.enqueue({
              type: "text-delta",
              id: "t",
              delta: `reply ${n}`
            });
            controller.enqueue({ type: "text-end", id: "t" });
            controller.enqueue({ type: "finish" });
            controller.close();
          }
        });
      };
      const first: Frame[] = [];
      const second: Frame[] = [];
      const tab = (id: string, sent: Frame[]) =>
        ({
          id,
          readyState: 1,
          send: (text: string) => sent.push(JSON.parse(text))
        }) as unknown as Connection;
      const a = tab("tab-a", first);
      instance.tabs.push(a);
      await chatDispatch(instance.deps, instance.lane, a, request);
      await vi.waitFor(() => expect(ends(first, "r1")).toHaveLength(1));
      // The tab went away; its page comes back on a new socket and sends
      // the request again.
      instance.tabs.length = 0;
      const b = tab("tab-b", second);
      instance.tabs.push(b);
      await chatDispatch(instance.deps, instance.lane, b, request);
      await vi.waitFor(() => expect(ends(second, "r1")).toHaveLength(1));
      const stored = JSON.stringify(
        await instance.sessions.session("s1").getHistory()
      );
      expect(stored).toContain("reply 2");
      // One question, one reply: the second delivery's reply takes the
      // place of the first (the reply's id is the request's).
      expect(stored).not.toContain("reply 1");
      expect(await instance.sessions.session("s1").getHistory()).toHaveLength(
        2
      );
    });
  });
});

describe("a request id delivered again after its turn failed", () => {
  it("is told its end again on the same socket", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      // The reply fails once it has begun, with nothing of it to keep:
      // its stream stays, ended by the error.
      let calls = 0;
      instance.host.respond = async () => {
        calls++;
        return new ReadableStream<UIMessageChunk>({
          start(controller) {
            controller.enqueue({ type: "start", messageId: "a1" });
            controller.error(new Error("The model is unavailable"));
          }
        });
      };
      const sent: Frame[] = [];
      const tab = {
        id: "tab-a",
        readyState: 1,
        send: (text: string) => sent.push(JSON.parse(text))
      } as unknown as Connection;
      instance.tabs.push(tab);
      await chatDispatch(instance.deps, instance.lane, tab, request);
      await vi.waitFor(() => expect(ends(sent, "r1")).toHaveLength(1));
      // The first delivery left its stream, ended by the error: the second
      // is answered from it, not by asking the model again.
      expect(
        (await instance.streams.status(chatTurnStreamId("r1")))?.state
      ).toBe("errored");
      await chatDispatch(instance.deps, instance.lane, tab, request);
      // However the second delivery is answered (run again, or told how
      // the first ended), the socket is told an end for it.
      await vi.waitFor(() => expect(ends(sent, "r1")).toHaveLength(2), {
        timeout: 3000
      });
      // The model was not asked again: the kept stream answers.
      expect(calls).toBe(1);
      // The second end says why, as the first did.
      expect(ends(sent, "r1").map((frame) => frame.body)).toEqual([
        "The model is unavailable",
        "The model is unavailable"
      ]);
    });
  });
});

describe("a request id delivered again after its turn was given up", () => {
  it("is told the end the chat recorded, not the kept stream's own error", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      instance.host.respond = async () =>
        new ReadableStream<UIMessageChunk>({
          start(controller) {
            controller.enqueue({ type: "start", messageId: "a1" });
            controller.error(new Error("The model is unavailable"));
          }
        });
      const sent: Frame[] = [];
      const tab = {
        id: "tab-a",
        readyState: 1,
        send: (text: string) => sent.push(JSON.parse(text))
      } as unknown as Connection;
      instance.tabs.push(tab);
      await chatDispatch(instance.deps, instance.lane, tab, request);
      await vi.waitFor(() => expect(ends(sent, "r1")).toHaveLength(1));
      // The end the chat keeps for the request says something else than
      // the stream's error (a give-up's own text): it is the one source.
      recordRecentChatTerminal(instance.deps.kv, {
        id: "r1",
        done: true,
        error: true,
        body: "The reply was given up.",
        outcome: "error"
      });
      await chatDispatch(instance.deps, instance.lane, tab, request);
      await vi.waitFor(() => expect(ends(sent, "r1")).toHaveLength(2), {
        timeout: 3000
      });
      expect(ends(sent, "r1")[1]).toMatchObject({
        body: "The reply was given up.",
        error: true
      });
    });
  });
});

describe("a request id delivered again after the end, while the host's response hook still runs", () => {
  it.each([
    ["the same socket", true],
    ["a new socket", false]
  ] as const)(
    "is a new delivery on %s: it runs once the first has returned, and ends",
    async (_where, same) => {
      const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
      await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
        await instance.lifecycle.start();
        let calls = 0;
        instance.host.respond = async () => {
          const n = ++calls;
          return new ReadableStream<UIMessageChunk>({
            start(controller) {
              controller.enqueue({ type: "start" });
              controller.enqueue({ type: "text-start", id: "t" });
              controller.enqueue({
                type: "text-delta",
                id: "t",
                delta: `reply ${n}`
              });
              controller.enqueue({ type: "text-end", id: "t" });
              controller.enqueue({ type: "finish" });
              controller.close();
            }
          });
        };
        // The app's response hook is slow: the turn's end has been sent,
        // its run has not settled.
        let letGo!: () => void;
        const held = new Promise<void>((resolve) => (letGo = resolve));
        let inHook!: () => void;
        const entered = new Promise<void>((resolve) => (inHook = resolve));
        let hooked = 0;
        const hooks = instance.host.hooks;
        (instance.host as { hooks?: typeof hooks }).hooks = {
          ...hooks,
          onResponse: async () => {
            if (++hooked > 1) return;
            inHook();
            await held;
          }
        };
        const first: Frame[] = [];
        const second: Frame[] = [];
        const tab = (id: string, sent: Frame[]) =>
          ({
            id,
            readyState: 1,
            send: (text: string) => sent.push(JSON.parse(text))
          }) as unknown as Connection;
        const a = tab("tab-a", first);
        instance.tabs.push(a);
        await chatDispatch(instance.deps, instance.lane, a, request);
        await entered;
        expect(ends(first, "r1")).toHaveLength(1);
        // The same request again, while the hook runs: it waits for the
        // first delivery's run to be over.
        const again = same ? a : tab("tab-b", second);
        if (!same) instance.tabs.push(again);
        const redelivered = chatDispatch(
          instance.deps,
          instance.lane,
          again,
          request
        );
        // It has reached the wait for the first delivery's run, and the
        // model was not asked again.
        await vi.waitFor(() =>
          expect(waitingDeliveriesIn(instance.streams).has("r1")).toBe(true)
        );
        // It waits as a delivery of THIS chat: a clear of another chat of
        // the host would leave it.
        expect(waitingDeliveriesIn(instance.streams).get("r1")?.lane).toBe(
          instance.lane.lane
        );
        expect(calls).toBe(1);
        letGo();
        await redelivered;
        const told = same ? first : second;
        await vi.waitFor(
          () => expect(ends(told, "r1")).toHaveLength(same ? 2 : 1),
          { timeout: 3000 }
        );
        // It ran: the model was asked again, and its reply is the one kept.
        expect(calls).toBe(2);
        expect(
          JSON.stringify(await instance.sessions.session("s1").getHistory())
        ).toContain("reply 2");
      });
    }
  );
});

describe("a request id delivered again and stopped while it waits for the first delivery's run", () => {
  it("does not run when the wait ends", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      let calls = 0;
      instance.host.respond = async () => {
        calls++;
        return new ReadableStream<UIMessageChunk>({
          start(controller) {
            controller.enqueue({ type: "start" });
            controller.enqueue({ type: "text-start", id: "t" });
            controller.enqueue({ type: "text-delta", id: "t", delta: "reply" });
            controller.enqueue({ type: "text-end", id: "t" });
            controller.enqueue({ type: "finish" });
            controller.close();
          }
        });
      };
      let letGo!: () => void;
      const held = new Promise<void>((resolve) => (letGo = resolve));
      let inHook!: () => void;
      const entered = new Promise<void>((resolve) => (inHook = resolve));
      const hooks = instance.host.hooks;
      (instance.host as { hooks?: typeof hooks }).hooks = {
        ...hooks,
        onResponse: async () => {
          inHook();
          await held;
        }
      };
      const sent: Frame[] = [];
      const tab = {
        id: "tab-a",
        readyState: 1,
        send: (text: string) => sent.push(JSON.parse(text))
      } as unknown as Connection;
      instance.tabs.push(tab);
      await chatDispatch(instance.deps, instance.lane, tab, request);
      await entered;
      const redelivered = chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        request
      );
      await vi.waitFor(() =>
        expect(waitingDeliveriesIn(instance.streams).has("r1")).toBe(true)
      );
      // The tab stops it before it has run.
      await cancelTurn(instance.deps, "r1", undefined, tab);
      letGo();
      await redelivered;
      await vi.waitFor(() =>
        expect(instance.tasks.peek("r1")?.status ?? "gone").not.toBe("running")
      );
      // The model was asked once, by the first delivery only; the stopped
      // delivery is told one end, the stop; nothing more is stored.
      expect(calls).toBe(1);
      expect(ends(sent, "r1").map((frame) => frame.outcome)).toEqual([
        "completed",
        "aborted"
      ]);
      // The stop's end names the delivery's messages, as any end does.
      expect(ends(sent, "r1")[1].messageIds).toEqual(["u1"]);
      expect(await instance.sessions.session("s1").getHistory()).toHaveLength(
        2
      );
    });
  });
});

describe("a request id delivered again whose chat is cleared while it waits for the first delivery's run", () => {
  it("does not run into the cleared chat", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      let calls = 0;
      instance.host.respond = async () => {
        calls++;
        return new ReadableStream<UIMessageChunk>({
          start(controller) {
            controller.enqueue({ type: "start" });
            controller.enqueue({ type: "text-start", id: "t" });
            controller.enqueue({ type: "text-delta", id: "t", delta: "reply" });
            controller.enqueue({ type: "text-end", id: "t" });
            controller.enqueue({ type: "finish" });
            controller.close();
          }
        });
      };
      let letGo!: () => void;
      const held = new Promise<void>((resolve) => (letGo = resolve));
      let inHook!: () => void;
      const entered = new Promise<void>((resolve) => (inHook = resolve));
      const hooks = instance.host.hooks;
      (instance.host as { hooks?: typeof hooks }).hooks = {
        ...hooks,
        onResponse: async () => {
          inHook();
          await held;
        }
      };
      const sent: Frame[] = [];
      const tab = {
        id: "tab-a",
        readyState: 1,
        send: (text: string) => sent.push(JSON.parse(text))
      } as unknown as Connection;
      instance.tabs.push(tab);
      await chatDispatch(instance.deps, instance.lane, tab, request);
      await entered;
      const redelivered = chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        request
      );
      await vi.waitFor(() =>
        expect(waitingDeliveriesIn(instance.streams).has("r1")).toBe(true)
      );
      // The chat is cleared before it has run.
      const cleared = clearChat(instance.deps, instance.lane);
      letGo();
      await redelivered;
      await vi.waitFor(() =>
        expect(instance.tasks.peek("r1")?.status ?? "gone").not.toBe("running")
      );
      await cleared;
      // The model was asked once, by the first delivery only, and the
      // cleared chat holds no reply of the waiting one.
      expect(calls).toBe(1);
      expect(
        JSON.stringify(await instance.sessions.session("s1").getHistory())
      ).not.toContain("reply");
    });
  });
});

describe("a regenerate whose list still holds the old answer", () => {
  it("asks the model with the transcript up to its question, without that answer", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const asked: string[][] = [];
      instance.host.respond = async (call) => {
        asked.push(call.messages.map((message) => message.role));
        return new ReadableStream<UIMessageChunk>({
          start(controller) {
            controller.enqueue({ type: "start" });
            controller.enqueue({ type: "text-start", id: "t" });
            controller.enqueue({ type: "text-delta", id: "t", delta: "reply" });
            controller.enqueue({ type: "text-end", id: "t" });
            controller.enqueue({ type: "finish" });
            controller.close();
          }
        });
      };
      const sent: Frame[] = [];
      const tab = {
        id: "tab-a",
        readyState: 1,
        send: (text: string) => sent.push(JSON.parse(text))
      } as unknown as Connection;
      instance.tabs.push(tab);
      await chatDispatch(instance.deps, instance.lane, tab, request);
      await vi.waitFor(() => expect(ends(sent, "r1")).toHaveLength(1));
      const stored = await instance.sessions.session("s1").getHistory();
      expect(stored).toHaveLength(2);
      // The tab regenerates, sending its list as it shows it: the question
      // and the answer it wants replaced.
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        JSON.stringify({
          type: "cf_agent_use_chat_request",
          id: "r2",
          init: {
            method: "POST",
            body: JSON.stringify({
              messages: stored,
              trigger: "regenerate-message"
            })
          }
        })
      );
      await vi.waitFor(() => expect(ends(sent, "r2")).toHaveLength(1));
      expect(asked).toEqual([["user"], ["user"]]);
    });
  });
});

describe("a clear, and a request delivered again that waits in another chat of the host", () => {
  it("leaves the other chat's waiting delivery to run", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const sent: Frame[] = [];
      instance.tabs.push({
        id: "tab-a",
        readyState: 1,
        send: (text: string) => sent.push(JSON.parse(text))
      } as unknown as Connection);
      // Two deliveries wait for their earlier runs: one in this chat, one
      // in another chat of the same host.
      const here = { stopped: false, lane: instance.lane.lane };
      const elsewhere = { stopped: false, lane: `${instance.lane.lane}:other` };
      waitingDeliveriesIn(instance.streams).set("here", here);
      waitingDeliveriesIn(instance.streams).set("elsewhere", elsewhere);
      await clearChat(instance.deps, instance.lane);
      expect(here.stopped).toBe(true);
      expect(elsewhere.stopped).toBe(false);
      // Only this chat's waiting delivery is told it ended.
      expect(ends(sent, "here")).toHaveLength(1);
      expect(ends(sent, "elsewhere")).toHaveLength(0);
    });
  });
});
