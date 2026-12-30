import {
  agentToolTurnChunks,
  agentToolTurnId
} from "../../chat/agent-tool-turns";
import { seedTaskRun } from "../capabilities/tasks";
import { CHAT_REQUEST_CONTEXT_KEY } from "../../chat";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject
} from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import type { Connection } from "agents";
import type { UIMessage, UIMessageChunk } from "ai";
import type { ChatTurnHostObject } from "../capabilities/chat-turn";
import { backdateTaskWake } from "../capabilities/tasks";
import { recentChatTerminal } from "../../chat/recent-terminals";
import {
  type ChatLane,
  answerTool,
  cancelTurn,
  chatDispatch,
  clearChat,
  endUnstarted,
  forgetTab,
  replayTurn,
  resumeChat,
  submitTurn
} from "../../chat/chat-functions";
import {
  type ChatHooks,
  chatTurnDefinition,
  chatTurnStreamId,
  continueRequestsOf,
  liveTurnsOf,
  runningTurnsOf,
  CHAT_CLEARED,
  offeredIn,
  parkedIn,
  storedHeldAnswers,
  storeHeldAnswer
} from "../../chat/chat-host";
import { TaskSettlement } from "../../tasks/settlement";

const tab = { id: "tab-1", send: () => {} } as unknown as Connection;

function chatRequest(id: string, text: string) {
  return JSON.stringify({
    type: "cf_agent_use_chat_request",
    id,
    init: {
      method: "POST",
      body: JSON.stringify({
        messages: [{ id: "u1", role: "user", parts: [{ type: "text", text }] }],
        model: "m"
      })
    }
  });
}

function chatRequestWith(id: string, messageId: string, text: string) {
  return JSON.stringify({
    type: "cf_agent_use_chat_request",
    id,
    init: {
      method: "POST",
      body: JSON.stringify({
        messages: [
          { id: messageId, role: "user", parts: [{ type: "text", text }] }
        ]
      })
    }
  });
}

describe("chat functions over a minimal host", () => {
  it("a chat request frame stores the question and runs a turn that stores the reply", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const done = instance.nextResult();
      expect(
        await chatDispatch(
          instance.deps,
          instance.lane,
          tab,
          chatRequest("r1", "Hi")
        )
      ).toBe(true);
      expect(await done).toMatchObject({
        requestId: "r1",
        status: "completed"
      });
      expect(instance.calls[0]).toMatchObject({
        trigger: "submit-message",
        questionId: "u1",
        body: { model: "m" }
      });
      const history = await instance.sessions.session("s1").getHistory();
      expect(history.map((m) => m.role)).toEqual(["user", "assistant"]);
    });
  });

  it("a reply's metadata keeps keys named like Object.prototype's members", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const respond = instance.host.respond;
      instance.host.respond = async () =>
        new ReadableStream({
          start(controller) {
            controller.enqueue({
              type: "start",
              messageId: "reply-1",
              messageMetadata: { model: "m", constructor: "kept" }
            } as never);
            controller.enqueue({ type: "text-start", id: "t1" } as never);
            controller.enqueue({
              type: "text-delta",
              id: "t1",
              delta: "Hello"
            } as never);
            controller.enqueue({ type: "text-end", id: "t1" } as never);
            controller.enqueue({
              type: "finish",
              messageMetadata: { prototype: "kept", toString: "kept" }
            } as never);
            controller.close();
          }
        });
      const done = instance.nextResult();
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        chatRequest("r1", "Hi")
      );
      expect(await done).toMatchObject({ status: "completed" });
      const history = await instance.sessions.session("s1").getHistory();
      expect(history.at(-1)?.metadata).toEqual({
        model: "m",
        constructor: "kept",
        prototype: "kept",
        toString: "kept"
      });
      instance.host.respond = respond;
    });
  });

  it("a reply whose final save fails ends its request as an error, and the tab is told", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const sent: Array<Record<string, unknown>> = [];
      instance.tabs.push(recordingTab("tab-save", sent));
      // The store of the finished reply fails. The hook also sees the
      // incoming question, which is stored as usual.
      const hooks = instance.host.hooks as {
        sanitizeForPersistence?: (message: unknown) => never;
      };
      hooks.sanitizeForPersistence = (message: unknown) => {
        if ((message as { role?: string }).role !== "assistant")
          return message as never;
        throw new Error("disk full");
      };
      const done = instance.nextResult();
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        chatRequest("r1", "Hi")
      );
      expect(await done).toMatchObject({
        requestId: "r1",
        status: "error",
        error: "disk full"
      });
      delete hooks.sanitizeForPersistence;
      expect(sent.filter((frame) => frame.done === true)).toMatchObject([
        { id: "r1", error: true, outcome: "error", body: "disk full" }
      ]);
      // The question stays; no reply was stored.
      const history = await instance.sessions.session("s1").getHistory();
      expect(history.map((m) => m.role)).toEqual(["user"]);
    });
  });

  it("a question whose sanitize hook throws ends its request as an error, and the tab is told", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const sent: Array<Record<string, unknown>> = [];
      instance.tabs.push(recordingTab("tab-question", sent));
      const hooks = instance.host.hooks as {
        sanitizeForPersistence?: (message: unknown) => never;
      };
      hooks.sanitizeForPersistence = (message: unknown) => {
        if ((message as { role?: string }).role !== "user")
          return message as never;
        throw new Error("cannot sanitize");
      };
      const done = instance.nextResult();
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        chatRequest("r1", "Hi")
      );
      expect(await done).toMatchObject({
        requestId: "r1",
        status: "error",
        error: "cannot sanitize"
      });
      delete hooks.sanitizeForPersistence;
      expect(sent.filter((frame) => frame.done === true)).toMatchObject([
        { id: "r1", error: true, outcome: "error", body: "cannot sanitize" }
      ]);
      // Neither the unsanitized question nor a reply was stored.
      const history = await instance.sessions.session("s1").getHistory();
      expect(history).toEqual([]);
    });
  });

  it("a clear frame empties the transcript", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const done = instance.nextResult();
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        chatRequest("r1", "Hi")
      );
      await done;
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        JSON.stringify({ type: "cf_agent_chat_clear" })
      );
      expect(await instance.sessions.session("s1").getHistory()).toEqual([]);
    });
  });

  it("a tool result stores the answer and, with autoContinue, continues the reply", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const session = instance.sessions.session("s1");
      await session.appendMessage({
        id: "u1",
        role: "user",
        parts: [{ type: "text", text: "Where am I?" }]
      } as never);
      await session.appendMessage({
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool-locate",
            toolCallId: "c1",
            state: "input-available",
            input: {}
          }
        ]
      } as never);
      const done = instance.nextResult();
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        JSON.stringify({
          type: "cf_agent_tool_result",
          toolCallId: "c1",
          toolName: "locate",
          output: { city: "Lisbon" },
          autoContinue: true
        })
      );
      await done;
      expect(instance.calls[0].trigger).toBe("tool-answer");
      const answered = (await session.getHistory()).find((m) => m.id === "a1");
      expect(JSON.stringify(answered)).toContain("output-available");
      expect(JSON.stringify(answered)).toContain("Lisbon");
    });
  });

  it("publishes what a tab did: a tool result, an approval, a stop, and a waiting continuation a stop dropped", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const session = instance.sessions.session("s1");
      await session.appendMessage({
        id: "u1",
        role: "user",
        parts: [{ type: "text", text: "Where am I?" }]
      } as never);
      await session.appendMessage({
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool-locate",
            toolCallId: "c1",
            state: "input-available",
            input: {}
          }
        ]
      } as never);
      const send = (frame: Record<string, unknown>) =>
        chatDispatch(instance.deps, instance.lane, tab, JSON.stringify(frame));
      // An approval for a call the chat does not hold changes nothing, and
      // is still published.
      await send({
        type: "cf_agent_tool_approval",
        toolCallId: "c2",
        approved: false
      });
      // The answer asks to continue; the tab then
      // stops the continuation it waits for, before it has started.
      await send({
        type: "cf_agent_tool_result",
        toolCallId: "c1",
        toolName: "locate",
        output: { city: "Lisbon" },
        autoContinue: true
      });
      await send({ type: "cf_agent_chat_request_cancel", continuation: true });
      await send({ type: "cf_agent_chat_request_cancel", id: "no-such" });
      const published = instance.events
        .filter((event) => !event.type.startsWith("chat:recovery:"))
        .map((event) => [event.type, event.payload]);
      expect(published).toContainEqual([
        "tool:approval",
        { toolCallId: "c2", approved: false }
      ]);
      expect(published).toContainEqual([
        "tool:result",
        { toolCallId: "c1", toolName: "locate" }
      ]);
      expect(published).toContainEqual([
        "message:cancel",
        { requestId: "no-such" }
      ]);
      await vi.waitFor(() =>
        expect(
          instance.events.filter(
            (event) =>
              event.type === "chat:continuation:dropped" &&
              event.payload.reason === "stopped"
          )
        ).toHaveLength(1)
      );
      // The model was never asked.
      expect(instance.calls).toEqual([]);
    });
  });

  it("a resume request is offered the streaming turn, and its ack replays what it streamed", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const sent: Array<Record<string, unknown>> = [];
      const reconnected = {
        id: "tab-2",
        readyState: 1,
        send: (text: string) => sent.push(JSON.parse(text))
      } as unknown as Connection;

      // Nothing streams yet.
      await chatDispatch(
        instance.deps,
        instance.lane,
        reconnected,
        JSON.stringify({ type: "cf_agent_stream_resume_request" })
      );
      expect(sent.at(-1)).toMatchObject({
        type: "cf_agent_stream_resume_none"
      });

      // A turn streams one chunk, then waits until the test lets it end.
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      let streaming!: () => void;
      const started = new Promise<void>((resolve) => (streaming = resolve));
      const respond = instance.host.respond;
      instance.host.respond = async () =>
        new ReadableStream({
          async start(controller) {
            controller.enqueue({ type: "start", messageId: "reply-1" });
            controller.enqueue({ type: "text-start", id: "t1" });
            controller.enqueue({ type: "text-delta", id: "t1", delta: "Hel" });
            await released;
            controller.enqueue({ type: "text-end", id: "t1" });
            controller.close();
          }
        });
      // The turn has stored the delta once the hook sees it pass.
      const hooks = instance.host.hooks as {
        transformChunk?: (chunk: { type: string }) => unknown;
      };
      hooks.transformChunk = (chunk) => {
        if (chunk.type === "text-delta") streaming();
        return chunk;
      };
      const done = instance.nextResult();
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        chatRequest("r1", "Hi")
      );
      await started;

      await chatDispatch(
        instance.deps,
        instance.lane,
        reconnected,
        JSON.stringify({ type: "cf_agent_stream_resume_request" })
      );
      expect(sent.at(-1)).toMatchObject({
        type: "cf_agent_stream_resuming",
        id: "r1"
      });
      await chatDispatch(
        instance.deps,
        instance.lane,
        reconnected,
        JSON.stringify({ type: "cf_agent_stream_resume_ack", id: "r1" })
      );
      const replayed = sent.filter(
        (frame) => frame.replay === true && frame.replayComplete !== true
      );
      expect(
        replayed.map((frame) => JSON.parse(frame.body as string).type)
      ).toContain("text-delta");
      release();
      await done;
      instance.host.respond = respond;
      delete hooks.transformChunk;
    });
  });

  it("a resume while a turn is accepted but not streaming keeps the tab waiting, then offers the stream", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      let called!: () => void;
      const inRespond = new Promise<void>((resolve) => (called = resolve));
      const respond = instance.host.respond;
      instance.host.respond = async (call) => {
        called();
        await released;
        return respond(call);
      };
      const sent: Array<Record<string, unknown>> = [];
      const waiting = {
        id: "tab-w",
        readyState: 1,
        send: (text: string) => sent.push(JSON.parse(text))
      } as unknown as Connection;
      const done = instance.nextResult();
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        chatRequest("r1", "Hi")
      );
      await inRespond;
      await chatDispatch(
        instance.deps,
        instance.lane,
        waiting,
        JSON.stringify({ type: "cf_agent_stream_resume_request" })
      );
      expect(sent[0]).toMatchObject({
        type: "cf_agent_stream_pending",
        id: "r1"
      });
      release();
      await done;
      expect(sent[1]).toMatchObject({
        type: "cf_agent_stream_resuming",
        id: "r1"
      });
      instance.host.respond = respond;
    });
  });

  it.each([
    ["starts", "cf_agent_stream_resuming"],
    ["fails before it starts", "cf_agent_stream_resume_none"]
  ] as const)(
    "a resume while the host's reply stream is open and has sent nothing keeps the tab waiting until the reply %s",
    async (how, then) => {
      const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
      await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
        await instance.lifecycle.start();
        let release!: () => void;
        const released = new Promise<void>((resolve) => (release = resolve));
        let pulled!: () => void;
        const reading = new Promise<void>((resolve) => (pulled = resolve));
        // The turn's stream is open before the reply begins and holds
        // nothing, as the harness-backed Think's is while its
        // `beforeTurn` runs.
        instance.host.respond = async (call) => {
          await instance.streams.open(chatTurnStreamId(call.requestId), {
            tag: call.requestId
          });
          return new ReadableStream({
            async pull(controller) {
              pulled();
              await released;
              if (how === "starts") {
                controller.enqueue({ type: "text-start", id: "t1" } as never);
                controller.enqueue({
                  type: "text-delta",
                  id: "t1",
                  delta: "Hello"
                } as never);
                controller.enqueue({ type: "text-end", id: "t1" } as never);
                controller.close();
              } else {
                controller.error(new Error("before the first chunk"));
              }
            }
          });
        };
        const sent: Array<Record<string, unknown>> = [];
        const waiting = recordingTab("tab-w", sent);
        const done = instance.nextResult();
        await chatDispatch(
          instance.deps,
          instance.lane,
          tab,
          chatRequest("r1", "Hi")
        );
        await reading;
        await chatDispatch(
          instance.deps,
          instance.lane,
          waiting,
          JSON.stringify({ type: "cf_agent_stream_resume_request" })
        );
        expect(sent).toEqual([{ type: "cf_agent_stream_pending", id: "r1" }]);
        release();
        await done;
        expect(sent[1]).toMatchObject({ type: then });
      });
    }
  );
  it("a turn reads its run's record once, not once for each thing it takes from it", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      // Every read of the request's record, from the request's arrival to
      // its turn's reported end.
      let reads = 0;
      const peek = instance.tasks.peek.bind(instance.tasks);
      (instance.tasks as { peek: typeof peek }).peek = (id) => {
        if (id === "r1") reads++;
        return peek(id);
      };
      const done = instance.nextResult();
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        chatRequest("r1", "Hi")
      );
      await done;
      // One by the turn when it starts: what it takes from the record (was
      // it stopped before it started, the tab that asked, the request's
      // messages, whether its stream is kept) does not change while it
      // runs. It used to read the record again for each: five times.
      expect(reads).toBe(1);
    });
  });

  it("a chat request without messages ends at once with the reason", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const sent: Array<Record<string, unknown>> = [];
      await chatDispatch(
        instance.deps,
        instance.lane,
        {
          id: "tab-e",
          readyState: 1,
          send: (text: string) => sent.push(JSON.parse(text))
        } as unknown as Connection,
        JSON.stringify({
          type: "cf_agent_use_chat_request",
          id: "bad",
          init: { method: "POST", body: JSON.stringify({ model: "m" }) }
        })
      );
      expect(sent[0]).toMatchObject({ id: "bad", done: true, error: true });
      expect(instance.calls).toEqual([]);
    });
  });

  function recordingTab(id: string, sent: Array<Record<string, unknown>>) {
    return {
      id,
      readyState: 1,
      send: (text: string) => sent.push(JSON.parse(text))
    } as unknown as Connection;
  }

  it("ends a request its host settled outside a turn: an error end carries its text and is kept for a tab that comes back", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const sent: Array<Record<string, unknown>> = [];
      instance.tabs.push(recordingTab("tab-e", sent));
      endUnstarted(
        instance.deps,
        "req-e",
        "error",
        undefined,
        undefined,
        "boom"
      );
      endUnstarted(instance.deps, "req-c", "completed", undefined);
      expect(sent).toEqual([
        {
          type: "cf_agent_use_chat_response",
          id: "req-e",
          body: "boom",
          done: true,
          outcome: "error",
          error: true
        },
        {
          type: "cf_agent_use_chat_response",
          id: "req-c",
          body: "",
          done: true,
          outcome: "completed"
        }
      ]);
      expect(recentChatTerminal(instance.kv, ["req-e"])).toMatchObject({
        error: true,
        body: "boom"
      });
    });
  });

  it("a parked tab gets its probe id back when it is offered the stream", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      let called!: () => void;
      const inRespond = new Promise<void>((resolve) => (called = resolve));
      const respond = instance.host.respond;
      instance.host.respond = async (call) => {
        called();
        await released;
        return respond(call);
      };
      const sent: Array<Record<string, unknown>> = [];
      const done = instance.nextResult();
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        chatRequest("r1", "Hi")
      );
      await inRespond;
      await chatDispatch(
        instance.deps,
        instance.lane,
        recordingTab("tab-p", sent),
        JSON.stringify({
          type: "cf_agent_stream_resume_request",
          probeId: "p1"
        })
      );
      release();
      await done;
      expect(sent[0]).toMatchObject({
        type: "cf_agent_stream_pending",
        probeId: "p1"
      });
      expect(sent[1]).toMatchObject({
        type: "cf_agent_stream_resuming",
        id: "r1",
        probeId: "p1"
      });
      instance.host.respond = respond;
    });
  });

  it("a tab parked on a tool answer that starts no turn is told there is nothing to resume", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const session = instance.sessions.session("s1");
      await session.appendMessage({
        id: "u1",
        role: "user",
        parts: []
      } as never);
      await session.appendMessage({
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool-ask",
            toolCallId: "c1",
            state: "input-available",
            input: {}
          }
        ]
      } as never);
      // The answer's apply waits until the tab has asked to resume.
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      const sessionOf = instance.sessions.session.bind(instance.sessions);
      (instance.sessions as { session: typeof sessionOf }).session = (id) => {
        const handle = sessionOf(id);
        const leaf = handle.getLatestLeaf.bind(handle);
        handle.getLatestLeaf = async () => {
          await released;
          return leaf();
        };
        return handle;
      };
      const sent: Array<Record<string, unknown>> = [];
      // The tab that answers is the one that asks to resume.
      const answering = recordingTab("tab-a", sent);
      const answered = answerTool(instance.deps, instance.lane, {
        kind: "result",
        toolCallId: "c1",
        output: { ok: true }
      });
      await resumeChat(instance.deps, instance.lane, answering, "p2");
      expect(sent).toEqual([
        { type: "cf_agent_stream_pending", probeId: "p2" }
      ]);
      release();
      await answered;
      expect(sent[1]).toEqual({
        type: "cf_agent_stream_resume_none",
        probeId: "p2"
      });
      expect(parkedIn(instance.streams, "s1").size).toBe(0);
    });
  });

  /**
   * A turn whose reply asked the tab for `ask` (and, with `approval`, for
   * its approval) and is held open: the reply exists only as the chunks it
   * stored. Returns how to let it end.
   */
  async function turnWaitingOnTab(
    instance: ChatTurnHostObject,
    approval: boolean
  ): Promise<{
    finish(): Promise<unknown>;
    restore(): void;
    /** How many times the host was asked for a reply. */
    asked(): number;
  }> {
    let responds = 0;
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let asked!: () => void;
    const hasAsked = new Promise<void>((resolve) => (asked = resolve));
    const respond = instance.host.respond;
    instance.host.respond = async (call) => {
      responds += 1;
      // The continuation after the answer: the fixture's own reply.
      if (responds > 1) return respond(call);
      return new ReadableStream<UIMessageChunk>({
        async start(controller) {
          controller.enqueue({ type: "start", messageId: "a1" });
          controller.enqueue({
            type: "tool-input-available",
            toolCallId: "c1",
            toolName: "ask",
            input: {}
          });
          if (approval) {
            controller.enqueue({
              type: "tool-approval-request",
              approvalId: "ap1",
              toolCallId: "c1"
            });
          }
          asked();
          await released;
          controller.close();
        }
      });
    };
    const done = instance.nextResult();
    await chatDispatch(
      instance.deps,
      instance.lane,
      tab,
      chatRequest("r1", "Hi")
    );
    await hasAsked;
    // The call is stored (a tool event is written at once).
    await vi.waitFor(async () =>
      expect(
        (await instance.streams.status(chatTurnStreamId("r1")))?.cursor
      ).toBeGreaterThanOrEqual(approval ? 3 : 2)
    );
    return {
      finish: async () => {
        release();
        return done;
      },
      restore: () => {
        instance.host.respond = respond;
      },
      asked: () => responds
    };
  }

  it("applies a tab's answer that arrives while an attempt is rebuilding a cut-off reply, once that attempt has stored it", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const turn = await turnWaitingOnTab(instance, false);
      // As a recovering attempt is before it has rebuilt the reply: the
      // attempt runs, and no reply is streaming or stored for the call.
      liveTurnsOf(instance.streams).delete("s1");
      expect(
        await answerTool(
          instance.deps,
          instance.lane,
          { kind: "result", toolCallId: "c1", output: { ok: true } },
          { autoContinue: true }
        )
      ).toBe(true);
      // Not written beside the attempt's own chunks.
      const before = (await instance.streams.status(chatTurnStreamId("r1")))
        ?.cursor;
      await turn.finish();
      const session = instance.sessions.session("s1");
      // Applied to the reply the attempt stored, once: answered, and one
      // continuation behind it.
      await vi.waitFor(async () =>
        expect(JSON.stringify(await session.getMessage("a1"))).toContain(
          "output-available"
        )
      );
      expect(before).toBe(2);
      await vi.waitFor(() => expect(turn.asked()).toBe(2));
      turn.restore();
    });
  });

  it("does not let a recovering attempt write over an answer that arrives after it stored the rebuilt reply", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const turn = await turnWaitingOnTab(instance, false);
      // As a recovering attempt is while the app's recovery hook runs: it
      // has stored the reply it rebuilt, with the call open, holds its own
      // copy, and will store that copy again when it returns.
      liveTurnsOf(instance.streams).delete("s1");
      const session = instance.sessions.session("s1");
      await session.upsertMessage({
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool-ask",
            toolCallId: "c1",
            state: "input-available",
            input: {}
          }
        ]
      } as never);
      expect(
        await answerTool(
          instance.deps,
          instance.lane,
          { kind: "result", toolCallId: "c1", output: { ok: true } },
          { autoContinue: true }
        )
      ).toBe(true);
      await turn.finish();
      // Applied to the reply the attempt stored last, and one continuation.
      await vi.waitFor(async () =>
        expect(JSON.stringify(await session.getMessage("a1"))).toContain(
          "output-available"
        )
      );
      await vi.waitFor(() => expect(turn.asked()).toBe(2));
      turn.restore();
    });
  });

  /** As after a stall cut the attempt: none runs and none streams. */
  function cutOff(instance: ChatTurnHostObject): void {
    liveTurnsOf(instance.streams).delete("s1");
    runningTurnsOf(instance.streams).delete("s1");
  }

  const answer = {
    kind: "result",
    toolCallId: "c1",
    output: { ok: true }
  } as const;
  /** The tab asked to continue with its answer. */
  const asked = { autoContinue: true };

  it("puts a tab's answer into a cut-off turn's stored chunks once: a second copy of it is not stored", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const turn = await turnWaitingOnTab(instance, false);
      cutOff(instance);
      const cursor = async () =>
        (await instance.streams.status(chatTurnStreamId("r1")))?.cursor;
      expect(
        await answerTool(instance.deps, instance.lane, answer, asked)
      ).toBe(true);
      expect(await cursor()).toBe(3);
      expect(
        await answerTool(instance.deps, instance.lane, answer, asked)
      ).toBe(false);
      expect(await cursor()).toBe(3);
      await turn.finish();
      turn.restore();
    });
  });

  it("puts the answer into the cut-off turn's chunks, not a turn queued behind it", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const turn = await turnWaitingOnTab(instance, false);
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        chatRequestWith("r2", "u2", "Next")
      );
      cutOff(instance);
      expect(
        await answerTool(instance.deps, instance.lane, answer, asked)
      ).toBe(true);
      expect(
        (await instance.streams.status(chatTurnStreamId("r1")))?.cursor
      ).toBe(3);
      // The queued turn has streamed nothing, and was given nothing.
      expect(
        (await instance.streams.status(chatTurnStreamId("r2")))?.cursor ?? 0
      ).toBe(0);
      await turn.finish();
      turn.restore();
    });
  });

  it("does not take an answer for a call in the part of the stream a recovery declined to keep", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(
      stub,
      async (instance: ChatTurnHostObject, state) => {
        await instance.lifecycle.start();
        const turn = await turnWaitingOnTab(instance, false);
        cutOff(instance);
        // The recovery's mark: the first two chunks (the call among them)
        // are not part of the reply it rebuilds.
        const sql = state.storage.sql;
        for (const { name } of sql
          .exec<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%task_runs%'"
          )
          .toArray()) {
          sql.exec(
            `UPDATE ${name} SET checkpoint = json_set(coalesce(checkpoint, '{}'), '$."chat:discarded"', 2) WHERE run_id = 'r1'`
          );
        }
        expect(await answerTool(instance.deps, instance.lane, answer)).toBe(
          false
        );
        expect(
          (await instance.streams.status(chatTurnStreamId("r1")))?.cursor
        ).toBe(2);
        await turn.finish();
        turn.restore();
      }
    );
  });

  it("does not give a cleared turn's answer to the turn that follows", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const turn = await turnWaitingOnTab(instance, false);
      await clearChat(instance.deps, instance.lane);
      await turn.finish();
      turn.restore();
      // The next turn, held open: it asked for nothing.
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      const respond = instance.host.respond;
      instance.host.respond = async () =>
        new ReadableStream<UIMessageChunk>({
          async start(controller) {
            controller.enqueue({ type: "start", messageId: "a2" });
            controller.enqueue({ type: "text-start", id: "t" });
            controller.enqueue({ type: "text-delta", id: "t", delta: "Hi" });
            await released;
            controller.close();
          }
        });
      const done = instance.nextResult();
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        chatRequestWith("r2", "u2", "Next")
      );
      await vi.waitFor(async () =>
        expect(
          (await instance.streams.status(chatTurnStreamId("r2")))?.cursor
        ).toBeGreaterThanOrEqual(3)
      );
      const before = (await instance.streams.status(chatTurnStreamId("r2")))
        ?.cursor;
      cutOff(instance);
      expect(await answerTool(instance.deps, instance.lane, answer)).toBe(
        false
      );
      expect(
        (await instance.streams.status(chatTurnStreamId("r2")))?.cursor
      ).toBe(before);
      release();
      await done;
      instance.host.respond = respond;
    });
  });

  it("leaves nothing open when the turn was given up before the answer came: its call is settled in the reply it kept", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const turn = await turnWaitingOnTab(instance, false);
      await cancelTurn(instance.deps, "r1");
      await turn.finish();
      turn.restore();
      const session = instance.sessions.session("s1");
      // The turn is over and its stream closed: the reply it kept holds
      // the call, settled (a call a tab declared stays open instead, and
      // takes its answer as any stored reply does).
      expect(await session.getMessage("a1")).toMatchObject({
        parts: [{ toolCallId: "c1", state: "output-error" }]
      });
      // An answer that comes now finds a settled call: it is refused, not
      // written anywhere, and no run is left open.
      expect(await answerTool(instance.deps, instance.lane, answer)).toBe(
        false
      );
      expect(
        instance.tasks.peekList({
          definition: instance.lane.definition,
          lane: instance.lane.lane,
          status: ["pending", "running"],
          results: false
        })
      ).toHaveLength(0);
    });
  });

  it("a tab whose socket closed while parked is dropped when another parks", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      let called!: () => void;
      const inRespond = new Promise<void>((resolve) => (called = resolve));
      const respond = instance.host.respond;
      instance.host.respond = async (call) => {
        called();
        await released;
        return respond(call);
      };
      const done = instance.nextResult();
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        chatRequest("r1", "Hi")
      );
      await inRespond;
      const closing = { id: "tab-c", readyState: 1, send: () => {} };
      await resumeChat(instance.deps, instance.lane, closing as never);
      closing.readyState = 3;
      await resumeChat(instance.deps, instance.lane, recordingTab("tab-d", []));
      expect([...parkedIn(instance.streams, "s1").keys()]).toEqual(["tab-d"]);
      release();
      await done;
      instance.host.respond = respond;
    });
  });

  it("a tool result that arrives while the reply streams joins it, and continues after it", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      let asked!: () => void;
      const toolAsked = new Promise<void>((resolve) => (asked = resolve));
      const respond = instance.host.respond;
      let first = true;
      instance.host.respond = async (call) => {
        if (!first) return respond(call);
        first = false;
        return new ReadableStream({
          async start(controller) {
            controller.enqueue({ type: "start", messageId: "a1" });
            controller.enqueue({
              type: "tool-input-available",
              toolCallId: "c1",
              toolName: "locate",
              input: {}
            });
            await released;
            controller.close();
          }
        });
      };
      const hooks = instance.host.hooks as {
        transformChunk?: (chunk: { type: string }) => unknown;
      };
      hooks.transformChunk = (chunk) => {
        if (chunk.type === "tool-input-available") asked();
        return chunk;
      };
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        chatRequest("r1", "Where?")
      );
      await toolAsked;
      const sent: Array<Record<string, unknown>> = [];
      instance.tabs.push(recordingTab("tab-watch", sent));
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        JSON.stringify({
          type: "cf_agent_tool_result",
          toolCallId: "c1",
          toolName: "locate",
          output: { city: "Lisbon" },
          autoContinue: true
        })
      );
      // Every tab is shown the call answered at once, in the reply as it
      // stands, before the reply ends.
      const updated = sent.find(
        (frame) => frame.type === "cf_agent_message_updated"
      );
      expect(JSON.stringify(updated)).toContain("Lisbon");
      expect(updated).toMatchObject({ message: { id: "a1" } });
      release();
      await instance.resultFor("r1");
      // The continuation ran after the reply, in lane order.
      while (instance.results.length < 2) await instance.nextResult();
      const continued = instance.calls[0];
      expect(continued?.trigger).toBe("tool-answer");
      const reply = JSON.stringify(
        (await instance.sessions.session("s1").getHistory()).find(
          (m) => m.id === "a1"
        )
      );
      expect(reply).toContain("output-available");
      expect(reply).toContain("Lisbon");
      instance.host.respond = respond;
      delete hooks.transformChunk;
    });
  });

  it("a server turn runs with the tools and body of the last client request", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const first = instance.resultFor("r1");
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        JSON.stringify({
          type: "cf_agent_use_chat_request",
          id: "r1",
          init: {
            method: "POST",
            body: JSON.stringify({
              messages: [{ id: "u1", role: "user", parts: [] }],
              clientTools: [{ name: "askUser" }],
              model: "m"
            })
          }
        })
      );
      await first;
      const { requestId } = await submitTurn(instance.deps, instance.lane, {
        trigger: "server"
      });
      await instance.resultFor(requestId);
      expect(instance.calls[1]).toMatchObject({
        trigger: "server",
        clientTools: [{ name: "askUser" }],
        body: { model: "m" }
      });
    });
  });

  it("a question queued behind a reply is stored after that reply (U1 A1 U2 A2)", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      // Each reply gets its own id from its run.
      instance.reply = [
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "Hello" },
        { type: "text-end", id: "t1" }
      ];
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      let called!: () => void;
      const inRespond = new Promise<void>((resolve) => (called = resolve));
      const respond = instance.host.respond;
      let first = true;
      instance.host.respond = async (call) => {
        if (first) {
          first = false;
          called();
          await released;
        }
        return respond(call);
      };
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        chatRequestWith("r1", "u1", "One")
      );
      await inRespond;
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        chatRequestWith("r2", "u2", "Two")
      );
      release();
      await instance.resultFor("r2");
      const ids = (await instance.sessions.session("s1").getHistory()).map(
        (m) => m.id
      );
      expect(ids).toEqual(["u1", "r1-reply", "u2", "r2-reply"]);
      instance.host.respond = respond;
    });
  });

  it("an answer to a call in an older reply is stored, and nothing continues", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const session = instance.sessions.session("s1");
      await session.appendMessage({
        id: "u1",
        role: "user",
        parts: []
      } as never);
      await session.appendMessage({
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool-ask",
            toolCallId: "c1",
            state: "input-available",
            input: {}
          }
        ]
      } as never);
      await session.appendMessage({
        id: "u2",
        role: "user",
        parts: []
      } as never);
      await session.appendMessage({
        id: "a2",
        role: "assistant",
        parts: [{ type: "text", text: "Latest" }]
      } as never);
      expect(
        await answerTool(
          instance.deps,
          instance.lane,
          { kind: "result", toolCallId: "c1", output: { ok: true } },
          { autoContinue: true }
        )
      ).toBe(true);
      expect(JSON.stringify(await session.getMessage("a1"))).toContain(
        "output-available"
      );
      expect(await session.getMessage("a2")).toMatchObject({
        parts: [{ type: "text", text: "Latest" }]
      });
      expect(
        instance.tasks.peekList({
          definition: instance.lane.definition,
          lane: instance.lane.lane,
          status: ["pending", "running"],
          results: false
        })
      ).toHaveLength(0);
    });
  });
  it("a tab parked on a tool answer that starts a turn is offered that turn's stream, with its probe id", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const session = instance.sessions.session("s1");
      await session.appendMessage({
        id: "u1",
        role: "user",
        parts: []
      } as never);
      await session.appendMessage({
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool-ask",
            toolCallId: "c1",
            state: "input-available",
            input: {}
          }
        ]
      } as never);
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      const sessionOf = instance.sessions.session.bind(instance.sessions);
      (instance.sessions as { session: typeof sessionOf }).session = (id) => {
        const handle = sessionOf(id);
        const leaf = handle.getLatestLeaf.bind(handle);
        handle.getLatestLeaf = async () => {
          await released;
          return leaf();
        };
        return handle;
      };
      const done = instance.nextResult();
      const sent: Array<Record<string, unknown>> = [];
      // The tab that answers is the one that asks to resume.
      const answering = recordingTab("tab-h", sent);
      const answered = answerTool(
        instance.deps,
        instance.lane,
        { kind: "result", toolCallId: "c1", output: { ok: true } },
        { autoContinue: true, connection: answering }
      );
      await resumeChat(instance.deps, instance.lane, answering, "p3");
      release();
      await answered;
      const result = await done;
      expect(sent[0]).toEqual({
        type: "cf_agent_stream_pending",
        probeId: "p3"
      });
      expect(sent[1]).toEqual({
        type: "cf_agent_stream_resuming",
        id: result.requestId,
        probeId: "p3"
      });
    });
  });

  it("a tab whose approval leaves another call of the step waiting keeps waiting, and is offered the continuation the last approval starts", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const session = instance.sessions.session("s1");
      await session.appendMessage({
        id: "u1",
        role: "user",
        parts: []
      } as never);
      await session.appendMessage({
        id: "a1",
        role: "assistant",
        parts: ["c1", "c2"].map((toolCallId) => ({
          type: "tool-ask",
          toolCallId,
          state: "approval-requested",
          input: {},
          approval: { id: `approval-${toolCallId}` }
        }))
      } as never);
      const sent: Array<Record<string, unknown>> = [];
      const answering = recordingTab("tab-s", sent);
      const approve = (toolCallId: string) =>
        answerTool(
          instance.deps,
          instance.lane,
          {
            kind: "approval",
            toolCallId,
            approved: true,
            approvalId: `approval-${toolCallId}`
          },
          { autoContinue: true, connection: answering }
        );
      // The first approval leaves c2 waiting: nothing continues yet, and
      // the tab is not told there is nothing to resume.
      expect(await approve("c1")).toBe(true);
      expect(instance.calls).toHaveLength(0);
      expect(sent).toEqual([]);
      // Asking to resume meanwhile, it is told to keep waiting.
      await resumeChat(instance.deps, instance.lane, answering, "p5");
      expect(sent).toEqual([
        { type: "cf_agent_stream_pending", probeId: "p5" }
      ]);
      // The second approval completes the step and starts the continuation,
      // which the tab is offered.
      const done = instance.nextResult();
      expect(await approve("c2")).toBe(true);
      const result = await done;
      expect(
        instance.calls.filter((c) => c.trigger === "tool-answer")
      ).toHaveLength(1);
      expect(sent.map((frame) => frame.type)).not.toContain(
        "cf_agent_stream_resume_none"
      );
      expect(sent[1]).toEqual({
        type: "cf_agent_stream_resuming",
        id: result.requestId,
        probeId: "p5"
      });
    });
  });

  /**
   * r1's model streams `chunks`, then waits for the returned release before
   * it ends; later calls answer with the fixture's reply. `seen` records the
   * type of every chunk the host's chunk hook is given.
   */

  async function streamThenHold(
    instance: ChatTurnHostObject,
    chunks: unknown[],
    seen: string[] = [],
    request = chatRequest("r1", "Hi")
  ) {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let reached!: () => void;
    const allSent = new Promise<void>((resolve) => (reached = resolve));
    const respond = instance.host.respond;
    let first = true;
    instance.host.respond = async (call) => {
      if (!first) return respond(call);
      first = false;
      return new ReadableStream({
        async start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk as never);
          await released;
          controller.enqueue({ type: "text-start", id: "tz" } as never);
          controller.enqueue({
            type: "text-delta",
            id: "tz",
            delta: " world"
          } as never);
          controller.enqueue({ type: "text-end", id: "tz" } as never);
          controller.close();
        }
      });
    };
    let count = 0;
    (instance.host.hooks as { transformChunk?: unknown }).transformChunk =
      (chunk: { type: string }) => {
        seen.push(chunk.type);
        if (++count === chunks.length) reached();
        return chunk;
      };
    await chatDispatch(instance.deps, instance.lane, tab, request);
    await allSent;
    return release;
  }

  function toolResult(toolCallId: string, autoContinue = true) {
    return JSON.stringify({
      type: "cf_agent_tool_result",
      toolCallId,
      toolName: "ask",
      output: { ok: toolCallId },
      autoContinue
    });
  }

  it("a request whose last question the chat removed runs from the transcript it holds, not from that question", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      // The chat holds only the reply: its question was removed (a message
      // limit). The reply's client tool call has its answer.
      const session = instance.sessions.session("s1");
      await session.appendMessage({
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool-locate",
            toolCallId: "c1",
            state: "output-available",
            input: {},
            output: { city: "Lisbon" }
          }
        ]
      } as never);
      // The tab still shows the question and sends its list to continue.
      await chatDispatch(
        instance.deps,
        { ...instance.lane, trims: true },
        tab,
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
                  parts: [{ type: "text", text: "Where?" }]
                },
                await session.getMessage("a1")
              ]
            })
          }
        })
      );
      // The turn completed: it did not fail on a transcript it could not
      // read.
      expect(await instance.resultFor("r1")).toMatchObject({
        status: "completed"
      });
      // The removed question is not back, and the model was given the
      // reply with the tool's result in it.
      expect(await session.getMessage("u1")).toBeNull();
      const call = instance.calls.at(-1);
      expect(
        call?.transcript.find((message) => message.id === "a1")?.parts
      ).toEqual([
        expect.objectContaining({
          toolCallId: "c1",
          state: "output-available",
          output: { city: "Lisbon" }
        })
      ]);
    });
  });

  it("a host with no message limit stores a message a tab lists before one the chat holds, for its own reconciliation", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const session = instance.sessions.session("s1");
      await session.appendMessage({
        id: "a1",
        role: "assistant",
        parts: [{ type: "text", text: "Lisbon" }]
      } as never);
      // The tab lists a message the chat does not hold under that id (its
      // own copy of an older one, say), then one it holds, then a question.
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        JSON.stringify({
          type: "cf_agent_use_chat_request",
          id: "r1",
          init: {
            method: "POST",
            body: JSON.stringify({
              messages: [
                {
                  id: "copy-1",
                  role: "user",
                  parts: [{ type: "text", text: "Where?" }]
                },
                await session.getMessage("a1"),
                {
                  id: "u2",
                  role: "user",
                  parts: [{ type: "text", text: "And then?" }]
                }
              ]
            })
          }
        })
      );
      expect(await instance.resultFor("r1")).toMatchObject({
        status: "completed"
      });
      // Nothing says the chat removed it: it is stored, as before.
      expect(await session.getMessage("copy-1")).not.toBeNull();
    });
  });

  it("a reply a queued request sends back does not overwrite the finished one", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const release = await streamThenHold(instance, [
        { type: "start", messageId: "a1" },
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "Hello" },
        { type: "text-end", id: "t1" }
      ]);
      // The tab's list holds the reply as it had streamed so far.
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
              messages: [
                {
                  id: "u1",
                  role: "user",
                  parts: [{ type: "text", text: "Hi" }]
                },
                {
                  id: "a1",
                  role: "assistant",
                  parts: [{ type: "text", text: "Hello" }]
                },
                {
                  id: "u2",
                  role: "user",
                  parts: [{ type: "text", text: "Two" }]
                }
              ]
            })
          }
        })
      );
      release();
      await instance.resultFor("r2");
      const reply = await instance.sessions.session("s1").getMessage("a1");
      expect(JSON.stringify(reply)).toContain(" world");
    });
  });

  it("a live tool answer's continuation never extends a question queued meanwhile: the chat moved on, so it is dropped", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const release = await streamThenHold(instance, [
        { type: "start", messageId: "a1" },
        {
          type: "tool-input-available",
          toolCallId: "c1",
          toolName: "ask",
          input: {}
        }
      ]);
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        chatRequestWith("r2", "u2", "Two")
      );
      await chatDispatch(instance.deps, instance.lane, tab, toolResult("c1"));
      release();
      while (instance.results.length < 3) await instance.nextResult();
      // The queued question was answered after a1, so the continuation has
      // nothing to answer (as the release drops it): it calls no model and
      // writes into no reply.
      expect(
        instance.calls.find((c) => c.trigger === "tool-answer")
      ).toBeUndefined();
      expect(
        instance.events
          .filter((e) => e.type === "chat:continuation:dropped")
          .map((e) => e.payload.reason)
      ).toEqual(["moved_on"]);
    });
  });

  it("a tab's stop gives the turn's signal no reason text of the module's own: what reads it reports a plain abort", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      let signal: AbortSignal | undefined;
      let asked!: () => void;
      const inRespond = new Promise<void>((resolve) => (asked = resolve));
      instance.host.respond = async (call) => {
        signal = call.signal;
        asked();
        return new ReadableStream({
          start(controller) {
            call.signal.addEventListener("abort", () => controller.close());
          }
        });
      };
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        chatRequest("r1", "Hi")
      );
      await inRespond;
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        JSON.stringify({ type: "cf_agent_chat_request_cancel", id: "r1" })
      );
      // An agent tool the turn was running names this in its run's error
      // ("The operation was aborted" when there is none).
      const stopped = signal as AbortSignal;
      expect(stopped.aborted).toBe(true);
      expect((stopped.reason as { reason?: string }).reason).toBeUndefined();
    });
  });

  it("an answer that changes nothing sends its tab no frame: a call the chat settled when it moved on", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const session = instance.sessions.session("s1");
      await session.appendMessage({
        id: "u1",
        role: "user",
        parts: [{ type: "text", text: "Where am I?" }]
      } as never);
      // The call was settled when the next question came; its late answer
      // finds nothing to answer.
      await session.appendMessage({
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool-locate",
            toolCallId: "c1",
            state: "output-error",
            input: {},
            errorText: "interrupted"
          }
        ]
      } as never);
      const sent: Array<Record<string, unknown>> = [];
      const late = recordingTab("tab-late", sent);
      instance.tabs.push(late);
      await chatDispatch(
        instance.deps,
        instance.lane,
        late,
        JSON.stringify({
          type: "cf_agent_tool_result",
          toolCallId: "c1",
          toolName: "locate",
          output: { city: "Lisbon" },
          autoContinue: true
        })
      );
      expect(sent).toEqual([]);
      // And it is not left waiting for a stream: a later turn offers it none.
      expect(parkedIn(instance.streams, "s1").size).toBe(0);
    });
  });

  it("a stopped request that had not started keeps its question", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const release = await streamThenHold(instance, [
        { type: "start", messageId: "a1" }
      ]);
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        chatRequestWith("r2", "u2", "Two")
      );
      const firstContext = await instance.sessions
        .session("s1")
        .internal_config(CHAT_REQUEST_CONTEXT_KEY);
      await cancelTurn(instance.deps, "r2");
      release();
      expect(await instance.resultFor("r2")).toMatchObject({
        status: "aborted"
      });
      const ids = (await instance.sessions.session("s1").getHistory()).map(
        (m) => m.id
      );
      // In lane order: the reply it waited behind comes first.
      expect(ids).toEqual(["u1", "a1", "u2"]);
      // It never ran: the stored context is still the first request's.
      expect(
        await instance.sessions
          .session("s1")
          .internal_config(CHAT_REQUEST_CONTEXT_KEY)
      ).toBe(firstContext);
    });
  });

  it("a stopped server turn that had not started stores nothing", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const release = await streamThenHold(instance, [
        { type: "start", messageId: "a1" }
      ]);
      await submitTurn(
        instance.deps,
        instance.lane,
        {
          trigger: "server",
          messages: [
            { id: "s2", role: "user", parts: [{ type: "text", text: "Two" }] }
          ]
        },
        { requestId: "r2" }
      );
      await cancelTurn(instance.deps, "r2");
      release();
      expect(await instance.resultFor("r2")).toMatchObject({
        status: "aborted"
      });
      const ids = (await instance.sessions.session("s1").getHistory()).map(
        (m) => m.id
      );
      expect(ids).toEqual(["u1", "a1"]);
    });
  });

  it("answers to a live batch start one continuation, after the last, and pass the chunk hook", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const seen: string[] = [];
      const release = await streamThenHold(
        instance,
        [
          { type: "start", messageId: "a1" },
          {
            type: "tool-input-available",
            toolCallId: "c1",
            toolName: "ask",
            input: {}
          },
          {
            type: "tool-input-available",
            toolCallId: "c2",
            toolName: "ask",
            input: {}
          }
        ],
        seen
      );
      await chatDispatch(instance.deps, instance.lane, tab, toolResult("c1"));
      expect(
        instance.tasks.peekList({
          definition: instance.lane.definition,
          lane: instance.lane.lane,
          status: ["pending"],
          results: false
        })
      ).toHaveLength(0);
      await chatDispatch(instance.deps, instance.lane, tab, toolResult("c2"));
      release();
      while (instance.results.length < 2) await instance.nextResult();
      expect(
        instance.calls.filter((c) => c.trigger === "tool-answer")
      ).toHaveLength(1);
      expect(seen.filter((t) => t === "tool-output-available")).toHaveLength(2);
    });
  });

  it("a turn's chunks are written in batches, and a replay flushes them first", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const release = await streamThenHold(instance, [
        { type: "start", messageId: "a1" },
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "a" },
        { type: "text-delta", id: "t1", delta: "b" },
        { type: "text-delta", id: "t1", delta: "c" }
      ]);
      // Five chunks streamed: they wait in the batch, not one row each.
      const stop = new AbortController();
      let written = 0;
      try {
        for await (const batch of instance.streams.readBatches(
          chatTurnStreamId("r1"),
          { signal: stop.signal, onUpToDate: () => stop.abort() }
        )) {
          written += batch.length;
          if (stop.signal.aborted) break;
        }
      } catch (error) {
        if (!stop.signal.aborted) throw error;
      }
      expect(written).toBeLessThan(5);
      const sent: Array<Record<string, unknown>> = [];
      // The tab was offered the stream, as a resume request does.
      offeredIn(instance.streams).set("tab-r", "r1");
      await replayTurn(instance.deps, recordingTab("tab-r", sent), "r1");
      // Every chunk, then the replay's end for a live stream.
      expect(
        sent.filter((frame) => frame.replayComplete !== true)
      ).toHaveLength(5);
      expect(sent.at(-1)).toMatchObject({ replayComplete: true });
      release();
      await instance.resultFor("r1");
    });
  });

  it("offers a stream to a tab once and replays it to that tab once, however often the tab asks or acknowledges", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const release = await streamThenHold(instance, [
        { type: "start", messageId: "a1" },
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "a" }
      ]);
      const sent: Array<Record<string, unknown>> = [];
      const tab = recordingTab("tab-twice", sent);
      // The tab asks to resume, and asks again before it has answered.
      await resumeChat(instance.deps, instance.lane, tab);
      await resumeChat(instance.deps, instance.lane, tab);
      expect(
        sent.filter((frame) => frame.type === "cf_agent_stream_resuming")
      ).toHaveLength(1);
      // It acknowledges the offer twice (a client that was sent two would).
      await replayTurn(instance.deps, tab, "r1");
      await replayTurn(instance.deps, tab, "r1");
      expect(
        sent.filter((frame) => frame.replayComplete === true)
      ).toHaveLength(1);
      // A chat that mounts again on the same socket probes: it is a new
      // reader, offered the stream and replayed it from the start.
      await resumeChat(instance.deps, instance.lane, tab, "probe-2");
      expect(sent.at(-1)).toMatchObject({
        type: "cf_agent_stream_resuming",
        probeId: "probe-2"
      });
      await replayTurn(instance.deps, tab, "r1");
      expect(
        sent.filter((frame) => frame.replayComplete === true)
      ).toHaveLength(2);
      release();
      await instance.resultFor("r1");
      // And once more after the turn ended: its end went to the tabs live,
      // so this acknowledgement sends no second end.
      const before = sent.length;
      await replayTurn(instance.deps, tab, "r1");
      expect(sent.slice(before)).toEqual([]);
    });
  });

  it("a batch asked to continue by one answer continues when an answer that did not ask finishes it", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const release = await streamThenHold(instance, [
        { type: "start", messageId: "a1" },
        {
          type: "tool-input-available",
          toolCallId: "c1",
          toolName: "ask",
          input: {}
        },
        {
          type: "tool-input-available",
          toolCallId: "c2",
          toolName: "ask",
          input: {}
        }
      ]);
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        toolResult("c1", true)
      );
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        toolResult("c2", false)
      );
      release();
      while (instance.results.length < 2) await instance.nextResult();
      expect(
        instance.calls.filter((c) => c.trigger === "tool-answer")
      ).toHaveLength(1);
    });
  });

  it("a new question that overtakes a tool batch drops the batch's stored request to continue", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const release = await streamThenHold(instance, [
        { type: "start", messageId: "a1" },
        {
          type: "tool-input-available",
          toolCallId: "c1",
          toolName: "ask",
          input: {}
        },
        {
          type: "tool-input-available",
          toolCallId: "c2",
          toolName: "ask",
          input: {}
        }
      ]);
      // One answer asks to continue; its sibling is never answered.
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        toolResult("c1", true)
      );
      release();
      await instance.nextResult();
      expect(instance.deps.kv.get("cf:chat:continue-requests")).toEqual(["a1"]);
      continueRequestsOf(instance.deps).add("reply-of-another-session");
      // The user asks something else: the turn settles the open call.
      const done = instance.nextResult();
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        chatRequest("r2", "Never mind")
      );
      expect(await done).toMatchObject({ requestId: "r2" });
      // Nothing of this chat is left to continue, in memory or in
      // storage. A request for a reply of another session of the host
      // (this transcript does not hold it) is not this turn's to drop.
      expect(instance.deps.kv.get("cf:chat:continue-requests")).toEqual([
        "reply-of-another-session"
      ]);
    });
  });

  it("a batch asked to continue continues when a server tool's output finishes it", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      let asked!: () => void;
      const bothAsked = new Promise<void>((resolve) => (asked = resolve));
      const respond = instance.host.respond;
      let first = true;
      instance.host.respond = async (call) => {
        if (!first) return respond(call);
        first = false;
        return new ReadableStream({
          async start(controller) {
            controller.enqueue({ type: "start", messageId: "a1" });
            controller.enqueue({
              type: "tool-input-available",
              toolCallId: "c1",
              toolName: "ask",
              input: {}
            });
            controller.enqueue({
              type: "tool-input-available",
              toolCallId: "s1",
              toolName: "lookup",
              input: {}
            });
            await released;
            // The server tool finishes after the tab answered.
            controller.enqueue({
              type: "tool-output-available",
              toolCallId: "s1",
              output: 1
            });
            controller.close();
          }
        });
      };
      let count = 0;
      (instance.host.hooks as { transformChunk?: unknown }).transformChunk =
        (chunk: { type: string }) => {
          if (chunk.type === "tool-input-available" && ++count === 2) asked();
          return chunk;
        };
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        chatRequest("r1", "Hi")
      );
      await bothAsked;
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        toolResult("c1", true)
      );
      release();
      while (instance.results.length < 2) await instance.nextResult();
      expect(
        instance.calls.filter((c) => c.trigger === "tool-answer")
      ).toHaveLength(1);
      instance.host.respond = respond;
    });
  });

  it("a tab's answer to a live call is written before it is acted on", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const release = await streamThenHold(instance, [
        { type: "start", messageId: "a1" },
        {
          type: "tool-input-available",
          toolCallId: "c1",
          toolName: "ask",
          input: {}
        }
      ]);
      await chatDispatch(instance.deps, instance.lane, tab, toolResult("c1"));
      // Read the stored chunks without flushing: a reset now keeps them.
      const stop = new AbortController();
      const types: string[] = [];
      try {
        for await (const batch of instance.streams.readBatches(
          chatTurnStreamId("r1"),
          { signal: stop.signal, onUpToDate: () => stop.abort() }
        )) {
          for (const item of batch)
            types.push((item.chunk as { type: string }).type);
          if (stop.signal.aborted) break;
        }
      } catch (error) {
        if (!stop.signal.aborted) throw error;
      }
      expect(types).toContain("tool-output-available");
      release();
      while (instance.results.length < 2) await instance.nextResult();
    });
  });

  it("of two waiting requests, a stopped later one keeps its question after the earlier one's reply", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      instance.reply = [
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "Hello" },
        { type: "text-end", id: "t1" }
      ];
      const release = await streamThenHold(instance, [
        { type: "start", messageId: "a1" }
      ]);
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        chatRequestWith("r2", "u2", "Two")
      );
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        chatRequestWith("r3", "u3", "Three")
      );
      await cancelTurn(instance.deps, "r3");
      // The stop is kept on the run itself, which survives a reset.
      expect(instance.tasks.peek("r3")?.metadata).toMatchObject({
        chat: { stopped: true }
      });
      release();
      expect(await instance.resultFor("r3")).toMatchObject({
        status: "aborted"
      });
      const ids = (await instance.sessions.session("s1").getHistory()).map(
        (m) => m.id
      );
      expect(ids).toEqual(["u1", "a1", "u2", "r2-reply", "u3"]);
      // r3 never called the model (r1's call is the held fake's).
      expect(instance.calls.map((c) => c.requestId)).toEqual(["r2"]);
    });
  });

  it("a denied server tool counts as answered for the batch's continuation", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      let asked!: () => void;
      const bothAsked = new Promise<void>((resolve) => (asked = resolve));
      const respond = instance.host.respond;
      let first = true;
      instance.host.respond = async (call) => {
        if (!first) return respond(call);
        first = false;
        return new ReadableStream({
          async start(controller) {
            controller.enqueue({ type: "start", messageId: "a1" });
            controller.enqueue({
              type: "tool-input-available",
              toolCallId: "c1",
              toolName: "ask",
              input: {}
            });
            controller.enqueue({
              type: "tool-input-available",
              toolCallId: "s1",
              toolName: "lookup",
              input: {}
            });
            await released;
            controller.enqueue({
              type: "tool-output-denied",
              toolCallId: "s1"
            });
            controller.close();
          }
        });
      };
      let count = 0;
      (instance.host.hooks as { transformChunk?: unknown }).transformChunk =
        (chunk: { type: string }) => {
          if (chunk.type === "tool-input-available" && ++count === 2) asked();
          return chunk;
        };
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        chatRequest("r1", "Hi")
      );
      await bothAsked;
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        toolResult("c1", true)
      );
      release();
      while (instance.results.length < 2) await instance.nextResult();
      expect(
        instance.calls.filter((c) => c.trigger === "tool-answer")
      ).toHaveLength(1);
      instance.host.respond = respond;
    });
  });

  it("an answer for a call of a turn that was stopped and has not ended yet lands on the stored reply", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      // The model's stream ignores the stop until the test releases it: the
      // stopped turn is still there when the answer arrives.
      const release = await streamThenHold(
        instance,
        [
          { type: "start", messageId: "a1" },
          {
            type: "tool-input-available",
            toolCallId: "c1",
            toolName: "ask",
            input: {}
          }
        ],
        [],
        // The tab declares the tool: its call waits for the tab's answer.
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
                  parts: [{ type: "text", text: "Hi" }]
                }
              ],
              clientTools: [{ name: "ask" }]
            })
          }
        })
      );
      const stopped = instance.nextResult();
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        JSON.stringify({ type: "cf_agent_chat_request_cancel", id: "r1" })
      );
      const answered = chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        toolResult("c1", false)
      );
      release();
      await answered;
      expect(await stopped).toMatchObject({ requestId: "r1" });
      // The reply the stopped turn kept holds the call, with its answer.
      const history = await instance.sessions.session("s1").getHistory();
      const call = history
        .flatMap((message) => message.parts)
        .find((part) => (part as { toolCallId?: string }).toolCallId === "c1");
      expect(call).toMatchObject({ state: "output-available" });
    });
  });

  it("an approval that arrives while the reply that asked for it still streams is applied once the reply is stored", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const release = await streamThenHold(instance, [
        { type: "start", messageId: "a1" },
        {
          type: "tool-input-available",
          toolCallId: "c1",
          toolName: "del",
          input: {}
        },
        { type: "tool-approval-request", toolCallId: "c1", approvalId: "ap1" }
      ]);
      const asked = instance.nextResult();
      // The tab decides while the reply is still streaming.
      const decided = chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        JSON.stringify({
          type: "cf_agent_tool_approval",
          toolCallId: "c1",
          approved: true,
          autoContinue: false
        })
      );
      // The decision is taken at once: the tab's frame does not wait for
      // the reply to end.
      expect(await decided).toBe(true);
      release();
      await asked;
      await vi.waitFor(async () => {
        const history = await instance.sessions.session("s1").getHistory();
        const call = history
          .flatMap((message) => message.parts)
          .find(
            (part) => (part as { toolCallId?: string }).toolCallId === "c1"
          );
        expect(call).toMatchObject({
          state: "approval-responded",
          approval: { id: "ap1", approved: true }
        });
      });
    });
  });

  it("keeps the first tab's decision when a second tab decides while the reply that asked still streams", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const release = await streamThenHold(instance, [
        { type: "start", messageId: "a1" },
        {
          type: "tool-input-available",
          toolCallId: "c1",
          toolName: "del",
          input: {}
        },
        { type: "tool-approval-request", toolCallId: "c1", approvalId: "ap1" }
      ]);
      const asked = instance.nextResult();
      const decide = (approved: boolean) =>
        chatDispatch(
          instance.deps,
          instance.lane,
          tab,
          JSON.stringify({
            type: "cf_agent_tool_approval",
            toolCallId: "c1",
            approved,
            autoContinue: false
          })
        );
      await decide(false);
      // Another tab, the other way: the call's first decision is the one.
      await decide(true);
      release();
      await asked;
      await vi.waitFor(async () => {
        const history = await instance.sessions.session("s1").getHistory();
        const call = history
          .flatMap((message) => message.parts)
          .find(
            (part) => (part as { toolCallId?: string }).toolCallId === "c1"
          );
        expect(call).toMatchObject({
          approval: { id: "ap1", approved: false }
        });
      });
    });
  });

  it("an approval that asks to continue, taken while the reply still streams, continues the reply once it is stored", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const release = await streamThenHold(instance, [
        { type: "start", messageId: "a1" },
        {
          type: "tool-input-available",
          toolCallId: "c1",
          toolName: "del",
          input: {}
        },
        { type: "tool-approval-request", toolCallId: "c1", approvalId: "ap1" }
      ]);
      const asked = instance.nextResult();
      // The tab decides while the reply is still streaming.
      const sent: Array<Record<string, unknown>> = [];
      const approving = recordingTab("tab-a", sent);
      const decided = chatDispatch(
        instance.deps,
        instance.lane,
        approving,
        JSON.stringify({
          type: "cf_agent_tool_approval",
          toolCallId: "c1",
          approved: true,
          autoContinue: true
        })
      );
      // The decision is taken at once: the tab's frame does not wait for
      // the reply to end.
      expect(await decided).toBe(true);
      release();
      await asked;
      await vi.waitFor(async () => {
        const history = await instance.sessions.session("s1").getHistory();
        const call = history
          .flatMap((message) => message.parts)
          .find(
            (part) => (part as { toolCallId?: string }).toolCallId === "c1"
          );
        expect(call).toMatchObject({
          state: "approval-responded",
          approval: { id: "ap1", approved: true }
        });
      });
      // And its continuation runs, once.
      await vi.waitFor(() =>
        expect(
          instance.calls.filter((call) => call.trigger === "tool-answer")
        ).toHaveLength(1)
      );
      // The tab that approved waits for that continuation as after any
      // answer: it is offered its stream (told at the first reply's end
      // that nothing streams, it would otherwise be left out).
      await vi.waitFor(() =>
        expect(
          sent.filter((frame) => frame.type === "cf_agent_stream_resuming")
        ).toHaveLength(1)
      );
    });
  });

  it("a stop drops what earlier answers asked to continue", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const release = await streamThenHold(
        instance,
        [
          { type: "start", messageId: "a1" },
          {
            type: "tool-input-available",
            toolCallId: "c1",
            toolName: "ask",
            input: {}
          },
          {
            type: "tool-input-available",
            toolCallId: "c2",
            toolName: "ask",
            input: {}
          }
        ],
        [],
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
                  parts: [{ type: "text", text: "Hi" }]
                }
              ],
              clientTools: [{ name: "ask" }]
            })
          }
        })
      );
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        toolResult("c1", true)
      );
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        JSON.stringify({ type: "cf_agent_chat_request_cancel", id: "r1" })
      );
      release();
      await instance.resultFor("r1");
      // The last answer, after the stop, asks for nothing.
      await answerTool(instance.deps, instance.lane, {
        kind: "result",
        toolCallId: "c2",
        output: { ok: "c2" }
      });
      expect(
        instance.calls.filter((c) => c.trigger === "tool-answer")
      ).toHaveLength(0);
      expect(
        instance.tasks.peekList({
          definition: instance.lane.definition,
          lane: instance.lane.lane,
          status: ["pending", "running"],
          results: false
        })
      ).toHaveLength(0);
    });
  });

  it("a queued turn stopped before a reset ends aborted when reclaimed, storing its question and calling nothing", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const release = await streamThenHold(instance, [
        { type: "start", messageId: "a1" }
      ]);
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        chatRequestWith("r2", "u2", "Two")
      );
      await cancelTurn(instance.deps, "r2");
      // After a reset, the reclaimed run's first attempt starts.
      const input = instance.tasks.inputOf("r2");
      const settled = await chatTurnDefinition(instance.deps, instance.host, {
        name: instance.lane.definition
      })(
        input as never,
        {
          id: "r2",
          attempt: 1,
          checkpoint: { get: () => undefined, set: () => {} },
          createdAt: 0,
          sleep: async () => {},
          signal: new AbortController().signal,
          local: undefined,
          interrupted: null,
          do: async (_name: string, fn: () => unknown) => fn()
        } as never
      );
      expect(settled).toBeInstanceOf(TaskSettlement);
      expect(instance.calls.map((c) => c.requestId)).not.toContain("r2");
      expect(
        await instance.sessions.session("s1").getMessage("u2")
      ).not.toBeNull();
      release();
      await instance.resultFor("r1");
    });
  });

  it("a server tool's call is written before the tool runs, so a reset while it runs keeps it", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      // The tool runs (the model stream waits) after its input arrived.
      const release = await streamThenHold(instance, [
        { type: "start", messageId: "a1" },
        { type: "tool-input-start", toolCallId: "s1", toolName: "lookup" },
        { type: "tool-input-delta", toolCallId: "s1", inputTextDelta: "{}" },
        {
          type: "tool-input-available",
          toolCallId: "s1",
          toolName: "lookup",
          input: {}
        }
      ]);
      // What a reset now would find: the stored chunks, nothing flushed.
      const stop = new AbortController();
      const types: string[] = [];
      try {
        for await (const batch of instance.streams.readBatches(
          chatTurnStreamId("r1"),
          { signal: stop.signal, onUpToDate: () => stop.abort() }
        )) {
          for (const item of batch)
            types.push((item.chunk as { type: string }).type);
          if (stop.signal.aborted) break;
        }
      } catch (error) {
        if (!stop.signal.aborted) throw error;
      }
      expect(types).toContain("tool-input-available");
      release();
      await instance.resultFor("r1");
    });
  });

  it("a finished step is written before the model is called again", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const release = await streamThenHold(instance, [
        { type: "start", messageId: "a1" },
        { type: "start-step" },
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "Step one" },
        { type: "text-end", id: "t1" },
        { type: "finish-step" }
      ]);
      const stop = new AbortController();
      const types: string[] = [];
      try {
        for await (const batch of instance.streams.readBatches(
          chatTurnStreamId("r1"),
          { signal: stop.signal, onUpToDate: () => stop.abort() }
        )) {
          for (const item of batch)
            types.push((item.chunk as { type: string }).type);
          if (stop.signal.aborted) break;
        }
      } catch (error) {
        if (!stop.signal.aborted) throw error;
      }
      expect(types).toContain("text-delta");
      expect(types).toContain("finish-step");
      release();
      await instance.resultFor("r1");
    });
  });

  it("under latest, a message that arrives while one waits skips the waiting turn and answers both", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      // The first turn runs until the test lets it end.
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      let running!: () => void;
      const started = new Promise<void>((resolve) => (running = resolve));
      const respond = instance.host.respond;
      let first = true;
      instance.host.respond = async (call) => {
        if (first) {
          first = false;
          running();
          await released;
        }
        return respond(call);
      };
      const lane = { ...instance.lane, arrival: "latest" as const };
      const one = instance.resultFor("r1");
      await chatDispatch(instance.deps, lane, tab, chatRequest("r1", "one"));
      await started;
      await chatDispatch(
        instance.deps,
        lane,
        tab,
        chatRequestWith("r2", "u2", "two")
      );
      await chatDispatch(
        instance.deps,
        lane,
        tab,
        chatRequestWith("r3", "u3", "three")
      );
      release();
      await one;
      expect(await instance.resultFor("r3")).toMatchObject({
        status: "completed"
      });
      // r2 never called the model; r3's call saw both questions.
      expect(instance.calls.map((c) => c.requestId)).toEqual(["r1", "r3"]);
      const last = instance.calls[1].messages.map((m) => m.id);
      expect(last).toContain("u2");
      expect(last).toContain("u3");
      instance.host.respond = respond;
    });
  });

  /** Start r1 and hold it in respond until the returned release is called. */

  async function holdFirstTurn(instance: ChatTurnHostObject, lane: ChatLane) {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let running!: () => void;
    const started = new Promise<void>((resolve) => (running = resolve));
    const respond = instance.host.respond;
    let first = true;
    instance.host.respond = async (call) => {
      if (first) {
        first = false;
        running();
        await released;
      }
      return respond(call);
    };
    const one = instance.resultFor("r1");
    await chatDispatch(instance.deps, lane, tab, chatRequest("r1", "one"));
    await started;
    return async () => {
      release();
      await one;
    };
  }

  function regenerateRequest(id: string) {
    return JSON.stringify({
      type: "cf_agent_use_chat_request",
      id,
      init: {
        method: "POST",
        body: JSON.stringify({
          trigger: "regenerate-message",
          messages: [
            { id: "u1", role: "user", parts: [{ type: "text", text: "one" }] }
          ]
        })
      }
    });
  }

  it("under drop, a message that arrives while a turn runs is not started, and the tab is told", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const sent: Array<Record<string, unknown>> = [];
      const other: Array<Record<string, unknown>> = [];
      const sender = recordingTab("tab-x", sent);
      const deps = {
        ...instance.deps,
        webSockets: {
          getConnections: () => [sender, recordingTab("tab-y", other)]
        } as never
      };
      const lane = { ...instance.lane, arrival: "drop" as const };
      const finish = await holdFirstTurn(instance, lane);
      await chatDispatch(
        deps,
        lane,
        sender,
        chatRequestWith("r2", "u2", "two")
      );
      await finish();
      expect(instance.calls.map((c) => c.requestId)).toEqual(["r1"]);
      expect(await instance.sessions.session("s1").getMessage("u2")).toBeNull();
      // The tab that sent it is told; another tab never saw it.
      expect(sent).toContainEqual(
        expect.objectContaining({ id: "r2", done: true, outcome: "skipped" })
      );
      expect(other.filter((frame) => frame.id === "r2")).toEqual([]);
      // It is sent the stored list back, which takes the dropped message
      // out of its own.
      const list = sent.find(
        (frame) => frame.type === "cf_agent_chat_messages"
      );
      expect(list).toBeDefined();
      expect(JSON.stringify(list)).not.toContain('"u2"');
    });
  });

  it("under merge, the queued questions are joined into one message that one turn answers", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const lane = { ...instance.lane, arrival: "merge" as const };
      const finish = await holdFirstTurn(instance, lane);
      await chatDispatch(
        instance.deps,
        lane,
        tab,
        chatRequestWith("r2", "u2", "two")
      );
      await chatDispatch(
        instance.deps,
        lane,
        tab,
        chatRequestWith("r3", "u3", "three")
      );
      await finish();
      await instance.resultFor("r3");
      expect(instance.calls.map((c) => c.requestId)).toEqual(["r1", "r3"]);
      const history = await instance.sessions.session("s1").getHistory();
      expect(history.map((m) => m.id)).not.toContain("u2");
      const merged = history.find((m) => m.id === "u3");
      expect(JSON.stringify(merged?.parts)).toContain("two\\n\\nthree");
    });
  });

  it("under merge, a host that keeps each question stores them as messages of their own, answered by one turn", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const lane = {
        ...instance.lane,
        arrival: "merge" as const,
        merged: "each" as const
      };
      const finish = await holdFirstTurn(instance, lane);
      await chatDispatch(
        instance.deps,
        lane,
        tab,
        chatRequestWith("r2", "u2", "two")
      );
      await chatDispatch(
        instance.deps,
        lane,
        tab,
        chatRequestWith("r3", "u3", "three")
      );
      await finish();
      await instance.resultFor("r3");
      // One turn for the two questions that arrived while the first ran.
      expect(instance.calls.map((c) => c.requestId)).toEqual(["r1", "r3"]);
      const users = (await instance.sessions.session("s1").getHistory()).filter(
        (m) => m.role === "user"
      );
      expect(users.map((m) => m.id)).toEqual(["u1", "u2", "u3"]);
      expect(users.map((m) => m.parts)).toEqual([
        [{ type: "text", text: "one" }],
        [{ type: "text", text: "two" }],
        [{ type: "text", text: "three" }]
      ]);
      // The turn's model call sees both.
      expect(instance.calls[1].messages.map((m) => m.id)).toEqual(
        expect.arrayContaining(["u2", "u3"])
      );
    });
  });

  it("under merge, a question the transcript already holds is not joined into the new one", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const lane = { ...instance.lane, arrival: "merge" as const };
      const finish = await holdFirstTurn(instance, lane);
      // Each request carries the tab's whole list. Its copy of the first
      // question is not the stored one byte for byte.
      const [first] = await instance.sessions.session("s1").getHistory();
      const firstText = JSON.stringify(first.parts);
      const request = (id: string, ...asked: [string, string][]) =>
        JSON.stringify({
          type: "cf_agent_use_chat_request",
          id,
          init: {
            method: "POST",
            body: JSON.stringify({
              messages: [
                { ...first, metadata: { seenByTab: true } },
                ...asked.map(([messageId, text]) => ({
                  id: messageId,
                  role: "user",
                  parts: [{ type: "text", text }]
                }))
              ]
            })
          }
        });
      await chatDispatch(
        instance.deps,
        lane,
        tab,
        request("r2", ["u2", "two"])
      );
      await chatDispatch(
        instance.deps,
        lane,
        tab,
        request("r3", ["u2", "two"], ["u3", "three"])
      );
      await finish();
      await instance.resultFor("r3");
      const history = await instance.sessions.session("s1").getHistory();
      expect(history.filter((m) => m.role === "user").map((m) => m.id)).toEqual(
        [first.id, "u3"]
      );
      expect(
        JSON.stringify(history.find((m) => m.id === first.id)?.parts)
      ).toBe(firstText);
      expect(history.find((m) => m.id === "u3")?.parts).toEqual([
        { type: "text", text: "two\n\nthree" }
      ]);
    });
  });

  it("under debounce, a burst of messages is answered by its last turn", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const lane = { ...instance.lane, arrival: { debounceMs: 1 } };
      const finish = await holdFirstTurn(instance, lane);
      await chatDispatch(
        instance.deps,
        lane,
        tab,
        chatRequestWith("r2", "u2", "two")
      );
      await chatDispatch(
        instance.deps,
        lane,
        tab,
        chatRequestWith("r3", "u3", "three")
      );
      await finish();
      await instance.resultFor("r3");
      expect(instance.calls.map((c) => c.requestId)).toEqual(["r1", "r3"]);
      const last = instance.calls[1].messages.map((m) => m.id);
      expect(last).toContain("u2");
      expect(last).toContain("u3");
    });
  });

  it("the arrival policy applies to new messages only: a regenerate under drop still queues", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const lane = { ...instance.lane, arrival: "drop" as const };
      const finish = await holdFirstTurn(instance, lane);
      await chatDispatch(instance.deps, lane, tab, regenerateRequest("g1"));
      await finish();
      expect(await instance.resultFor("g1")).toMatchObject({
        status: "completed"
      });
      expect(instance.calls.map((c) => c.requestId)).toEqual(["r1", "g1"]);
    });
  });

  it("saveMessages and continueLastTurn are submitTurn calls", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      // saveMessages: store the messages, then a server turn answers them.
      const saved = await submitTurn(instance.deps, instance.lane, {
        trigger: "server",
        messages: [
          { id: "u1", role: "user", parts: [{ type: "text", text: "Hi" }] }
        ]
      });
      await instance.resultFor(saved.requestId);
      const replyId = instance.results[0].messageId;
      // continueLastTurn: extend the last reply.
      const continued = await submitTurn(instance.deps, instance.lane, {
        trigger: "server",
        mode: "continue"
      });
      await instance.resultFor(continued.requestId);
      expect(instance.calls[1]).toMatchObject({
        mode: "continue",
        replyId
      });
      const replies = (
        await instance.sessions.session("s1").getHistory()
      ).filter((m) => m.role === "assistant");
      expect(replies).toHaveLength(1);
    });
  });

  it("continueLastTurn with no reply to continue is skipped and calls nothing", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      await instance.sessions.session("s1").appendMessage({
        id: "u1",
        role: "user",
        parts: [{ type: "text", text: "Hi" }]
      } as never);
      const { requestId } = await submitTurn(instance.deps, instance.lane, {
        trigger: "server",
        mode: "continue"
      });
      expect(await instance.resultFor(requestId)).toMatchObject({
        status: "skipped",
        reason: "nothing-to-continue"
      });
      expect(instance.calls).toEqual([]);
    });
  });

  it("continueLastTurn while the reply waits on a client tool is skipped", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const session = instance.sessions.session("s1");
      await session.appendMessage({
        id: "u1",
        role: "user",
        parts: []
      } as never);
      await session.appendMessage({
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool-ask",
            toolCallId: "c1",
            state: "input-available",
            input: {}
          }
        ]
      } as never);
      const { requestId } = await submitTurn(instance.deps, instance.lane, {
        trigger: "server",
        mode: "continue",
        clientTools: [{ name: "ask" }]
      });
      expect(await instance.resultFor(requestId)).toMatchObject({
        status: "skipped",
        reason: "awaiting-client"
      });
      expect(instance.calls).toEqual([]);
    });
  });

  it("continueLastTurn on a reply that holds nothing removes it and answers the question again", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const session = instance.sessions.session("s1");
      await session.appendMessage({
        id: "u1",
        role: "user",
        parts: []
      } as never);
      await session.appendMessage({
        id: "a1",
        role: "assistant",
        parts: [{ type: "reasoning", text: "hm" }]
      } as never);
      const { requestId } = await submitTurn(instance.deps, instance.lane, {
        trigger: "server",
        mode: "continue"
      });
      expect(await instance.resultFor(requestId)).toMatchObject({
        status: "completed"
      });
      expect(instance.calls[0]).toMatchObject({ mode: "answer" });
      expect(instance.calls[0].messages.map((m) => m.id)).toEqual(["u1"]);
      expect(await session.getMessage("a1")).toBeNull();
    });
  });

  it("a body stored with continueLastTurn is the chat's; a pinned one is that turn's only", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const session = instance.sessions.session("s1");
      await session.appendMessage({
        id: "u1",
        role: "user",
        parts: []
      } as never);
      await session.appendMessage({
        id: "a1",
        role: "assistant",
        parts: [{ type: "text", text: "Hi" }]
      } as never);
      const pinned = await submitTurn(instance.deps, instance.lane, {
        trigger: "server",
        mode: "continue",
        body: { pinned: true }
      });
      await instance.resultFor(pinned.requestId);
      const stored = await submitTurn(
        instance.deps,
        instance.lane,
        { trigger: "server", mode: "continue", body: { stored: true } },
        { storeContext: true }
      );
      await instance.resultFor(stored.requestId);
      const later = await submitTurn(instance.deps, instance.lane, {
        trigger: "server",
        mode: "continue"
      });
      await instance.resultFor(later.requestId);
      expect(instance.calls.map((c) => c.body)).toEqual([
        { pinned: true },
        { stored: true },
        { stored: true }
      ]);
    });
  });

  it("an abort of the signal a turn was submitted with stops it", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      let called!: () => void;
      const inRespond = new Promise<void>((resolve) => (called = resolve));
      const respond = instance.host.respond;
      instance.host.respond = async (call) => {
        called();
        await new Promise<void>((resolve) =>
          call.signal.addEventListener("abort", () => resolve(), { once: true })
        );
        return respond(call);
      };
      const stop = new AbortController();
      const { requestId } = await submitTurn(
        instance.deps,
        instance.lane,
        {
          trigger: "server",
          messages: [
            { id: "u1", role: "user", parts: [{ type: "text", text: "Hi" }] }
          ]
        },
        { signal: stop.signal }
      );
      await inRespond;
      stop.abort();
      expect(await instance.resultFor(requestId)).toMatchObject({
        status: "aborted"
      });
      instance.host.respond = respond;
    });
  });

  async function cutOffIntoBackoff(
    instance: ChatTurnHostObject,
    before?: () => Promise<void>
  ) {
    await instance.lifecycle.start();
    await before?.();
    // The model streams some text, then fails transiently: the turn waits
    // out its retry backoff with its stream open.
    instance.reply = [
      { type: "start", messageId: "a1" },
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", delta: "Part" },
      { type: "error", errorText: "overloaded" }
    ];
    const hooks = instance.host.hooks;
    (instance.host as { hooks?: ChatHooks }).hooks = {
      ...hooks,
      classifyError: () => "transient"
    };
    await instance.sessions.session("s1").appendMessage({
      id: "u1",
      role: "user",
      parts: [{ type: "text", text: "Hi" }]
    } as never);
    // `start: "now"` returns after the first attempt settles.
    const { runId: requestId } = await instance.tasks.run(
      instance.lane.definition,
      { trigger: "submit-message", questionId: "u1" } as never,
      { lane: instance.lane.lane, start: "now", retain: false }
    );
    expect(instance.tasks.peek(requestId)).toMatchObject({
      status: "pending",
      waitReason: "retry"
    });
    return requestId;
  }

  /**
   * A turn whose reply asked the tab for `ask` (each id of `calls`; with
   * `approval`, for its approval instead) and then failed transiently: it
   * waits out its retry with no attempt running, its reply only the
   * chunks it stored.
   */
  async function cutOffAskingTheTab(
    instance: ChatTurnHostObject,
    calls: string[] = ["c1"],
    approval = false
  ): Promise<string> {
    await instance.lifecycle.start();
    instance.reply = [
      { type: "start", messageId: "a1" },
      ...calls.flatMap((toolCallId): UIMessageChunk[] => [
        {
          type: "tool-input-available",
          toolCallId,
          toolName: "ask",
          input: {}
        },
        ...(approval
          ? [
              {
                type: "tool-approval-request",
                approvalId: `ap-${toolCallId}`,
                toolCallId
              } as UIMessageChunk
            ]
          : [])
      ]),
      { type: "error", errorText: "overloaded" }
    ];
    const hooks = instance.host.hooks;
    (instance.host as { hooks?: ChatHooks }).hooks = {
      ...hooks,
      classifyError: () => "transient"
    };
    await instance.sessions.session("s1").appendMessage({
      id: "u1",
      role: "user",
      parts: [{ type: "text", text: "Hi" }]
    } as never);
    const { runId } = await instance.tasks.run(
      instance.lane.definition,
      {
        trigger: "submit-message",
        questionId: "u1",
        // The tab declared the tool: its call waits for the tab.
        ...(approval ? {} : { clientTools: [{ name: "ask" }] })
      } as never,
      { lane: instance.lane.lane, start: "now", retain: false }
    );
    expect(instance.tasks.peek(runId)).toMatchObject({
      status: "pending",
      waitReason: "retry"
    });
    // What the attempt that recovers it, and any continuation, streams.
    instance.reply = [
      { type: "text-start", id: "t9" },
      { type: "text-delta", id: "t9", delta: "Done" },
      { type: "text-end", id: "t9" },
      { type: "finish" }
    ];
    return runId;
  }

  /** Run the attempt that recovers the cut-off turn, now. */
  async function recover(
    stub: DurableObjectStub<ChatTurnHostObject>,
    requestId: string
  ): Promise<void> {
    await runInDurableObject(stub, async (_instance, state) => {
      backdateTaskWake(state.storage, requestId);
      await state.storage.setAlarm(Date.now());
    });
    await runDurableObjectAlarm(stub);
  }

  const stored = (instance: ChatTurnHostObject) =>
    instance.sessions.session("s1").getMessage("a1");
  const cursorOf = async (instance: ChatTurnHostObject, requestId: string) =>
    (await instance.streams.status(chatTurnStreamId(requestId)))?.cursor;

  it("recovers a cut-off turn with the answer its tab sent meanwhile, and goes on from it when the tab asked to continue", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    let requestId = "";
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      requestId = await cutOffAskingTheTab(instance);
      const before = await cursorOf(instance, requestId);
      expect(
        await answerTool(
          instance.deps,
          instance.lane,
          { kind: "result", toolCallId: "c1", output: "yes" },
          { autoContinue: true }
        )
      ).toBe(true);
      // Kept with the turn's chunks: a reset before the retry keeps it.
      expect(await cursorOf(instance, requestId)).toBe((before ?? 0) + 1);
    });
    await recover(stub, requestId);
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await vi.waitFor(async () =>
        expect(JSON.stringify(await stored(instance))).toContain("Done")
      );
      expect(await stored(instance)).toMatchObject({
        parts: expect.arrayContaining([
          expect.objectContaining({
            toolCallId: "c1",
            state: "output-available",
            output: "yes"
          })
        ])
      });
      // The model was asked once more, with the answer.
      expect(instance.calls).toHaveLength(2);
    });
  });

  it("stores the answer and asks the model nothing more when the tab did not ask to continue", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    let requestId = "";
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      requestId = await cutOffAskingTheTab(instance);
      const before = await cursorOf(instance, requestId);
      expect(
        await answerTool(instance.deps, instance.lane, {
          kind: "result",
          toolCallId: "c1",
          output: "yes"
        })
      ).toBe(true);
      // Not among the chunks: the recovery does not go on from it.
      expect(await cursorOf(instance, requestId)).toBe(before);
    });
    await recover(stub, requestId);
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await vi.waitFor(async () =>
        expect(JSON.stringify(await stored(instance))).toContain(
          "output-available"
        )
      );
      expect(instance.calls).toHaveLength(1);
      expect(
        instance.tasks.peekList({
          definition: instance.lane.definition,
          lane: instance.lane.lane,
          status: ["pending", "running"],
          results: false
        })
      ).toHaveLength(0);
    });
  });

  it("keeps an answer too large for a stored chunk, and continues from it", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    let requestId = "";
    const output = "x".repeat(1_200_000);
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      requestId = await cutOffAskingTheTab(instance);
      expect(
        await answerTool(
          instance.deps,
          instance.lane,
          { kind: "result", toolCallId: "c1", output },
          { autoContinue: true }
        )
      ).toBe(true);
    });
    await recover(stub, requestId);
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await vi.waitFor(async () =>
        expect(JSON.stringify(await stored(instance))).toContain("Done")
      );
      expect(await stored(instance)).toMatchObject({
        parts: expect.arrayContaining([
          expect.objectContaining({ toolCallId: "c1", output })
        ])
      });
      expect(instance.calls).toHaveLength(2);
    });
  });

  it("continues, as the first answer's tab asked, when the recovery stopped for another call of the batch", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    let requestId = "";
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      requestId = await cutOffAskingTheTab(instance, ["c1", "c2"]);
      expect(
        await answerTool(
          instance.deps,
          instance.lane,
          { kind: "result", toolCallId: "c1", output: "one" },
          { autoContinue: true }
        )
      ).toBe(true);
    });
    await recover(stub, requestId);
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      // Recovered with the first answer, and waiting for the second.
      await vi.waitFor(async () =>
        expect(JSON.stringify(await stored(instance))).toContain('"one"')
      );
      expect(instance.calls).toHaveLength(1);
      expect(
        await answerTool(instance.deps, instance.lane, {
          kind: "result",
          toolCallId: "c2",
          output: "two"
        })
      ).toBe(true);
      await vi.waitFor(() => expect(instance.calls).toHaveLength(2));
    });
  });

  it("keeps both of two answers that arrive while the app's recovery hook runs, and continues once", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    let requestId = "";
    // The hook's gate lives in the object, like the attempt that waits on it.
    type Held = ChatTurnHostObject & { inHook?: boolean; letGo?: () => void };
    await runInDurableObject(stub, async (instance: Held) => {
      requestId = await cutOffAskingTheTab(instance, ["c1", "c2"]);
      const released = new Promise<void>((resolve) => {
        instance.letGo = resolve;
      });
      const hooks = instance.host.hooks;
      (instance.host as { hooks?: ChatHooks }).hooks = {
        ...hooks,
        // The recovering attempt has stored the rebuilt reply, and waits.
        onRecovery: async () => {
          instance.inHook = true;
          await released;
          return undefined;
        }
      };
    });
    const recovered = recover(stub, requestId);
    await vi.waitFor(async () =>
      expect(
        await runInDurableObject(stub, (instance: Held) => instance.inHook)
      ).toBe(true)
    );
    await runInDurableObject(stub, async (instance: Held) => {
      for (const [toolCallId, output] of [
        ["c1", "one"],
        ["c2", "two"]
      ]) {
        expect(
          await answerTool(
            instance.deps,
            instance.lane,
            { kind: "result", toolCallId, output },
            { autoContinue: true }
          )
        ).toBe(true);
      }
      instance.letGo?.();
    });
    await recovered;
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await vi.waitFor(async () => {
        const reply = JSON.stringify(await stored(instance));
        expect(reply).toContain('"one"');
        expect(reply).toContain('"two"');
      });
      // One continuation, once the batch was complete.
      await vi.waitFor(() => expect(instance.calls).toHaveLength(2));
    });
  });

  it("keeps the first answer to a call when a second tab answers it while the first is held", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    let requestId = "";
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      requestId = await cutOffAskingTheTab(instance);
      const before = await cursorOf(instance, requestId);
      expect(
        await answerTool(instance.deps, instance.lane, {
          kind: "result",
          toolCallId: "c1",
          output: "red"
        })
      ).toBe(true);
      // Another tab, asking to continue: refused, and not stored; nor are
      // the tools it declared with it.
      expect(
        await answerTool(
          instance.deps,
          instance.lane,
          { kind: "result", toolCallId: "c1", output: "blue" },
          { autoContinue: true, clientTools: [{ name: "refused" }] }
        )
      ).toBe(false);
      expect(await cursorOf(instance, requestId)).toBe(before);
      expect(
        (await instance.sessions
          .session("s1")
          .internal_config(CHAT_REQUEST_CONTEXT_KEY)) ?? ""
      ).not.toContain("refused");
    });
    await recover(stub, requestId);
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await vi.waitFor(async () =>
        expect(JSON.stringify(await stored(instance))).toContain('"red"')
      );
      expect(JSON.stringify(await stored(instance))).not.toContain('"blue"');
      expect(instance.calls).toHaveLength(1);
    });
  });

  it("does not continue after a call the recovery's own model call made, when its tab did not ask to", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    let requestId = "";
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      requestId = await cutOffAskingTheTab(instance);
      // The model, asked again with the first answer, asks the tab for
      // another call.
      instance.reply = [
        {
          type: "tool-input-available",
          toolCallId: "c2",
          toolName: "ask",
          input: {}
        },
        { type: "finish" }
      ];
      expect(
        await answerTool(
          instance.deps,
          instance.lane,
          { kind: "result", toolCallId: "c1", output: "one" },
          { autoContinue: true }
        )
      ).toBe(true);
    });
    await recover(stub, requestId);
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await vi.waitFor(async () =>
        expect(JSON.stringify(await stored(instance))).toContain("c2")
      );
      expect(instance.calls).toHaveLength(2);
      // Its tab answers without asking to continue: stored, nothing more.
      expect(
        await answerTool(instance.deps, instance.lane, {
          kind: "result",
          toolCallId: "c2",
          output: "two"
        })
      ).toBe(true);
      expect(JSON.stringify(await stored(instance))).toContain('"two"');
      expect(
        instance.tasks.peekList({
          definition: instance.lane.definition,
          lane: instance.lane.lane,
          status: ["pending", "running"],
          results: false
        })
      ).toHaveLength(0);
      expect(instance.calls).toHaveLength(2);
    });
  });

  it("applies a tab's approval of a cut-off reply's call to the reply the recovery stores", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    let requestId = "";
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      requestId = await cutOffAskingTheTab(instance, ["c1"], true);
      expect(
        await answerTool(instance.deps, instance.lane, {
          kind: "approval",
          toolCallId: "c1",
          approved: true,
          approvalId: "ap-c1"
        })
      ).toBe(true);
    });
    await recover(stub, requestId);
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await vi.waitFor(async () =>
        expect(JSON.stringify(await stored(instance))).toContain(
          "approval-responded"
        )
      );
    });
  });

  it.each([
    ["a result whose tab did not ask to continue", false],
    ["an approval", true]
  ] as const)(
    "keeps %s, held for a cut-off turn, over a reset before the turn is recovered",
    async (_what, approval) => {
      const name = crypto.randomUUID();
      let requestId = "";
      await runInDurableObject(
        env.ChatTurnHostObject.getByName(name),
        async (instance: ChatTurnHostObject) => {
          requestId = await cutOffAskingTheTab(instance, ["c1"], approval);
          expect(
            await answerTool(
              instance.deps,
              instance.lane,
              approval
                ? {
                    kind: "approval",
                    toolCallId: "c1",
                    approved: true,
                    approvalId: "ap-c1"
                  }
                : { kind: "result", toolCallId: "c1", output: "red" }
            )
          ).toBe(true);
        }
      );
      // The reset: the isolate that held the answer is gone.
      await runInDurableObject(
        env.ChatTurnHostObject.getByName(name),
        (_instance, state) => {
          try {
            state.abort("reset");
          } catch {
            // The abort ends this isolate.
          }
        }
      ).catch(() => undefined);
      const stub = env.ChatTurnHostObject.getByName(name);
      await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
        await instance.lifecycle.start();
        instance.reply = [
          { type: "text-start", id: "t9" },
          { type: "text-delta", id: "t9", delta: "Done" },
          { type: "text-end", id: "t9" },
          { type: "finish" }
        ];
      });
      await recover(stub, requestId);
      await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
        await vi.waitFor(async () =>
          expect(JSON.stringify(await stored(instance))).toContain(
            approval ? "approval-responded" : '"red"'
          )
        );
        // Applied once, and no longer kept.
        await vi.waitFor(() =>
          expect(storedHeldAnswers(instance.deps.kv)).toEqual([])
        );
      });
    }
  );

  /** The isolate that held the answers is gone; the next one's model. */
  async function resetObject(name: string): Promise<void> {
    await runInDurableObject(
      env.ChatTurnHostObject.getByName(name),
      (_instance, state) => {
        try {
          state.abort("reset");
        } catch {
          // The abort ends this isolate.
        }
      }
    ).catch(() => undefined);
    await runInDurableObject(
      env.ChatTurnHostObject.getByName(name),
      async (instance: ChatTurnHostObject) => {
        await instance.lifecycle.start();
        instance.reply = [
          { type: "text-start", id: "t9" },
          { type: "text-delta", id: "t9", delta: "Done" },
          { type: "text-end", id: "t9" },
          { type: "finish" }
        ];
      }
    );
  }

  it("keeps a decision taken while the reply that asked for it still streams, over a reset before the reply is stored", async () => {
    const name = crypto.randomUUID();
    await runInDurableObject(
      env.ChatTurnHostObject.getByName(name),
      async (instance: ChatTurnHostObject) => {
        await instance.lifecycle.start();
        // The reply asks for an approval and goes on streaming.
        await streamThenHold(instance, [
          { type: "start", messageId: "a1" },
          {
            type: "tool-input-available",
            toolCallId: "c1",
            toolName: "del",
            input: {}
          },
          {
            type: "tool-approval-request",
            toolCallId: "c1",
            approvalId: "ap1"
          }
        ]);
        expect(
          await chatDispatch(
            instance.deps,
            instance.lane,
            tab,
            JSON.stringify({
              type: "cf_agent_tool_approval",
              toolCallId: "c1",
              approved: true,
              autoContinue: false
            })
          )
        ).toBe(true);
      }
    );
    // The reset: the reply was not stored, and the isolate that took the
    // decision is gone.
    await resetObject(name);
    const stub = env.ChatTurnHostObject.getByName(name);
    await recover(stub, "r1");
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await vi.waitFor(async () => {
        const call = (await stored(instance))?.parts.find(
          (part) => (part as { toolCallId?: string }).toolCallId === "c1"
        );
        expect(call).toMatchObject({
          state: "approval-responded",
          approval: { id: "ap1", approved: true }
        });
      });
      await vi.waitFor(() =>
        expect(storedHeldAnswers(instance.deps.kv)).toEqual([])
      );
    });
  });

  it("keeps the first decision held for a cut-off turn when another tab decides after a reset", async () => {
    const name = crypto.randomUUID();
    let requestId = "";
    await runInDurableObject(
      env.ChatTurnHostObject.getByName(name),
      async (instance: ChatTurnHostObject) => {
        requestId = await cutOffAskingTheTab(instance, ["c1"], true);
        expect(
          await answerTool(instance.deps, instance.lane, {
            kind: "approval",
            toolCallId: "c1",
            approved: false,
            approvalId: "ap-c1"
          })
        ).toBe(true);
      }
    );
    await resetObject(name);
    const stub = env.ChatTurnHostObject.getByName(name);
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      // Another tab, to the isolate that never saw the first decision.
      expect(
        await answerTool(instance.deps, instance.lane, {
          kind: "approval",
          toolCallId: "c1",
          approved: true,
          approvalId: "ap-c1"
        })
      ).toBe(false);
    });
    await recover(stub, requestId);
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await vi.waitFor(async () =>
        expect(JSON.stringify(await stored(instance))).toContain(
          '"approved":false'
        )
      );
      expect(JSON.stringify(await stored(instance))).not.toContain(
        '"approved":true'
      );
    });
  });

  it("keeps the first result held for a cut-off turn when another tab's result asks to continue after a reset", async () => {
    const name = crypto.randomUUID();
    let requestId = "";
    await runInDurableObject(
      env.ChatTurnHostObject.getByName(name),
      async (instance: ChatTurnHostObject) => {
        requestId = await cutOffAskingTheTab(instance);
        expect(
          await answerTool(instance.deps, instance.lane, {
            kind: "result",
            toolCallId: "c1",
            output: "red"
          })
        ).toBe(true);
      }
    );
    await resetObject(name);
    const stub = env.ChatTurnHostObject.getByName(name);
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      const before = await cursorOf(instance, requestId);
      expect(
        await answerTool(
          instance.deps,
          instance.lane,
          { kind: "result", toolCallId: "c1", output: "blue" },
          { autoContinue: true }
        )
      ).toBe(false);
      expect(await cursorOf(instance, requestId)).toBe(before);
    });
    await recover(stub, requestId);
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await vi.waitFor(async () =>
        expect(JSON.stringify(await stored(instance))).toContain('"red"')
      );
      expect(JSON.stringify(await stored(instance))).not.toContain('"blue"');
    });
  });

  it("keeps each of two large results held for a cut-off turn over a reset, in the order they came", async () => {
    const name = crypto.randomUUID();
    let requestId = "";
    // Each fits a stored value; the two together do not.
    const large = (mark: string) => mark + "x".repeat(4_500_000);
    await runInDurableObject(
      env.ChatTurnHostObject.getByName(name),
      async (instance: ChatTurnHostObject) => {
        requestId = await cutOffAskingTheTab(instance, ["c1", "c2"]);
        for (const toolCallId of ["c1", "c2"]) {
          expect(
            await answerTool(instance.deps, instance.lane, {
              kind: "result",
              toolCallId,
              output: large(toolCallId)
            })
          ).toBe(true);
        }
        expect(
          storedHeldAnswers(instance.deps.kv).map((held) => held.key)
        ).toEqual(["c1", "c2"]);
      }
    );
    await resetObject(name);
    const stub = env.ChatTurnHostObject.getByName(name);
    await recover(stub, requestId);
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await vi.waitFor(async () => {
        const reply = JSON.stringify(await stored(instance));
        expect(reply).toContain("c1xxx");
        expect(reply).toContain("c2xxx");
      });
      await vi.waitFor(() =>
        expect(storedHeldAnswers(instance.deps.kv)).toEqual([])
      );
    });
  });

  it("applies an answer an isolate that is gone held, when its turn ended before the answer was applied", async () => {
    const name = crypto.randomUUID();
    let requestId = "";
    await runInDurableObject(
      env.ChatTurnHostObject.getByName(name),
      async (instance: ChatTurnHostObject) => {
        requestId = await cutOffAskingTheTab(instance, ["c1"], true);
      }
    );
    // The recovery stores the reply, its approval still open, and ends.
    await recover(env.ChatTurnHostObject.getByName(name), requestId);
    await runInDurableObject(
      env.ChatTurnHostObject.getByName(name),
      async (instance: ChatTurnHostObject) => {
        await vi.waitFor(async () =>
          expect(JSON.stringify(await stored(instance))).toContain(
            "approval-requested"
          )
        );
        // What an isolate that held a denial for the turn, and was reset
        // while the turn's end was reported, leaves behind.
        storeHeldAnswer(
          instance.deps.kv,
          {
            key: "c1",
            session: instance.deps.session ?? "",
            requestId,
            lane: {
              definition: instance.lane.definition,
              lane: instance.lane.lane
            },
            slot: "s1"
          },
          {
            kind: "approval",
            toolCallId: "c1",
            approved: false,
            approvalId: "ap-c1"
          }
        );
      }
    );
    await resetObject(name);
    await runInDurableObject(
      env.ChatTurnHostObject.getByName(name),
      async (instance: ChatTurnHostObject) => {
        // A tab is back: its first frame.
        await chatDispatch(
          instance.deps,
          instance.lane,
          tab,
          JSON.stringify({ type: "cf_agent_stream_resume_request" })
        );
        await vi.waitFor(async () =>
          expect(JSON.stringify(await stored(instance))).toContain(
            '"approved":false'
          )
        );
        await vi.waitFor(() =>
          expect(storedHeldAnswers(instance.deps.kv)).toEqual([])
        );
      }
    );
  });

  /**
   * A recovered reply that still waits on its calls, its turn ended, and an
   * answer to "c1" left stored by an isolate that was reset before it was
   * applied.
   */
  async function endedWithHeldAnswer(
    name: string,
    calls: string[],
    answer: Record<string, unknown>,
    approval = false
  ): Promise<void> {
    let requestId = "";
    await runInDurableObject(
      env.ChatTurnHostObject.getByName(name),
      async (instance: ChatTurnHostObject) => {
        requestId = await cutOffAskingTheTab(instance, calls, approval);
      }
    );
    await recover(env.ChatTurnHostObject.getByName(name), requestId);
    await runInDurableObject(
      env.ChatTurnHostObject.getByName(name),
      async (instance: ChatTurnHostObject) => {
        // The recovery's attempt may still be storing the reply when the
        // alarm returns.
        await vi.waitFor(async () =>
          expect(JSON.stringify(await stored(instance))).toContain("c1")
        );
        // And its turn has ended: the run is settled, or gone.
        await vi.waitFor(() =>
          expect(instance.tasks.peek(requestId)?.status ?? "gone").not.toMatch(
            /^(pending|running)$/
          )
        );
        storeHeldAnswer(
          instance.deps.kv,
          {
            key: "c1",
            session: instance.deps.session ?? "",
            requestId,
            lane: {
              definition: instance.lane.definition,
              lane: instance.lane.lane
            },
            slot: "s1"
          },
          answer
        );
      }
    );
    await resetObject(name);
  }

  it("a clear that is a new isolate's first frame leaves the chat empty: a held answer does not put the reply back", async () => {
    const name = crypto.randomUUID();
    await endedWithHeldAnswer(
      name,
      ["c1"],
      {
        kind: "approval",
        toolCallId: "c1",
        approved: false,
        approvalId: "ap-c1"
      },
      true
    );
    await runInDurableObject(
      env.ChatTurnHostObject.getByName(name),
      async (instance: ChatTurnHostObject) => {
        await chatDispatch(
          instance.deps,
          instance.lane,
          tab,
          JSON.stringify({ type: "cf_agent_chat_clear" })
        );
        expect(storedHeldAnswers(instance.deps.kv)).toEqual([]);
        // Nothing is left to apply it, now or later.
        await chatDispatch(
          instance.deps,
          instance.lane,
          tab,
          JSON.stringify({ type: "cf_agent_stream_resume_request" })
        );
        expect(await instance.sessions.session("s1").getHistory()).toEqual([]);
      }
    );
  });

  it("keeps a held answer and the answer a new isolate's first frame brings for another call of the reply, and continues once", async () => {
    const name = crypto.randomUUID();
    await endedWithHeldAnswer(name, ["c1", "c2"], {
      kind: "result",
      toolCallId: "c1",
      output: "held-one"
    });
    await runInDurableObject(
      env.ChatTurnHostObject.getByName(name),
      async (instance: ChatTurnHostObject) => {
        await chatDispatch(instance.deps, instance.lane, tab, toolResult("c2"));
        await vi.waitFor(async () => {
          const reply = JSON.stringify(await stored(instance));
          expect(reply).toContain("held-one");
          expect(reply).toContain('{"ok":"c2"}');
        });
        await vi.waitFor(() => expect(instance.calls).toHaveLength(1));
        expect(storedHeldAnswers(instance.deps.kv)).toEqual([]);
      }
    );
  });

  /**
   * A cut-off turn asking the tab for "c1" and "c2", both answered while
   * the store refuses the value of c1's answer (one too large for it).
   */
  async function heldWithOneRefused(
    instance: ChatTurnHostObject
  ): Promise<string> {
    const requestId = await cutOffAskingTheTab(instance, ["c1", "c2"]);
    const kv = instance.deps.kv;
    const deps = {
      ...instance.deps,
      kv: {
        get: <T>(key: string) => kv.get<T>(key),
        put: <T>(key: string, value: T) => {
          if (
            key.startsWith("cf:chat:held-answer:") &&
            (value as { toolCallId?: string }).toolCallId === "c1"
          ) {
            throw new Error("string or blob too big: SQLITE_TOOBIG");
          }
          kv.put(key, value);
        },
        delete: (key: string) => kv.delete(key)
      }
    };
    for (const [toolCallId, output] of [
      ["c1", "one"],
      ["c2", "two"]
    ]) {
      // Taken, and nothing thrown.
      expect(
        await answerTool(deps, instance.lane, {
          kind: "result",
          toolCallId,
          output
        })
      ).toBe(true);
    }
    // No entry for the one that was not stored.
    expect(storedHeldAnswers(kv).map((held) => held.key)).toEqual(["c2"]);
    return requestId;
  }

  it("an answer the store refuses is still applied by the isolate that holds it", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    let requestId = "";
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      requestId = await heldWithOneRefused(instance);
    });
    await recover(stub, requestId);
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await vi.waitFor(async () => {
        const reply = JSON.stringify(await stored(instance));
        expect(reply).toContain('"one"');
        expect(reply).toContain('"two"');
      });
      await vi.waitFor(() =>
        expect(storedHeldAnswers(instance.deps.kv)).toEqual([])
      );
    });
  });

  it("an answer the store refuses does not cost the other answers of its turn a reset", async () => {
    const name = crypto.randomUUID();
    let requestId = "";
    await runInDurableObject(
      env.ChatTurnHostObject.getByName(name),
      async (instance: ChatTurnHostObject) => {
        requestId = await heldWithOneRefused(instance);
      }
    );
    await resetObject(name);
    const stub = env.ChatTurnHostObject.getByName(name);
    await recover(stub, requestId);
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      const call = async (toolCallId: string) => {
        const parts = ((await stored(instance))?.parts ?? []) as Array<{
          toolCallId?: string;
          state?: string;
          output?: unknown;
        }>;
        return parts.find((part) => part.toolCallId === toolCallId);
      };
      await vi.waitFor(async () =>
        expect(await call("c2")).toMatchObject({
          state: "output-available",
          output: "two"
        })
      );
      // The one only the isolate held went with it: its call still waits.
      expect(await call("c1")).toMatchObject({ state: "input-available" });
      expect((await call("c1"))?.output).toBeUndefined();
      await vi.waitFor(() =>
        expect(storedHeldAnswers(instance.deps.kv)).toEqual([])
      );
    });
  });

  it("a clear removes the answers held for the chat's cut-off turn", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await cutOffAskingTheTab(instance);
      expect(
        await answerTool(instance.deps, instance.lane, {
          kind: "result",
          toolCallId: "c1",
          output: "red"
        })
      ).toBe(true);
      expect(storedHeldAnswers(instance.deps.kv)).toHaveLength(1);
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        JSON.stringify({ type: "cf_agent_chat_clear" })
      );
      expect(storedHeldAnswers(instance.deps.kv)).toEqual([]);
    });
  });

  it("holds one decision for a cut-off reply's approval when one tab names the approval and another does not", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    let requestId = "";
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      requestId = await cutOffAskingTheTab(instance, ["c1"], true);
      expect(
        await answerTool(instance.deps, instance.lane, {
          kind: "approval",
          toolCallId: "c1",
          approved: true
        })
      ).toBe(true);
      // The same approval, named: the first decision is the call's.
      expect(
        await answerTool(instance.deps, instance.lane, {
          kind: "approval",
          toolCallId: "c1",
          approved: false,
          approvalId: "ap-c1"
        })
      ).toBe(false);
    });
    await recover(stub, requestId);
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await vi.waitFor(async () =>
        expect(JSON.stringify(await stored(instance))).toContain(
          '"approved":true'
        )
      );
    });
  });

  it("takes the decision for a cut-off reply's approval after a stale one for the same call id was refused", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    let requestId = "";
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      requestId = await cutOffAskingTheTab(instance, ["c1"], true);
      // A tab that still shows an older approval of a call with this id
      // (a provider may use an id again): not this reply's request.
      expect(
        await answerTool(instance.deps, instance.lane, {
          kind: "approval",
          toolCallId: "c1",
          approved: false,
          approvalId: "ap-old"
        })
      ).toBe(false);
      expect(
        await answerTool(instance.deps, instance.lane, {
          kind: "approval",
          toolCallId: "c1",
          approved: true,
          approvalId: "ap-c1"
        })
      ).toBe(true);
    });
    await recover(stub, requestId);
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await vi.waitFor(async () =>
        expect(JSON.stringify(await stored(instance))).toContain(
          "approval-responded"
        )
      );
      expect(JSON.stringify(await stored(instance))).toContain(
        '"approved":true'
      );
    });
  });

  it("a tab's stop names only a chat turn: another Task run of the agent is left alone", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      instance.tasks.register("__cf_test_app_job", async () =>
        TaskSettlement.retry(Date.now() + 60_000)
      );
      await instance.lifecycle.start();
      const { runId } = await instance.tasks.run(
        "__cf_test_app_job",
        {} as never,
        {
          start: "now"
        }
      );
      expect(instance.tasks.peek(runId)?.status).toBe("pending");
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        JSON.stringify({ type: "cf_agent_chat_request_cancel", id: runId })
      );
      expect(instance.tasks.peek(runId)?.status).toBe("pending");
    });
  });

  it("a stop while a turn waits out its retry backoff stores what it streamed and settles its stream", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      const requestId = await cutOffIntoBackoff(instance);
      expect(await cancelTurn(instance.deps, requestId)).toBe(true);
      expect(
        (await instance.streams.status(chatTurnStreamId(requestId)))?.state
      ).not.toBe("streaming");
      const reply = await instance.sessions.session("s1").getMessage("a1");
      expect(JSON.stringify(reply)).toContain("Part");
    });
  });

  it("a tab that resumes while a turn waits out its retry backoff gets the next attempt's chunks", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    const sent: Array<Record<string, unknown>> = [];
    await runInDurableObject(
      stub,
      async (instance: ChatTurnHostObject, state) => {
        const requestId = await cutOffIntoBackoff(instance);
        const back = recordingTab("tab-back", sent);
        const send = back.send.bind(back);
        (back as { send: typeof send }).send = (text: string) => {
          send(text);
          const frame = JSON.parse(text) as { type?: string; id?: string };
          if (frame.type === "cf_agent_stream_resuming") {
            void chatDispatch(
              instance.deps,
              instance.lane,
              back,
              JSON.stringify({
                type: "cf_agent_stream_resume_ack",
                id: frame.id
              })
            );
          }
        };
        instance.tabs.push(back);
        await resumeChat(instance.deps, instance.lane, back, "p1", [requestId]);
        instance.reply = [
          { type: "text-delta", id: "t1", delta: " more" },
          { type: "text-end", id: "t1" },
          { type: "finish" }
        ];
        // The run and its wake job are due now: the alarm below runs the
        // attempt, whatever the backoff was.
        backdateTaskWake(state.storage, requestId);
        await state.storage.setAlarm(Date.now());
      }
    );
    await runDurableObjectAlarm(stub);
    await runInDurableObject(stub, async () => {
      await vi.waitFor(() =>
        expect(sent.some((frame) => frame.done === true)).toBe(true)
      );
      expect(
        sent.some(
          (frame) =>
            frame.type === "cf_agent_use_chat_response" &&
            String(frame.body).includes('" more"')
        )
      ).toBe(true);
    });
  });

  it("a tab that comes back while a later attempt extends the kept reply is replayed that attempt's chunks only, as a continuation of the stored reply", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    const watched: Array<Record<string, unknown>> = [];
    const sent: Array<Record<string, unknown>> = [];
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let requestId = "";
    await runInDurableObject(
      stub,
      async (instance: ChatTurnHostObject, state) => {
        requestId = await cutOffIntoBackoff(instance);
        instance.tabs.push(recordingTab("tab-watch", watched));
        // The next attempt streams some more and stays open.
        instance.host.respond = async () =>
          new ReadableStream({
            async start(controller) {
              controller.enqueue({ type: "text-start", id: "t2" } as never);
              controller.enqueue({
                type: "text-delta",
                id: "t2",
                delta: " more"
              } as never);
              await released;
              controller.enqueue({ type: "text-end", id: "t2" } as never);
              controller.enqueue({ type: "finish" } as never);
              controller.close();
            }
          });
        backdateTaskWake(state.storage, requestId);
        await state.storage.setAlarm(Date.now());
      }
    );
    const alarm = runDurableObjectAlarm(stub);
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await vi.waitFor(() =>
        expect(
          watched.some((frame) => String(frame.body).includes('" more"'))
        ).toBe(true)
      );
      // What the cut-off attempt streamed is the stored reply by now.
      expect(
        await instance.sessions.session("s1").getMessage("a1")
      ).toMatchObject({ parts: [{ type: "text", text: "Part" }] });

      const back = recordingTab("tab-back", sent);
      instance.tabs.push(back);
      await resumeChat(instance.deps, instance.lane, back, "p1", [requestId]);
      expect(sent.at(-1)).toMatchObject({
        type: "cf_agent_stream_resuming",
        id: requestId
      });
      await replayTurn(instance.deps, back, requestId);
      const replayed = sent.filter(
        (frame) =>
          frame.type === "cf_agent_use_chat_response" && frame.replay === true
      );
      // The tab has the stored reply (its messages): the replay extends
      // it, as the live frames of this attempt do. Chunks of the cut-off
      // attempt would be drawn twice, and a replay that is no
      // continuation rebuilds the reply from its first chunk and loses
      // the stored part at this attempt's start.
      expect(replayed.every((frame) => frame.continuation === true)).toBe(true);
      const chunks = replayed
        .filter((frame) => frame.body !== "")
        .map((frame) => JSON.parse(String(frame.body)) as { type: string });
      expect(replayed[0]).toMatchObject({ messageId: "a1" });
      expect(chunks).toEqual([
        { type: "start" },
        { type: "text-start", id: "t2" },
        { type: "text-delta", id: "t2", delta: " more" }
      ]);
      expect(replayed.at(-1)).toMatchObject({ replayComplete: true });
      // The stored reply itself comes first: a tab that loaded its
      // messages before the kept part was stored has nothing to extend.
      const list = sent.findIndex(
        (frame) => frame.type === "cf_agent_chat_messages"
      );
      expect(list).toBeGreaterThanOrEqual(0);
      expect(list).toBeLessThan(sent.indexOf(replayed[0]));
      expect(sent[list].messages).toEqual(
        await instance.sessions.session("s1").getHistory()
      );

      // With a request waiting behind the turn, the list is the one every
      // other list a tab gets is: the waiting request's messages after the
      // stored ones, named as queued.
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        chatRequestWith("r-next", "u-next", "And then?")
      );
      const again: Array<Record<string, unknown>> = [];
      const second = recordingTab("tab-second", again);
      instance.tabs.push(second);
      await resumeChat(instance.deps, instance.lane, second, "p2", [requestId]);
      await chatDispatch(
        instance.deps,
        instance.lane,
        second,
        JSON.stringify({ type: "cf_agent_stream_resume_ack", id: requestId })
      );
      expect(
        again.find((frame) => frame.type === "cf_agent_chat_messages")
      ).toMatchObject({ queuedMessageIds: ["u-next"] });
      release();
      await instance.resultFor(requestId);
      await instance.resultFor("r-next");
    });
    await alarm;
  });

  it("the stored messages a recovery replay sends are the window the turn read, with no read of the whole chat", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    const watched: Array<Record<string, unknown>> = [];
    const sent: Array<Record<string, unknown>> = [];
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let requestId = "";
    await runInDurableObject(
      stub,
      async (instance: ChatTurnHostObject, state) => {
        // A host that reads only the newest messages that fit a budget,
        // over a chat with an older exchange that does not fit it.
        (instance.host as { options?: unknown }).options = {
          hydrationByteBudget: 200
        };
        requestId = await cutOffIntoBackoff(instance, async () => {
          const session = instance.sessions.session("s1");
          await session.appendMessage({
            id: "u0",
            role: "user",
            parts: [{ type: "text", text: "old ".repeat(200) }]
          } as never);
          await session.appendMessage({
            id: "a0",
            role: "assistant",
            parts: [{ type: "text", text: "older ".repeat(200) }]
          } as never);
        });
        instance.tabs.push(recordingTab("tab-watch", watched));
        instance.host.respond = async () =>
          new ReadableStream({
            async start(controller) {
              controller.enqueue({ type: "text-start", id: "t2" } as never);
              controller.enqueue({
                type: "text-delta",
                id: "t2",
                delta: " more"
              } as never);
              await released;
              controller.enqueue({ type: "text-end", id: "t2" } as never);
              controller.close();
            }
          });
        backdateTaskWake(state.storage, requestId);
        await state.storage.setAlarm(Date.now());
      }
    );
    const alarm = runDurableObjectAlarm(stub);
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await vi.waitFor(() =>
        expect(
          watched.some((frame) => String(frame.body).includes('" more"'))
        ).toBe(true)
      );
      const session = instance.sessions.session("s1");
      let wholeReads = 0;
      const getHistory = session.getHistory.bind(session);
      (session as { getHistory: typeof getHistory }).getHistory = (...args) => {
        wholeReads++;
        return getHistory(...args);
      };
      const back = recordingTab("tab-back", sent);
      instance.tabs.push(back);
      await resumeChat(instance.deps, instance.lane, back, "p1", [requestId]);
      await chatDispatch(
        instance.deps,
        instance.lane,
        back,
        JSON.stringify({ type: "cf_agent_stream_resume_ack", id: requestId })
      );
      const list = sent.find(
        (frame) => frame.type === "cf_agent_chat_messages"
      );
      // The reply it extends is there; the exchange outside the host's
      // window is not, and the chat was not read again for it.
      const ids = ((list?.messages ?? []) as Array<{ id: string }>).map(
        (message) => message.id
      );
      expect(ids).toContain("a1");
      expect(ids).not.toContain("u0");
      expect(ids).not.toContain("a0");
      expect(wholeReads).toBe(0);
      release();
      await instance.resultFor(requestId);
    });
    await alarm;
  });

  it("a stop while a turn waits out its retry backoff ends the turn once: the host hears of it, and its recovery is over", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      const requestId = await cutOffIntoBackoff(instance);
      const ended: unknown[] = [];
      const deps = {
        ...instance.deps,
        turnEnded: (result: unknown) => void ended.push(result)
      };
      expect(await cancelTurn(deps, requestId)).toBe(true);
      expect(ended).toEqual([
        expect.objectContaining({ requestId, status: "aborted" })
      ]);
      // Its recovery is over: a host showing it as recovering stops.
      expect(
        instance.events.filter(
          (event) =>
            event.type === "chat:recovery:skipped" &&
            event.payload.requestId === requestId
        )
      ).toHaveLength(1);
    });
  });

  it.each([
    ["a stop", undefined, "user_cancelled"],
    ["a clear", CHAT_CLEARED, "cleared"],
    // A tab's clear of the chat: it stops every turn of the lane at once.
    ["a clear of the chat", "clear-chat", "cleared"]
  ] as const)(
    "%s of a recovery attempt whose model call never returns still ends the recovery",
    async (_what, reason, said) => {
      const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
      let requestId = "";
      let asked = 0;
      await runInDurableObject(
        stub,
        async (instance: ChatTurnHostObject, state) => {
          requestId = await cutOffIntoBackoff(instance);
          // The next attempt's model call hangs, and does not watch its
          // signal: the attempt never returns to say how it ended.
          instance.host.respond = () => {
            asked++;
            return new Promise(() => {});
          };
          backdateTaskWake(state.storage, requestId);
          await state.storage.setAlarm(Date.now());
        }
      );
      const alarm = runDurableObjectAlarm(stub);
      await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
        const recoveryEvents = (type: string) =>
          instance.events.filter(
            (event) =>
              event.type === type && event.payload.requestId === requestId
          );
        // The attempt is inside its model call, which hangs.
        await vi.waitFor(() => expect(asked).toBe(1));
        if (reason === "clear-chat") {
          await clearChat(instance.deps, instance.lane);
        } else {
          expect(await cancelTurn(instance.deps, requestId, reason)).toBe(true);
        }
        // Its recovery is over: a host showing it as recovering stops. A
        // clear says so as the attempt would have.
        expect(recoveryEvents("chat:recovery:skipped")).toEqual([
          expect.objectContaining({
            payload: expect.objectContaining({ reason: said })
          })
        ]);
      });
      await alarm.catch(() => undefined);
    }
  );

  it("a clear of the chat says the end of a running recovery once, though its attempt returns after the clear", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    let requestId = "";
    let asked = 0;
    let fail!: (error: Error) => void;
    await runInDurableObject(
      stub,
      async (instance: ChatTurnHostObject, state) => {
        requestId = await cutOffIntoBackoff(instance);
        // The next attempt's model call hangs until the test ends it.
        instance.host.respond = () => {
          asked++;
          return new Promise((_resolve, reject) => {
            fail = reject;
          });
        };
        backdateTaskWake(state.storage, requestId);
        await state.storage.setAlarm(Date.now());
      }
    );
    const alarm = runDurableObjectAlarm(stub);
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await vi.waitFor(() => expect(asked).toBe(1));
      await clearChat(instance.deps, instance.lane);
      // The call ends now, as a model that honours the stop late does: the
      // attempt returns and would say how its recovery ended.
      fail(new Error("aborted after stall"));
    });
    await alarm.catch(() => undefined);
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      expect(
        instance.events.filter(
          (event) =>
            event.type === "chat:recovery:skipped" &&
            event.payload.requestId === requestId
        )
      ).toHaveLength(1);
    });
  });

  it("a clear of the chat ends the recovery of a turn whose recovery attempt a reset cut, before it is woken", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(
      stub,
      async (instance: ChatTurnHostObject, state) => {
        // A reply was cut and its recovery detected; the recovery's
        // attempt then started and a reset cut that too: the run is marked
        // running under an isolate that is gone, its recovery is open, and
        // nothing has woken it yet.
        const requestId = await cutOffIntoBackoff(instance);
        state.storage.sql.exec(
          `UPDATE cf_agents_task_runs
             SET status = 'running', wait_reason = NULL, generation = 'dead',
                 attempt = attempt + 1
           WHERE run_id = ?`,
          requestId
        );
        const before = instance.events.length;
        // The clear is the first thing the new isolate is asked.
        await clearChat(instance.deps, instance.lane);
        // No attempt will run again to say so: the clear says it, once.
        expect(
          instance.events
            .slice(before)
            .filter(
              (event) =>
                event.type.startsWith("chat:recovery:") &&
                event.payload.requestId === requestId
            )
            .map((event) => [event.type, event.payload.reason])
        ).toEqual([["chat:recovery:skipped", "cleared"]]);
      }
    );
  });

  it("a stop of a turn a reset cut, before it is woken, ends it once: the tab and the host hear of it", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(
      stub,
      async (instance: ChatTurnHostObject, state) => {
        await instance.lifecycle.start();
        // A turn cut off by a reset while it streamed: its run is still
        // marked running, under an isolate that is gone, and nothing has
        // woken it yet.
        const cut = await instance.streams.open(chatTurnStreamId("run-w"), {
          tag: "run-w"
        });
        for (const chunk of [
          { type: "start", messageId: "a1" },
          { type: "text-start", id: "t1" },
          { type: "text-delta", id: "t1", delta: "Hel" }
        ]) {
          cut.append(chunk as never);
        }
        seedTaskRun(state.storage, {
          runId: "run-w",
          definition: instance.lane.definition,
          input: { trigger: "submit-message", session: "s1" },
          status: "running",
          generation: "dead",
          attempt: 1,
          nextAt: Date.now() + 60_000,
          retain: false
        });
        const sent: Array<Record<string, unknown>> = [];
        const asker = recordingTab("tab-woken", sent);
        instance.tabs.push(asker);
        const ended: unknown[] = [];
        const deps = {
          ...instance.deps,
          turnEnded: (result: unknown) => void ended.push(result)
        };
        expect(await cancelTurn(deps, "run-w", undefined, asker)).toBe(true);
        // No attempt will run again to say so: the stop says it, once.
        expect(
          sent.filter(
            (frame) =>
              frame.type === "cf_agent_use_chat_response" &&
              frame.id === "run-w" &&
              frame.done === true
          )
        ).toEqual([expect.objectContaining({ outcome: "aborted" })]);
        expect(ended).toEqual([
          expect.objectContaining({ requestId: "run-w", status: "aborted" })
        ]);
      }
    );
  });

  it.each([
    [
      "stores what it streamed through the host's rule for a kept reply",
      "stop"
    ],
    ["stores nothing when the host's rule leaves nothing of it", "empty"],
    ["keeps nothing of it for a clear", "clear"]
  ] as const)("a stop of a turn a reset cut %s", async (_what, mode) => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(
      stub,
      async (instance: ChatTurnHostObject, state) => {
        await instance.lifecycle.start();
        const cut = await instance.streams.open(chatTurnStreamId("run-s"), {
          tag: "run-s"
        });
        cut.append({ type: "start", messageId: "a1" } as never);
        cut.append({ type: "text-start", id: "t1" } as never);
        cut.append({ type: "text-delta", id: "t1", delta: "Hel" } as never);
        seedTaskRun(state.storage, {
          runId: "run-s",
          definition: instance.lane.definition,
          input: { trigger: "submit-message", session: "s1" },
          status: "running",
          generation: "dead",
          attempt: 1,
          nextAt: Date.now() + 60_000,
          retain: false
        });
        const ended: Array<{ messageId?: string }> = [];
        const deps = {
          ...instance.deps,
          turnEnded: (result: { messageId?: string }) =>
            void ended.push(result),
          // The host's rule for what a stored reply keeps: it may rename
          // the reply too.
          sanitizeForPersistence: (message: UIMessage) => ({
            ...message,
            id: "kept-id",
            parts:
              mode === "empty"
                ? []
                : message.parts.map((part) =>
                    part.type === "text" ? { ...part, text: "kept" } : part
                  )
          })
        };
        await cancelTurn(
          deps,
          "run-s",
          mode === "clear" ? CHAT_CLEARED : undefined
        );
        const replies = (
          await instance.sessions.session("s1").getHistory()
        ).filter((message) => message.role === "assistant");
        expect(
          replies.map((message) =>
            (message.parts as Array<{ type: string; text?: string }>)
              .map((part) => part.text ?? "")
              .join("")
          )
        ).toEqual(mode === "stop" ? ["kept"] : []);
        // The host is told the reply as it was stored, or none.
        expect(ended.map((result) => result.messageId)).toEqual([
          mode === "stop" ? "kept-id" : undefined
        ]);
      }
    );
  });

  it("a stop of an agent-tool child's turn a reset cut keeps the stream its parent replays", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(
      stub,
      async (instance: ChatTurnHostObject, state) => {
        await instance.lifecycle.start();
        const cut = await instance.streams.open(chatTurnStreamId("run-k"), {
          tag: "run-k"
        });
        cut.append({ type: "start", messageId: "a1" } as never);
        cut.append({ type: "text-start", id: "t1" } as never);
        cut.append({ type: "text-delta", id: "t1", delta: "Hel" } as never);
        seedTaskRun(state.storage, {
          runId: "run-k",
          definition: instance.lane.definition,
          input: { trigger: "submit-message", session: "s1" },
          status: "running",
          generation: "dead",
          attempt: 1,
          nextAt: Date.now() + 60_000,
          retain: false
        });
        // The run's parent reads its stream after it ends.
        instance.tasks.patchMetadata("run-k", "chat", { keepStream: true });
        expect(await cancelTurn(instance.deps, "run-k")).toBe(true);
        expect(
          await instance.streams.status(chatTurnStreamId("run-k"))
        ).toMatchObject({ state: "completed" });
      }
    );
  });

  it("a stop of an agent-tool child's turn keeps what its recovery discarded out of its parent's replay", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(
      stub,
      async (instance: ChatTurnHostObject, state) => {
        await instance.lifecycle.start();
        const cut = await instance.streams.open(
          chatTurnStreamId(agentToolTurnId("child-d")),
          {
            tag: agentToolTurnId("child-d")
          }
        );
        cut.append({ type: "start", messageId: "a1" } as never);
        cut.append({ type: "text-start", id: "t1" } as never);
        cut.append({ type: "text-delta", id: "t1", delta: "Hel" } as never);
        seedTaskRun(state.storage, {
          runId: agentToolTurnId("child-d"),
          definition: instance.lane.definition,
          input: { trigger: "submit-message", session: "s1" },
          status: "running",
          generation: "dead",
          attempt: 1,
          nextAt: Date.now() + 60_000,
          // An agent-tool child's run is kept after it ends.
          retain: true
        });
        // A recovery declined to keep the first two chunks the run streamed.
        state.storage.sql.exec(
          `UPDATE cf_agents_task_runs
           SET checkpoint = json_object('chat:discarded', 2)
           WHERE run_id = 'agent-tool:child-d'`
        );
        expect(
          instance.tasks.checkpointOf(
            agentToolTurnId("child-d"),
            "chat:discarded"
          )
        ).toBe(2);
        instance.tasks.patchMetadata(agentToolTurnId("child-d"), "chat", {
          keepStream: true
        });
        expect(
          await cancelTurn(instance.deps, agentToolTurnId("child-d"))
        ).toBe(true);
        // The parent's replay of the child's stream leaves out the two
        // chunks the recovery discarded: what follows them is all it reads.
        expect(
          (await agentToolTurnChunks(instance.deps, "child-d")).map((chunk) =>
            JSON.parse(chunk.body)
          )
        ).toEqual([{ type: "text-delta", id: "t1", delta: "Hel" }]);
        // The run's end cleared its checkpoints: the count is kept with the
        // run, where the parent's replay reads it.
        expect(
          (
            instance.tasks.peek(agentToolTurnId("child-d"))?.metadata
              ?.agentTool as { discarded?: number } | undefined
          )?.discarded
        ).toBe(2);
      }
    );
  });

  it("a stop while a turn waits out its retry backoff tells every tab the request ended", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      const requestId = await cutOffIntoBackoff(instance);
      const sent: Array<Record<string, unknown>> = [];
      instance.tabs.push(recordingTab("tab-w", sent));
      expect(await cancelTurn(instance.deps, requestId)).toBe(true);
      expect(sent).toContainEqual(
        expect.objectContaining({
          type: "cf_agent_use_chat_response",
          id: requestId,
          done: true,
          outcome: "aborted"
        })
      );
    });
  });

  it.each([
    ["a stop", "user_cancelled"],
    ["a clear", "cleared"]
  ] as const)(
    "%s while a turn waits out its retry backoff ends its recovery: the hosts' recovering status goes off",
    async (how, reason) => {
      const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
      await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
        const requestId = await cutOffIntoBackoff(instance);
        instance.events.length = 0;
        if (how === "a stop") await cancelTurn(instance.deps, requestId);
        else await clearChat(instance.deps, instance.lane);
        expect(instance.events).toContainEqual({
          type: "chat:recovery:skipped",
          payload: expect.objectContaining({ requestId, reason })
        });
      });
    }
  );

  it("a tab that comes back for a request that completed while it was away is sent the transcript before the end", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        chatRequest("r1", "Hi")
      );
      await instance.resultFor("r1");
      const sent: Array<Record<string, unknown>> = [];
      const back = recordingTab("tab-stale", sent);
      await resumeChat(instance.deps, instance.lane, back, undefined, ["r1"]);
      await replayTurn(instance.deps, back, "r1");
      // The page holds whatever it had drawn when it left: the stored
      // messages replace it, then the request ends.
      expect(sent.map((frame) => frame.type)).toEqual([
        "cf_agent_stream_resuming",
        "cf_agent_chat_messages",
        "cf_agent_use_chat_response"
      ]);
      const history = await instance.sessions.session("s1").getHistory();
      expect(
        (sent[1].messages as Array<{ id: string }>).map((m) => m.id)
      ).toEqual(history.map((message) => message.id));
    });
  });

  it("a stop while a turn waits out its retry backoff stores its reply before the next turn stores its question", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      const requestId = await cutOffIntoBackoff(instance);
      // The next question waits behind it.
      await submitTurn(
        instance.deps,
        instance.lane,
        {
          trigger: "submit-message",
          messages: [
            { id: "u2", role: "user", parts: [{ type: "text", text: "Next" }] }
          ]
        } as never,
        { requestId: "r2" }
      );
      instance.reply = [
        { type: "start", messageId: "a2" },
        { type: "text-start", id: "t2" },
        { type: "text-delta", id: "t2", delta: "Answer" },
        { type: "text-end", id: "t2" },
        { type: "finish" }
      ];
      expect(await cancelTurn(instance.deps, requestId)).toBe(true);
      await instance.resultFor("r2");
      const history = await instance.sessions.session("s1").getHistory();
      expect(history.map((message) => message.id)).toEqual([
        "u1",
        "a1",
        "u2",
        "a2"
      ]);
    });
  });

  it("a stop while a turn streams stores its reply before the next turn stores its question", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      // The first reply streams some text and stays open.
      const respond = instance.host.respond;
      let read!: () => void;
      const streamed = new Promise<void>((resolve) => (read = resolve));
      let first = true;
      instance.host.respond = async (call) => {
        if (!first) return respond(call);
        first = false;
        const chunks = [
          { type: "start", messageId: "a1" },
          { type: "text-start", id: "t1" },
          { type: "text-delta", id: "t1", delta: "Part" }
        ];
        return new ReadableStream({
          pull(controller) {
            const chunk = chunks.shift();
            // Asked for more: what was sent has been taken.
            if (chunk) controller.enqueue(chunk);
            else read();
          }
        }) as never;
      };
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        chatRequest("r1", "one")
      );
      await streamed;
      // The next question waits behind it, and the first is stopped.
      await submitTurn(
        instance.deps,
        instance.lane,
        {
          trigger: "submit-message",
          messages: [
            { id: "u2", role: "user", parts: [{ type: "text", text: "Next" }] }
          ]
        } as never,
        { requestId: "r2" }
      );
      expect(await cancelTurn(instance.deps, "r1")).toBe(true);
      await instance.resultFor("r2");
      const history = await instance.sessions.session("s1").getHistory();
      expect(history.map((message) => message.role)).toEqual([
        "user",
        "assistant",
        "user",
        "assistant"
      ]);
      expect(history[2].id).toBe("u2");
    });
  });

  it("a clear while a turn waits out its retry backoff tells every tab the request ended, once, and nothing is tried again", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      const requestId = await cutOffIntoBackoff(instance);
      const sent: Array<Record<string, unknown>> = [];
      const other: Array<Record<string, unknown>> = [];
      instance.tabs.push(recordingTab("tab-w", sent));
      instance.tabs.push(recordingTab("tab-x", other));
      // Another tab clears the chat while the turn waits to be tried again.
      await clearChat(instance.deps, instance.lane);
      for (const frames of [sent, other]) {
        expect(
          frames.filter(
            (frame) =>
              frame.type === "cf_agent_use_chat_response" &&
              frame.id === requestId &&
              frame.done === true
          )
        ).toEqual([expect.objectContaining({ outcome: "aborted" })]);
      }
      // The run is gone: no attempt follows the clear.
      expect(instance.tasks.peek(requestId)?.status).not.toBe("pending");
      expect(instance.tasks.peek(requestId)?.status).not.toBe("running");
    });
  });

  it.each([
    ["the clear stops the reply", false],
    ["the reply was stopped just before the clear", true]
  ] as const)(
    "a clear that finishes while a tab is being replayed the reply still tells that tab the request ended: %s (CDR-1)",
    async (_how, stoppedFirst) => {
      // In a sub-agent the replay's reads leave the microtask queue, so a
      // clear can run to its end between two of them. The replaying tab was
      // left out of the turn's own end (its replay tells it), and the clear
      // forgets the recorded end the replay would read.
      const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
      await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
        await instance.lifecycle.start();
        // A reply that stays open until its turn is stopped.
        instance.host.respond = async (call) =>
          new ReadableStream({
            async start(controller) {
              controller.enqueue({ type: "start", messageId: "a1" } as never);
              controller.enqueue({ type: "text-start", id: "t1" } as never);
              controller.enqueue({
                type: "text-delta",
                id: "t1",
                delta: "Part"
              } as never);
              await new Promise<void>((resolve) =>
                call.signal.addEventListener("abort", () => resolve())
              );
              controller.close();
            }
          });
        const asker: Array<Record<string, unknown>> = [];
        const first = recordingTab("tab-asker", asker);
        instance.tabs.push(first);
        await chatDispatch(
          instance.deps,
          instance.lane,
          first,
          chatRequest("r1", "Hi")
        );
        await vi.waitFor(() =>
          expect(
            asker.some((frame) => String(frame.body).includes("Part"))
          ).toBe(true)
        );

        const sent: Array<Record<string, unknown>> = [];
        const back = recordingTab("tab-back", sent);
        instance.tabs.push(back);
        await resumeChat(instance.deps, instance.lane, back, undefined, ["r1"]);
        expect(sent.at(-1)).toMatchObject({
          type: "cf_agent_stream_resuming",
          id: "r1"
        });

        // The clear runs to its end inside the replay: at the replay's first
        // read of the stream.
        const streams = instance.streams as unknown as {
          readBatches: (...args: unknown[]) => AsyncIterable<unknown>;
        };
        const readBatches = streams.readBatches.bind(streams);
        let cleared = false;
        streams.readBatches = (...args: unknown[]) => {
          const batches = readBatches(...args);
          if (cleared) return batches;
          cleared = true;
          return (async function* () {
            // Stopped first, the reply's end is recorded before the clear
            // forgets it; else the clear itself stops the reply.
            if (stoppedFirst) {
              await cancelTurn(instance.deps, "r1");
              // The reply's end is recorded and the other tab has it.
              await vi.waitFor(() =>
                expect(asker.some((frame) => frame.done === true)).toBe(true)
              );
            }
            await clearChat(instance.deps, instance.lane);
            yield* batches;
          })();
        };
        await replayTurn(instance.deps, back, "r1");
        streams.readBatches = readBatches;

        const ends = (frames: Array<Record<string, unknown>>) =>
          frames.filter(
            (frame) =>
              frame.type === "cf_agent_use_chat_response" &&
              frame.id === "r1" &&
              frame.done === true
          );
        // The tab that asked heard the end from the turn; the tab that was
        // mid-replay hears it too, once.
        await vi.waitFor(() => expect(ends(asker)).toHaveLength(1));
        await vi.waitFor(() => expect(ends(sent)).toHaveLength(1));
      });
    }
  );

  it("a tab that acknowledges its offer after the reply ended and the chat was cleared has the request's end once: the live one (CDR-1)", async () => {
    // Measured on a deployment: under load a sub-agent's second tab is sent
    // its offer late; by the time it acknowledges, the reply has ended and
    // another tab has cleared the chat, which forgot the recorded end.
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      let finish!: () => void;
      const finished = new Promise<void>((resolve) => (finish = resolve));
      instance.host.respond = async () =>
        new ReadableStream({
          async start(controller) {
            controller.enqueue({ type: "start", messageId: "a1" } as never);
            controller.enqueue({ type: "text-start", id: "t1" } as never);
            controller.enqueue({
              type: "text-delta",
              id: "t1",
              delta: "Part"
            } as never);
            await finished;
            controller.enqueue({ type: "text-end", id: "t1" } as never);
            controller.enqueue({ type: "finish" } as never);
            controller.close();
          }
        });
      const asker: Array<Record<string, unknown>> = [];
      const first = recordingTab("tab-asker", asker);
      instance.tabs.push(first);
      await chatDispatch(
        instance.deps,
        instance.lane,
        first,
        chatRequest("r1", "Hi")
      );
      await vi.waitFor(() =>
        expect(asker.some((frame) => String(frame.body).includes("Part"))).toBe(
          true
        )
      );
      // The second tab is offered the stream while it streams.
      const sent: Array<Record<string, unknown>> = [];
      const back = recordingTab("tab-back", sent);
      instance.tabs.push(back);
      await resumeChat(instance.deps, instance.lane, back, undefined, ["r1"]);
      expect(sent.at(-1)).toMatchObject({
        type: "cf_agent_stream_resuming",
        id: "r1"
      });
      // The reply ends, then another tab clears the chat.
      finish();
      await instance.resultFor("r1");
      await clearChat(instance.deps, instance.lane);
      // A tab that has not acknowledged its offer is sent the turn's end
      // live, as it is sent: that is the one end it has.
      const ends = () =>
        sent.filter(
          (frame) =>
            frame.type === "cf_agent_use_chat_response" &&
            frame.id === "r1" &&
            frame.done === true
        );
      expect(ends()).toHaveLength(1);
      expect(ends()[0]).not.toHaveProperty("replay");
      // Only now does its acknowledgement arrive: the stream and the
      // recorded end are gone, and the replay does not tell it a second time.
      await replayTurn(instance.deps, back, "r1");
      expect(ends()).toHaveLength(1);
    });
  });

  it("a tab replayed a turn that waits out its retry backoff is not told the request ended (CDR-1)", async () => {
    // Nothing streams and no end is recorded, but the request is not over:
    // its run waits to be tried again, and its end comes with that.
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      const requestId = await cutOffIntoBackoff(instance);
      const sent: Array<Record<string, unknown>> = [];
      const back = recordingTab("tab-back", sent);
      instance.tabs.push(back);
      // The tab was offered the stream while the first attempt streamed.
      offeredIn(instance.streams).set(back.id, requestId);
      await replayTurn(instance.deps, back, requestId);
      expect(
        sent.filter(
          (frame) =>
            frame.type === "cf_agent_use_chat_response" &&
            frame.id === requestId &&
            frame.done === true
        )
      ).toEqual([]);
      expect(instance.tasks.peek(requestId)).toMatchObject({
        status: "pending"
      });
    });
  });

  it("a clear while a turn waits out its retry backoff keeps nothing and settles its stream", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      const requestId = await cutOffIntoBackoff(instance);
      await clearChat(instance.deps, instance.lane);
      expect(
        (await instance.streams.status(chatTurnStreamId(requestId)))?.state
      ).not.toBe("streaming");
      expect(await instance.sessions.session("s1").getHistory()).toEqual([]);
    });
  });

  it("a tab that comes back after its request ended is offered it, and its ack replays how it ended", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      // r1 ends while no tab is connected.
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        chatRequest("r1", "Hi")
      );
      await instance.resultFor("r1");
      const sent: Array<Record<string, unknown>> = [];
      const back = recordingTab("tab-b", sent);
      await resumeChat(instance.deps, instance.lane, back, "p1", ["r1"]);
      expect(sent).toEqual([
        { type: "cf_agent_stream_resuming", id: "r1", probeId: "p1" }
      ]);
      await chatDispatch(
        instance.deps,
        instance.lane,
        back,
        JSON.stringify({ type: "cf_agent_stream_resume_ack", id: "r1" })
      );
      // The stored messages come first, then the request's end.
      expect(sent.at(-1)).toMatchObject({
        type: "cf_agent_use_chat_response",
        id: "r1",
        done: true,
        replay: true,
        outcome: "completed"
      });
    });
  });

  it("a new reader on a socket that already had a request's end replayed is offered it again and gets the end once more", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        chatRequest("r1", "Hi")
      );
      await instance.resultFor("r1");
      const sent: Array<Record<string, unknown>> = [];
      const back = recordingTab("tab-b", sent);
      const ack = () =>
        chatDispatch(
          instance.deps,
          instance.lane,
          back,
          JSON.stringify({ type: "cf_agent_stream_resume_ack", id: "r1" })
        );
      const ends = () =>
        sent.filter(
          (frame) =>
            frame.type === "cf_agent_use_chat_response" && frame.done === true
        );
      await resumeChat(instance.deps, instance.lane, back, "p1", ["r1"]);
      await ack();
      expect(ends()).toHaveLength(1);
      // A second acknowledgement of the same offer replays nothing.
      await ack();
      expect(ends()).toHaveLength(1);

      // The chat mounts again on the same socket: a new probe. It is
      // offered the request and acknowledges: the end must reach it, or
      // its stream stays open for good.
      await resumeChat(instance.deps, instance.lane, back, "p2", ["r1"]);
      expect(sent.at(-1)).toEqual({
        type: "cf_agent_stream_resuming",
        id: "r1",
        probeId: "p2"
      });
      await ack();
      expect(ends()).toHaveLength(2);

      // The same reader (no probe) asks again. It had the end of a request
      // that ended well: there is nothing to resume, and it is told so (no
      // offer it would acknowledge and wait on).
      await resumeChat(instance.deps, instance.lane, back, undefined, ["r1"]);
      expect(sent.at(-1)).toEqual({
        type: "cf_agent_stream_resume_none",
        reason: "idle"
      });
      expect(ends()).toHaveLength(2);
    });
  });

  it("a tab that names no request is offered the last turn when it ended in an error, until a later turn ends (#1645)", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const respond = instance.host.respond;
      instance.host.respond = async () => {
        throw new Error("Provider returned HTTP 500.");
      };
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        chatRequest("r1", "Hi")
      );
      await instance.resultFor("r1");

      // A page loaded afterwards waits on nothing, and still learns of it.
      const sent: Array<Record<string, unknown>> = [];
      const fresh = recordingTab("tab-fresh", sent);
      await resumeChat(instance.deps, instance.lane, fresh, "p1");
      expect(sent).toEqual([
        { type: "cf_agent_stream_resuming", id: "r1", probeId: "p1" }
      ]);
      await chatDispatch(
        instance.deps,
        instance.lane,
        fresh,
        JSON.stringify({ type: "cf_agent_stream_resume_ack", id: "r1" })
      );
      // The stored messages come first, then the request's end.
      expect(sent.at(-1)).toMatchObject({
        type: "cf_agent_use_chat_response",
        id: "r1",
        error: true,
        body: "Provider returned HTTP 500."
      });

      // The same reader asks again, with no probe: this socket was told
      // how it ended, so there is nothing to resume (a request ends once
      // on a socket, and no offer is left without its end).
      await resumeChat(instance.deps, instance.lane, fresh);
      expect(sent.at(-1)).toEqual({
        type: "cf_agent_stream_resume_none",
        reason: "idle"
      });
      expect(
        sent.filter(
          (frame) =>
            frame.type === "cf_agent_use_chat_response" && frame.error === true
        )
      ).toHaveLength(1);
      // A probe is a new reader on the socket: it is offered it, and told.
      await resumeChat(instance.deps, instance.lane, fresh, "p1b");
      expect(sent.at(-1)).toEqual({
        type: "cf_agent_stream_resuming",
        id: "r1",
        probeId: "p1b"
      });
      await chatDispatch(
        instance.deps,
        instance.lane,
        fresh,
        JSON.stringify({ type: "cf_agent_stream_resume_ack", id: "r1" })
      );
      expect(
        sent.filter(
          (frame) =>
            frame.type === "cf_agent_use_chat_response" && frame.error === true
        )
      ).toHaveLength(2);

      // A later turn that ends well supersedes it.
      instance.host.respond = respond;
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        chatRequestWith("r2", "u2", "Again")
      );
      await instance.resultFor("r2");
      const later: Array<Record<string, unknown>> = [];
      await resumeChat(
        instance.deps,
        instance.lane,
        recordingTab("tab-later", later),
        "p2"
      );
      expect(later).toEqual([
        { type: "cf_agent_stream_resume_none", reason: "idle", probeId: "p2" }
      ]);
    });
  });

  it("a tab waiting on several requests that ended is told how each ended, the newest after its ack", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        chatRequest("r1", "Hi")
      );
      await instance.resultFor("r1");
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        chatRequestWith("r2", "u2", "Again")
      );
      await instance.resultFor("r2");
      const sent: Array<Record<string, unknown>> = [];
      await resumeChat(
        instance.deps,
        instance.lane,
        recordingTab("tab-m", sent),
        undefined,
        ["r1", "r2"]
      );
      expect(sent[0]).toMatchObject({ id: "r1", done: true, replay: true });
      expect(sent[1]).toEqual({ type: "cf_agent_stream_resuming", id: "r2" });

      // The same reader, having had both ends, asks for both again: there
      // is nothing to resume, and neither end is sent a second time.
      const back = recordingTab("tab-m", sent);
      await chatDispatch(
        instance.deps,
        instance.lane,
        back,
        JSON.stringify({ type: "cf_agent_stream_resume_ack", id: "r2" })
      );
      sent.length = 0;
      await resumeChat(instance.deps, instance.lane, back, undefined, [
        "r1",
        "r2"
      ]);
      expect(sent).toEqual([
        { type: "cf_agent_stream_resume_none", reason: "idle" }
      ]);
    });
  });

  it("a request ends once on a socket: a stop answered at once, then a clear that ends what waits", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const sent: Array<Record<string, unknown>> = [];
      const asker = recordingTab("tab-stop-clear", sent);
      instance.tabs.push(asker);
      const release = await streamThenHold(instance, [
        { type: "start", messageId: "a1" }
      ]);
      await chatDispatch(
        instance.deps,
        instance.lane,
        asker,
        chatRequestWith("r2", "u2", "Two")
      );
      await cancelTurn(instance.deps, "r2", undefined, asker);
      // The clear ends every request that waits, on another path: the tab
      // that was told its stop landed is not told a second end.
      await clearChat(instance.deps, instance.lane);
      release();
      expect(
        sent.filter(
          (frame) =>
            frame.type === "cf_agent_use_chat_response" &&
            frame.id === "r2" &&
            frame.done === true
        )
      ).toEqual([expect.objectContaining({ outcome: "aborted" })]);
    });
  });

  it("two sockets under one connection id are one tab: each is sent a request's end, once", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      // A tab's socket and the one that replaced it before the first
      // closed: the same id, both open.
      const old: Array<Record<string, unknown>> = [];
      const replaced: Array<Record<string, unknown>> = [];
      instance.tabs.push(recordingTab("tab-same", old));
      instance.tabs.push(recordingTab("tab-same", replaced));
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        chatRequest("r1", "Hi")
      );
      await instance.resultFor("r1");
      const ends = (frames: Array<Record<string, unknown>>) =>
        frames.filter(
          (frame) =>
            frame.type === "cf_agent_use_chat_response" &&
            frame.id === "r1" &&
            frame.done === true
        );
      expect(ends(old)).toHaveLength(1);
      expect(ends(replaced)).toHaveLength(1);
    });
  });

  it("a socket that replaces a tab's old one, under the same id, is the same tab: asking again for an end the tab has offers nothing", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const old: Array<Record<string, unknown>> = [];
      const replaced: Array<Record<string, unknown>> = [];
      const oldSocket = recordingTab("tab-again", old);
      instance.tabs.push(oldSocket);
      await chatDispatch(
        instance.deps,
        instance.lane,
        oldSocket,
        chatRequest("r1", "Hi")
      );
      await instance.resultFor("r1");
      // Only the old socket was open when the request ended. Its
      // replacement opens, and the old one closes after that.
      const replacement = recordingTab("tab-again", replaced);
      instance.tabs.push(replacement);
      instance.tabs.splice(instance.tabs.indexOf(oldSocket), 1);
      forgetTab(instance.deps, "tab-again");
      await resumeChat(instance.deps, instance.lane, replacement, undefined, [
        "r1"
      ]);
      expect(replaced).toEqual([
        { type: "cf_agent_stream_resume_none", reason: "idle" }
      ]);
      // The end is kept: another tab, which was not told, is offered it.
      const other: Array<Record<string, unknown>> = [];
      await resumeChat(
        instance.deps,
        instance.lane,
        recordingTab("tab-other", other),
        undefined,
        ["r1"]
      );
      expect(other).toEqual([{ type: "cf_agent_stream_resuming", id: "r1" }]);
    });
  });

  it("a stop for a request that already ended tells the stopping tab how it ended, once", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        chatRequest("r1", "Hi")
      );
      await instance.resultFor("r1");
      // Its run has settled: nothing is left to stop.
      await vi.waitFor(() =>
        expect(instance.tasks.peek("r1")?.status ?? "completed").toBe(
          "completed"
        )
      );
      // A tab that came back after the reply finished (it saw none of its
      // end) stops the request it still shows.
      const sent: Array<Record<string, unknown>> = [];
      const back = recordingTab("tab-late-stop", sent);
      instance.tabs.push(back);
      const stop = JSON.stringify({
        type: "cf_agent_chat_request_cancel",
        id: "r1"
      });
      await chatDispatch(instance.deps, instance.lane, back, stop);
      expect(sent).toEqual([
        expect.objectContaining({
          type: "cf_agent_use_chat_response",
          id: "r1",
          done: true,
          replay: true,
          // How the request ended, not that it was stopped: it was not.
          outcome: "completed"
        })
      ]);
      // A second stop says nothing more.
      await chatDispatch(instance.deps, instance.lane, back, stop);
      expect(sent).toHaveLength(1);
    });
  });

  it("a request refused at once is ended once on its tab: asking for it again replays nothing", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const sent: Array<Record<string, unknown>> = [];
      const asker = recordingTab("tab-refused", sent);
      instance.tabs.push(asker);
      // A request with no body cannot run.
      await chatDispatch(
        instance.deps,
        instance.lane,
        asker,
        JSON.stringify({
          type: "cf_agent_use_chat_request",
          id: "r-bad",
          init: { method: "POST" }
        })
      );
      const ends = () =>
        sent.filter(
          (frame) =>
            frame.type === "cf_agent_use_chat_response" &&
            frame.id === "r-bad" &&
            frame.done === true
        );
      expect(ends()).toEqual([expect.objectContaining({ error: true })]);
      await resumeChat(instance.deps, instance.lane, asker, undefined, [
        "r-bad"
      ]);
      expect(sent.at(-1)).toEqual({
        type: "cf_agent_stream_resume_none",
        reason: "idle"
      });
      expect(ends()).toHaveLength(1);
      // The end is kept: a tab that was not told is offered the request.
      const other: Array<Record<string, unknown>> = [];
      await resumeChat(
        instance.deps,
        instance.lane,
        recordingTab("tab-other-refused", other),
        undefined,
        ["r-bad"]
      );
      expect(other).toEqual([
        { type: "cf_agent_stream_resuming", id: "r-bad" }
      ]);
    });
  });

  it("a request ends once on a socket: a stop answered at once, sent twice, and then the turn's own end", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const sent: Array<Record<string, unknown>> = [];
      const asker = recordingTab("tab-stop", sent);
      instance.tabs.push(asker);
      const release = await streamThenHold(instance, [
        { type: "start", messageId: "a1" }
      ]);
      await chatDispatch(
        instance.deps,
        instance.lane,
        asker,
        chatRequestWith("r2", "u2", "Two")
      );
      // The tab stops the request that waits, twice (a double click).
      await cancelTurn(instance.deps, "r2", undefined, asker);
      await cancelTurn(instance.deps, "r2", undefined, asker);
      release();
      await instance.resultFor("r1");
      await instance.resultFor("r2");
      const ends = (id: string) =>
        sent.filter(
          (frame) =>
            frame.type === "cf_agent_use_chat_response" &&
            frame.id === id &&
            frame.done === true
        );
      // Told at once that it was stopped; the stops after it and the
      // turn's own end, when its place in the lane came, say nothing more.
      expect(ends("r2")).toEqual([
        expect.objectContaining({ outcome: "aborted" })
      ]);
      // The tab saw r1 end as it happened. Asking for it again by id (no
      // probe) offers nothing and ends it no second time.
      expect(ends("r1")).toHaveLength(1);
      await resumeChat(instance.deps, instance.lane, asker, undefined, ["r1"]);
      expect(sent.at(-1)).toEqual({
        type: "cf_agent_stream_resume_none",
        reason: "idle"
      });
      expect(ends("r1")).toHaveLength(1);
    });
  });

  it("a chat clear forgets how earlier requests ended", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        chatRequest("r1", "Hi")
      );
      await instance.resultFor("r1");
      await clearChat(instance.deps, instance.lane);
      const sent: Array<Record<string, unknown>> = [];
      await resumeChat(
        instance.deps,
        instance.lane,
        recordingTab("tab-c", sent),
        undefined,
        ["r1"]
      );
      expect(sent).toEqual([
        { type: "cf_agent_stream_resume_none", reason: "idle" }
      ]);
    });
  });

  it("a request dropped while no tab listened is offered to a tab that comes back for it", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const lane = { ...instance.lane, arrival: "drop" as const };
      const finish = await holdFirstTurn(instance, lane);
      await chatDispatch(
        instance.deps,
        lane,
        tab,
        chatRequestWith("r2", "u2", "two")
      );
      await finish();
      const sent: Array<Record<string, unknown>> = [];
      const back = recordingTab("tab-d2", sent);
      await resumeChat(instance.deps, instance.lane, back, undefined, ["r2"]);
      expect(sent[0]).toEqual({ type: "cf_agent_stream_resuming", id: "r2" });
      await replayTurn(instance.deps, back, "r2");
      // The stored messages come first, then the request's end.
      expect(sent.at(-1)).toMatchObject({
        id: "r2",
        done: true,
        outcome: "skipped"
      });
    });
  });

  it("a programmatic turn runs under the id it is given, retained, with its metadata and checkpoint", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const respond = instance.host.respond;
      let progress: unknown;
      instance.host.respond = async (call) => {
        // A tool reports progress through the run's checkpoint; a reader
        // outside the run sees it while the run is live.
        call.checkpoint.set("agentTool:progress", { done: 1 });
        progress = instance.tasks.checkpointOf(
          call.requestId,
          "agentTool:progress"
        );
        return respond(call);
      };
      const { requestId } = await submitTurn(
        instance.deps,
        instance.lane,
        {
          trigger: "server",
          messages: [
            { id: "u1", role: "user", parts: [{ type: "text", text: "Go" }] }
          ]
        },
        {
          requestId: "agent-tool:run-1",
          retain: true,
          metadata: { agentTool: { runId: "run-1" } }
        }
      );
      expect(requestId).toBe("agent-tool:run-1");
      await instance.tasks.wait(requestId);
      expect(instance.tasks.peek(requestId)).toMatchObject({
        status: "completed",
        metadata: { agentTool: { runId: "run-1" } }
      });
      expect(progress).toEqual({ done: 1 });
      instance.host.respond = respond;
    });
  });

  it("a cancel carries the caller's reason to the run", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      let called!: () => void;
      const inRespond = new Promise<void>((resolve) => (called = resolve));
      const respond = instance.host.respond;
      instance.host.respond = async (call) => {
        called();
        await new Promise<void>((resolve) =>
          call.signal.addEventListener("abort", () => resolve(), { once: true })
        );
        return respond(call);
      };
      const { requestId } = await submitTurn(
        instance.deps,
        instance.lane,
        {
          trigger: "server",
          messages: [
            { id: "u1", role: "user", parts: [{ type: "text", text: "Go" }] }
          ]
        },
        { retain: true }
      );
      await inRespond;
      await cancelTurn(instance.deps, requestId, "parent cancelled");
      await instance.tasks.wait(requestId);
      expect(instance.tasks.peek(requestId)).toMatchObject({
        status: "aborted",
        reason: "parent cancelled"
      });
      instance.host.respond = respond;
    });
  });

  it("a tool result that settles its call and lists client tools replaces the stored ones for its continuation", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const session = instance.sessions.session("s1");
      await session.internal_setConfig(
        CHAT_REQUEST_CONTEXT_KEY,
        JSON.stringify({
          clientTools: [{ name: "locate" }],
          body: { keep: true }
        })
      );
      await session.appendMessage({
        id: "u1",
        role: "user",
        parts: []
      } as never);
      await session.appendMessage({
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool-locate",
            toolCallId: "c1",
            state: "input-available",
            input: {}
          }
        ]
      } as never);
      const done = instance.nextResult();
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        JSON.stringify({
          type: "cf_agent_tool_result",
          toolCallId: "c1",
          toolName: "locate",
          output: {},
          autoContinue: true,
          clientTools: [{ name: "newer" }]
        })
      );
      await done;
      expect(instance.calls[0].clientTools).toEqual([{ name: "newer" }]);
      expect(
        JSON.parse((await session.internal_config(CHAT_REQUEST_CONTEXT_KEY))!)
      ).toEqual({ clientTools: [{ name: "newer" }], body: { keep: true } });
    });
  });

  it("an answer for a reply the chat moved past, asked to continue, is reported dropped as moved on", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const session = instance.sessions.session("s1");
      await session.appendMessage({
        id: "u1",
        role: "user",
        parts: []
      } as never);
      await session.appendMessage({
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool-locate",
            toolCallId: "c1",
            state: "input-available",
            input: {}
          }
        ]
      } as never);
      await session.appendMessage({
        id: "note",
        role: "assistant",
        parts: [{ type: "text", text: "Background job finished." }]
      } as never);
      await answerTool(
        instance.deps,
        instance.lane,
        { kind: "result", toolCallId: "c1", output: {} },
        { autoContinue: true }
      );
      expect(instance.events).toEqual([
        {
          type: "chat:continuation:dropped",
          payload: { requestId: null, reason: "moved_on" }
        }
      ]);
      expect(instance.calls).toHaveLength(0);
    });
  });

  it("a continuation whose reply already went on to the model's answer is skipped and reported as answered", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const session = instance.sessions.session("s1");
      await session.appendMessage({
        id: "u1",
        role: "user",
        parts: []
      } as never);
      await session.appendMessage({
        id: "a1",
        role: "assistant",
        parts: [
          { type: "step-start" },
          {
            type: "tool-locate",
            toolCallId: "c1",
            state: "output-available",
            input: {},
            output: {}
          },
          { type: "step-start" },
          { type: "text", text: "You are in Lisbon." }
        ]
      } as never);
      const done = instance.nextResult();
      await submitTurn(instance.deps, instance.lane, {
        trigger: "tool-answer",
        replyId: "a1"
      });
      expect(await done).toMatchObject({ status: "skipped" });
      expect(instance.calls).toHaveLength(0);
      expect(instance.events.map((event) => event.payload.reason)).toEqual([
        "answered"
      ]);
    });
  });

  it("a tab that answers and asks to continue is offered the continuation's stream", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const session = instance.sessions.session("s1");
      await session.appendMessage({
        id: "u1",
        role: "user",
        parts: []
      } as never);
      await session.appendMessage({
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool-locate",
            toolCallId: "c1",
            state: "input-available",
            input: {}
          }
        ]
      } as never);
      const sent: Array<Record<string, unknown>> = [];
      const answering = {
        id: "tab-a",
        readyState: 1,
        send: (text: string) => sent.push(JSON.parse(text))
      } as unknown as Connection;
      const done = instance.nextResult();
      await chatDispatch(
        instance.deps,
        instance.lane,
        answering,
        JSON.stringify({
          type: "cf_agent_tool_result",
          toolCallId: "c1",
          toolName: "locate",
          output: {},
          autoContinue: true
        })
      );
      const result = await done;
      expect(sent).toContainEqual({
        type: "cf_agent_stream_resuming",
        id: result.requestId
      });
    });
  });

  it("a tool answer's continuation is stored in the message its chunks named: what streamed is what is stored", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const session = instance.sessions.session("s1");
      await session.appendMessage({
        id: "u1",
        role: "user",
        parts: []
      } as never);
      await session.appendMessage({
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool-locate",
            toolCallId: "c1",
            state: "input-available",
            input: {}
          }
        ]
      } as never);
      // A tab that only watches is sent the continuation's frames live.
      const frames: Array<Record<string, unknown>> = [];
      instance.tabs.push(recordingTab("tab-watch", frames));
      const done = instance.nextResult();
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        JSON.stringify({
          type: "cf_agent_tool_result",
          toolCallId: "c1",
          toolName: "locate",
          output: { at: "home" },
          autoContinue: true
        })
      );
      const result = await done;
      const chunks = frames.filter(
        (frame) =>
          frame.type === "cf_agent_use_chat_response" &&
          frame.id === result.requestId &&
          frame.done !== true
      );
      expect(chunks.length).toBeGreaterThan(0);
      // Every chunk names one message: the reply that asked.
      expect(new Set(chunks.map((chunk) => chunk.messageId))).toEqual(
        new Set(["a1"])
      );
      // And that is where it is stored: one assistant message, holding the
      // answered call and every text the chunks streamed, in order.
      const history = await session.getHistory();
      expect(history.map((m) => [m.role, m.id])).toEqual([
        ["user", "u1"],
        ["assistant", "a1"]
      ]);
      const streamed = chunks
        .map(
          (chunk) =>
            JSON.parse(chunk.body as string) as { type: string; delta?: string }
        )
        .filter((chunk) => chunk.type === "text-delta")
        .map((chunk) => chunk.delta)
        .join("");
      expect(streamed.length).toBeGreaterThan(0);
      const stored = (
        history[1].parts as Array<{ type: string; text?: string }>
      )
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("");
      expect(stored).toBe(streamed);
      expect(result.messageId).toBe("a1");
    });
  });

  it("the tab that approves a tool gets the continuation live, chunk by chunk, and its acknowledgement of the offer replays nothing", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const session = instance.sessions.session("s1");
      await session.appendMessage({
        id: "u1",
        role: "user",
        parts: []
      } as never);
      await session.appendMessage({
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool-wipe",
            toolCallId: "c1",
            state: "approval-requested",
            input: {},
            approval: { id: "ap-1" }
          }
        ]
      } as never);
      // The continuation streams one delta, then waits for the test.
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      let streaming!: () => void;
      const started = new Promise<void>((resolve) => (streaming = resolve));
      const respond = instance.host.respond;
      instance.host.respond = async () =>
        new ReadableStream({
          async start(controller) {
            controller.enqueue({ type: "text-start", id: "t1" });
            controller.enqueue({ type: "text-delta", id: "t1", delta: "Wi" });
            await released;
            controller.enqueue({ type: "text-delta", id: "t1", delta: "ped" });
            controller.enqueue({ type: "text-end", id: "t1" });
            controller.close();
          }
        });
      const hooks = instance.host.hooks as {
        transformChunk?: (chunk: { type: string }) => unknown;
      };
      hooks.transformChunk = (chunk) => {
        if (chunk.type === "text-delta") streaming();
        return chunk;
      };
      // The approving tab is a connected tab: it gets broadcasts too.
      const sent: Array<Record<string, unknown>> = [];
      const approving = recordingTab("tab-approve", sent);
      instance.tabs.push(approving);
      const done = instance.nextResult();
      await chatDispatch(
        instance.deps,
        instance.lane,
        approving,
        JSON.stringify({
          type: "cf_agent_tool_approval",
          toolCallId: "c1",
          approved: true,
          autoContinue: true
        })
      );
      await started;
      // It is told which stream its approval started, and gets that
      // stream's chunks as they are sent: it was connected all along, so
      // it is not held back for a replay.
      const offer = sent.find(
        (frame) => frame.type === "cf_agent_stream_resuming"
      );
      expect(offer).toBeDefined();
      const chunksOf = () =>
        sent
          .filter(
            (frame) =>
              frame.type === "cf_agent_use_chat_response" &&
              frame.id === offer?.id &&
              frame.done !== true &&
              typeof frame.body === "string" &&
              frame.body.includes("text-delta")
          )
          .map((frame) => [
            (JSON.parse(frame.body as string) as { delta: string }).delta,
            frame.replay === true
          ]);
      expect(chunksOf()).toEqual([["Wi", false]]);
      // Its acknowledgement of the offer replays nothing: it has had every
      // frame, and a replay would show the text twice.
      await chatDispatch(
        instance.deps,
        instance.lane,
        approving,
        JSON.stringify({ type: "cf_agent_stream_resume_ack", id: offer?.id })
      );
      expect(chunksOf()).toEqual([["Wi", false]]);
      // What streams after it arrives live too, then the end, once.
      release();
      const result = await done;
      expect(chunksOf()).toEqual([
        ["Wi", false],
        ["ped", false]
      ]);
      expect(
        sent.filter((frame) => frame.id === offer?.id && frame.done === true)
      ).toHaveLength(1);
      expect(result.requestId).toBe(offer?.id);
      instance.host.respond = respond;
      delete hooks.transformChunk;
    });
  });

  it("an answer that lands while its batch's continuation waits on the model gets a continuation of its own", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const session = instance.sessions.session("s1");
      await session.appendMessage({
        id: "u1",
        role: "user",
        parts: []
      } as never);
      await session.appendMessage({
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool-locate",
            toolCallId: "c1",
            state: "input-available",
            input: {}
          },
          {
            type: "tool-other",
            toolCallId: "c2",
            state: "approval-responded",
            input: {},
            approval: { id: "ap-2", approved: true }
          }
        ]
      } as never);
      // The first continuation waits on the model.
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const respond = instance.host.respond;
      (instance.host as { respond: typeof respond }).respond = async (call) => {
        await gate;
        return respond(call);
      };
      await answerTool(
        instance.deps,
        instance.lane,
        { kind: "result", toolCallId: "c1", output: {} },
        { autoContinue: true }
      );
      await answerTool(
        instance.deps,
        instance.lane,
        { kind: "result", toolCallId: "c2", output: {} },
        { autoContinue: true }
      );
      const open = instance.tasks.peekList({
        definition: instance.lane.definition,
        lane: instance.lane.lane,
        status: ["pending", "running"],
        results: false
      });
      release();
      expect(open).toHaveLength(2);
    });
  });

  it("a stop drops the continuation an answer already started for the reply that streams", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const release = await streamThenHold(
        instance,
        [
          { type: "start", messageId: "a1" },
          {
            type: "tool-input-available",
            toolCallId: "c1",
            toolName: "ask",
            input: {}
          }
        ],
        [],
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
                  parts: [{ type: "text", text: "Hi" }]
                }
              ],
              clientTools: [{ name: "ask" }]
            })
          }
        })
      );
      // The batch's only call is answered: its continuation waits behind
      // the reply. Then the user stops the reply.
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        toolResult("c1", true)
      );
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        JSON.stringify({ type: "cf_agent_chat_request_cancel", id: "r1" })
      );
      release();
      await instance.resultFor("r1");
      await vi.waitFor(() =>
        expect(
          instance.tasks.peekList({
            definition: instance.lane.definition,
            lane: instance.lane.lane,
            status: ["pending", "running"],
            results: false
          })
        ).toHaveLength(0)
      );
      expect(
        instance.calls.filter((c) => c.trigger === "tool-answer")
      ).toHaveLength(0);
      expect(
        instance.events
          .filter((e) => e.type === "chat:continuation:dropped")
          .map((e) => e.payload.reason)
      ).toEqual(["stopped"]);
    });
  });

  it("a continuation stopped after its first text keeps one text part after the answered call", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const session = instance.sessions.session("s1");
      await session.appendMessage({
        id: "u1",
        role: "user",
        parts: [{ type: "text", text: "Where am I?" }]
      } as never);
      await session.appendMessage({
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool-getUserLocation",
            toolCallId: "c1",
            state: "input-available",
            input: {}
          }
        ]
      } as never);
      // The continuation streams some text, then waits until it is stopped.
      let streamed!: () => void;
      const started = new Promise<void>((resolve) => (streamed = resolve));
      (instance.host as { respond: typeof instance.host.respond }).respond =
        async (call) =>
          new ReadableStream<UIMessageChunk>({
            async start(controller) {
              controller.enqueue({ type: "start" });
              controller.enqueue({ type: "text-start", id: "t2" });
              controller.enqueue({
                type: "text-delta",
                id: "t2",
                delta: "You are"
              });
              streamed();
              await new Promise<void>((resolve) =>
                call.signal.addEventListener("abort", () => resolve(), {
                  once: true
                })
              );
              controller.close();
            }
          });
      const sent: Array<Record<string, unknown>> = [];
      instance.tabs.push(recordingTab("tab-w", sent));
      const done = instance.nextResult();
      await answerTool(
        instance.deps,
        instance.lane,
        { kind: "result", toolCallId: "c1", output: { city: "Lisbon" } },
        { autoContinue: true }
      );
      await started;
      // The tabs were sent the text before the stop.
      await vi.waitFor(() =>
        expect(
          sent.some((frame) => String(frame.body).includes("You are"))
        ).toBe(true)
      );
      const [running] = instance.tasks.peekList({
        definition: instance.lane.definition,
        lane: instance.lane.lane,
        status: ["running"],
        results: false
      });
      await cancelTurn(instance.deps, running.runId);
      await done;
      const reply = (await session.getMessage("a1")) as unknown as {
        parts: Array<{ type: string; text?: string }>;
      };
      expect(reply.parts.map((part) => part.type)).toEqual([
        "tool-getUserLocation",
        "text"
      ]);
    });
  });

  it("a stop that drops a continuation not yet started sends no end for it: the tab never sent that request", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const sent: Array<Record<string, unknown>> = [];
      // The tab that sent the request answers its call and stops it.
      const asker = recordingTab("tab-s", sent);
      instance.tabs.push(asker);
      const release = await streamThenHold(
        instance,
        [
          { type: "start", messageId: "a1" },
          {
            type: "tool-input-available",
            toolCallId: "c1",
            toolName: "ask",
            input: {}
          }
        ],
        [],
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
                  parts: [{ type: "text", text: "Hi" }]
                }
              ],
              clientTools: [{ name: "ask" }]
            })
          }
        })
      );
      // The batch's only call is answered: its continuation waits behind
      // the reply. Then the user stops the reply.
      await chatDispatch(
        instance.deps,
        instance.lane,
        asker,
        toolResult("c1", true)
      );
      // The continuation is a run by now, waiting behind the reply.
      await vi.waitFor(() =>
        expect(
          instance.tasks
            .peekList({
              definition: instance.lane.definition,
              lane: instance.lane.lane,
              status: ["pending"],
              results: false
            })
            .some(
              (run) =>
                instance.tasks.inputOf<{ trigger?: string }>(run.runId)
                  ?.trigger === "tool-answer"
            )
        ).toBe(true)
      );
      await chatDispatch(
        instance.deps,
        instance.lane,
        asker,
        JSON.stringify({ type: "cf_agent_chat_request_cancel", id: "r1" })
      );
      release();
      await instance.resultFor("r1");
      await vi.waitFor(() =>
        expect(
          instance.tasks.peekList({
            definition: instance.lane.definition,
            lane: instance.lane.lane,
            status: ["pending", "running"],
            results: false
          })
        ).toHaveLength(0)
      );
      expect(
        instance.calls.filter((c) => c.trigger === "tool-answer")
      ).toHaveLength(0);
      // One end, the stopped request's own.
      expect(
        sent
          .filter(
            (frame) =>
              frame.type === "cf_agent_use_chat_response" && frame.done === true
          )
          .map((frame) => frame.id)
      ).toEqual(["r1"]);
    });
  });

  it("a continuation stopped after its first text keeps one text part after the answered call", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const session = instance.sessions.session("s1");
      await session.appendMessage({
        id: "u1",
        role: "user",
        parts: [{ type: "text", text: "Where am I?" }]
      } as never);
      await session.appendMessage({
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool-getUserLocation",
            toolCallId: "c1",
            state: "input-available",
            input: {}
          }
        ]
      } as never);
      // The continuation streams some text, then waits until it is stopped.
      let streamed!: () => void;
      const started = new Promise<void>((resolve) => (streamed = resolve));
      (instance.host as { respond: typeof instance.host.respond }).respond =
        async (call) =>
          new ReadableStream<UIMessageChunk>({
            async start(controller) {
              controller.enqueue({ type: "start" });
              controller.enqueue({ type: "text-start", id: "t2" });
              controller.enqueue({
                type: "text-delta",
                id: "t2",
                delta: "You are"
              });
              streamed();
              await new Promise<void>((resolve) =>
                call.signal.addEventListener("abort", () => resolve(), {
                  once: true
                })
              );
              controller.close();
            }
          });
      const sent: Array<Record<string, unknown>> = [];
      instance.tabs.push(recordingTab("tab-w", sent));
      const done = instance.nextResult();
      await answerTool(
        instance.deps,
        instance.lane,
        { kind: "result", toolCallId: "c1", output: { city: "Lisbon" } },
        { autoContinue: true }
      );
      await started;
      // The tabs were sent the text before the stop.
      await vi.waitFor(() =>
        expect(
          sent.some((frame) => String(frame.body).includes("You are"))
        ).toBe(true)
      );
      const [running] = instance.tasks.peekList({
        definition: instance.lane.definition,
        lane: instance.lane.lane,
        status: ["running"],
        results: false
      });
      await cancelTurn(instance.deps, running.runId);
      await done;
      const reply = (await session.getMessage("a1")) as unknown as {
        parts: Array<{ type: string; text?: string }>;
      };
      expect(reply.parts.map((part) => part.type)).toEqual([
        "tool-getUserLocation",
        "text"
      ]);
    });
  });

  it("a stop of a continuation that has not streamed drops the next continuation of its reply", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const session = instance.sessions.session("s1");
      await session.appendMessage({
        id: "u1",
        role: "user",
        parts: []
      } as never);
      await session.appendMessage({
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool-locate",
            toolCallId: "c1",
            state: "input-available",
            input: {}
          },
          {
            type: "tool-other",
            toolCallId: "c2",
            state: "approval-responded",
            input: {},
            approval: { id: "ap-2", approved: true }
          }
        ]
      } as never);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const respond = instance.host.respond;
      let asked = false;
      (instance.host as { respond: typeof respond }).respond = async (call) => {
        asked = true;
        await gate;
        return respond(call);
      };
      await answerTool(
        instance.deps,
        instance.lane,
        { kind: "result", toolCallId: "c1", output: {} },
        { autoContinue: true }
      );
      await answerTool(
        instance.deps,
        instance.lane,
        { kind: "result", toolCallId: "c2", output: {} },
        { autoContinue: true }
      );
      // Past its coalesce window: the continuation has asked the model.
      await vi.waitFor(() => expect(asked).toBe(true));
      const [first] = instance.tasks.peekList({
        definition: instance.lane.definition,
        lane: instance.lane.lane,
        status: ["running"],
        results: false
      });
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        JSON.stringify({
          type: "cf_agent_chat_request_cancel",
          id: first.runId
        })
      );
      release();
      await vi.waitFor(() =>
        expect(
          instance.tasks.peekList({
            definition: instance.lane.definition,
            lane: instance.lane.lane,
            status: ["pending", "running"],
            results: false
          })
        ).toHaveLength(0)
      );
      expect(instance.calls).toHaveLength(1);
    });
  });

  it("a caller's signal loses the turn's listener when the turn ends", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const signal = new AbortController().signal;
      let listeners = 0;
      const add = signal.addEventListener.bind(signal);
      const remove = signal.removeEventListener.bind(signal);
      signal.addEventListener = ((...args: Parameters<typeof add>) => {
        if (args[0] === "abort") listeners++;
        add(...args);
      }) as typeof add;
      signal.removeEventListener = ((...args: Parameters<typeof remove>) => {
        if (args[0] === "abort") listeners--;
        remove(...args);
      }) as typeof remove;
      const done = instance.nextResult();
      await submitTurn(
        instance.deps,
        instance.lane,
        { trigger: "server" },
        { signal }
      );
      await done;
      await vi.waitFor(() => expect(listeners).toBe(0));
    });
  });

  it("a regenerate a later question overtook while it waited is skipped and leaves the stored context alone", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const release = await streamThenHold(instance, [
        { type: "start", messageId: "a1" }
      ]);
      const context = await instance.sessions
        .session("s1")
        .internal_config(CHAT_REQUEST_CONTEXT_KEY);
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        JSON.stringify({
          type: "cf_agent_use_chat_request",
          id: "rg",
          init: {
            method: "POST",
            body: JSON.stringify({
              trigger: "regenerate-message",
              messages: [
                {
                  id: "u1",
                  role: "user",
                  parts: [{ type: "text", text: "Hi" }]
                }
              ],
              owner: "tab-b"
            })
          }
        })
      );
      // Another tab's question is stored while the regenerate waits.
      await instance.sessions
        .session("s1")
        .appendMessage({ id: "u2", role: "user", parts: [] } as never);
      release();
      expect(await instance.resultFor("rg")).toMatchObject({
        status: "skipped"
      });
      expect(instance.calls.filter((c) => c.requestId === "rg")).toEqual([]);
      expect(
        await instance.sessions
          .session("s1")
          .internal_config(CHAT_REQUEST_CONTEXT_KEY)
      ).toBe(context);
    });
  });

  it("a request's end frame names the user messages it came from", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const sent: Array<Record<string, unknown>> = [];
      const sender = {
        id: "tab-a",
        readyState: 1,
        send: (text: string) => sent.push(JSON.parse(text))
      } as unknown as Connection;
      instance.tabs.push(sender);
      const done = instance.nextResult();
      await chatDispatch(
        instance.deps,
        instance.lane,
        sender,
        chatRequestWith("r1", "u1", "Hi")
      );
      await done;
      expect(sent.find((frame) => frame.done === true)).toMatchObject({
        id: "r1",
        messageIds: ["u1"]
      });
    });
  });

  it("a clear tells the tab of a waiting request that it was skipped", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const sent: Array<Record<string, unknown>> = [];
      const sender = recordingTab("tab-x", sent);
      const deps = {
        ...instance.deps,
        webSockets: { getConnections: () => [sender] } as never
      };
      const finish = await holdFirstTurn(instance, instance.lane);
      await chatDispatch(
        deps,
        instance.lane,
        sender,
        chatRequestWith("r2", "u2", "two")
      );
      await clearChat(deps, instance.lane);
      await finish().catch(() => {});
      expect(sent).toContainEqual(
        expect.objectContaining({ id: "r2", done: true, outcome: "skipped" })
      );
    });
  });

  it("a recovered reply's stored transcript goes to the tab that asked too, once, after the end frame", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    const sent: Array<Record<string, unknown>> = [];
    await runInDurableObject(
      stub,
      async (instance: ChatTurnHostObject, state) => {
        await instance.lifecycle.start();
        // The first attempt streams some text, then fails transiently.
        instance.reply = [
          { type: "start", messageId: "a1" },
          { type: "text-start", id: "t1" },
          { type: "text-delta", id: "t1", delta: "Part" },
          { type: "error", errorText: "overloaded" }
        ];
        const hooks = instance.host.hooks;
        (instance.host as { hooks?: ChatHooks }).hooks = {
          ...hooks,
          classifyError: () => "transient"
        };
        const sender = recordingTab("tab-a", sent);
        instance.tabs.push(sender);
        await chatDispatch(
          instance.deps,
          instance.lane,
          sender,
          chatRequestWith("r1", "u1", "Hi")
        );
        await vi.waitFor(() =>
          expect(instance.tasks.peek("r1")).toMatchObject({
            status: "pending",
            waitReason: "retry"
          })
        );
        // The next attempt answers.
        instance.reply = [
          { type: "start", messageId: "a1" },
          { type: "text-start", id: "t2" },
          { type: "text-delta", id: "t2", delta: " and the rest" },
          { type: "text-end", id: "t2" },
          { type: "finish" }
        ];
        backdateTaskWake(state.storage, "r1");
        await state.storage.setAlarm(Date.now());
      }
    );
    await runDurableObjectAlarm(stub);
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await vi.waitFor(() =>
        expect(
          sent.some((frame) => frame.type === "cf_agent_chat_messages")
        ).toBe(true)
      );
      const end = sent.findIndex((frame) => frame.done === true);
      const lists = sent.filter(
        (frame) => frame.type === "cf_agent_chat_messages"
      );
      expect(lists).toHaveLength(1);
      // After the end: a tab still reading the reply's stream keeps what
      // it drew from it over a transcript, so one sent before the end
      // leaves words on screen that an attempt streamed and the chat did
      // not keep.
      expect(sent.indexOf(lists[0])).toBeGreaterThan(end);
      expect(lists[0].messages).toEqual(
        await instance.sessions.session("s1").getHistory()
      );
    });
  });

  it("the other tabs get the stored transcript with the reply before the end frame", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const asked: Array<Record<string, unknown>> = [];
      const watching: Array<Record<string, unknown>> = [];
      const sender = recordingTab("tab-a", asked);
      instance.tabs.push(sender, recordingTab("tab-b", watching));
      const done = instance.nextResult();
      await chatDispatch(
        instance.deps,
        instance.lane,
        sender,
        chatRequestWith("r1", "u1", "Hi")
      );
      await done;
      const list = watching.findIndex(
        (frame) =>
          frame.type === "cf_agent_chat_messages" &&
          JSON.stringify(frame).includes("reply-1")
      );
      const end = watching.findIndex((frame) => frame.done === true);
      expect(list).toBeGreaterThanOrEqual(0);
      expect(list).toBeLessThan(end);
      expect(
        asked.some((frame) => frame.type === "cf_agent_chat_messages")
      ).toBe(false);
    });
  });

  it("the tab that answered is told its continuation's end once when its acknowledgement of the offer comes after that end", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const session = instance.sessions.session("s1");
      await session.appendMessage({
        id: "u1",
        role: "user",
        parts: []
      } as never);
      await session.appendMessage({
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool-ask",
            toolCallId: "c1",
            state: "input-available",
            input: {}
          }
        ]
      } as never);
      (instance.host as { respond: typeof instance.host.respond }).respond =
        async () =>
          new ReadableStream<UIMessageChunk>({
            start(controller) {
              controller.enqueue({ type: "text-start", id: "t2" });
              controller.enqueue({ type: "text-delta", id: "t2", delta: "A" });
              controller.enqueue({ type: "text-end", id: "t2" });
              controller.enqueue({ type: "finish" });
              controller.close();
            }
          });
      const sent: Array<Record<string, unknown>> = [];
      const answering = recordingTab("tab-a", sent);
      instance.tabs.push(answering);
      const done = instance.nextResult();
      await answerTool(
        instance.deps,
        instance.lane,
        { kind: "result", toolCallId: "c1", output: {} },
        { autoContinue: true, connection: answering }
      );
      await done;
      // The tab was offered the continuation and got it live, its end
      // included. Its acknowledgement arrives after that end (a tab's
      // round trip is longer than a short turn).
      const offer = sent.find(
        (frame) => frame.type === "cf_agent_stream_resuming"
      );
      expect(offer).toBeDefined();
      const ends = () =>
        sent.filter(
          (frame) =>
            frame.type === "cf_agent_use_chat_response" &&
            frame.id === offer?.id &&
            frame.done === true
        );
      expect(ends()).toHaveLength(1);
      await chatDispatch(
        instance.deps,
        instance.lane,
        answering,
        JSON.stringify({ type: "cf_agent_stream_resume_ack", id: offer?.id })
      );
      expect(ends()).toHaveLength(1);
    });
  });

  it("the tab that answered gets its continuation's chunks once, however late its ack comes", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const session = instance.sessions.session("s1");
      await session.appendMessage({
        id: "u1",
        role: "user",
        parts: []
      } as never);
      await session.appendMessage({
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool-ask",
            toolCallId: "c1",
            state: "input-available",
            input: {}
          }
        ]
      } as never);
      // The model sends one delta, then the rest once the tab has acked.
      let acked!: () => void;
      const ack = new Promise<void>((resolve) => (acked = resolve));
      (instance.host as { respond: typeof instance.host.respond }).respond =
        async () =>
          new ReadableStream<UIMessageChunk>({
            async start(controller) {
              controller.enqueue({ type: "text-start", id: "t2" });
              controller.enqueue({ type: "text-delta", id: "t2", delta: "A" });
              await ack;
              controller.enqueue({ type: "text-delta", id: "t2", delta: "B" });
              controller.enqueue({ type: "text-end", id: "t2" });
              controller.enqueue({ type: "finish" });
              controller.close();
            }
          });
      const sent: Array<Record<string, unknown>> = [];
      const answering = recordingTab("tab-a", sent);
      instance.tabs.push(answering);
      // The tab's ack arrives after the first delta was streamed (a tab's
      // round trip is longer than the model's first chunk).
      let offered: string | undefined;
      const send = answering.send.bind(answering);
      (answering as { send: typeof send }).send = (text: string) => {
        send(text);
        const frame = JSON.parse(text) as { type?: string; id?: string };
        if (frame.type === "cf_agent_stream_resuming") offered = frame.id;
        if (
          offered !== undefined &&
          frame.type === "cf_agent_use_chat_response" &&
          String((frame as { body?: unknown }).body).includes("text-delta")
        ) {
          const id = offered;
          offered = undefined;
          void chatDispatch(
            instance.deps,
            instance.lane,
            answering,
            JSON.stringify({ type: "cf_agent_stream_resume_ack", id })
          ).then(acked);
        }
      };
      const done = instance.nextResult();
      await answerTool(
        instance.deps,
        instance.lane,
        { kind: "result", toolCallId: "c1", output: {} },
        { autoContinue: true, connection: answering }
      );
      // A tab that never got a live delta acks at the offer's replay.
      setTimeout(() => acked(), 2000);
      await done;
      const deltas = sent.filter(
        (frame) =>
          frame.type === "cf_agent_use_chat_response" &&
          String(frame.body).includes('"delta":"A"')
      );
      expect(deltas).toHaveLength(1);
      // And its end once: the acknowledgement came while it streamed.
      const offer = sent.find(
        (frame) => frame.type === "cf_agent_stream_resuming"
      );
      expect(
        sent.filter(
          (frame) =>
            frame.type === "cf_agent_use_chat_response" &&
            frame.id === offer?.id &&
            frame.done === true
        )
      ).toHaveLength(1);
    });
  });

  for (const withIds of [false, true]) {
    it(`a tab that reconnects, asks to resume${withIds ? " its request" : ""}, then answers gets its continuation's chunks once`, async () => {
      const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
      await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
        await instance.lifecycle.start();
        const session = instance.sessions.session("s1");
        await session.appendMessage({
          id: "u1",
          role: "user",
          parts: []
        } as never);
        await session.appendMessage({
          id: "a1",
          role: "assistant",
          parts: [
            {
              type: "tool-ask",
              toolCallId: "c1",
              state: "input-available",
              input: {}
            }
          ]
        } as never);
        // The model sends one delta, then the rest once the tab has acked
        // the offer of its continuation (or after a while, if none comes).
        let acked!: () => void;
        const ack = new Promise<void>((resolve) => (acked = resolve));
        setTimeout(() => acked(), 1500);
        (instance.host as { respond: typeof instance.host.respond }).respond =
          async () =>
            new ReadableStream<UIMessageChunk>({
              async start(controller) {
                controller.enqueue({ type: "text-start", id: "t2" });
                controller.enqueue({
                  type: "text-delta",
                  id: "t2",
                  delta: "A"
                });
                await ack;
                controller.enqueue({
                  type: "text-delta",
                  id: "t2",
                  delta: "B"
                });
                controller.enqueue({ type: "text-end", id: "t2" });
                controller.enqueue({ type: "finish" });
                controller.close();
              }
            });
        const sent: Array<Record<string, unknown>> = [];
        // A new tab (the one that asked closed after the call): it asks to
        // resume, then answers the tool, and acks any offer it is sent.
        const tab = recordingTab("tab-new", sent);
        const send = tab.send.bind(tab);
        // Its ack arrives after the first live delta (a tab's round trip is
        // longer than the model's first chunk).
        let offered: string | undefined;
        (tab as { send: typeof send }).send = (text: string) => {
          send(text);
          const frame = JSON.parse(text) as { type?: string; id?: string };
          if (frame.type === "cf_agent_stream_resuming") offered = frame.id;
          if (
            offered !== undefined &&
            frame.type === "cf_agent_use_chat_response" &&
            String((frame as { body?: unknown }).body).includes("text-delta")
          ) {
            const id = offered;
            offered = undefined;
            void chatDispatch(
              instance.deps,
              instance.lane,
              tab,
              JSON.stringify({ type: "cf_agent_stream_resume_ack", id })
            ).then(acked);
          }
        };
        instance.tabs.push(tab);
        await resumeChat(
          instance.deps,
          instance.lane,
          tab,
          "p1",
          withIds ? ["r-ask"] : []
        );
        const done = instance.nextResult();
        await answerTool(
          instance.deps,
          instance.lane,
          { kind: "result", toolCallId: "c1", output: {} },
          { autoContinue: true, connection: tab }
        );
        await done;
        await vi.waitFor(() =>
          expect(sent.some((frame) => frame.done === true)).toBe(true)
        );
        // It was offered its continuation (rv-2's path), and every chunk
        // reached it once: live, or replayed, never both.
        expect(sent.map((frame) => frame.type)).toContain(
          "cf_agent_stream_resuming"
        );
        for (const delta of ["A", "B"]) {
          expect(
            sent.filter(
              (frame) =>
                frame.type === "cf_agent_use_chat_response" &&
                String(frame.body).includes(`"delta":"${delta}"`)
            )
          ).toHaveLength(1);
        }
      });
    });
  }

  it("a tab that did not answer is told there is nothing to resume while another tab's continuation waits", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const session = instance.sessions.session("s1");
      await session.appendMessage({
        id: "u1",
        role: "user",
        parts: []
      } as never);
      await session.appendMessage({
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool-ask",
            toolCallId: "c1",
            state: "input-available",
            input: {}
          }
        ]
      } as never);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const respond = instance.host.respond;
      (instance.host as { respond: typeof respond }).respond = async (call) => {
        await gate;
        return respond(call);
      };
      const answeredBy: Array<Record<string, unknown>> = [];
      const other: Array<Record<string, unknown>> = [];
      const done = instance.nextResult();
      await answerTool(
        instance.deps,
        instance.lane,
        { kind: "result", toolCallId: "c1", output: {} },
        { autoContinue: true, connection: recordingTab("tab-a", answeredBy) }
      );
      await resumeChat(
        instance.deps,
        instance.lane,
        recordingTab("tab-b", other)
      );
      release();
      await done;
      expect(other).toEqual([{ type: "cf_agent_stream_resume_none" }]);
    });
  });

  it("a clear tells a tab waiting for a stream at once that none is coming", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const respond = instance.host.respond;
      (instance.host as { respond: typeof respond }).respond = async (call) => {
        await gate;
        return respond(call);
      };
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        chatRequestWith("r1", "u1", "Hi")
      );
      const sent: Array<Record<string, unknown>> = [];
      await resumeChat(
        instance.deps,
        instance.lane,
        recordingTab("tab-w", sent)
      );
      // The clear waits for the turn, which waits on its model.
      const cleared = clearChat(instance.deps, instance.lane);
      await vi.waitFor(() =>
        expect(sent.map((frame) => frame.type)).toEqual([
          "cf_agent_stream_pending",
          "cf_agent_stream_resume_none"
        ])
      );
      release();
      await cleared;
    });
  });

  it("a request whose record cannot be written ends on its tab with an error frame", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const sent: Array<Record<string, unknown>> = [];
      const failing = {
        ...instance.deps,
        tasks: new Proxy(instance.tasks, {
          get(target, key, receiver) {
            if (key === "run") {
              return async () => {
                throw new Error("SQLITE_TOOBIG: string or blob too big");
              };
            }
            const value = Reflect.get(target, key, receiver);
            return typeof value === "function" ? value.bind(target) : value;
          }
        })
      };
      await chatDispatch(
        failing,
        instance.lane,
        recordingTab("tab-x", sent),
        chatRequestWith("r1", "u1", "Hi")
      );
      expect(sent).toContainEqual(
        expect.objectContaining({ id: "r1", done: true, error: true })
      );
      expect(String(sent[0].body)).toContain("SQLITE_TOOBIG");
    });
  });

  it("the list sent with a reply names the messages of waiting requests as queued", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const watching: Array<Record<string, unknown>> = [];
      instance.tabs.push(recordingTab("tab-b", watching));
      const finish = await holdFirstTurn(instance, instance.lane);
      await chatDispatch(
        instance.deps,
        instance.lane,
        recordingTab("tab-c", []),
        chatRequestWith("r2", "u2", "two")
      );
      await finish();
      const lists = watching.filter(
        (frame) => frame.type === "cf_agent_chat_messages"
      );
      expect(
        lists.some(
          (frame) => JSON.stringify(frame.queuedMessageIds) === '["u2"]'
        )
      ).toBe(true);
    });
  });

  it("a chat request with no messages ends on its tab, is kept for a resume by its id, and is published", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const sent: Array<Record<string, unknown>> = [];
      await chatDispatch(
        instance.deps,
        instance.lane,
        recordingTab("tab-x", sent),
        JSON.stringify({
          type: "cf_agent_use_chat_request",
          id: "bad",
          init: { method: "POST", body: JSON.stringify({ text: "hi" }) }
        })
      );
      expect(sent).toContainEqual(
        expect.objectContaining({ id: "bad", done: true, error: true })
      );
      expect(instance.events.map((e) => [e.type, e.payload.stage])).toEqual([
        ["chat:request:failed", "parse"]
      ]);
      const back: Array<Record<string, unknown>> = [];
      await resumeChat(
        instance.deps,
        instance.lane,
        recordingTab("tab-x2", back),
        undefined,
        ["bad"]
      );
      expect(back[0]).toMatchObject({
        type: "cf_agent_stream_resuming",
        id: "bad"
      });
    });
  });

  it("a host turn told to store its context keeps the stored tools it did not bring", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const session = instance.sessions.session("s1");
      await session.internal_setConfig(
        CHAT_REQUEST_CONTEXT_KEY,
        JSON.stringify({
          clientTools: [{ name: "pick" }],
          body: { model: "a" }
        })
      );
      const done = instance.nextResult();
      await submitTurn(
        instance.deps,
        instance.lane,
        { trigger: "server", body: { model: "b" } },
        { storeContext: true }
      );
      await done;
      expect(instance.calls[0].clientTools).toEqual([{ name: "pick" }]);
      expect(
        JSON.parse((await session.internal_config(CHAT_REQUEST_CONTEXT_KEY))!)
      ).toEqual({ clientTools: [{ name: "pick" }], body: { model: "b" } });
    });
  });

  it("a continue told to store its context that has nothing to continue leaves the context alone", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const session = instance.sessions.session("s1");
      const before = JSON.stringify({ body: { model: "stored" } });
      await session.internal_setConfig(CHAT_REQUEST_CONTEXT_KEY, before);
      await session.appendMessage({
        id: "u1",
        role: "user",
        parts: []
      } as never);
      const done = instance.nextResult();
      await submitTurn(
        instance.deps,
        instance.lane,
        { trigger: "server", mode: "continue", body: { model: "skipped" } },
        { storeContext: true }
      );
      expect(await done).toMatchObject({
        status: "skipped",
        reason: "nothing-to-continue"
      });
      expect(await session.internal_config(CHAT_REQUEST_CONTEXT_KEY)).toBe(
        before
      );
    });
  });

  it("a question sent again without the replies after it is answered in their place", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      let done = instance.nextResult();
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        chatRequestWith("r1", "u1", "Hi")
      );
      await done;
      instance.reply = [
        { type: "start", messageId: "reply-2" },
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "Again" },
        { type: "text-end", id: "t1" },
        { type: "finish" }
      ];
      done = instance.nextResult();
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        chatRequestWith("r2", "u1", "Hi")
      );
      await done;
      const ids = (await instance.sessions.session("s1").getHistory()).map(
        (m) => m.id
      );
      expect(ids).toEqual(["u1", "reply-2"]);
    });
  });

  it("a continuation whose reply later messages moved past is skipped and reported as moved on", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const session = instance.sessions.session("s1");
      await session.appendMessage({
        id: "u1",
        role: "user",
        parts: []
      } as never);
      await session.appendMessage({
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool-locate",
            toolCallId: "c1",
            state: "output-available",
            input: {},
            output: {}
          }
        ]
      } as never);
      await session.appendMessage({
        id: "u2",
        role: "user",
        parts: []
      } as never);
      const done = instance.nextResult();
      await submitTurn(instance.deps, instance.lane, {
        trigger: "tool-answer",
        replyId: "a1"
      });
      expect(await done).toMatchObject({ status: "skipped" });
      expect(instance.calls).toHaveLength(0);
      expect(
        instance.events
          .filter((e) => e.type === "chat:continuation:dropped")
          .map((e) => e.payload.reason)
      ).toEqual(["moved_on"]);
    });
  });

  it("a repeated decision does not land on an older message that holds the same call", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const session = instance.sessions.session("s1");
      const asking = (id: string) =>
        ({
          id,
          role: "assistant",
          parts: [
            {
              type: "tool-del",
              toolCallId: "c1",
              state: "approval-requested",
              input: {},
              approval: { id: `ap-${id}` }
            }
          ]
        }) as never;
      await session.appendMessage({
        id: "u1",
        role: "user",
        parts: []
      } as never);
      await session.appendMessage(asking("a1"));
      await session.appendMessage(asking("a2"));
      for (let i = 0; i < 2; i++) {
        await answerTool(instance.deps, instance.lane, {
          kind: "approval",
          toolCallId: "c1",
          approved: false
        });
      }
      expect(JSON.stringify(await session.getMessage("a2"))).toContain(
        "output-denied"
      );
      expect(JSON.stringify(await session.getMessage("a1"))).toContain(
        "approval-requested"
      );
    });
  });

  it("a chunk the turn stores while a tab's replay is being read reaches the tab once", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      // The model sends a first part, one more chunk when told, and the
      // rest when released.
      let more!: () => void;
      const moreAsked = new Promise<void>((resolve) => (more = resolve));
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      const seen: string[] = [];
      instance.host.respond = async () =>
        new ReadableStream({
          async start(controller) {
            for (const chunk of [
              { type: "start", messageId: "a1" },
              { type: "text-start", id: "t1" },
              { type: "text-delta", id: "t1", delta: "one" }
            ]) {
              controller.enqueue(chunk as never);
            }
            await moreAsked;
            controller.enqueue({
              type: "text-delta",
              id: "t1",
              delta: " two"
            } as never);
            await released;
            controller.enqueue({ type: "text-end", id: "t1" } as never);
            controller.close();
          }
        });
      (instance.host.hooks as { transformChunk?: unknown }).transformChunk =
        (chunk: { type: string; delta?: string }) => {
          seen.push(chunk.delta ?? chunk.type);
          return chunk;
        };
      await chatDispatch(
        instance.deps,
        instance.lane,
        tab,
        chatRequest("r1", "Hi")
      );
      await vi.waitFor(() => expect(seen).toContain("one"));
      const sent: Array<Record<string, unknown>> = [];
      const back = recordingTab("tab-back", sent);
      instance.tabs.push(back);
      await resumeChat(instance.deps, instance.lane, back);
      // The next chunk is stored while the replay's first batch is on its
      // way to the tab, which is still held back from live frames.
      const readBatches = instance.streams.readBatches.bind(instance.streams);
      let first = true;
      (instance.streams as { readBatches: typeof readBatches }).readBatches =
        async function* (id, options) {
          for await (const batch of readBatches(id, options)) {
            yield batch;
            if (!first) continue;
            first = false;
            more();
            await vi.waitFor(() => expect(seen).toContain(" two"));
          }
        };
      await replayTurn(instance.deps, back, "r1");
      release();
      await instance.resultFor("r1");
      const bodies = sent
        .filter((frame) => frame.type === "cf_agent_use_chat_response")
        .map((frame) => String(frame.body));
      // Replayed or live, never neither and never both.
      expect(bodies.filter((body) => body.includes('" two"'))).toHaveLength(1);
      expect(sent.filter((frame) => frame.done === true)).toHaveLength(1);
    });
  });

  it("a replay whose write of the buffered chunks fails stops and says so: it does not read again for chunks that were dropped", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      // The second delta of the part waits in the write buffer; the model
      // is paused after it.
      const release = await streamThenHold(instance, [
        { type: "start", messageId: "a1" },
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "one" },
        { type: "text-delta", id: "t1", delta: " two" }
      ]);
      const sent: Array<Record<string, unknown>> = [];
      const back = recordingTab("tab-back", sent);
      instance.tabs.push(back);
      await resumeChat(instance.deps, instance.lane, back);
      // The replay's write of that buffer fails.
      const streams = instance.streams as unknown as {
        __DO_NOT_USE_WILL_BREAK__sync(): { flush(id: string): void };
      };
      const sync = streams.__DO_NOT_USE_WILL_BREAK__sync.bind(streams);
      let reads = 0;
      streams.__DO_NOT_USE_WILL_BREAK__sync = () => {
        const real = sync();
        return new Proxy(real, {
          get(target, key) {
            if (key !== "flush") {
              const value = Reflect.get(target, key, target);
              return typeof value === "function" ? value.bind(target) : value;
            }
            return () => {
              throw new Error("storage write failed");
            };
          }
        });
      };
      const readBatches = instance.streams.readBatches.bind(instance.streams);
      (instance.streams as { readBatches: typeof readBatches }).readBatches =
        function (id, options) {
          reads++;
          return readBatches(id, options);
        };
      await expect(replayTurn(instance.deps, back, "r1")).rejects.toThrow(
        "storage write failed"
      );
      // It did not read at all past the failed write, let alone again and
      // again; the tab is not told the replay is complete, and it is back
      // on the live frames.
      expect(reads).toBe(0);
      expect(sent.some((frame) => frame.replayComplete === true)).toBe(false);
      streams.__DO_NOT_USE_WILL_BREAK__sync = sync;
      release();
      await instance.resultFor("r1");
      expect(sent.some((frame) => frame.done === true)).toBe(true);
    });
  });

  it("a replay that finds nothing new for chunks the attempt stored does not go round: it reads once more and stops", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      // The second delta of the part waits in the write buffer; the model
      // is paused after it.
      const release = await streamThenHold(instance, [
        { type: "start", messageId: "a1" },
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "one" },
        { type: "text-delta", id: "t1", delta: " two" }
      ]);
      const sent: Array<Record<string, unknown>> = [];
      const back = recordingTab("tab-back", sent);
      instance.tabs.push(back);
      await resumeChat(instance.deps, instance.lane, back);
      // The replay's write of that buffer does not land and does not say
      // so: the attempt's last seq points at a chunk the stream lacks.
      const streams = instance.streams as unknown as {
        __DO_NOT_USE_WILL_BREAK__sync(): { flush(id: string): void };
      };
      const sync = streams.__DO_NOT_USE_WILL_BREAK__sync.bind(streams);
      streams.__DO_NOT_USE_WILL_BREAK__sync = () =>
        new Proxy(sync(), {
          get(target, key) {
            if (key === "flush") return () => {};
            const value = Reflect.get(target, key, target);
            return typeof value === "function" ? value.bind(target) : value;
          }
        });
      let reads = 0;
      const readBatches = instance.streams.readBatches.bind(instance.streams);
      (instance.streams as { readBatches: typeof readBatches }).readBatches =
        function (id, options) {
          reads++;
          return readBatches(id, options);
        };
      await replayTurn(instance.deps, back, "r1");
      // One read for what is there, one more that finds nothing: then it
      // stops, and the tab is back on the live frames.
      expect(reads).toBe(2);
      expect(sent.at(-1)).toMatchObject({ replayComplete: true });
      streams.__DO_NOT_USE_WILL_BREAK__sync = sync;
      release();
      await instance.resultFor("r1");
      expect(sent.some((frame) => frame.done === true)).toBe(true);
    });
  });

  it("a turn that ends while a tab's replay is being read ends on that tab: the stored messages, then its end", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const release = await streamThenHold(instance, [
        { type: "start", messageId: "a1" },
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "one" },
        { type: "text-end", id: "t1" }
      ]);
      const sent: Array<Record<string, unknown>> = [];
      const back = recordingTab("tab-back", sent);
      instance.tabs.push(back);
      await resumeChat(instance.deps, instance.lane, back);
      // The turn finishes while the replay's first batch is on its way to
      // the tab, which is still held back from live frames, the end
      // frame included.
      const readBatches = instance.streams.readBatches.bind(instance.streams);
      let first = true;
      (instance.streams as { readBatches: typeof readBatches }).readBatches =
        async function* (id, options) {
          for await (const batch of readBatches(id, options)) {
            yield batch;
            if (!first) continue;
            first = false;
            release();
            await instance.resultFor("r1");
          }
        };
      await replayTurn(instance.deps, back, "r1");
      const ends = sent.filter((frame) => frame.done === true);
      expect(ends).toHaveLength(1);
      expect(ends[0]).toMatchObject({ id: "r1", outcome: "completed" });
      // What it missed is in the stored messages, sent before the end.
      const list = sent
        .filter((frame) => frame.type === "cf_agent_chat_messages")
        .at(-1);
      expect(JSON.stringify(list?.messages)).toContain(" world");
      expect(sent.indexOf(list as never)).toBeLessThan(sent.indexOf(ends[0]));
      // Nothing says the stream is still live.
      expect(sent.some((frame) => frame.replayComplete === true)).toBe(false);
    });
  });

  it("a tab offered a stream gets none of its chunks until it acks, and its end once if it never does", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const release = await streamThenHold(instance, [
        { type: "start", messageId: "a1" },
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "one" }
      ]);
      const sent: Array<Record<string, unknown>> = [];
      const back = recordingTab("tab-back", sent);
      instance.tabs.push(back);
      await resumeChat(instance.deps, instance.lane, back);
      expect(sent[0]).toMatchObject({
        type: "cf_agent_stream_resuming",
        id: "r1"
      });
      release();
      await instance.resultFor("r1");
      // None of r1's chunks reached it live: it had not acked. Its end
      // did: the tab waits on the turn, and no replay will bring it.
      const frames = sent.filter(
        (frame) =>
          frame.id === "r1" && frame.type === "cf_agent_use_chat_response"
      );
      expect(frames.map((frame) => frame.done)).toEqual([true]);
      // An acknowledgement after that brings no second end.
      await replayTurn(instance.deps, back, "r1");
      expect(sent.filter((frame) => frame.done === true)).toHaveLength(1);
    });
  });

  it("live frames carry each chunk's seq, and a replay repeats them and ends a live stream with replayComplete", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const live: Array<Record<string, unknown>> = [];
      instance.tabs.push(recordingTab("tab-live", live));
      const release = await streamThenHold(instance, [
        { type: "start", messageId: "a1" },
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "one" }
      ]);
      const back: Array<Record<string, unknown>> = [];
      const tabBack = recordingTab("tab-back", back);
      await resumeChat(instance.deps, instance.lane, tabBack);
      await replayTurn(instance.deps, tabBack, "r1");
      release();
      await instance.resultFor("r1");
      const liveSeqs = live
        .filter((f) => f.id === "r1" && f.done === false && f.body)
        .map((f) => f.seq);
      const replayed = back.filter((f) => f.replay === true && f.body);
      expect(liveSeqs.slice(0, replayed.length)).toEqual(
        replayed.map((f) => f.seq)
      );
      expect(typeof liveSeqs[0]).toBe("number");
      expect(back.find((f) => f.replayComplete === true)).toMatchObject({
        id: "r1",
        done: false,
        replay: true
      });
    });
  });

  it("an ack for a request the chat does not know sends nothing", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const sent: Array<Record<string, unknown>> = [];
      await chatDispatch(
        instance.deps,
        instance.lane,
        recordingTab("tab-x", sent),
        JSON.stringify({ type: "cf_agent_stream_resume_ack", id: "nobody" })
      );
      expect(sent).toEqual([]);
    });
  });

  it("a closed tab is forgotten: it waits for no stream and is offered none", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const release = await streamThenHold(instance, [
        { type: "start", messageId: "a1" }
      ]);
      const sent: Array<Record<string, unknown>> = [];
      await resumeChat(
        instance.deps,
        instance.lane,
        recordingTab("tab-gone", sent)
      );
      expect(offeredIn(instance.streams).get("tab-gone")).toBe("r1");
      forgetTab(instance.deps, "tab-gone");
      expect(offeredIn(instance.streams).has("tab-gone")).toBe(false);
      expect(parkedIn(instance.streams, "s1").has("tab-gone")).toBe(false);
      release();
      await instance.resultFor("r1");
    });
  });

  it("every tab is sent the message a tool answer updated, and a repeated answer sends nothing", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const session = instance.sessions.session("s1");
      await session.appendMessage({
        id: "u1",
        role: "user",
        parts: []
      } as never);
      await session.appendMessage({
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool-pick",
            toolCallId: "c1",
            state: "input-available",
            input: {}
          }
        ]
      } as never);
      const sent: Array<Record<string, unknown>> = [];
      instance.tabs.push(recordingTab("tab-w", sent));
      const answer = {
        kind: "result" as const,
        toolCallId: "c1",
        output: { ok: true }
      };
      expect(await answerTool(instance.deps, instance.lane, answer)).toBe(true);
      expect(sent).toEqual([
        expect.objectContaining({
          type: "cf_agent_message_updated",
          message: expect.objectContaining({ id: "a1" })
        })
      ]);
      expect(await answerTool(instance.deps, instance.lane, answer)).toBe(
        false
      );
      expect(sent).toHaveLength(1);
    });
  });

  it("a tab that stops a waiting request it did not send is told it ended", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const release = await streamThenHold(instance, [
        { type: "start", messageId: "a1" }
      ]);
      // Sent by a tab that has gone; stopped by another.
      await chatDispatch(
        instance.deps,
        instance.lane,
        recordingTab("tab-gone", []),
        chatRequestWith("r2", "u2", "two")
      );
      const sent: Array<Record<string, unknown>> = [];
      const stopper = recordingTab("tab-stop", sent);
      instance.tabs.push(stopper);
      await chatDispatch(
        instance.deps,
        instance.lane,
        stopper,
        JSON.stringify({ type: "cf_agent_chat_request_cancel", id: "r2" })
      );
      expect(sent).toContainEqual(
        expect.objectContaining({ id: "r2", done: true, outcome: "aborted" })
      );
      release();
      await instance.resultFor("r2");
    });
  });

  it("a turn submitted with chat.keepStream keeps its stream, completed, after its reply is stored", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const done = instance.nextResult();
      await submitTurn(
        instance.deps,
        instance.lane,
        { trigger: "server" },
        { requestId: "kept", metadata: { chat: { keepStream: true } } }
      );
      await done;
      expect(
        (await instance.streams.status(chatTurnStreamId("kept")))?.state
      ).toBe("completed");
      const other = instance.nextResult();
      await submitTurn(
        instance.deps,
        instance.lane,
        { trigger: "server" },
        {
          requestId: "dropped"
        }
      );
      await other;
      expect(
        await instance.streams.status(chatTurnStreamId("dropped"))
      ).toBeFalsy();
    });
  });
});
