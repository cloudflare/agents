import { recentChatTerminal } from "../../chat/recent-terminals";
import { isReplayChunk } from "../../chat/message-builder";
import { env, runInDurableObject } from "cloudflare:test";
import { readUIMessageStream, type UIMessage, type UIMessageChunk } from "ai";
import { describe, expect, it, vi } from "vitest";
import type { ChatTurnHostObject } from "../capabilities/chat-turn";
import {
  CHAT_CLEARED,
  chatRecoveryGaveUp,
  chatTurnDefinition,
  heldTrustIn,
  chatTurnStreamId,
  giveUpSealedTurn,
  tellEnd,
  runningChatTurn
} from "../../chat/chat-host";
import { seedTaskRun } from "../capabilities/tasks";
import type { TaskStep } from "../../tasks/types";
import { stashCurrentFiber } from "../../fiber-runs";
import { TaskSettlement } from "../../tasks/settlement";
import { TaskCancellation } from "../../tasks/replay";
import type { ChatHost } from "../../chat/chat-host";
import { ChatStreamStalledError } from "../../chat/stall-watchdog";

/** A later attempt of run `id`, as Tasks hands it after a reset. */
function laterAttempt(
  id: string,
  attempt = 2,
  signal: AbortSignal = new AbortController().signal,
  checkpoint = new Map<string, unknown>()
): TaskStep {
  return {
    id,
    attempt,
    checkpoint: {
      get: (key: string) => checkpoint.get(key),
      set: (key: string, value: unknown) => void checkpoint.set(key, value)
    },
    createdAt: 0,
    sleep: async () => {},
    signal,
    local: undefined,
    interrupted: null,
    do: async (_name: string, fn: () => unknown) => fn()
  } as unknown as TaskStep;
}

async function runTurn(instance: ChatTurnHostObject, input: unknown) {
  await instance.lifecycle.start();
  const receipt = await instance.tasks.run("__cf_chat_turn", input as never, {
    start: "now"
  });
  return receipt.runId;
}

describe("chatTurnDefinition", () => {
  it("calls respond with the transcript, streams the reply and stores it", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      await instance.sessions.session("s1").appendMessage({
        id: "u1",
        role: "user",
        parts: [{ type: "text", text: "Hi" }]
      } as never);

      const runId = await runTurn(instance, {
        trigger: "submit-message",
        questionId: "u1",
        body: { model: "m" }
      });

      expect(instance.calls).toHaveLength(1);
      expect(instance.calls[0]).toMatchObject({
        session: "s1",
        requestId: runId,
        attempt: 1,
        mode: "answer",
        trigger: "submit-message",
        questionId: "u1",
        body: { model: "m" }
      });
      expect(instance.calls[0].messages.map((m) => m.id)).toEqual(["u1"]);
      const history = await instance.sessions.session("s1").getHistory();
      expect(history.map((m) => m.role)).toEqual(["user", "assistant"]);
      expect(JSON.stringify(history[1])).toContain("Hello");
      // The cutover dropped the stream with the reply stored.
      expect(await instance.streams.status(chatTurnStreamId(runId))).toBeNull();
      expect(instance.results).toEqual([
        { requestId: runId, status: "completed", messageId: history[1].id }
      ]);
    });
  });

  it("builds a reply without copying it once per delta: the copies do not grow with the reply", async () => {
    // The AI SDK's message reader copies the whole message for each chunk
    // it reads. Fed a delta at a time, a reply of n deltas was copied n
    // times, so its cost grew with the square of its size (BIG-1).
    const copies = async (deltas: number) => {
      const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
      return runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
        await instance.lifecycle.start();
        await instance.sessions.session("s1").appendMessage({
          id: "u1",
          role: "user",
          parts: [{ type: "text", text: "Hi" }]
        } as never);
        instance.reply = [
          { type: "start", messageId: "a1" },
          { type: "text-start", id: "t1" },
          ...Array.from({ length: deltas }, (_unused, i) => ({
            type: "text-delta" as const,
            id: "t1",
            delta: `w${i} `
          })),
          { type: "text-end", id: "t1" },
          { type: "finish" }
        ];
        const clone = globalThis.structuredClone;
        let count = 0;
        globalThis.structuredClone = ((value: unknown, options?: never) => {
          count++;
          return clone(value, options);
        }) as typeof structuredClone;
        try {
          await runTurn(instance, {
            trigger: "submit-message",
            questionId: "u1"
          });
        } finally {
          globalThis.structuredClone = clone;
        }
        const history = await instance.sessions.session("s1").getHistory();
        // Every delta is in the stored reply, in order.
        expect(
          (history[1].parts as Array<{ type: string; text?: string }>).find(
            (part) => part.type === "text"
          )?.text
        ).toBe(
          Array.from({ length: deltas }, (_unused, i) => `w${i} `).join("")
        );
        return count;
      });
    };
    const few = await copies(4);
    const many = await copies(400);
    expect(many).toBe(few);
  });

  it("builds the message the reader builds a chunk at a time, also when a delta in the middle of a run carries provider metadata", async () => {
    const chunks = [
      { type: "start", messageId: "a1" },
      { type: "reasoning-start", id: "r1" },
      { type: "reasoning-delta", id: "r1", delta: "think " },
      { type: "reasoning-delta", id: "r1", delta: "hard" },
      { type: "reasoning-end", id: "r1" },
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", delta: "one " },
      { type: "text-delta", id: "t1", delta: "two " },
      {
        type: "text-delta",
        id: "t1",
        delta: "three ",
        providerMetadata: { test: { mark: 1 } }
      },
      { type: "text-delta", id: "t1", delta: "four " },
      { type: "text-delta", id: "t1", delta: "five" },
      { type: "text-end", id: "t1" },
      { type: "finish" }
    ] as UIMessageChunk[];
    let expected: UIMessage | undefined;
    for await (const snapshot of readUIMessageStream({
      stream: new ReadableStream<UIMessageChunk>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk);
          controller.close();
        }
      })
    })) {
      expected = snapshot;
    }
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      await instance.sessions.session("s1").appendMessage({
        id: "u1",
        role: "user",
        parts: [{ type: "text", text: "Hi" }]
      } as never);
      instance.reply = chunks;
      await runTurn(instance, { trigger: "submit-message", questionId: "u1" });
      const history = await instance.sessions.session("s1").getHistory();
      expect(history[1].parts).toEqual(expected?.parts);
      expect(JSON.stringify(history[1].parts)).toContain(
        "one two three four five"
      );
    });
  });

  it("builds a reply without copying it once per delta even when every delta carries distinct providerMetadata", async () => {
    const copies = async (deltas: number) => {
      const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
      return runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
        await instance.lifecycle.start();
        await instance.sessions.session("s1").appendMessage({
          id: "u1",
          role: "user",
          parts: [{ type: "text", text: "Hi" }]
        } as never);
        instance.reply = [
          { type: "start", messageId: "a1" },
          { type: "text-start", id: "t1" },
          ...Array.from(
            { length: deltas },
            (_unused, i) =>
              ({
                type: "text-delta" as const,
                id: "t1",
                delta: `w${i} `,
                providerMetadata: { test: { seq: i } }
              }) as UIMessageChunk
          ),
          { type: "text-end", id: "t1" },
          { type: "finish" }
        ];
        const clone = globalThis.structuredClone;
        let count = 0;
        globalThis.structuredClone = ((value: unknown, options?: never) => {
          count++;
          return clone(value, options);
        }) as typeof structuredClone;
        try {
          await runTurn(instance, {
            trigger: "submit-message",
            questionId: "u1"
          });
        } finally {
          globalThis.structuredClone = clone;
        }
        const history = await instance.sessions.session("s1").getHistory();
        const textPart = (
          history[1].parts as Array<{
            type: string;
            text?: string;
            providerMetadata?: { test?: { seq?: number } };
          }>
        ).find((part) => part.type === "text");
        expect(textPart?.text).toBe(
          Array.from({ length: deltas }, (_unused, i) => `w${i} `).join("")
        );
        expect(textPart?.providerMetadata).toEqual({
          test: { seq: deltas - 1 }
        });
        return count;
      });
    };
    const few = await copies(4);
    const many = await copies(400);
    expect(many).toBe(few);
  });

  it("runs a step of the call once across attempts", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      let ran = 0;
      const respond = instance.host.respond;
      instance.host.respond = async (call) => {
        await call.step("tool-1", async () => ++ran);
        await call.step("tool-1", async () => ++ran);
        return respond(call);
      };
      await runTurn(instance, { trigger: "server" });
      expect(ran).toBe(1);
    });
  });

  it("stores nothing and reports skipped when respond answers nothing", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      instance.reply = null;
      const runId = await runTurn(instance, { trigger: "server" });
      expect(await instance.sessions.session("s1").getHistory()).toEqual([]);
      expect(instance.results).toEqual([
        { requestId: runId, status: "skipped" }
      ]);
    });
  });

  it("continues the reply an earlier attempt was cut off in, settling its cut-off tool", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const session = instance.sessions.session("s1");
      await session.appendMessage({
        id: "u1",
        role: "user",
        parts: [{ type: "text", text: "Hi" }]
      } as never);
      // The earlier attempt streamed some text and a tool call, then the
      // object reset: the stream is still open.
      const cut = await instance.streams.open(chatTurnStreamId("run-1"), {
        tag: "run-1"
      });
      for (const chunk of [
        { type: "start", messageId: "a1" },
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "Hel" },
        { type: "text-end", id: "t1" },
        {
          type: "tool-input-available",
          toolCallId: "c1",
          toolName: "x",
          input: {}
        }
      ]) {
        cut.append(chunk as never);
      }
      instance.reply = [
        { type: "start", messageId: "other" },
        { type: "text-start", id: "t2" },
        { type: "text-delta", id: "t2", delta: "lo" },
        { type: "text-end", id: "t2" },
        { type: "finish" }
      ];

      const result = await chatTurnDefinition(
        {
          tasks: instance.tasks,
          streams: instance.streams,
          sessions: instance.sessions,
          kv: instance.kv,
          session: "s1"
        },
        instance.host
      )({ trigger: "submit-message" }, laterAttempt("run-1"));

      expect(instance.calls[0]).toMatchObject({
        mode: "continue",
        replyId: "a1",
        attempt: 2
      });
      // The model sees the cut-off reply, its tool call settled.
      const sent = instance.calls[0].messages.at(-1);
      expect(sent?.id).toBe("a1");
      expect(JSON.stringify(sent)).toContain("output-error");
      const history = await session.getHistory();
      expect(history.map((m) => m.id)).toEqual(["u1", "a1"]);
      expect(JSON.stringify(history[1])).toContain("Hel");
      expect(JSON.stringify(history[1])).toContain("lo");
      // The text the cut left mid-stream is stored finished.
      expect(JSON.stringify(history[1])).not.toContain('"state":"streaming"');
      expect(result).toEqual({
        requestId: "run-1",
        status: "completed",
        messageId: "a1"
      });
      expect(
        await instance.streams.status(chatTurnStreamId("run-1"))
      ).toBeNull();
    });
  });

  it("a tool-answer turn continues the reply that asked for the tool", async () => {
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
            state: "output-available",
            input: {},
            output: { city: "Lisbon" }
          }
        ]
      } as never);

      await runTurn(instance, { trigger: "tool-answer" });
      expect(instance.calls[0]).toMatchObject({
        mode: "continue",
        replyId: "a1"
      });
      const history = await session.getHistory();
      expect(history.map((m) => m.id)).toEqual(["u1", "a1"]);
      expect(JSON.stringify(history[1])).toContain("Lisbon");
      expect(JSON.stringify(history[1])).toContain("Hello");
    });
  });

  const definitionOf = (instance: ChatTurnHostObject, host: ChatHost) =>
    chatTurnDefinition(
      {
        tasks: instance.tasks,
        streams: instance.streams,
        sessions: instance.sessions,
        kv: instance.kv,
        session: "s1",
        emit: (type, payload) => void instance.events.push({ type, payload })
      },
      host
    );

  async function cutOff(instance: ChatTurnHostObject, runId: string) {
    await instance.lifecycle.start();
    const cut = await instance.streams.open(chatTurnStreamId(runId), {
      tag: runId
    });
    for (const chunk of [
      { type: "start", messageId: "a1" },
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", delta: "Hel" }
    ]) {
      cut.append(chunk as never);
    }
  }

  it("gives up on a cut-off turn past its attempt budget, with the app's message and reason", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await cutOff(instance, "run-1");
      const exhausted: Array<{ reason: string; attempt: number }> = [];
      const told: Array<Record<string, unknown>> = [];
      // Two attempts were made before, the last a minute ago, and none has
      // streamed more since the first was counted.
      const counted = new Map<string, unknown>([
        [
          "chat:incident",
          {
            incidentId: "run-1",
            requestId: "run-1",
            recoveryKind: "continue",
            attempt: 2,
            maxAttempts: 2,
            status: "attempting",
            firstSeenAt: Date.now() - 120_000,
            lastAttemptAt: Date.now() - 60_000,
            lastProgressAt: Date.now() - 120_000,
            progress: 1_000,
            workBaseline: 0
          }
        ]
      ]);
      const result = await definitionOf(instance, {
        ...instance.host,
        options: {
          recovery: {
            maxAttempts: 2,
            terminalMessage: "Sorry, that did not work.",
            onExhausted: (context) => {
              told.push(context as unknown as Record<string, unknown>);
              exhausted.push({
                reason: context.reason,
                attempt: context.attempt
              });
            }
          }
        }
      })(
        { trigger: "submit-message" },
        laterAttempt("run-1", 3, undefined, counted)
      );
      // The end names the reply the turn kept, and says it was given up.
      expect(result).toEqual({
        requestId: "run-1",
        status: "error",
        error: "Sorry, that did not work.",
        gaveUp: true,
        messageId: "a1"
      });
      expect(exhausted).toEqual([
        { reason: "max_attempts_exceeded", attempt: 3 }
      ]);
      // The app is told which request, the message its client gets, and
      // what the turn had streamed.
      expect(told[0]).toMatchObject({
        recoveryRootRequestId: "run-1",
        terminalMessage: "Sorry, that did not work.",
        partialText: "Hel"
      });
      expect(
        instance.events.find(
          (event) => event.type === "chat:recovery:exhausted"
        )
      ).toMatchObject({ payload: { reason: "max_attempts_exceeded" } });
      expect(instance.calls).toEqual([]);
      expect(
        await instance.streams.status(chatTurnStreamId("run-1"))
      ).toMatchObject({ state: "errored" });
      // What it streamed stays stored.
      const history = await instance.sessions.session("s1").getHistory();
      expect(JSON.stringify(history)).toContain("Hel");
    });
  });

  it("tells Tasks it has counted an interrupted attempt it goes on from, and not one it gives up", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await cutOff(instance, "run-1");
      const counted: string[] = [];
      const tasks = instance.tasks as unknown as {
        interruptionsCounted(runId: string): void;
      };
      tasks.interruptionsCounted = (runId) => void counted.push(runId);
      // Continued: the budget counted this interruption, so the count a
      // sub-agent's Lifecycle keeps for the run's wake starts again.
      await definitionOf(instance, instance.host)(
        { trigger: "submit-message" },
        laterAttempt("run-1", 2)
      );
      expect(counted).toEqual(["run-1"]);

      // Given up: nothing more runs, so there is nothing to start again.
      await cutOff(instance, "run-2");
      await definitionOf(instance, {
        ...instance.host,
        options: { recovery: false }
      })({ trigger: "submit-message" }, laterAttempt("run-2", 2));
      expect(counted).toEqual(["run-1"]);
    });
  });

  it("a turn cut off while its reply waits on a client tool is not given up by the budget: it waits for the answer", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      await instance.sessions.session("s1").appendMessage({
        id: "u1",
        role: "user",
        parts: [{ type: "text", text: "Hi" }]
      } as never);
      const cut = await instance.streams.open(chatTurnStreamId("run-w"), {
        tag: "run-w"
      });
      for (const chunk of [
        { type: "start", messageId: "a1" },
        {
          type: "tool-input-available",
          toolCallId: "c1",
          toolName: "ask",
          input: {}
        }
      ]) {
        cut.append(chunk as never);
      }
      const recoveries: number[] = [];
      // The attempt limit was reached before, a minute ago, with nothing
      // streamed since.
      const kept = new Map<string, unknown>([
        [
          "chat:incident",
          {
            incidentId: "run-w",
            requestId: "run-w",
            recoveryKind: "continue",
            attempt: 2,
            maxAttempts: 2,
            status: "attempting",
            firstSeenAt: Date.now() - 120_000,
            lastAttemptAt: Date.now() - 60_000,
            progress: 1_000,
            workBaseline: 0
          }
        ]
      ]);
      const result = await definitionOf(instance, {
        ...instance.host,
        hooks: {
          ...instance.host.hooks,
          onRecovery: (context) => void recoveries.push(context.attempt)
        },
        options: { recovery: { maxAttempts: 2 } }
      })(
        {
          trigger: "submit-message",
          questionId: "u1",
          clientTools: [{ name: "ask" }]
        },
        laterAttempt("run-w", 2, undefined, kept)
      );
      expect(result).toMatchObject({
        requestId: "run-w",
        status: "skipped",
        reason: "awaiting-client"
      });
      // The model is not asked. The app was, and did not object.
      expect(instance.calls).toEqual([]);
      expect(recoveries).toHaveLength(1);
      expect(kept.get("chat:incident")).toMatchObject({ status: "attempting" });
      // Its recovery is over for now: the client's answer starts a turn of
      // its own. A host showing it as recovering stops.
      expect(
        instance.events
          .filter((event) => event.type.startsWith("chat:recovery:"))
          .map((event) => [
            event.type,
            event.payload.reason,
            event.payload.recoveryKind
          ])
          .at(-1)
      ).toEqual([
        "chat:recovery:skipped",
        "awaiting_client_interaction",
        // What the recovery was of, as the released event said: a reply.
        "continue"
      ]);
    });
  });

  it("a turn cut off before it streamed is offered to the app and counted by the budget, which gives it up at the interrupted-attempts limit", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      await instance.sessions.session("s1").appendMessage({
        id: "u1",
        role: "user",
        parts: [{ type: "text", text: "Hi" }]
      } as never);
      const counted: string[] = [];
      const tasks = instance.tasks as unknown as {
        interruptionsCounted(runId: string): void;
      };
      tasks.interruptionsCounted = (runId) => void counted.push(runId);
      const recoveries: Array<{ attempt: number; partialText: string }> = [];
      const reasons: string[] = [];
      const kept = new Map<string, unknown>();
      const definition = definitionOf(instance, {
        ...instance.host,
        hooks: {
          ...instance.host.hooks,
          onRecovery: (context) =>
            void recoveries.push({
              attempt: context.attempt,
              partialText: context.partialText
            })
        },
        options: {
          recovery: {
            maxInterruptedAttempts: 2,
            terminalMessage: "Gave up.",
            onExhausted: (context) => void reasons.push(context.reason)
          }
        }
      });
      const input = { trigger: "submit-message", questionId: "u1" } as const;
      // The first attempt died before its model sent anything: there is no
      // stream. The second is asked about, counted, and answers.
      expect(
        await definition(input, laterAttempt("run-p", 2, undefined, kept))
      ).toMatchObject({ status: "completed" });
      expect(recoveries).toEqual([{ attempt: 1, partialText: "" }]);
      expect(counted).toEqual(["run-p"]);
      expect(instance.calls).toHaveLength(1);
    });
    const again = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(again, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      await instance.sessions.session("s1").appendMessage({
        id: "u1",
        role: "user",
        parts: [{ type: "text", text: "Hi" }]
      } as never);
      const reasons: string[] = [];
      // One attempt died before; the one in flight was in an isolate that
      // is gone: that makes two, the limit.
      const kept = new Map<string, unknown>([
        [
          "chat:incident",
          {
            incidentId: "run-q",
            requestId: "run-q",
            recoveryKind: "retry",
            attempt: 1,
            maxAttempts: 10,
            status: "attempting",
            firstSeenAt: Date.now() - 120_000,
            lastAttemptAt: Date.now() - 60_000,
            progress: 0,
            workBaseline: 0,
            interruptedAttempts: 1,
            attemptsInFlight: [{ isolate: "an-isolate-that-died", token: "t" }]
          }
        ]
      ]);
      const result = await definitionOf(instance, {
        ...instance.host,
        options: {
          recovery: {
            maxInterruptedAttempts: 2,
            terminalMessage: "Gave up.",
            onExhausted: (context) => void reasons.push(context.reason)
          }
        }
      })(
        { trigger: "submit-message", questionId: "u1" },
        laterAttempt("run-q", 3, undefined, kept)
      );
      expect(result).toMatchObject({
        status: "error",
        error: "Gave up.",
        gaveUp: true
      });
      expect(reasons).toEqual(["interrupted_attempts_exceeded"]);
      expect(instance.calls).toEqual([]);
    });
  });

  it("gives up a turn whose attempts keep dying, at the interrupted-attempts limit, even when each streamed more", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await cutOff(instance, "run-1");
      const reasons: string[] = [];
      // Two attempts died before; the one in flight was in another isolate,
      // which is gone: that makes three.
      const counted = new Map<string, unknown>([
        [
          "chat:incident",
          {
            incidentId: "run-1",
            requestId: "run-1",
            recoveryKind: "continue",
            attempt: 1,
            maxAttempts: 10,
            status: "attempting",
            firstSeenAt: Date.now() - 120_000,
            lastAttemptAt: Date.now() - 60_000,
            // Less than is stored now: this attempt made progress too.
            progress: 1,
            workBaseline: 0,
            interruptedAttempts: 2,
            attemptsInFlight: [{ isolate: "an-isolate-that-died", token: "t" }]
          }
        ]
      ]);
      const result = await definitionOf(instance, {
        ...instance.host,
        options: {
          recovery: {
            maxInterruptedAttempts: 3,
            onExhausted: (context) => void reasons.push(context.reason)
          }
        }
      })(
        { trigger: "submit-message" },
        laterAttempt("run-1", 4, undefined, counted)
      );
      expect(result).toMatchObject({ requestId: "run-1", status: "error" });
      expect(reasons).toEqual(["interrupted_attempts_exceeded"]);
      expect(instance.calls).toEqual([]);
    });
  });

  it("still ends the turn with the terminal message when onExhausted throws", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await cutOff(instance, "run-1");
      const counted = new Map<string, unknown>([
        [
          "chat:incident",
          {
            incidentId: "run-1",
            requestId: "run-1",
            recoveryKind: "continue",
            attempt: 1,
            maxAttempts: 1,
            status: "attempting",
            firstSeenAt: Date.now() - 120_000,
            lastAttemptAt: Date.now() - 60_000,
            progress: 1_000,
            workBaseline: 0
          }
        ]
      ]);
      const result = await definitionOf(instance, {
        ...instance.host,
        options: {
          recovery: {
            maxAttempts: 1,
            terminalMessage: "gave up",
            onExhausted: () => {
              throw new Error("the app's hook failed");
            }
          }
        }
      })(
        { trigger: "submit-message" },
        laterAttempt("run-1", 3, undefined, counted)
      );
      expect(result).toMatchObject({
        requestId: "run-1",
        status: "error",
        error: "gave up"
      });
    });
  });

  it("gives the turn up with recovery_error when onRecovery throws, as released, keeping what was streamed", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await cutOff(instance, "run-1");
      const exhausted: string[] = [];
      const result = await definitionOf(instance, {
        ...instance.host,
        hooks: {
          ...instance.host.hooks,
          onRecovery: () => {
            throw new Error("the app's recovery hook failed");
          }
        },
        options: {
          recovery: {
            terminalMessage: "Could not recover.",
            onExhausted: (context) => void exhausted.push(context.reason)
          }
        }
      })({ trigger: "submit-message" }, laterAttempt("run-1", 2));
      // Nothing continues: the app is told why, and the tab gets the
      // app's terminal message.
      expect(result).toMatchObject({
        requestId: "run-1",
        status: "error",
        error: "Could not recover."
      });
      expect(exhausted).toEqual(["recovery_error"]);
      // The end names the reply it kept, so the host reports it.
      expect(result).toMatchObject({ messageId: "a1" });
      expect(
        instance.events.find(
          (event) => event.type === "chat:recovery:exhausted"
        )
      ).toMatchObject({ payload: { reason: "recovery_error" } });
      expect(instance.calls).toEqual([]);
      expect(
        await instance.streams.status(chatTurnStreamId("run-1"))
      ).toMatchObject({ state: "errored" });
      const history = await instance.sessions.session("s1").getHistory();
      expect(JSON.stringify(history)).toContain("Hel");
    });
  });

  it.each([
    {
      name: "past the work budget, however much it streams",
      // 3 chunks are stored; 2000 chunks of work were counted before.
      counted: { progress: 2_000, workBaseline: 0, lastProgressAt: Date.now() },
      recovery: { maxRecoveryWork: 100 },
      reason: "work_budget_exceeded"
    },
    {
      name: "after the no-progress window, below the attempt limit",
      counted: {
        progress: 1_000,
        workBaseline: 1_000,
        lastProgressAt: Date.now() - 10 * 60_000
      },
      recovery: {},
      reason: "no_progress_timeout"
    },
    {
      name: "after a custom no-progress window",
      counted: {
        progress: 1_000,
        workBaseline: 1_000,
        lastProgressAt: Date.now() - 5_000
      },
      recovery: { noProgressTimeoutMs: 1_000 },
      reason: "no_progress_timeout"
    },
    {
      name: "when shouldKeepRecovering says no",
      counted: {
        progress: 1_000,
        workBaseline: 1_000,
        lastProgressAt: Date.now()
      },
      recovery: { shouldKeepRecovering: () => false },
      reason: "recovery_aborted"
    }
  ])("gives up a cut-off turn $name", async ({ counted, recovery, reason }) => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await cutOff(instance, "run-1");
      const reasons: string[] = [];
      const kept = new Map<string, unknown>([
        [
          "chat:incident",
          {
            incidentId: "run-1",
            requestId: "run-1",
            recoveryKind: "continue",
            attempt: 1,
            maxAttempts: 10,
            status: "attempting",
            firstSeenAt: Date.now() - 20 * 60_000,
            lastAttemptAt: Date.now() - 60_000,
            ...counted
          }
        ]
      ]);
      const result = await definitionOf(instance, {
        ...instance.host,
        options: {
          recovery: {
            ...recovery,
            onExhausted: (context) => void reasons.push(context.reason)
          }
        }
      })(
        { trigger: "submit-message" },
        laterAttempt("run-1", 3, undefined, kept)
      );
      expect(result).toMatchObject({ requestId: "run-1", status: "error" });
      expect(reasons).toEqual([reason]);
      expect(instance.calls).toEqual([]);
    });
  });

  it("counts a credit the host gave the turn as progress: an agent-tool child it waits on streamed", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await cutOff(instance, "run-1");
      // The turn streamed nothing of its own since the window opened, but
      // its child did: the host credited the turn.
      await instance.tasks.importRun({
        runId: "run-1",
        definition: "chat",
        status: "running",
        attempt: 2,
        metadata: { chat: { progressCredit: 1_000 } },
        createdAt: Date.now()
      });
      const reasons: string[] = [];
      const kept = new Map<string, unknown>([
        [
          "chat:incident",
          {
            incidentId: "run-1",
            requestId: "run-1",
            recoveryKind: "continue",
            attempt: 1,
            maxAttempts: 10,
            status: "attempting",
            firstSeenAt: Date.now() - 20 * 60_000,
            lastAttemptAt: Date.now() - 60_000,
            // Counted at the last attempt, past the no-progress window
            // (as in "after the no-progress window" above, which gives up).
            progress: 1_000,
            workBaseline: 1_000,
            lastProgressAt: Date.now() - 10 * 60_000
          }
        ]
      ]);
      await definitionOf(instance, {
        ...instance.host,
        options: {
          recovery: {
            onExhausted: (context) => void reasons.push(context.reason)
          }
        }
      })(
        { trigger: "submit-message" },
        laterAttempt("run-1", 3, undefined, kept)
      );
      // Recovered, not given up for lack of progress.
      expect(reasons).toEqual([]);
      expect(instance.calls.length).toBeGreaterThan(0);
    });
  });

  it("counts attempts that come within half a minute without progress as one: a reconnect storm does not spend the budget", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await cutOff(instance, "run-1");
      // The attempt limit was reached a second ago, with nothing streamed
      // since: this is the same burst.
      const kept = new Map<string, unknown>([
        [
          "chat:incident",
          {
            incidentId: "run-1",
            requestId: "run-1",
            recoveryKind: "continue",
            attempt: 2,
            maxAttempts: 2,
            status: "attempting",
            firstSeenAt: Date.now() - 5_000,
            lastAttemptAt: Date.now() - 1_000,
            progress: 1_000,
            workBaseline: 1_000
          }
        ]
      ]);
      const result = await definitionOf(instance, {
        ...instance.host,
        options: { recovery: { maxAttempts: 2 } }
      })(
        { trigger: "submit-message" },
        laterAttempt("run-1", 3, undefined, kept)
      );
      expect(result).toMatchObject({ requestId: "run-1", status: "completed" });
      expect(kept.get("chat:incident")).toMatchObject({ attempt: 2 });
    });
  });

  it("hands onRecovery what the turn stashed and the request it was sent with", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await cutOff(instance, "run-1");
      const seen: Array<Record<string, unknown>> = [];
      const kept = new Map<string, unknown>([
        ["chat:stash", { responseId: "r-123" }]
      ]);
      const result = await definitionOf(instance, {
        ...instance.host,
        hooks: {
          ...instance.host.hooks,
          onRecovery: (context) =>
            void seen.push({
              recoveryData: context.recoveryData,
              lastBody: context.lastBody,
              lastClientTools: context.lastClientTools
            })
        }
      })(
        {
          trigger: "submit-message",
          body: { model: "m" },
          clientTools: [{ name: "pick", description: "Pick one" }]
        },
        laterAttempt("run-1", 2, undefined, kept)
      );
      expect(result).toMatchObject({ requestId: "run-1", status: "completed" });
      expect(seen).toEqual([
        {
          recoveryData: { responseId: "r-123" },
          lastBody: { model: "m" },
          lastClientTools: [{ name: "pick", description: "Pick one" }]
        }
      ]);
    });
  });

  it("continues a turn cut off for the fourth time: the budget is ten attempts without progress", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await cutOff(instance, "run-1");
      const recoveries: number[] = [];
      const result = await definitionOf(instance, {
        ...instance.host,
        hooks: {
          ...instance.host.hooks,
          onRecovery: (context) => void recoveries.push(context.attempt)
        }
      })({ trigger: "submit-message" }, laterAttempt("run-1", 4));
      expect(result).toMatchObject({ requestId: "run-1", status: "completed" });
      // The first recovery of the turn, whatever the run's attempt number.
      expect(recoveries).toEqual([1]);
      // The recovery is published, start to end.
      expect(
        instance.events
          .map((event) => event.type)
          .filter((type) => type.startsWith("chat:recovery:"))
      ).toEqual([
        "chat:recovery:detected",
        "chat:recovery:attempt",
        "chat:recovery:completed"
      ]);
      // One incident, one id: an app pairs a recovery's start with its end
      // by it, and `onChatRecovery` is given the same.
      expect(
        instance.events
          .filter((event) => event.type.startsWith("chat:recovery:"))
          .map((event) => event.payload.incidentId)
      ).toEqual(["run-1", "run-1", "run-1"]);
    });
  });

  it("ends a recovery the app declines with the failure that led to it", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await cutOff(instance, "run-1");
      // The attempt before failed with a provider's transient error.
      const kept = new Map<string, unknown>([
        ["chat:failed", { text: "Network connection lost.", retries: 0 }]
      ]);
      const step = laterAttempt("run-1", 2, undefined, kept);
      const result = await definitionOf(instance, {
        ...instance.host,
        hooks: {
          ...instance.host.hooks,
          onRecovery: () => ({ continue: false })
        }
      })({ trigger: "submit-message" }, step);
      expect(result).toMatchObject({
        requestId: "run-1",
        status: "error",
        error: "Network connection lost."
      });
      // A host can tell this end from a reply that failed.
      expect(chatRecoveryGaveUp(step)).toBe(true);
      expect(instance.calls).toEqual([]);
    });
  });

  it("ends an interrupted turn the app declines with the module's text, or the host's own", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      const declining = {
        ...instance.host,
        hooks: {
          ...instance.host.hooks,
          onRecovery: () => ({ continue: false })
        }
      };
      await cutOff(instance, "run-1");
      expect(
        await definitionOf(instance, declining)(
          { trigger: "submit-message" },
          laterAttempt("run-1", 2)
        )
      ).toMatchObject({
        status: "error",
        error: "The turn was interrupted and not continued."
      });
      // A host that released its own words for this end keeps them.
      await cutOff(instance, "run-2");
      expect(
        await definitionOf(instance, {
          ...declining,
          options: { notContinuedMessage: "Declined, in the host's words." }
        })({ trigger: "submit-message" }, laterAttempt("run-2", 2))
      ).toMatchObject({
        status: "error",
        error: "Declined, in the host's words."
      });
    });
  });

  it("bounds recovery attempts that keep failing the same way by maxAttempts, however fast they come", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await cutOff(instance, "run-1");
      const reasons: string[] = [];
      // One attempt was counted a moment ago, and two recovery attempts
      // have failed with a transient error since.
      const kept = new Map<string, unknown>([
        [
          "chat:incident",
          {
            incidentId: "run-1",
            requestId: "run-1",
            recoveryKind: "continue",
            attempt: 1,
            maxAttempts: 2,
            status: "attempting",
            firstSeenAt: Date.now() - 2_000,
            lastAttemptAt: Date.now() - 1_000,
            progress: 1_000,
            workBaseline: 0
          }
        ],
        ["chat:failed", { text: "Network connection lost.", retries: 2 }]
      ]);
      const result = await definitionOf(instance, {
        ...instance.host,
        options: {
          recovery: {
            maxAttempts: 2,
            onExhausted: (context) => void reasons.push(context.reason)
          }
        }
      })(
        { trigger: "submit-message" },
        laterAttempt("run-1", 4, undefined, kept)
      );
      expect(result).toMatchObject({ requestId: "run-1", status: "error" });
      expect(reasons).toEqual(["max_attempts_exceeded"]);
      expect(instance.calls).toEqual([]);
    });
  });

  it("counts recovery work as released: one unit for up to ten chunks", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      // Three chunks were streamed since the incident began.
      await cutOff(instance, "run-1");
      const counted = new Map<string, unknown>([
        [
          "chat:incident",
          {
            incidentId: "run-1",
            requestId: "run-1",
            recoveryKind: "retry",
            attempt: 1,
            maxAttempts: 10,
            status: "attempting",
            firstSeenAt: Date.now() - 120_000,
            lastAttemptAt: Date.now() - 60_000,
            progress: 0,
            workBaseline: 0
          }
        ]
      ]);
      const result = await definitionOf(instance, {
        ...instance.host,
        // Three chunks are one unit, which one unit of budget allows.
        options: { recovery: { maxRecoveryWork: 1 } }
      })(
        { trigger: "submit-message" },
        laterAttempt("run-1", 3, undefined, counted)
      );
      expect(result).toMatchObject({ requestId: "run-1", status: "completed" });
      // Three chunks is three tenths of a unit: within the budget.
      expect(counted.get("chat:incident")).toMatchObject({ progress: 3 });
    });
  });

  it("takes one more chunk as progress, and tells shouldKeepRecovering the work in units", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      // Three chunks are stored; two were there when the attempts so far
      // were counted, and the limit of attempts is reached.
      await cutOff(instance, "run-1");
      const work: number[] = [];
      const counted = new Map<string, unknown>([
        [
          "chat:incident",
          {
            incidentId: "run-1",
            requestId: "run-1",
            recoveryKind: "continue",
            attempt: 2,
            maxAttempts: 2,
            status: "attempting",
            firstSeenAt: Date.now() - 120_000,
            lastAttemptAt: Date.now() - 60_000,
            progress: 2,
            workBaseline: 0
          }
        ]
      ]);
      const result = await definitionOf(instance, {
        ...instance.host,
        options: {
          recovery: {
            maxAttempts: 2,
            shouldKeepRecovering: (context) => {
              work.push(context.work);
              return true;
            }
          }
        }
      })(
        { trigger: "submit-message" },
        laterAttempt("run-1", 3, undefined, counted)
      );
      // The one new chunk starts the count again: the turn is not given up.
      expect(result).toMatchObject({ requestId: "run-1", status: "completed" });
      expect(counted.get("chat:incident")).toMatchObject({
        attempt: 1,
        progress: 3
      });
      // Three chunks of work is one unit.
      expect(work).toEqual([1]);
    });
  });

  it("does not count an attempt that ended itself to be tried again as an interrupted one", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await cutOff(instance, "run-1");
      // The attempt before stalled and asked to be tried again.
      const kept = new Map<string, unknown>([
        [
          "chat:failed",
          { text: "stalled", failures: 1, retries: 0, live: true }
        ]
      ]);
      const result = await definitionOf(instance, instance.host)(
        { trigger: "submit-message" },
        laterAttempt("run-1", 2, undefined, kept)
      );
      expect(result).toMatchObject({ requestId: "run-1", status: "completed" });
      const incident = kept.get("chat:incident") as {
        interruptedAttempts?: number;
        attemptsInFlight?: unknown[];
      };
      // No isolate died; this attempt is the one in flight.
      expect(incident.interruptedAttempts).toBeUndefined();
      expect(incident.attemptsInFlight).toHaveLength(1);
      expect(kept.get("chat:failed")).toMatchObject({ live: false });
    });
  });

  it("starts the attempt count again when the cut-off attempt streamed more", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await cutOff(instance, "run-1");
      // Two attempts were counted when nothing had been streamed yet.
      const counted = new Map<string, unknown>([
        [
          "chat:incident",
          {
            incidentId: "run-1",
            requestId: "run-1",
            recoveryKind: "retry",
            attempt: 2,
            maxAttempts: 2,
            status: "attempting",
            firstSeenAt: Date.now() - 120_000,
            lastAttemptAt: Date.now() - 60_000,
            progress: 0,
            workBaseline: 0
          }
        ]
      ]);
      const result = await definitionOf(instance, {
        ...instance.host,
        options: { recovery: { maxAttempts: 2 } }
      })(
        { trigger: "submit-message" },
        laterAttempt("run-1", 3, undefined, counted)
      );
      expect(result).toMatchObject({ requestId: "run-1", status: "completed" });
      expect(counted.get("chat:incident")).toMatchObject({ attempt: 1 });
    });
  });

  it("gives up when onRecovery says not to continue", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await cutOff(instance, "run-1");
      const result = await definitionOf(instance, {
        ...instance.host,
        hooks: { onRecovery: () => ({ continue: false }) }
      })({ trigger: "submit-message" }, laterAttempt("run-1", 2));
      // The kept reply is named.
      expect(result).toMatchObject({
        status: "error",
        gaveUp: true,
        messageId: "a1"
      });
      expect(instance.calls).toEqual([]);
    });
  });

  it("a give-up that does not keep the reply names none; one that holds a tool's result keeps and names it", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await cutOff(instance, "run-1");
      const declined = {
        ...instance.host,
        hooks: { onRecovery: () => ({ continue: false, persist: false }) }
      };
      const dropped = await definitionOf(instance, declined)(
        { trigger: "submit-message" },
        laterAttempt("run-1", 2)
      );
      expect(dropped).toMatchObject({ status: "error", gaveUp: true });
      expect(dropped).not.toHaveProperty("messageId");
      expect(
        JSON.stringify(await instance.sessions.session("s1").getHistory())
      ).not.toContain("Hel");

      // A reply that holds a tool's result is kept whatever the app said
      // (#1631), so its end names it.
      const cut = await instance.streams.open(chatTurnStreamId("run-t"), {
        tag: "run-t"
      });
      for (const chunk of [
        { type: "start", messageId: "a2" },
        {
          type: "tool-input-available",
          toolCallId: "t1",
          toolName: "charge",
          input: {}
        },
        { type: "tool-output-available", toolCallId: "t1", output: "charged" }
      ]) {
        cut.append(chunk as never);
      }
      const kept = await definitionOf(instance, declined)(
        { trigger: "submit-message" },
        laterAttempt("run-t", 2)
      );
      expect(kept).toMatchObject({
        status: "error",
        gaveUp: true,
        messageId: "a2"
      });
    });
  });

  it("every way a recovery ends says so with the released event, so a host's recovering status goes off", async () => {
    // What ends a recovery, and the last `chat:recovery:*` event it must
    // publish. A stop or a clear in the retry backoff, a stop in a running
    // attempt and a reply waiting on its client have their own tests.
    const failedLive = {
      text: "Provider returned HTTP 500.",
      failures: 1,
      retries: 0,
      live: true
    };
    const cases: Array<{
      name: string;
      host: (instance: ChatTurnHostObject, stop: AbortController) => ChatHost;
      checkpoint?: Record<string, unknown>;
      /** The earlier attempt failed before it streamed: there is no stream. */
      noStream?: true;
      last: [string, string | undefined];
      alsoPublishes?: string;
    }> = [
      {
        name: "the reply completes",
        host: (instance) => instance.host,
        last: ["chat:recovery:completed", undefined]
      },
      {
        name: "the app's recovery hook throws",
        host: (instance) => ({
          ...instance.host,
          hooks: {
            onRecovery: () => {
              throw new Error("hook failed");
            }
          }
        }),
        last: ["chat:recovery:exhausted", "recovery_error"]
      },
      {
        name: "the app declines to continue an interrupted reply",
        host: (instance) => ({
          ...instance.host,
          hooks: { onRecovery: () => ({ continue: false }) }
        }),
        last: ["chat:recovery:skipped", "continue_disabled"]
      },
      {
        name: "the app declines to continue a reply that failed",
        host: (instance) => ({
          ...instance.host,
          hooks: { onRecovery: () => ({ continue: false }) }
        }),
        checkpoint: { "chat:failed": failedLive },
        last: ["chat:recovery:skipped", "continue_disabled"],
        alsoPublishes: "chat:request:failed"
      },
      {
        name: "the recovered attempt's model fails for good",
        host: () => ({
          respond: async () => {
            throw new Error("bad request");
          }
        }),
        last: ["chat:recovery:failed", undefined]
      },
      {
        name: "a stop lands while the recovered attempt asks its model",
        host: (_instance, stop) => ({
          respond: async () => {
            stop.abort();
            throw new Error("stopped");
          }
        }),
        last: ["chat:recovery:skipped", "user_cancelled"]
      },
      {
        name: "a reply that failed is answered by the next attempt",
        host: (instance) => instance.host,
        checkpoint: { "chat:failed": failedLive },
        last: ["chat:recovery:completed", undefined]
      },
      {
        name: "a turn that failed before it streamed is answered by the next attempt",
        host: (instance) => instance.host,
        checkpoint: { "chat:failed": failedLive },
        noStream: true,
        last: ["chat:recovery:completed", undefined]
      },
      {
        name: "a clear reaches the running attempt",
        host: (_instance, stop) => ({
          respond: async () =>
            new ReadableStream({
              start(controller) {
                controller.enqueue({ type: "start" });
                stop.abort(new TaskCancellation(CHAT_CLEARED));
                controller.error(new Error("cleared"));
              }
            })
        }),
        last: ["chat:recovery:skipped", "cleared"]
      }
    ];
    for (const entry of cases) {
      const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
      await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
        if (entry.noStream) await instance.lifecycle.start();
        else await cutOff(instance, "run-1");
        const stop = new AbortController();
        await definitionOf(instance, entry.host(instance, stop))(
          { trigger: "submit-message" },
          laterAttempt(
            "run-1",
            2,
            stop.signal,
            new Map(Object.entries(entry.checkpoint ?? {}))
          )
        );
        const recovery = instance.events
          .filter((event) => event.type.startsWith("chat:recovery:"))
          .map((event) => [event.type, event.payload.reason]);
        expect(recovery.at(-1), entry.name).toEqual(entry.last);
        // One end, of a kind a host reads as "not recovering".
        expect(
          recovery.filter(([type]) =>
            [
              "chat:recovery:completed",
              "chat:recovery:skipped",
              "chat:recovery:exhausted",
              "chat:recovery:failed"
            ].includes(type as string)
          ),
          entry.name
        ).toHaveLength(1);
        if (entry.alsoPublishes) {
          expect(
            instance.events.map((event) => event.type),
            entry.name
          ).toContain(entry.alsoPublishes);
        }
      });
    }
  });

  it("a reply cut off while it was still reasoning is removed, and its question is answered again (F21-1)", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const session = instance.sessions.session("s1");
      await session.appendMessage({
        id: "u1",
        role: "user",
        parts: [{ type: "text", text: "Hi" }]
      } as never);
      const cut = await instance.streams.open(chatTurnStreamId("run-r"), {
        tag: "run-r"
      });
      for (const chunk of [
        { type: "start", messageId: "a1" },
        { type: "reasoning-start", id: "r1" },
        { type: "reasoning-delta", id: "r1", delta: "Let me think" }
      ]) {
        cut.append(chunk as never);
      }
      const result = await definitionOf(instance, instance.host)(
        { trigger: "submit-message", questionId: "u1" },
        laterAttempt("run-r", 2)
      );
      expect(result).toMatchObject({ status: "completed" });
      // The model is asked the question again: no assistant message that
      // ends in reasoning (a provider rejects one) is in its request.
      expect(instance.calls).toHaveLength(1);
      expect(instance.calls[0].mode).toBe("answer");
      expect(instance.calls[0].messages.map((m) => m.role)).toEqual(["user"]);
      // The cut-off reasoning is not in the stored reply either.
      const history = await session.getHistory();
      expect(history.map((m) => m.role)).toEqual(["user", "assistant"]);
      expect(JSON.stringify(history)).not.toContain("Let me think");
      // The app's observers are told what was removed.
      expect(
        instance.events.find(
          (event) => event.type === "chat:transcript:repaired"
        )?.payload
      ).toMatchObject({ requestId: "run-r", removedReasoningParts: 1 });
    });
  });

  it("tells the host when each call of respond is over: asked again, then read to its end before the reply is stored", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const session = instance.sessions.session("s1");
      await session.appendMessage({
        id: "u1",
        role: "user",
        parts: [{ type: "text", text: "Hi" }]
      } as never);
      const kept = new Map<string, unknown>();
      // What happened, in order: a call's end, and the reply being stored.
      const order: string[] = [];
      let asked = 0;
      const definition = definitionOf(instance, {
        respond: async (call) => {
          if (++asked === 1) throw new Error("overloaded");
          // The reply's chunks, with a note when the last one was taken.
          const reply = await instance.host.respond(call);
          return (async function* () {
            for await (const chunk of reply as AsyncIterable<UIMessageChunk>) {
              yield chunk;
            }
            order.push("drained");
          })();
        },
        hooks: {
          classifyError: () => "transient",
          callEnded: ({ status }) => void order.push(status),
          sanitizeForPersistence: (message) => {
            order.push("stored");
            return message;
          }
        }
      });
      expect(
        await definition(
          { trigger: "server" },
          laterAttempt("run-ce", 1, undefined, kept)
        )
      ).toBeInstanceOf(TaskSettlement);
      expect(order).toEqual(["retry"]);
      expect(
        await definition(
          { trigger: "server" },
          laterAttempt("run-ce", 2, undefined, kept)
        )
      ).toMatchObject({ status: "completed" });
      // The second call was read to its end, then the host was told so,
      // then its reply was stored. (The turn's own end is told too.)
      expect(order.slice(0, 4)).toEqual([
        "retry",
        "drained",
        "completed",
        "stored"
      ]);
      expect((await session.getHistory()).map((m) => m.role)).toEqual([
        "user",
        "assistant"
      ]);
    });
  });

  it("gives up a turn whose model keeps failing transiently before it streams, at maxAttempts", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const kept = new Map<string, unknown>();
      const definition = definitionOf(instance, {
        respond: async () => {
          throw new Error("overloaded");
        },
        hooks: { classifyError: () => "transient" },
        options: {
          recovery: { maxAttempts: 2, terminalMessage: "Gave up." }
        }
      });
      const first = await definition(
        { trigger: "server" },
        laterAttempt("run-pre", 1, undefined, kept)
      );
      expect(first).toBeInstanceOf(TaskSettlement);
      // The second failure spends the budget: the turn ends, and the lane
      // is free for the next request.
      const second = await definition(
        { trigger: "server" },
        laterAttempt("run-pre", 2, undefined, kept)
      );
      expect(second).toMatchObject({ status: "error", error: "Gave up." });
    });
  });

  it("a turn that keeps failing before it streams has settled an earlier reply's unanswered client call first, so it is given up with none pending", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const session = instance.sessions.session("s1");
      // An earlier reply's client tool call is still unanswered when the
      // next question comes.
      await session.appendMessage({
        id: "u1",
        role: "user",
        parts: [{ type: "text", text: "Hi" }]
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
        parts: [{ type: "text", text: "And this?" }]
      } as never);
      const kept = new Map<string, unknown>();
      const definition = definitionOf(instance, {
        respond: async () => {
          throw new Error("overloaded");
        },
        hooks: { classifyError: () => "transient" },
        options: {
          recovery: { maxAttempts: 2, terminalMessage: "Gave up." }
        }
      });
      const input = {
        trigger: "submit-message",
        questionId: "u2",
        clientTools: [{ name: "ask" }]
      } as const;
      expect(
        await definition(input, laterAttempt("run-wait", 1, undefined, kept))
      ).toBeInstanceOf(TaskSettlement);
      // The first attempt's before-turn repair settled the call the chat
      // had moved past, before the model was asked: nothing waits on the
      // client, here as on the old engine, whose budget read the same
      // repaired transcript.
      expect(
        (
          (await session.getMessage("a1")) as {
            parts: Array<{ state: string }>;
          }
        ).parts[0].state
      ).toBe("output-error");
      expect(
        await definition(input, laterAttempt("run-wait", 2, undefined, kept))
      ).toMatchObject({ status: "error", error: "Gave up.", gaveUp: true });
    });
  });

  it("treats a stream that stalls as interrupted, to retry at once", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const kept = new Map<string, unknown>();
      const result = await definitionOf(instance, {
        respond: async () =>
          new ReadableStream({
            start(controller) {
              controller.enqueue({ type: "start", messageId: "a1" });
              // Then nothing.
            }
          }),
        options: { recovery: { stallTimeoutMs: 20 } }
      })({ trigger: "server" }, laterAttempt("run-2", 1, undefined, kept));
      expect(result).toBeInstanceOf(TaskSettlement);
      // A stall is tried again with no wait, as released: only a provider's
      // transient error backs off.
      expect(
        (result as unknown as { wakeAt: number }).wakeAt
      ).toBeLessThanOrEqual(Date.now());
      // A turn given up after it is reports the stall as the release did.
      expect(kept.get("chat:failed")).toMatchObject({
        text: "Chat stream stalled: no activity for 20ms; the turn was aborted by the stall watchdog."
      });
      // The turn's recovery is announced as the failure is seen, in the
      // released order: detected, its attempt, then the retry scheduled.
      const recoveryEvents = () =>
        instance.events
          .map((event) => event.type)
          .filter((type) => type.startsWith("chat:recovery:"));
      expect(recoveryEvents()).toEqual([
        "chat:recovery:detected",
        "chat:recovery:attempt",
        "chat:recovery:scheduled"
      ]);
      expect(
        instance.events.find((event) => event.type === "chat:recovery:detected")
          ?.payload
      ).toMatchObject({
        incidentId: "run-2",
        requestId: "run-2",
        attempt: 1,
        // Only the reply's `start` was streamed: there is nothing of it to
        // continue, and the attempt that follows answers again.
        recoveryKind: "retry"
      });
      // The stall is published, with the timeout that caught it.
      expect(
        instance.events.filter((event) => event.type === "chat:stream:stalled")
      ).toEqual([
        {
          type: "chat:stream:stalled",
          payload: { requestId: "run-2", timeoutMs: 20 }
        }
      ]);
      // The stream stays open for the next attempt to continue.
      expect(
        await instance.streams.status(chatTurnStreamId("run-2"))
      ).toMatchObject({ state: "streaming" });
      // The attempt that tries again does not say the recovery was
      // detected, or name its attempt, a second time: it only ends it.
      const again = await definitionOf(instance, {
        respond: async () =>
          new ReadableStream({
            start(controller) {
              controller.enqueue({ type: "text-start", id: "t1" });
              controller.enqueue({
                type: "text-delta",
                id: "t1",
                delta: "Done"
              });
              controller.enqueue({ type: "text-end", id: "t1" });
              controller.enqueue({ type: "finish" });
              controller.close();
            }
          })
      })({ trigger: "server" }, laterAttempt("run-2", 2, undefined, kept));
      expect(again).toMatchObject({ status: "completed" });
      expect(recoveryEvents()).toEqual([
        "chat:recovery:detected",
        "chat:recovery:attempt",
        "chat:recovery:scheduled",
        "chat:recovery:completed"
      ]);
    });
  });

  it("says a recovery was detected once, though a reset cuts the attempt that tried again", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const kept = new Map<string, unknown>();
      const transient = { classifyError: () => "transient" as const };
      // The first attempt fails before it streams, and is to be retried.
      await definitionOf(instance, {
        respond: async () => {
          throw new Error("overloaded");
        },
        hooks: transient
      })({ trigger: "server" }, laterAttempt("run-r", 1, undefined, kept));
      // The retry streams some of the reply and is cut by a reset: it
      // never returns. The attempt after it finds its stream.
      const cut = new AbortController();
      const dead = definitionOf(instance, {
        respond: async () =>
          new ReadableStream({
            start(controller) {
              controller.enqueue({ type: "start", messageId: "a1" });
              controller.enqueue({ type: "text-start", id: "t1" });
              controller.enqueue({ type: "text-delta", id: "t1", delta: "Hi" });
            }
          }),
        hooks: transient
      })({ trigger: "server" }, laterAttempt("run-r", 2, cut.signal, kept));
      await vi.waitFor(async () =>
        expect(
          (await instance.streams.status(chatTurnStreamId("run-r")))?.cursor
        ).toBeGreaterThan(0)
      );
      const result = await definitionOf(instance, {
        respond: async () =>
          new ReadableStream({
            start(controller) {
              controller.enqueue({ type: "text-delta", id: "t1", delta: "!" });
              controller.enqueue({ type: "text-end", id: "t1" });
              controller.enqueue({ type: "finish" });
              controller.close();
            }
          }),
        hooks: transient
      })({ trigger: "server" }, laterAttempt("run-r", 3, undefined, kept));
      expect(result).toMatchObject({ status: "completed" });
      expect(
        instance.events.filter(
          (event) => event.type === "chat:recovery:detected"
        )
      ).toHaveLength(1);
      cut.abort();
      await dead.catch(() => undefined);
    });
  });

  it.each([
    ["goes on when the hook says nothing", undefined, "completed"],
    ["ends the turn when the hook says not to continue", false, "error"]
  ] as const)(
    "asks onRecovery before it tries again a model call that threw before it streamed: %s",
    async (_what, proceed, status) => {
      const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
      await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
        await instance.lifecycle.start();
        const kept = new Map<string, unknown>();
        const asked: Array<{ kind: string; parts: number }> = [];
        let calls = 0;
        const hooks = {
          classifyError: () => "transient" as const,
          onRecovery: (context: {
            recoveryKind: string;
            partialParts: unknown[];
          }) => {
            asked.push({
              kind: context.recoveryKind,
              parts: context.partialParts.length
            });
            return proceed === false ? { continue: false } : undefined;
          }
        };
        // The provider's rate limit, thrown by the model call itself.
        const first = await definitionOf(instance, {
          respond: async () => {
            calls++;
            throw new Error("rate limited");
          },
          hooks
        })({ trigger: "server" }, laterAttempt("run-t", 1, undefined, kept));
        expect(first).toBeInstanceOf(TaskSettlement);
        // Nothing was asked yet: the first attempt is not a recovery.
        expect(asked).toEqual([]);
        const second = await definitionOf(instance, {
          respond: async () => {
            calls++;
            return new ReadableStream({
              start(controller) {
                controller.enqueue({ type: "start", messageId: "a1" });
                controller.enqueue({ type: "text-start", id: "t1" });
                controller.enqueue({
                  type: "text-delta",
                  id: "t1",
                  delta: "Hi"
                });
                controller.enqueue({ type: "text-end", id: "t1" });
                controller.enqueue({ type: "finish" });
                controller.close();
              }
            });
          },
          hooks
        })({ trigger: "server" }, laterAttempt("run-t", 2, undefined, kept));
        // The app is asked first, told there is nothing of the reply yet.
        expect(asked).toEqual([{ kind: "retry", parts: 0 }]);
        expect(second).toMatchObject({ status });
        // A hook that says no means the model is not asked again.
        expect(calls).toBe(proceed === false ? 1 : 2);
      });
    }
  );

  it("settles an approved call with no result as interrupted before it tries again a continuation whose model call threw: the tool may have run", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const session = instance.sessions.session("s1");
      await session.appendMessage({
        id: "u1",
        role: "user",
        parts: [{ type: "text", text: "Hi" }]
      } as never);
      // The reply the tool answer continues: an answered call, an approved
      // call with no result, and reasoning last. The app's reply threw the
      // provider's error after it read the model's stream, so the approved
      // tool may have run already: the host cannot know.
      const parts = [
        {
          type: "tool-ask",
          toolCallId: "c1",
          state: "output-available",
          input: {},
          output: "yes"
        },
        {
          type: "tool-run",
          toolCallId: "c2",
          state: "approval-responded",
          input: {},
          approval: { id: "ap-1", approved: true }
        },
        { type: "reasoning", text: "thinking", state: "done" }
      ];
      await session.appendMessage({
        id: "a1",
        role: "assistant",
        parts
      } as never);
      const kept = new Map<string, unknown>();
      const hooks = { classifyError: () => "transient" as const };
      const input = { trigger: "tool-answer", replyId: "a1" };
      const step = (attempt: number) =>
        ({
          ...laterAttempt("cont-t", attempt, undefined, kept),
          // Past the coalesce window.
          createdAt: Date.now() - 1_000
        }) as never;
      const first = await definitionOf(instance, {
        respond: async () => {
          throw new Error("rate limited");
        },
        hooks
      })(input, step(1));
      expect(first).toBeInstanceOf(TaskSettlement);
      let seen: unknown;
      await definitionOf(instance, {
        respond: async () => {
          // What the retry finds stored when it asks the model again.
          seen = ((await session.getMessage("a1")) as { parts: unknown[] })
            .parts;
          return new ReadableStream({
            start(controller) {
              controller.enqueue({ type: "finish" });
              controller.close();
            }
          });
        },
        hooks
      })(input, step(2));
      // The approved call is not run again: the model is told it was
      // interrupted. The answered call and the reasoning stay as they were.
      expect(seen).toEqual([
        parts[0],
        {
          ...parts[1],
          state: "output-error",
          errorText:
            "The tool call was interrupted before a result was recorded. The tool may still have run."
        },
        parts[2]
      ]);
    });
  });

  it("stores an approved call with no result as interrupted when its continuation ends with an error the app threw", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const session = instance.sessions.session("s1");
      await session.appendMessage({
        id: "u1",
        role: "user",
        parts: [{ type: "text", text: "Hi" }]
      } as never);
      const approved = {
        type: "tool-run",
        toolCallId: "c2",
        state: "approval-responded",
        input: {},
        approval: { id: "ap-1", approved: true }
      };
      await session.appendMessage({
        id: "a1",
        role: "assistant",
        parts: [{ type: "text", text: "Let me." }, approved]
      } as never);
      const sent: Array<Record<string, unknown>> = [];
      const tab = {
        id: "tab-1",
        readyState: 1,
        send: (text: string) => sent.push(JSON.parse(text))
      };
      // The error is not one to try again: the turn ends with it.
      await chatTurnDefinition(
        {
          tasks: instance.tasks,
          streams: instance.streams,
          sessions: instance.sessions,
          kv: instance.kv,
          session: "s1",
          webSockets: { getConnections: () => [tab] } as never
        },
        {
          respond: async () => {
            throw new Error("rate limited");
          }
        }
      )({ trigger: "tool-answer", replyId: "a1" }, {
        ...laterAttempt("cont-e", 1, undefined, new Map()),
        createdAt: Date.now() - 1_000
      } as never);
      // The tool may have run before the throw: the next turn must not
      // tell the model that it never did.
      expect(
        ((await session.getMessage("a1")) as { parts: unknown[] }).parts
      ).toEqual([
        { type: "text", text: "Let me." },
        {
          ...approved,
          state: "output-error",
          errorText:
            "The tool call was interrupted before a result was recorded. The tool may still have run."
        }
      ]);
      // The tabs are sent the list with it, after the end.
      const end = sent.findIndex((f) => f.done === true);
      const list = sent
        .map((f) => f.type)
        .lastIndexOf("cf_agent_chat_messages");
      expect(end).toBeGreaterThanOrEqual(0);
      expect(list).toBeGreaterThan(end);
      expect(JSON.stringify(sent[list])).toContain('"state":"output-error"');
    });
  });

  it("ends the stream an earlier attempt left open when a later attempt's reply throws an error not to try again", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      await instance.sessions.session("s1").appendMessage({
        id: "u1",
        role: "user",
        parts: [{ type: "text", text: "Hi" }]
      } as never);
      // The earlier attempt streamed some text, then the object reset.
      const cut = await instance.streams.open(chatTurnStreamId("q3n"), {
        tag: "q3n"
      });
      for (const chunk of [
        { type: "start", messageId: "a1" },
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "Hel" }
      ]) {
        cut.append(chunk as never);
      }
      const result = await definitionOf(instance, {
        respond: async () => {
          throw new Error("rate limited");
        }
      })({ trigger: "server" }, laterAttempt("q3n", 2, undefined, new Map()));
      expect(result).toMatchObject({ status: "error" });
      // Its readers are not left waiting.
      expect(
        (await instance.streams.status(chatTurnStreamId("q3n")))?.state
      ).toBe("errored");
    });
  });

  it("numbers a recovery's attempt at the failure as the hook is then given it: 1 again after progress", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const kept = new Map<string, unknown>();
      const hookAttempts: number[] = [];
      // Each attempt streams some of the reply, then stalls.
      const stalling = (text: string, first: boolean) => async () =>
        new ReadableStream({
          start(controller) {
            if (first) controller.enqueue({ type: "start", messageId: "a1" });
            controller.enqueue({ type: "text-start", id: text });
            controller.enqueue({ type: "text-delta", id: text, delta: text });
            // Then nothing.
          }
        });
      const attempt = (n: number, text: string) =>
        definitionOf(instance, {
          respond: stalling(text, n === 1),
          options: { recovery: { stallTimeoutMs: 20 } },
          hooks: {
            onRecovery: (context) => void hookAttempts.push(context.attempt)
          }
        })({ trigger: "server" }, laterAttempt("run-n", n, undefined, kept));
      await attempt(1, "one");
      await attempt(2, "two");
      await attempt(3, "three");
      const named = instance.events
        .filter((event) => event.type === "chat:recovery:attempt")
        .map((event) => event.payload.attempt);
      // Every attempt moved the reply on, so each recovery is the first of
      // its run of failures; the event and the hook agree.
      expect(named).toEqual([1, 1, 1]);
      expect(hookAttempts).toEqual([1, 1]);
      // The event that says the next attempt is scheduled carries the same
      // number, as think 0.24 did (1 after progress, not the failure count).
      expect(
        instance.events
          .filter((event) => event.type === "chat:recovery:scheduled")
          .map((event) => event.payload.attempt)
      ).toEqual([1, 1, 1]);
      // Detected once for the turn.
      expect(
        instance.events.filter(
          (event) => event.type === "chat:recovery:detected"
        )
      ).toHaveLength(1);
    });
  });

  it("gives up a turn that never streamed once its resets have brought no progress for the no-progress window", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const reasons: string[] = [];
      // Counted a moment ago (so its attempts are one for the attempt
      // limit), first seen five seconds ago, and nothing streamed since.
      const counted = new Map<string, unknown>([
        [
          "chat:incident",
          {
            incidentId: "np-1",
            requestId: "np-1",
            recoveryKind: "retry",
            attempt: 1,
            maxAttempts: 50,
            status: "attempting",
            firstSeenAt: Date.now() - 5_000,
            lastAttemptAt: Date.now() - 100,
            lastProgressAt: Date.now() - 5_000,
            progress: 0,
            workBaseline: 0
          }
        ]
      ]);
      const result = await definitionOf(instance, {
        ...instance.host,
        options: {
          recovery: {
            maxAttempts: 50,
            noProgressTimeoutMs: 1_000,
            onExhausted: (context) => void reasons.push(context.reason)
          }
        }
      })(
        { trigger: "submit-message" },
        laterAttempt("np-1", 5, undefined, counted)
      );
      expect(reasons).toEqual(["no_progress_timeout"]);
      expect(result).toMatchObject({ status: "error", gaveUp: true });
      expect(instance.calls).toEqual([]);
    });
  });

  it("does not count chunks that only frame a reply as progress: attempts that each start a reply and are cut off are given up after the no-progress window", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      // Three attempts each began a reply and were cut off before the model
      // sent any of it: the stream holds three `start` chunks.
      const cut = await instance.streams.open(chatTurnStreamId("fr-1"), {
        tag: "fr-1"
      });
      for (let i = 0; i < 3; i++) {
        cut.append({ type: "start", messageId: `a${i}` } as never);
      }
      const reasons: string[] = [];
      const counted = new Map<string, unknown>([
        [
          "chat:incident",
          {
            incidentId: "fr-1",
            requestId: "fr-1",
            recoveryKind: "retry",
            attempt: 1,
            maxAttempts: 50,
            status: "attempting",
            firstSeenAt: Date.now() - 5_000,
            lastAttemptAt: Date.now() - 100,
            lastProgressAt: Date.now() - 5_000,
            progress: 0,
            workBaseline: 0
          }
        ]
      ]);
      const result = await definitionOf(instance, {
        ...instance.host,
        options: {
          recovery: {
            maxAttempts: 50,
            noProgressTimeoutMs: 1_000,
            onExhausted: (context) => void reasons.push(context.reason)
          }
        }
      })(
        { trigger: "submit-message" },
        laterAttempt("fr-1", 4, undefined, counted)
      );
      expect(reasons).toEqual(["no_progress_timeout"]);
      expect(result).toMatchObject({ status: "error", gaveUp: true });
    });
  });

  it("says a turn tried again after it failed before it streamed was a retry, when it then completes", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const counted = new Map<string, unknown>();
      // The model call fails before anything is streamed: no stream, and
      // no incident, only the failure to try again after.
      await definitionOf(instance, {
        respond: async () => {
          throw new Error("Network connection lost.");
        },
        hooks: { classifyError: () => "transient" }
      })(
        { trigger: "submit-message" },
        laterAttempt("rk-1", 1, undefined, counted)
      );
      const result = await definitionOf(instance, instance.host)(
        { trigger: "submit-message" },
        laterAttempt("rk-1", 2, undefined, counted)
      );
      expect(result).toMatchObject({ requestId: "rk-1", status: "completed" });
      // The question is answered again: a retry, as the event's type says
      // every recovery's end names.
      expect(
        instance.events.find(
          (event) => event.type === "chat:recovery:completed"
        )
      ).toMatchObject({
        payload: { requestId: "rk-1", recoveryKind: "retry" }
      });
    });
  });

  it("does not charge the chunks that framed a reply before recovery began to the recovery's work once the reply has content", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      // The first attempt began a reply and was cut off before the model
      // sent any of it.
      const cut = await instance.streams.open(chatTurnStreamId("wk-1"), {
        tag: "wk-1"
      });
      cut.append({ type: "start", messageId: "a0" } as never);
      const reasons: string[] = [];
      const counted = new Map<string, unknown>();
      // One unit of work is ten chunks.
      const recovery = {
        maxAttempts: 50,
        maxRecoveryWork: 1,
        onExhausted: (context: { reason: string }) =>
          void reasons.push(context.reason)
      };
      // The recovery begins here; its attempt fails before it streams.
      await definitionOf(instance, {
        respond: async () => {
          throw new Error("Network connection lost.");
        },
        hooks: { classifyError: () => "transient" },
        options: { recovery }
      })(
        { trigger: "submit-message" },
        laterAttempt("wk-1", 2, undefined, counted)
      );
      expect(reasons).toEqual([]);
      // The next attempt streamed exactly the ten chunks the budget allows
      // and was cut off.
      const more = await instance.streams.open(chatTurnStreamId("wk-1"), {
        tag: "wk-1"
      });
      more.append({ type: "text-start", id: "t" } as never);
      for (let i = 0; i < 9; i++) {
        more.append({ type: "text-delta", id: "t", delta: "x" } as never);
      }
      const result = await definitionOf(instance, {
        ...instance.host,
        options: { recovery }
      })(
        { trigger: "submit-message" },
        laterAttempt("wk-1", 3, undefined, counted)
      );
      // Ten chunks since the recovery began: within the budget.
      expect(reasons).toEqual([]);
      expect(result).toMatchObject({ requestId: "wk-1", status: "completed" });
    });
  });

  it("retries at once a stall the host's own watchdog caught and classified as transient", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const run = (error: Error, id: string) =>
        definitionOf(instance, {
          respond: async () =>
            new ReadableStream({
              start(controller) {
                controller.enqueue({ type: "start", messageId: "a1" });
                controller.error(error);
              }
            }),
          hooks: { classifyError: () => "transient" }
        })({ trigger: "server" }, laterAttempt(id, 1));
      // A host that watches its own model stream hands the stall on as the
      // cause of its error.
      const stalled = (await run(
        new Error("retry", {
          cause: new ChatStreamStalledError("Model stream stalled")
        }),
        "stall-1"
      )) as unknown as { wakeAt: number };
      expect(stalled.wakeAt).toBeLessThanOrEqual(Date.now());
      // Any other transient failure backs off.
      const failed = (await run(
        new Error("Network connection lost."),
        "fail-1"
      )) as unknown as { wakeAt: number };
      expect(failed.wakeAt).toBeGreaterThan(Date.now() + 400);
    });
  });

  it("names the running turn to what respond starts, each time it is called, and to nothing else", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const seen: Array<string | undefined> = [];
      let calls = 0;
      expect(runningChatTurn()).toBeUndefined();
      const result = await definitionOf(instance, {
        respond: async (call) => {
          calls++;
          seen.push(runningChatTurn());
          // Still there after the call has waited on something.
          await Promise.resolve();
          await instance.sessions.session("s1").getHistory();
          seen.push(runningChatTurn());
          if (calls === 1) {
            // The first reply overflows: respond is called again.
            return new ReadableStream({
              start(controller) {
                controller.error(new Error("context too long"));
              }
            });
          }
          return instance.host.respond(call);
        },
        hooks: {
          classifyError: () => "overflow",
          onContextOverflow: async () => {
            // The hook is not part of the reply.
            seen.push(runningChatTurn());
            return true;
          }
        }
      })({ trigger: "server" }, laterAttempt("run-ctx", 1));
      expect(result).toMatchObject({ status: "completed" });
      expect(seen).toEqual([
        "run-ctx",
        "run-ctx",
        undefined,
        "run-ctx",
        "run-ctx"
      ]);
      expect(runningChatTurn()).toBeUndefined();
    });
  });

  it.each([
    "a stream",
    "an async iterable",
    "a response",
    "an object with toUIMessageStream"
  ] as const)(
    "names the running turn to a reply produced as it is read: %s",
    async (kind) => {
      const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
      await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
        await instance.lifecycle.start();
        const seen: Array<string | undefined> = [];
        let made: ReadableStream | undefined;
        const chunks = [
          { type: "start", messageId: "a1" },
          { type: "text-start", id: "t1" },
          { type: "text-delta", id: "t1", delta: "Hi" },
          { type: "text-end", id: "t1" },
          { type: "finish" }
        ];
        const result = await definitionOf(instance, {
          respond: async () => {
            if (kind === "a stream") {
              let next = 0;
              return (made = new ReadableStream({
                // Each chunk is made when it is asked for.
                pull(controller) {
                  seen.push(runningChatTurn());
                  if (next < chunks.length) {
                    controller.enqueue(chunks[next++] as never);
                  } else controller.close();
                }
              }));
            }
            if (kind === "a response") {
              const encoder = new TextEncoder();
              let next = 0;
              return new Response(
                new ReadableStream({
                  pull(controller) {
                    seen.push(runningChatTurn());
                    if (next < chunks.length) {
                      controller.enqueue(
                        encoder.encode(
                          `data: ${JSON.stringify(chunks[next++])}\n\n`
                        )
                      );
                    } else controller.close();
                  }
                }),
                { headers: { "content-type": "text/event-stream" } }
              );
            }
            const iterable = (async function* () {
              for (const chunk of chunks) {
                seen.push(runningChatTurn());
                yield chunk as never;
              }
            })();
            if (kind === "an async iterable") return iterable;
            // An iterator that says something else: it must not be read.
            const other = (async function* () {
              yield { type: "start", messageId: "a1" } as never;
              yield { type: "text-start", id: "t1" } as never;
              yield { type: "text-delta", id: "t1", delta: "Wrong" } as never;
              yield { type: "text-end", id: "t1" } as never;
              yield { type: "finish" } as never;
            })();
            // Both shapes at once: the method is the one that is read.
            return Object.assign(other, {
              toUIMessageStream: () => {
                seen.push(runningChatTurn());
                let next = 0;
                return new ReadableStream({
                  pull(controller) {
                    seen.push(runningChatTurn());
                    if (next < chunks.length) {
                      controller.enqueue(chunks[next++] as never);
                    } else controller.close();
                  }
                });
              }
            });
          }
        })({ trigger: "server" }, laterAttempt(`run-read-${kind}`, 1));
        expect(result).toMatchObject({ status: "completed" });
        const stored = await instance.sessions.session("s1").getHistory();
        expect(JSON.stringify(stored.at(-1))).toContain("Hi");
        expect(JSON.stringify(stored.at(-1))).not.toContain("Wrong");
        // The host's own stream is not left locked once it was read.
        if (kind === "a stream") expect(made?.locked).toBe(false);
        expect(seen.length).toBeGreaterThanOrEqual(chunks.length);
        expect(new Set(seen)).toEqual(new Set([`run-read-${kind}`]));
      });
    }
  );

  it.each([
    { name: "retry-after", headers: { "retry-after": "7" }, seconds: 7 },
    {
      name: "retry-after-ms",
      headers: { "retry-after-ms": "4200" },
      seconds: 5
    },
    {
      name: "a wait past the cap",
      headers: { "retry-after": "600" },
      seconds: 60
    }
  ])(
    "waits as long as the provider asked before the next attempt: $name",
    async ({ headers, seconds }) => {
      const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
      await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
        await instance.lifecycle.start();
        const before = Date.now();
        const result = await definitionOf(instance, {
          respond: async () =>
            new ReadableStream({
              start(controller) {
                controller.error(
                  Object.assign(new Error("Rate limit reached"), {
                    responseHeaders: headers
                  })
                );
              }
            }),
          hooks: { classifyError: () => "transient" }
        })({ trigger: "server" }, laterAttempt("run-2", 1));
        const after = Date.now();
        expect(result).toBeInstanceOf(TaskSettlement);
        const wakeAt = (result as TaskSettlement).wakeAt ?? 0;
        expect(wakeAt).toBeGreaterThanOrEqual(before + seconds * 1000);
        expect(wakeAt).toBeLessThanOrEqual(after + seconds * 1000);
      });
    }
  );

  it("asks the model again once after making room for a context overflow", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      let calls = 0;
      let madeRoom = 0;
      const result = await definitionOf(instance, {
        respond: async (call) => {
          calls++;
          if (calls === 1) {
            return new ReadableStream({
              start(controller) {
                controller.error(new Error("context too long"));
              }
            });
          }
          return instance.host.respond(call);
        },
        hooks: {
          classifyError: () => "overflow",
          onContextOverflow: async () => {
            madeRoom++;
            return true;
          }
        }
      })({ trigger: "server" }, laterAttempt("run-3", 1));
      expect(madeRoom).toBe(1);
      expect(calls).toBe(2);
      expect(result).toMatchObject({ status: "completed" });
    });
  });

  it("sends every chunk and the end to the tabs", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const sent: Array<Record<string, unknown>> = [];
      const tab = {
        id: "tab-1",
        readyState: 1,
        send: (text: string) => {
          // The response frames: the transcript lists are another test's.
          const frame = JSON.parse(text);
          if (frame.type === "cf_agent_use_chat_response") sent.push(frame);
        }
      };
      await chatTurnDefinition(
        {
          tasks: instance.tasks,
          streams: instance.streams,
          sessions: instance.sessions,
          kv: instance.kv,
          session: "s1",
          webSockets: { getConnections: () => [tab] } as never
        },
        instance.host
      )({ trigger: "server" }, laterAttempt("run-4", 1));
      expect(sent.map((frame) => frame.done)).toEqual([
        false,
        false,
        false,
        false,
        false,
        true
      ]);
      expect(sent[2]).toMatchObject({
        type: "cf_agent_use_chat_response",
        id: "run-4",
        body: JSON.stringify({ type: "text-delta", id: "t1", delta: "Hello" })
      });
      expect(sent.at(-1)).toMatchObject({ done: true, outcome: "completed" });
    });
  });

  it("reads a Response from respond: an event stream as UI chunks, plain text as one text part", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const sse = [
        { type: "start", messageId: "sse-1" },
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "From SSE" },
        { type: "text-end", id: "t1" }
      ]
        .map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`)
        .join("");
      await definitionOf(instance, {
        respond: async () =>
          new Response(sse, {
            headers: { "content-type": "text/event-stream" }
          })
      })({ trigger: "server" }, laterAttempt("run-5", 1));
      await definitionOf(instance, {
        respond: async () => new Response("Plain words")
      })({ trigger: "server" }, laterAttempt("run-6", 1));
      const text = JSON.stringify(
        await instance.sessions.session("s1").getHistory()
      );
      expect(text).toContain("From SSE");
      expect(text).toContain("Plain words");
    });
  });

  it("a replay after the cutover does not answer again", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const checkpoint = new Map<string, unknown>();
      const signal = new AbortController().signal;
      const run = definitionOf(instance, instance.host);
      await run(
        { trigger: "server" },
        laterAttempt("run-7", 1, signal, checkpoint)
      );
      // A reset after the cutover, before the run returned: it runs again.
      const again = await run(
        { trigger: "server" },
        laterAttempt("run-7", 2, signal, checkpoint)
      );
      expect(instance.calls).toHaveLength(1);
      const replies = (
        await instance.sessions.session("s1").getHistory()
      ).filter((m) => m.role === "assistant");
      expect(replies).toHaveLength(1);
      expect(again).toMatchObject({
        status: "completed",
        messageId: replies[0].id
      });
    });
  });

  it("continues after a transient in-band error, which is not stored in the reply", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      let calls = 0;
      const host: ChatHost = {
        respond: async () => {
          calls++;
          const chunks =
            calls === 1
              ? [
                  { type: "start", messageId: "a1" },
                  { type: "text-start", id: "t1" },
                  { type: "text-delta", id: "t1", delta: "Hel" },
                  { type: "error", errorText: "overloaded" }
                ]
              : [
                  { type: "text-start", id: "t2" },
                  { type: "text-delta", id: "t2", delta: "lo" },
                  { type: "text-end", id: "t2" }
                ];
          return new ReadableStream({
            start(controller) {
              for (const chunk of chunks) controller.enqueue(chunk as never);
              controller.close();
            }
          });
        },
        hooks: { classifyError: () => "transient" }
      };
      const first = await definitionOf(instance, host)(
        { trigger: "server" },
        laterAttempt("run-8", 1)
      );
      expect(first).toBeInstanceOf(TaskSettlement);
      const second = await definitionOf(instance, host)(
        { trigger: "server" },
        laterAttempt("run-8", 2)
      );
      expect(second).toMatchObject({ status: "completed", messageId: "a1" });
      const text = JSON.stringify(
        await instance.sessions.session("s1").getHistory()
      );
      expect(text).toContain("Hel");
      expect(text).toContain("lo");
      expect(text).not.toContain("overloaded");
    });
  });

  it("a stopped turn keeps what it streamed", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const stop = new AbortController();
      let passed!: () => void;
      const deltaPassed = new Promise<void>((resolve) => (passed = resolve));
      const result = await definitionOf(instance, {
        respond: async () =>
          new ReadableStream({
            async start(controller) {
              controller.enqueue({ type: "start", messageId: "a1" });
              controller.enqueue({ type: "text-start", id: "t1" });
              controller.enqueue({
                type: "text-delta",
                id: "t1",
                delta: "Part"
              });
              // The user stops once the delta was stored.
              await deltaPassed;
              stop.abort();
              controller.error(new Error("stopped"));
            }
          }),
        hooks: {
          transformChunk: (chunk) => {
            if (chunk.type === "text-delta") passed();
            return chunk;
          }
        }
      })({ trigger: "server" }, laterAttempt("run-9", 1, stop.signal));
      expect(result).toMatchObject({ status: "aborted", messageId: "a1" });
      const history = await instance.sessions.session("s1").getHistory();
      expect(JSON.stringify(history)).toContain("Part");
    });
  });

  it("a stop once a recovered attempt has begun ends its recovery, and stores no empty text part (F30)", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await cutOff(instance, "run-1");
      const stop = new AbortController();
      let opened!: () => void;
      const textOpened = new Promise<void>((resolve) => (opened = resolve));
      const result = await definitionOf(instance, {
        ...instance.host,
        // The attempt opens a text part, and the stop lands before its
        // first delta.
        respond: async () =>
          new ReadableStream({
            async start(controller) {
              controller.enqueue({ type: "start" });
              controller.enqueue({ type: "text-start", id: "t2" });
              await textOpened;
              stop.abort();
              controller.error(new Error("stopped"));
            }
          }),
        hooks: {
          ...instance.host.hooks,
          transformChunk: (chunk) => {
            if (chunk.type === "text-start") opened();
            return chunk;
          }
        }
      })({ trigger: "submit-message" }, laterAttempt("run-1", 2, stop.signal));
      expect(result).toMatchObject({ status: "aborted", messageId: "a1" });
      // Its recovery is over: a host showing it as recovering stops.
      expect(
        instance.events
          .filter((event) => event.type.startsWith("chat:recovery:"))
          .map((event) => [event.type, event.payload.reason])
          .at(-1)
      ).toEqual(["chat:recovery:skipped", "user_cancelled"]);
      expect(
        instance.events.filter(
          (event) => event.type === "chat:recovery:skipped"
        )
      ).toHaveLength(1);
      // What it kept is what was streamed: the part it had only opened is
      // not stored.
      const reply = (await instance.sessions
        .session("s1")
        .getMessage("a1")) as unknown as {
        parts: Array<{ type: string; text?: string }>;
      };
      expect(reply.parts.map((part) => [part.type, part.text])).toEqual([
        ["text", "Hel"]
      ]);
    });
  });

  it("a tool answer's continuation waits one coalesce window before it asks the model; stopped in it, it is dropped: no end, no model call", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const session = instance.sessions.session("s1");
      await session.appendMessage({
        id: "u1",
        role: "user",
        parts: [{ type: "text", text: "Hi" }]
      } as never);
      await session.appendMessage({
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool-ask",
            toolCallId: "c1",
            state: "output-available",
            input: {},
            output: "yes"
          }
        ]
      } as never);
      const sent: Array<Record<string, unknown>> = [];
      const tab = {
        id: "tab-1",
        readyState: 1,
        send: (text: string) => sent.push(JSON.parse(text))
      };
      const responses: unknown[] = [];
      const definition = (events: Array<{ type: string; payload: unknown }>) =>
        chatTurnDefinition(
          {
            tasks: instance.tasks,
            streams: instance.streams,
            sessions: instance.sessions,
            kv: instance.kv,
            session: "s1",
            webSockets: { getConnections: () => [tab] } as never,
            emit: (type, payload) => void events.push({ type, payload })
          },
          {
            ...instance.host,
            hooks: {
              ...instance.host.hooks,
              onResponse: (result) => void responses.push(result)
            }
          }
        );
      // Started now and stopped 10 ms later, inside the window.
      const stop = new AbortController();
      const events: Array<{ type: string; payload: unknown }> = [];
      setTimeout(() => stop.abort(), 10);
      const dropped = await definition(events)(
        { trigger: "tool-answer", replyId: "a1" },
        {
          ...laterAttempt("cont-1", 1, stop.signal),
          createdAt: Date.now()
        } as never
      );
      expect(dropped).toBeInstanceOf(TaskSettlement);
      expect(instance.calls).toEqual([]);
      // No tab is sent an end for it, and its host's response hook is not
      // told a reply ended.
      expect(
        sent.filter((frame) => frame.type === "cf_agent_use_chat_response")
      ).toEqual([]);
      expect(responses).toEqual([]);
      expect(sent).toEqual([]);

      // Not stopped: the model is asked once the window has passed.
      const startedAt = Date.now();
      const ran = await definition([])(
        { trigger: "tool-answer", replyId: "a1" },
        { ...laterAttempt("cont-2", 1), createdAt: startedAt } as never
      );
      expect(ran).toMatchObject({ status: "completed" });
      expect(instance.calls).toHaveLength(1);
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(45);
    });
  });

  const stream = (chunks: unknown[]) =>
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk as never);
        controller.close();
      }
    });

  it("passes the reply's own start through the chunk hook when the model sends none", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const hooked: string[] = [];
      await definitionOf(instance, {
        respond: async () =>
          stream([
            { type: "text-start", id: "t1" },
            { type: "text-delta", id: "t1", delta: "Hi" },
            { type: "text-end", id: "t1" },
            { type: "finish" }
          ]),
        hooks: {
          transformChunk: (chunk) => {
            hooked.push(chunk.type);
            return chunk;
          }
        }
      })({ trigger: "server" }, laterAttempt("run-start", 1));
      // What a host mirrors through the hook is what the stream stores.
      expect(hooked).toEqual([
        "start",
        "text-start",
        "text-delta",
        "text-end",
        "finish"
      ]);
    });
  });

  it("gives every plain-text reply its own message", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      let n = 0;
      const host: ChatHost = {
        respond: async () => new Response(++n === 1 ? "First" : "Second")
      };
      await definitionOf(instance, host)(
        { trigger: "server" },
        laterAttempt("p1", 1)
      );
      await definitionOf(instance, host)(
        { trigger: "server" },
        laterAttempt("p2", 1)
      );
      const replies = (
        await instance.sessions.session("s1").getHistory()
      ).filter((m) => m.role === "assistant");
      expect(replies).toHaveLength(2);
      expect(JSON.stringify(replies)).toContain("First");
      expect(JSON.stringify(replies)).toContain("Second");
    });
  });

  it("a tool-answer turn cut off and continued keeps the answered tool and earlier text", async () => {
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
            state: "output-available",
            input: {},
            output: { city: "Lisbon" }
          }
        ]
      } as never);
      const checkpoint = new Map<string, unknown>();
      const signal = new AbortController().signal;
      let calls = 0;
      const host: ChatHost = {
        respond: async () =>
          ++calls === 1
            ? stream([
                { type: "text-start", id: "t1" },
                { type: "text-delta", id: "t1", delta: "You are in" },
                { type: "error", errorText: "overloaded" }
              ])
            : stream([
                { type: "text-start", id: "t2" },
                { type: "text-delta", id: "t2", delta: " Lisbon." },
                { type: "text-end", id: "t2" }
              ]),
        hooks: { classifyError: () => "transient" }
      };
      const first = await definitionOf(instance, host)(
        { trigger: "tool-answer" },
        laterAttempt("ta-1", 1, signal, checkpoint)
      );
      expect(first).toBeInstanceOf(TaskSettlement);
      await definitionOf(instance, host)(
        { trigger: "tool-answer" },
        laterAttempt("ta-1", 2, signal, checkpoint)
      );
      const reply = JSON.stringify(
        (await session.getHistory()).find((m) => m.id === "a1")
      );
      expect(reply).toContain('"city":"Lisbon"');
      expect(reply).toContain("You are in");
      expect(reply).toContain(" Lisbon.");
    });
  });

  it("a turn whose model stream closes on a stop ends stopped, not completed", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const stop = new AbortController();
      const result = await definitionOf(instance, {
        respond: async () =>
          new ReadableStream({
            start(controller) {
              controller.enqueue({ type: "start", messageId: "a1" });
              controller.enqueue({ type: "text-start", id: "t1" });
              controller.enqueue({
                type: "text-delta",
                id: "t1",
                delta: "The answer is"
              });
              stop.abort();
              // The model honours the signal by closing, not throwing.
              controller.close();
            }
          })
      })({ trigger: "server" }, laterAttempt("c-1", 1, stop.signal));
      expect(result).toMatchObject({ status: "aborted" });
    });
  });

  it("asks again after an overflow with the transcript the hook shortened", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const session = instance.sessions.session("s1");
      for (const id of ["u1", "u2", "u3"]) {
        await session.appendMessage({
          id,
          role: "user",
          parts: [{ type: "text", text: id }]
        } as never);
      }
      const seen: string[][] = [];
      await definitionOf(instance, {
        respond: async (call) => {
          seen.push(call.messages.map((m) => m.id));
          if (seen.length === 1) {
            return new ReadableStream({
              start(controller) {
                controller.error(new Error("too long"));
              }
            });
          }
          return instance.host.respond(call);
        },
        hooks: {
          classifyError: () => "overflow",
          onContextOverflow: async () => {
            await session.deleteMessages(["u1"]);
            return true;
          }
        }
      })({ trigger: "server" }, laterAttempt("o-1", 1));
      expect(seen[0]).toEqual(["u1", "u2", "u3"]);
      expect(seen[1]).toEqual(["u2", "u3"]);
    });
  });

  it.each([
    [1, true],
    [2, false]
  ] as const)(
    "attempt %i of a turn on a host with a trusted list is given that list: %s",
    async (attempt, fromHeld) => {
      const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
      await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
        await instance.lifecycle.start();
        const session = instance.sessions.session("s1");
        // The host's list: the stored ids, with a text that says where a
        // transcript came from.
        const held: UIMessage[] = [];
        for (const id of ["u1", "u2"]) {
          await session.appendMessage({
            id,
            role: "user",
            parts: [{ type: "text", text: id }]
          } as never);
          held.push({
            id,
            role: "user",
            parts: [{ type: "text", text: `held ${id}` }]
          });
        }
        heldTrustIn(instance.streams).trusted = true;
        const seen: string[] = [];
        await chatTurnDefinition(
          {
            tasks: instance.tasks,
            streams: instance.streams,
            sessions: instance.sessions,
            kv: instance.kv,
            session: "s1",
            heldMessages: () => held
          },
          {
            respond: async (call) => {
              seen.push(JSON.stringify(call.messages));
              return instance.host.respond(call);
            }
          }
        )({ trigger: "server" }, laterAttempt(`a-${attempt}`, attempt));
        // A recovered attempt reads the stored chat.
        expect(seen).toHaveLength(1);
        expect(seen[0].includes("held u1")).toBe(fromHeld);
        // Either way it is the whole chat: both messages, in order.
        const texts = (
          JSON.parse(seen[0]) as { parts: { text: string }[] }[]
        ).map((message) => message.parts[0].text);
        expect(texts).toEqual(fromHeld ? ["held u1", "held u2"] : ["u1", "u2"]);
      });
    }
  );
  it("asks again after an overflow with the host's own list as it is then, when that list is trusted", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const session = instance.sessions.session("s1");
      // The host's list: the stored messages, held in memory. Its text
      // says where a transcript came from.
      let held: UIMessage[] = [];
      for (const id of ["u1", "u2", "u3"]) {
        await session.appendMessage({
          id,
          role: "user",
          parts: [{ type: "text", text: id }]
        } as never);
        held.push({
          id,
          role: "user",
          parts: [{ type: "text", text: `held ${id}` }]
        });
      }
      heldTrustIn(instance.streams).trusted = true;
      const seen: string[][] = [];
      const transcripts: string[][] = [];
      await chatTurnDefinition(
        {
          tasks: instance.tasks,
          streams: instance.streams,
          sessions: instance.sessions,
          kv: instance.kv,
          session: "s1",
          heldMessages: () => held
        },
        {
          respond: async (call) => {
            seen.push(call.messages.map((m) => JSON.stringify(m.parts)));
            transcripts.push(
              call.transcript.map((m) => `${m.id}: ${JSON.stringify(m.parts)}`)
            );
            if (seen.length === 1) {
              return new ReadableStream({
                start(controller) {
                  controller.error(new Error("too long"));
                }
              });
            }
            return instance.host.respond(call);
          },
          hooks: {
            classifyError: () => "overflow",
            // Room is made in storage, and the host's list follows it.
            onContextOverflow: async () => {
              await session.deleteMessages(["u1"]);
              held = held.slice(1);
              return true;
            }
          }
        }
      )({ trigger: "server" }, laterAttempt("o-held", 1));
      // Both calls were given the host's list, the second without `u1`.
      expect(seen).toHaveLength(2);
      expect(seen[0].map((parts) => parts.includes("held"))).toEqual([
        true,
        true,
        true
      ]);
      expect(seen[1]).toEqual(seen[0].slice(1));
      // The transcript the host is handed for the call follows too.
      // It is the host's list both times (its text says so), the second
      // without `u1`.
      expect(transcripts[0]).toEqual(
        ["u1", "u2", "u3"].map(
          (id) =>
            `${id}: ${JSON.stringify([{ type: "text", text: `held ${id}` }])}`
        )
      );
      expect(transcripts[1]).toEqual(transcripts[0].slice(1));
    });
  });

  it("a regenerate of an older question sees nothing after it", async () => {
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
        parts: []
      } as never);
      await session.appendMessage({
        id: "u2",
        role: "user",
        parts: []
      } as never);
      await definitionOf(instance, instance.host)(
        { trigger: "regenerate-message", questionId: "u1" },
        laterAttempt("g-1", 1)
      );
      expect(instance.calls[0].messages.map((m) => m.id)).toEqual(["u1"]);
    });
  });

  it("keeps what the turn stashed in its run and hands it to the recovery of a later attempt", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      expect(() => stashCurrentFiber("outside")).toThrow(/outside a fiber/);
      // The first attempt stashes from respond, as a hook in it would.
      const checkpoint = new Map<string, unknown>();
      let kept: Map<string, unknown> | undefined;
      await definitionOf(instance, {
        ...instance.host,
        respond: async (call) => {
          stashCurrentFiber({ notes: "the turn's own notes" });
          // As the run's checkpoint holds it, should the attempt be cut off.
          kept = new Map(checkpoint);
          return instance.host.respond(call);
        }
      })(
        { trigger: "submit-message" },
        laterAttempt("run-s", 1, undefined, checkpoint)
      );
      // The turn completed: nothing will recover it, so its stash is gone.
      expect(checkpoint.get("chat:stash")).toBeNull();
      // While it ran, the run's checkpoint held it: a later attempt of a
      // turn cut off there finds it.
      expect(kept?.get("chat:stash")).toEqual({
        notes: "the turn's own notes"
      });
      await cutOff(instance, "run-s2");
      const seen: unknown[] = [];
      await definitionOf(instance, {
        ...instance.host,
        hooks: {
          onRecovery: (context) => void seen.push(context.recoveryData)
        }
      })(
        { trigger: "submit-message" },
        laterAttempt("run-s2", 2, undefined, kept ?? new Map())
      );
      expect(seen).toEqual([{ notes: "the turn's own notes" }]);
    });
  });

  it("keeps what the chunk hook stashes, as the reply streams", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const checkpoint = new Map<string, unknown>();
      const seen: unknown[] = [];
      await definitionOf(instance, {
        ...instance.host,
        hooks: {
          transformChunk: (chunk) => {
            if (chunk.type === "text-delta") {
              stashCurrentFiber(chunk.delta);
              seen.push(checkpoint.get("chat:stash"));
            }
            return chunk;
          }
        }
      })(
        { trigger: "submit-message" },
        laterAttempt("run-c", 1, undefined, checkpoint)
      );
      expect(seen.length).toBeGreaterThan(0);
      expect(seen).toEqual(seen.map(() => expect.any(String)));
    });
  });

  it("hands a recovery null for a turn that stashed nothing", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await cutOff(instance, "run-n");
      const seen: unknown[] = [];
      await definitionOf(instance, {
        ...instance.host,
        hooks: {
          onRecovery: (context) => void seen.push(context.recoveryData)
        }
      })({ trigger: "submit-message" }, laterAttempt("run-n", 2));
      expect(seen).toEqual([null]);
    });
  });

  it("keeps a partial that holds a settled tool result although onRecovery says not to keep it", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      // Cut off after a tool ran: its result is work that must not run again.
      const cut = await instance.streams.open(chatTurnStreamId("run-t"), {
        tag: "run-t"
      });
      for (const chunk of [
        { type: "start", messageId: "a1" },
        {
          type: "tool-input-available",
          toolCallId: "t1",
          toolName: "charge",
          input: {}
        },
        { type: "tool-output-available", toolCallId: "t1", output: "charged" }
      ]) {
        cut.append(chunk as never);
      }
      await definitionOf(instance, {
        ...instance.host,
        hooks: { onRecovery: () => ({ continue: true, persist: false }) }
      })({ trigger: "submit-message" }, laterAttempt("run-t", 2));
      // The model is asked to continue the reply that holds the result.
      expect(instance.calls[0]).toMatchObject({ mode: "continue" });
      expect(JSON.stringify(instance.calls[0].messages)).toContain("charged");
    });
  });

  it("continues without the partial when onRecovery keeps going but says not to keep it", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await cutOff(instance, "run-p");
      await definitionOf(instance, {
        ...instance.host,
        hooks: { onRecovery: () => ({ continue: true, persist: false }) }
      })({ trigger: "submit-message" }, laterAttempt("run-p", 2));
      // The cut-off reply is gone before the model is asked again.
      expect(instance.calls[0]).toMatchObject({ mode: "answer" });
      expect(instance.calls[0].messages.map((m) => m.id)).not.toContain("a1");
    });
  });

  it("a stopped turn settles its server tool call and leaves a client tool call waiting", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const stop = new AbortController();
      let passed!: () => void;
      const bothPassed = new Promise<void>((resolve) => (passed = resolve));
      let count = 0;
      await definitionOf(instance, {
        respond: async () =>
          new ReadableStream({
            async start(controller) {
              controller.enqueue({ type: "start", messageId: "a1" });
              controller.enqueue({
                type: "tool-input-available",
                toolCallId: "s1",
                toolName: "lookupOrder",
                input: {}
              });
              controller.enqueue({
                type: "tool-input-available",
                toolCallId: "c1",
                toolName: "askUser",
                input: {}
              });
              await bothPassed;
              stop.abort();
              controller.error(new Error("stopped"));
            }
          }),
        hooks: {
          transformChunk: (chunk) => {
            if (chunk.type === "tool-input-available" && ++count === 2)
              passed();
            return chunk;
          }
        }
      })(
        { trigger: "server", clientTools: [{ name: "askUser" }] },
        laterAttempt("st-1", 1, stop.signal)
      );
      const reply = (await instance.sessions.session("s1").getHistory()).find(
        (m) => m.id === "a1"
      ) as unknown as { parts: Array<{ toolCallId?: string; state?: string }> };
      expect(reply.parts.find((p) => p.toolCallId === "s1")?.state).toBe(
        "output-error"
      );
      expect(reply.parts.find((p) => p.toolCallId === "c1")?.state).toBe(
        "input-available"
      );
    });
  });

  it("a reply continued after a reset stores the cut text part finished", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await cutOff(instance, "run-s");
      await definitionOf(instance, instance.host)(
        { trigger: "submit-message" },
        laterAttempt("run-s", 2)
      );
      const text = JSON.stringify(
        await instance.sessions.session("s1").getHistory()
      );
      expect(text).toContain("Hel");
      expect(text).not.toContain('"state":"streaming"');
    });
  });

  it("a regenerated reply is a new branch under its question, in the run's own session", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const session = instance.sessions.session("other");
      await session.appendMessage({
        id: "u1",
        role: "user",
        parts: []
      } as never);
      await session.appendMessage({
        id: "old",
        role: "assistant",
        parts: [{ type: "text", text: "Old" }]
      } as never);
      await definitionOf(instance, instance.host)(
        { trigger: "regenerate-message", questionId: "u1", session: "other" },
        laterAttempt("rg-1", 1)
      );
      expect(instance.calls[0].session).toBe("other");
      const branches = await session.getBranches("u1");
      expect(branches).toHaveLength(2);
      expect(branches.map((m) => m.id)).toContain("old");
    });
  });

  it("a tool-answer turn that recovery restarts without its partial keeps the tool answer", async () => {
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
            output: { city: "Lisbon" }
          }
        ]
      } as never);
      // The first attempt continued a1, then the object reset.
      const checkpoint = new Map<string, unknown>([
        ["chat:base", { id: "a1", parts: 1 }]
      ]);
      const cut = await instance.streams.open(chatTurnStreamId("ta-2"), {
        tag: "ta-2"
      });
      for (const chunk of [
        { type: "start", messageId: "a1" },
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "You are in" }
      ]) {
        cut.append(chunk as never);
      }
      await definitionOf(instance, {
        ...instance.host,
        hooks: { onRecovery: () => ({ continue: true, persist: false }) }
      })(
        { trigger: "tool-answer" },
        laterAttempt("ta-2", 2, new AbortController().signal, checkpoint)
      );
      const reply = JSON.stringify(await session.getMessage("a1"));
      expect(reply).toContain('"city":"Lisbon"');
      expect(reply).not.toContain("You are in");
    });
  });

  it("text recovery discarded does not come back when the next attempt is cut off too", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await cutOff(instance, "run-d");
      const checkpoint = new Map<string, unknown>();
      const signal = new AbortController().signal;
      let recoveries = 0;
      let calls = 0;
      const host: ChatHost = {
        respond: async () =>
          ++calls === 1
            ? stream([
                { type: "start", messageId: "b1" },
                { type: "text-start", id: "t2" },
                { type: "text-delta", id: "t2", delta: "Option B" },
                { type: "error", errorText: "overloaded" }
              ])
            : stream([
                { type: "text-start", id: "t3" },
                { type: "text-delta", id: "t3", delta: " done" },
                { type: "text-end", id: "t3" }
              ]),
        hooks: {
          classifyError: () => "transient",
          onRecovery: () =>
            ++recoveries === 1
              ? { continue: true, persist: false }
              : { continue: true }
        }
      };
      const second = await definitionOf(instance, host)(
        { trigger: "submit-message" },
        laterAttempt("run-d", 2, signal, checkpoint)
      );
      expect(second).toBeInstanceOf(TaskSettlement);
      await definitionOf(instance, host)(
        { trigger: "submit-message" },
        laterAttempt("run-d", 3, signal, checkpoint)
      );
      const history = JSON.stringify(
        await instance.sessions.session("s1").getHistory()
      );
      expect(history).toContain("Option B");
      expect(history).not.toContain("Hel");
    });
  });

  it("a chat clear delivered through Tasks keeps nothing of the turn, and its tabs are told the request was aborted", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const sent: Array<Record<string, unknown>> = [];
      instance.tabs.push({
        id: "tab-1",
        readyState: 1,
        send: (text: string) => sent.push(JSON.parse(text))
      } as never);
      const stop = new AbortController();
      let passed!: () => void;
      const deltaPassed = new Promise<void>((resolve) => (passed = resolve));
      const result = await chatTurnDefinition(instance.deps, {
        respond: async () =>
          new ReadableStream({
            async start(controller) {
              controller.enqueue({ type: "start", messageId: "a1" });
              controller.enqueue({ type: "text-start", id: "t1" });
              controller.enqueue({
                type: "text-delta",
                id: "t1",
                delta: "Part"
              });
              await deltaPassed;
              // How Tasks.cancel aborts a live attempt.
              stop.abort(new TaskCancellation(CHAT_CLEARED));
              controller.error(new Error("stopped"));
            }
          }),
        hooks: {
          transformChunk: (chunk) => {
            if (chunk.type === "text-delta") passed();
            return chunk;
          }
        }
      })({ trigger: "server" }, laterAttempt("clr-1", 1, stop.signal));
      // The host hears `skipped` (nothing is kept, no reply to report);
      // the request's end frame says `aborted`, as a stop's does and as
      // releases said for a clear that reached a streaming reply.
      expect(result).toMatchObject({ status: "skipped" });
      expect(sent.filter((frame) => frame.done === true)).toEqual([
        expect.objectContaining({ id: "clr-1", outcome: "aborted" })
      ]);
      expect(await instance.sessions.session("s1").getHistory()).toEqual([]);
    });
  });

  it("a regenerate continued after a reset stays on its question's new branch", async () => {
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
        id: "old",
        role: "assistant",
        parts: [{ type: "text", text: "Old" }]
      } as never);
      await cutOff(instance, "rg-2");
      await definitionOf(instance, instance.host)(
        { trigger: "regenerate-message", questionId: "u1" },
        laterAttempt("rg-2", 2)
      );
      const branches = await session.getBranches("u1");
      expect(branches.map((m) => m.id).sort()).toEqual(["a1", "old"]);
    });
  });

  it("a client tool call cut off before its input finished is settled, not left waiting", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const cut = await instance.streams.open(chatTurnStreamId("ct-1"), {
        tag: "ct-1"
      });
      for (const chunk of [
        { type: "start", messageId: "a1" },
        { type: "tool-input-start", toolCallId: "c1", toolName: "askUser" },
        { type: "tool-input-delta", toolCallId: "c1", inputTextDelta: '{"q' }
      ]) {
        cut.append(chunk as never);
      }
      await definitionOf(instance, instance.host)(
        { trigger: "server", clientTools: [{ name: "askUser" }] },
        laterAttempt("ct-1", 2)
      );
      const reply = (await instance.sessions
        .session("s1")
        .getMessage("a1")) as unknown as {
        parts: Array<{ toolCallId?: string; state?: string }>;
      };
      expect(reply.parts.find((p) => p.toolCallId === "c1")?.state).toBe(
        "output-error"
      );
    });
  });

  it("drops a cut-off tool call from the kept reply when the host's repair hook returns null", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const session = instance.sessions.session("s1");
      await session.appendMessage({
        id: "u1",
        role: "user",
        parts: [{ type: "text", text: "Look it up" }]
      } as never);
      // The reply had some text, and a tool call whose input was still
      // streaming when it was cut off.
      const cut = await instance.streams.open(chatTurnStreamId("dp-1"), {
        tag: "dp-1"
      });
      for (const chunk of [
        { type: "start", messageId: "a1" },
        { type: "text-start", id: "t" },
        { type: "text-delta", id: "t", delta: "Looking." },
        { type: "text-end", id: "t" },
        { type: "tool-input-start", toolCallId: "s1", toolName: "lookup" },
        { type: "tool-input-delta", toolCallId: "s1", inputTextDelta: '{"q' }
      ]) {
        cut.append(chunk as never);
      }
      const seen: string[] = [];
      await definitionOf(instance, {
        ...instance.host,
        hooks: {
          ...instance.host.hooks,
          // A host that drops a call the model never finished writing.
          repairInterruptedToolPart: (part) => {
            seen.push(String((part as { state?: unknown }).state));
            return (part as { state?: unknown }).state === "input-streaming"
              ? null
              : part;
          }
        }
      })({ trigger: "submit-message" }, laterAttempt("dp-1", 2));
      expect(seen).toContain("input-streaming");
      const reply = (await session.getMessage("a1")) as unknown as {
        parts: Array<{ type: string; toolCallId?: string }>;
      };
      // The text is kept; the call is gone, not stored as an error.
      expect(reply.parts.some((p) => p.type === "text")).toBe(true);
      expect(reply.parts.find((p) => p.toolCallId === "s1")).toBeUndefined();
    });
  });

  it("keeps no reply when the call the host's repair hook drops was all it held: the question is answered again", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const session = instance.sessions.session("s1");
      await session.appendMessage({
        id: "u1",
        role: "user",
        parts: [{ type: "text", text: "Look it up" }]
      } as never);
      // The reply was cut off inside its first tool call's input.
      const cut = await instance.streams.open(chatTurnStreamId("dp-2"), {
        tag: "dp-2"
      });
      for (const chunk of [
        { type: "start", messageId: "a1" },
        { type: "tool-input-start", toolCallId: "s1", toolName: "lookup" },
        { type: "tool-input-delta", toolCallId: "s1", inputTextDelta: '{"q' }
      ]) {
        cut.append(chunk as never);
      }
      const stored: number[] = [];
      const upsert = session.upsertMessage.bind(session);
      (session as { upsertMessage: typeof upsert }).upsertMessage = async (
        message,
        ...rest
      ) => {
        stored.push((message as { parts: unknown[] }).parts.length);
        return upsert(message, ...rest);
      };
      await definitionOf(instance, {
        ...instance.host,
        hooks: {
          ...instance.host.hooks,
          repairInterruptedToolPart: (part) =>
            (part as { state?: unknown }).state === "input-streaming"
              ? null
              : part
        }
      })(
        { trigger: "submit-message", questionId: "u1" },
        laterAttempt("dp-2", 2)
      );
      // No reply with nothing in it was stored on the way, and the model
      // was asked the question, not to continue an empty reply.
      expect(stored).not.toContain(0);
      const call = instance.calls.at(-1);
      expect(
        (call?.messages ?? []).filter((m) => m.role === "assistant")
      ).toEqual([]);
    });
  });

  it("ends the request as an error when the host's repair hook throws", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const session = instance.sessions.session("s1");
      // An earlier reply holds a server tool call nothing answered; a new
      // question follows it.
      for (const message of [
        { id: "u1", role: "user", parts: [{ type: "text", text: "Look" }] },
        {
          id: "a1",
          role: "assistant",
          parts: [
            {
              type: "tool-lookup",
              toolCallId: "c1",
              state: "input-available",
              input: {}
            }
          ]
        },
        { id: "u2", role: "user", parts: [{ type: "text", text: "And?" }] }
      ]) {
        await session.appendMessage(message as never);
      }
      const result = await definitionOf(instance, {
        ...instance.host,
        hooks: {
          ...instance.host.hooks,
          repairInterruptedToolPart: () => {
            throw new Error("repair failed");
          }
        }
      })({ trigger: "submit-message" }, laterAttempt("rt-1", 1));
      // Reported like any reply that failed before it streamed: the turn
      // does not leave its definition with no result.
      expect(result).toMatchObject({
        requestId: "rt-1",
        status: "error",
        error: "repair failed"
      });
    });
  });

  it("marks the first frame of a continuation that sent no start as a continuation", async () => {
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
            state: "output-available",
            input: {},
            output: {}
          }
        ]
      } as never);
      const sent: Array<Record<string, unknown>> = [];
      const tab = {
        id: "tab-1",
        readyState: 1,
        send: (text: string) => sent.push(JSON.parse(text))
      };
      await chatTurnDefinition(
        {
          tasks: instance.tasks,
          streams: instance.streams,
          sessions: instance.sessions,
          kv: instance.kv,
          session: "s1",
          webSockets: { getConnections: () => [tab] } as never
        },
        {
          respond: async () =>
            stream([
              { type: "text-start", id: "t2" },
              { type: "text-delta", id: "t2", delta: " more" },
              { type: "text-end", id: "t2" }
            ])
        }
      )({ trigger: "tool-answer" }, laterAttempt("cf-1", 1));
      expect(sent[0]).toMatchObject({ continuation: true });
      // The tabs get it without the message id, so they extend the reply
      // instead of starting another (#1229); the stored chunk keeps it.
      expect(JSON.parse(String(sent[0].body))).toEqual({ type: "start" });
    });
  });

  it("a server tool that runs longer than the stall timeout is not a stall", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const result = await definitionOf(instance, {
        respond: async () =>
          new ReadableStream({
            async start(controller) {
              controller.enqueue({ type: "start", messageId: "a1" });
              controller.enqueue({
                type: "tool-input-available",
                toolCallId: "c1",
                toolName: "slow",
                input: {}
              });
              // The tool runs for five stall timeouts.
              await new Promise((resolve) => setTimeout(resolve, 100));
              controller.enqueue({
                type: "tool-output-available",
                toolCallId: "c1",
                output: "done"
              });
              controller.close();
            }
          }),
        options: { recovery: { stallTimeoutMs: 20 } }
      })({ trigger: "server" }, laterAttempt("slow-1", 1));
      expect(result).toMatchObject({ status: "completed" });
      const reply = (await instance.sessions
        .session("s1")
        .getMessage("a1")) as unknown as {
        parts: Array<{ toolCallId?: string; state?: string }>;
      };
      expect(reply.parts.find((p) => p.toolCallId === "c1")?.state).toBe(
        "output-available"
      );
    });
  });

  it("an approved tool cut off by a reset is reported interrupted, not run again", async () => {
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
            type: "tool-gate",
            toolCallId: "c1",
            state: "approval-responded",
            input: {},
            approval: { id: "ap1", approved: true }
          }
        ]
      } as never);
      // The tool-answer turn that runs the approved tool was cut off.
      const checkpoint = new Map<string, unknown>([
        ["chat:base", { id: "a1", parts: 1 }]
      ]);
      const cut = await instance.streams.open(chatTurnStreamId("ap-1"), {
        tag: "ap-1"
      });
      cut.append({ type: "start", messageId: "a1" } as never);
      await definitionOf(instance, instance.host)(
        { trigger: "tool-answer" },
        laterAttempt("ap-1", 2, new AbortController().signal, checkpoint)
      );
      const part = (
        instance.calls[0].messages.find((m) => m.id === "a1") as unknown as {
          parts: Array<{ toolCallId?: string; state?: string }>;
        }
      ).parts.find((p) => p.toolCallId === "c1");
      expect(part?.state).toBe("output-error");
    });
  });

  async function approvedReply(instance: ChatTurnHostObject, tool: string) {
    const session = instance.sessions.session("s1");
    await session.appendMessage({ id: "u1", role: "user", parts: [] } as never);
    await session.appendMessage({
      id: "a1",
      role: "assistant",
      parts: [
        {
          type: `tool-${tool}`,
          toolCallId: "c1",
          state: "approval-responded",
          input: {},
          approval: { id: "ap1", approved: true }
        }
      ]
    } as never);
  }

  it("an approved tool that runs longer than the stall timeout in its continuation is not a stall", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      await approvedReply(instance, "gate");
      const result = await definitionOf(instance, {
        respond: async () =>
          new ReadableStream({
            async start(controller) {
              // The approved tool runs for five stall timeouts, announcing
              // nothing before its output.
              await new Promise((resolve) => setTimeout(resolve, 100));
              controller.enqueue({
                type: "tool-output-available",
                toolCallId: "c1",
                output: "ran"
              });
              controller.close();
            }
          }),
        options: { recovery: { stallTimeoutMs: 20 } }
      })({ trigger: "tool-answer" }, laterAttempt("ap-2", 1));
      expect(result).toMatchObject({ status: "completed" });
    });
  });

  it("a call waiting for approval does not hold the stall watchdog off", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const result = await definitionOf(instance, {
        respond: async () =>
          new ReadableStream({
            start(controller) {
              controller.enqueue({ type: "start", messageId: "a1" });
              controller.enqueue({
                type: "tool-input-available",
                toolCallId: "c1",
                toolName: "gate",
                input: {}
              });
              controller.enqueue({
                type: "tool-approval-request",
                toolCallId: "c1",
                approvalId: "ap1"
              });
              // Then the model goes silent without closing.
            }
          }),
        options: { recovery: { stallTimeoutMs: 20 } }
      })({ trigger: "server" }, laterAttempt("ap-3", 1));
      expect(result).toBeInstanceOf(TaskSettlement);
    });
  });

  it("a tool's progress output does not end its run for the stall watchdog", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const result = await definitionOf(instance, {
        respond: async () =>
          new ReadableStream({
            async start(controller) {
              controller.enqueue({ type: "start", messageId: "a1" });
              controller.enqueue({
                type: "tool-input-available",
                toolCallId: "c1",
                toolName: "slow",
                input: {}
              });
              controller.enqueue({
                type: "tool-output-available",
                toolCallId: "c1",
                output: "half",
                preliminary: true
              });
              await new Promise((resolve) => setTimeout(resolve, 100));
              controller.enqueue({
                type: "tool-output-available",
                toolCallId: "c1",
                output: "done"
              });
              controller.close();
            }
          }),
        options: { recovery: { stallTimeoutMs: 20 } }
      })({ trigger: "server" }, laterAttempt("pr-1", 1));
      expect(result).toMatchObject({ status: "completed" });
    });
  });

  it("an approved client tool cut off by a reset still waits for the tab's result", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      await approvedReply(instance, "ask");
      const checkpoint = new Map<string, unknown>([
        ["chat:base", { id: "a1", parts: 1 }]
      ]);
      const cut = await instance.streams.open(chatTurnStreamId("ap-4"), {
        tag: "ap-4"
      });
      cut.append({ type: "start", messageId: "a1" } as never);
      await definitionOf(instance, instance.host)(
        { trigger: "tool-answer", clientTools: [{ name: "ask" }] },
        laterAttempt("ap-4", 2, new AbortController().signal, checkpoint)
      );
      const part = (
        instance.calls[0].messages.find((m) => m.id === "a1") as unknown as {
          parts: Array<{ toolCallId?: string; state?: string }>;
        }
      ).parts.find((p) => p.toolCallId === "c1");
      expect(part?.state).toBe("approval-responded");
    });
  });

  /**
   * Run a turn whose model streams `chunks`, then waits until the returned
   * `release` is called. `stored()` reads the turn's stream as a reset would
   * find it: the rows, without flushing what is buffered.
   */

  async function heldTurn(instance: ChatTurnHostObject, chunks: unknown[]) {
    await instance.lifecycle.start();
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let reached!: () => void;
    const allSent = new Promise<void>((resolve) => (reached = resolve));
    let count = 0;
    const done = definitionOf(instance, {
      respond: async () =>
        new ReadableStream({
          async start(controller) {
            for (const chunk of chunks) controller.enqueue(chunk as never);
            await released;
            controller.close();
          }
        }),
      hooks: {
        transformChunk: (chunk) => {
          if (++count === chunks.length) reached();
          return chunk;
        }
      }
    })({ trigger: "server" }, laterAttempt("held-1", 1));
    await allSent;
    const stored = async () => {
      const stop = new AbortController();
      const types: string[] = [];
      try {
        for await (const batch of instance.streams.readBatches(
          chatTurnStreamId("held-1"),
          { signal: stop.signal, onUpToDate: () => stop.abort() }
        )) {
          for (const item of batch) {
            types.push((item.chunk as { type: string }).type);
          }
          if (stop.signal.aborted) break;
        }
      } catch (error) {
        if (!stop.signal.aborted) throw error;
      }
      return types;
    };
    return {
      stored,
      finish: async () => {
        release();
        await done;
      }
    };
  }

  it("a server tool's call is written before the tool runs, so a reset while it runs keeps it", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      const turn = await heldTurn(instance, [
        { type: "start", messageId: "a1" },
        { type: "start-step" },
        { type: "tool-input-start", toolCallId: "s1", toolName: "lookup" },
        {
          type: "tool-input-available",
          toolCallId: "s1",
          toolName: "lookup",
          input: {}
        }
      ]);
      expect(await turn.stored()).toContain("tool-input-available");
      await turn.finish();
    });
  });

  it("a part's first delta is written at once", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      const turn = await heldTurn(instance, [
        { type: "start", messageId: "a1" },
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "Hi" }
      ]);
      expect(await turn.stored()).toContain("text-delta");
      await turn.finish();
    });
  });

  it("a part's first delta too long for one chunk is written at once, whole", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      const turn = await heldTurn(instance, [
        { type: "start", messageId: "a1" },
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "x".repeat(400_000) }
      ]);
      // Stored as three deltas: all of them, not only the first, so a reset
      // keeps what the tabs were sent.
      expect(
        (await turn.stored()).filter((type) => type === "text-delta")
      ).toHaveLength(3);
      await turn.finish();
    });
  });

  it("a finished step is written at once", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      // After the first delta (written at once), the rest of the step is
      // batched until the step ends.
      const turn = await heldTurn(instance, [
        { type: "start", messageId: "a1" },
        { type: "start-step" },
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "a" },
        { type: "text-delta", id: "t1", delta: "b" },
        { type: "text-end", id: "t1" },
        { type: "finish-step" }
      ]);
      expect(await turn.stored()).toContain("finish-step");
      await turn.finish();
    });
  });

  it("a part id used again in a later step has its first delta written at once", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      const turn = await heldTurn(instance, [
        { type: "start", messageId: "a1" },
        { type: "text-start", id: "t" },
        { type: "text-delta", id: "t", delta: "one" },
        { type: "text-end", id: "t" },
        {
          type: "tool-input-available",
          toolCallId: "s1",
          toolName: "lookup",
          input: {}
        },
        { type: "tool-output-available", toolCallId: "s1", output: 1 },
        // The next call reuses the part id.
        { type: "text-start", id: "t" },
        { type: "text-delta", id: "t", delta: "two" }
      ]);
      const types = await turn.stored();
      expect(types.filter((t) => t === "text-delta")).toHaveLength(2);
      await turn.finish();
    });
  });

  it("what the model sent is written when it pauses, while the turn is still live", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      const turn = await heldTurn(instance, [
        { type: "start", messageId: "a1" },
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "a" },
        { type: "text-delta", id: "t1", delta: "b" },
        { type: "text-delta", id: "t1", delta: "c" }
      ]);
      // The model is quiet now: after it, everything it sent is stored.
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(
        (await turn.stored()).filter((t) => t === "text-delta")
      ).toHaveLength(3);
      await turn.finish();
    });
  });

  it("a new reply's stream starts at seq 0", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      const turn = await heldTurn(instance, [
        { type: "start", messageId: "a1" },
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "a" }
      ]);
      const stop = new AbortController();
      const seqs: number[] = [];
      try {
        for await (const batch of instance.streams.readBatches(
          chatTurnStreamId("held-1"),
          { signal: stop.signal, onUpToDate: () => stop.abort() }
        )) {
          for (const item of batch) seqs.push((item as { seq: number }).seq);
          if (stop.signal.aborted) break;
        }
      } catch (error) {
        if (!stop.signal.aborted) throw error;
      }
      expect(seqs[0]).toBe(0);
      await turn.finish();
    });
  });

  it("a reply's other chunks are written in batches, not one row write each", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      // After the first delta (written at once), four more in one burst.
      const turn = await heldTurn(instance, [
        { type: "start", messageId: "a1" },
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "a" },
        { type: "text-delta", id: "t1", delta: "b" },
        { type: "text-delta", id: "t1", delta: "c" },
        { type: "text-delta", id: "t1", delta: "d" },
        { type: "text-delta", id: "t1", delta: "e" }
      ]);
      expect((await turn.stored()).length).toBeLessThan(7);
      await turn.finish();
    });
  });

  it("a text delta over the capability's chunk limit is stored as several, and the reply holds it whole", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const result = await definitionOf(instance, {
        respond: async () =>
          new ReadableStream({
            start(controller) {
              controller.enqueue({ type: "start", messageId: "a1" });
              controller.enqueue({ type: "text-start", id: "t1" });
              // Over the default 1 MiB chunk limit, under the row budget.
              controller.enqueue({
                type: "text-delta",
                id: "t1",
                delta: "x".repeat(1_100_000)
              });
              controller.close();
            }
          })
      })({ trigger: "server" }, laterAttempt("big-1", 1));
      expect(result).toMatchObject({ status: "completed", messageId: "a1" });
      const stored = (await instance.sessions
        .session("s1")
        .getMessage("a1")) as { parts: Array<{ type: string; text?: string }> };
      expect(stored.parts.map((part) => part.text?.length)).toEqual([
        1_100_000
      ]);
    });
  });

  it("a tool cut off after only progress output is reported interrupted, not given the progress as its result", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const cut = await instance.streams.open(chatTurnStreamId("pg-1"), {
        tag: "pg-1"
      });
      for (const chunk of [
        { type: "start", messageId: "a1" },
        {
          type: "tool-input-available",
          toolCallId: "c1",
          toolName: "slow",
          input: {}
        },
        {
          type: "tool-output-available",
          toolCallId: "c1",
          output: "half",
          preliminary: true
        }
      ]) {
        cut.append(chunk as never);
      }
      await definitionOf(instance, instance.host)(
        { trigger: "server" },
        laterAttempt("pg-1", 2)
      );
      const part = (
        instance.calls[0].messages.find((m) => m.id === "a1") as unknown as {
          parts: Array<{ toolCallId?: string; state?: string }>;
        }
      ).parts.find((p) => p.toolCallId === "c1");
      expect(part?.state).toBe("output-error");
    });
  });

  it("a client tool call does not hold the stall watchdog off", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const result = await definitionOf(instance, {
        respond: async () =>
          new ReadableStream({
            start(controller) {
              controller.enqueue({ type: "start", messageId: "a1" });
              controller.enqueue({
                type: "tool-input-available",
                toolCallId: "c1",
                toolName: "ask",
                input: {}
              });
              // Then the model goes silent.
            }
          }),
        options: { recovery: { stallTimeoutMs: 20 } }
      })(
        { trigger: "server", clientTools: [{ name: "ask" }] },
        laterAttempt("ct-2", 1)
      );
      expect(result).toBeInstanceOf(TaskSettlement);
    });
  });

  it("an approved client tool in the reply continued does not hold the stall watchdog off", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      await approvedReply(instance, "ask");
      const result = await definitionOf(instance, {
        respond: async () =>
          new ReadableStream({
            start() {
              // The tab runs the tool; the model sends nothing.
            }
          }),
        options: { recovery: { stallTimeoutMs: 20 } }
      })(
        { trigger: "tool-answer", clientTools: [{ name: "ask" }] },
        laterAttempt("ap-5", 1)
      );
      expect(result).toBeInstanceOf(TaskSettlement);
    });
  });

  it("reads only the newest messages that fit the hydration byte budget", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const session = instance.sessions.session("s1");
      for (const id of ["u1", "u2", "u3"]) {
        await session.appendMessage({
          id,
          role: "user",
          parts: [{ type: "text", text: "x".repeat(2000) }]
        } as never);
      }
      await definitionOf(instance, {
        ...instance.host,
        options: { hydrationByteBudget: 3000 }
      })({ trigger: "server" }, laterAttempt("h-1", 1));
      const ids = instance.calls[0].messages.map((m) => m.id);
      expect(ids.at(-1)).toBe("u3");
      expect(ids).not.toContain("u1");
    });
  });

  it("reads the whole path when the hydration budget is zero or not finite", async () => {
    for (const budget of [0, -1, Number.POSITIVE_INFINITY]) {
      const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
      await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
        await instance.lifecycle.start();
        const session = instance.sessions.session("s1");
        for (const id of ["u1", "u2", "u3"]) {
          await session.appendMessage({
            id,
            role: "user",
            parts: [{ type: "text", text: "x".repeat(2000) }]
          } as never);
        }
        await definitionOf(instance, {
          ...instance.host,
          options: { hydrationByteBudget: budget }
        })({ trigger: "server" }, laterAttempt("h-2", 1));
        expect(instance.calls[0].messages.map((m) => m.id)).toEqual([
          "u1",
          "u2",
          "u3"
        ]);
      });
    }
  });

  it("keeps at most maxPersistedMessages, dropping the oldest after a reply", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const session = instance.sessions.session("s1");
      for (const id of ["u1", "u2", "u3"]) {
        await session.appendMessage({ id, role: "user", parts: [] } as never);
      }
      await definitionOf(instance, {
        ...instance.host,
        options: { maxPersistedMessages: 2 }
      })({ trigger: "server" }, laterAttempt("m-1", 1));
      const ids = (await session.getHistory()).map((m) => m.id);
      expect(ids).toHaveLength(2);
      expect(ids[0]).toBe("u3");
    });
  });

  it("a respond that throws before streaming ends the turn as an error with its message", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const result = await definitionOf(instance, {
        respond: async () => {
          throw new Error("Simulated onChatMessage error");
        }
      })({ trigger: "server" }, laterAttempt("th-1", 1));
      expect(result).toMatchObject({
        status: "error",
        error: "Simulated onChatMessage error"
      });
    });
  });

  it("a model that answers after the turn was cleared sends the tabs nothing of it", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const sent: Array<Record<string, unknown>> = [];
      const tab = {
        id: "tab-1",
        readyState: 1,
        send: (text: string) => {
          // The response frames: the transcript lists are another test's.
          const frame = JSON.parse(text);
          if (frame.type === "cf_agent_use_chat_response") sent.push(frame);
        }
      };
      const stop = new AbortController();
      const result = await chatTurnDefinition(
        {
          tasks: instance.tasks,
          streams: instance.streams,
          sessions: instance.sessions,
          kv: instance.kv,
          session: "s1",
          webSockets: { getConnections: () => [tab] } as never
        },
        {
          // The model ignores its signal: the chat is cleared meanwhile,
          // then it answers.
          respond: async () => {
            stop.abort(new TaskCancellation(CHAT_CLEARED));
            return new ReadableStream({
              start(controller) {
                controller.enqueue({ type: "start", messageId: "a1" } as never);
                controller.enqueue({ type: "text-start", id: "t1" } as never);
                controller.enqueue({
                  type: "text-delta",
                  id: "t1",
                  delta: "late"
                } as never);
                controller.close();
              }
            });
          }
        }
      )({ trigger: "server" }, laterAttempt("cl-2", 1, stop.signal));
      expect(result).toMatchObject({ status: "aborted" });
      expect(sent.filter((frame) => frame.done !== true)).toEqual([]);
      expect(await instance.sessions.session("s1").getHistory()).toEqual([]);
    });
  });

  it("a new question settles the call an earlier reply still waits on, before the model is asked", async () => {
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
      await definitionOf(instance, instance.host)(
        { trigger: "submit-message", questionId: "u2" },
        laterAttempt("rp-1", 1)
      );
      const sent = (
        instance.calls[0].messages.find((m) => m.id === "a1") as unknown as {
          parts: Array<{ state?: string }>;
        }
      ).parts[0];
      expect(sent.state).toBe("output-error");
      expect(JSON.stringify(await session.getMessage("a1"))).toContain(
        "output-error"
      );
    });
  });

  it("a stop ends a turn whose model ignores its signal and never ends", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const stop = new AbortController();
      let cancelled = false;
      const result = await chatTurnDefinition(
        {
          tasks: instance.tasks,
          streams: instance.streams,
          sessions: instance.sessions,
          kv: instance.kv,
          session: "s1"
        },
        {
          // An event stream, as a model's HTTP response is.
          respond: async () =>
            new Response(
              new ReadableStream({
                start(controller) {
                  for (const chunk of [
                    { type: "start", messageId: "a1" },
                    { type: "text-start", id: "t1" },
                    { type: "text-delta", id: "t1", delta: "so far" }
                  ]) {
                    controller.enqueue(
                      new TextEncoder().encode(
                        `data: ${JSON.stringify(chunk)}\n\n`
                      )
                    );
                  }
                  // The user stops it once its first text is out.
                  setTimeout(() => stop.abort("stopped by the user"), 20);
                },
                cancel() {
                  cancelled = true;
                }
              }),
              { headers: { "Content-Type": "text/event-stream" } }
            )
        }
      )({ trigger: "server" }, laterAttempt("st-1", 1, stop.signal));
      expect(result).toMatchObject({ status: "aborted" });
      await vi.waitFor(() => expect(cancelled).toBe(true));
    });
  });

  it("a continuation's end frame says it is a continuation, as its other frames do", async () => {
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
      const sent: Array<Record<string, unknown>> = [];
      const tab = {
        id: "tab-1",
        readyState: 1,
        send: (text: string) => sent.push(JSON.parse(text))
      };
      const result = await chatTurnDefinition(
        {
          tasks: instance.tasks,
          streams: instance.streams,
          sessions: instance.sessions,
          kv: instance.kv,
          session: "s1",
          webSockets: { getConnections: () => [tab] } as never
        },
        {
          respond: async () => {
            throw new Error("The model is unavailable");
          }
        }
      )({ trigger: "tool-answer" }, laterAttempt("cf-1", 1));
      expect(result).toMatchObject({ status: "error" });
      expect(sent.find((frame) => frame.done === true)).toMatchObject({
        body: "The model is unavailable",
        error: true,
        continuation: true
      });
    });
  });

  it("a continuation closes the text part its reply was cut off in", async () => {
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
          },
          { type: "text", text: "Partial ", state: "streaming" }
        ]
      } as never);
      await runTurn(instance, { trigger: "tool-answer" });
      const stored = await session.getMessage("a1");
      const texts = (
        stored as unknown as { parts: Array<{ type: string; state?: string }> }
      ).parts.filter((part) => part.type === "text");
      expect(texts[0]).toMatchObject({ text: "Partial ", state: "done" });
      expect(texts).toHaveLength(2);
    });
  });

  it("a reply stopped in its reasoning is stored nowhere; one stopped after its text is stored with the text closed and no trailing reasoning", async () => {
    for (const [chunks, expected] of [
      [
        [
          { type: "start", messageId: "a1" },
          { type: "reasoning-start", id: "r1" },
          { type: "reasoning-delta", id: "r1", delta: "Let me think" }
        ],
        undefined
      ],
      [
        [
          { type: "start", messageId: "a1" },
          { type: "text-start", id: "t1" },
          { type: "text-delta", id: "t1", delta: "Partial" },
          { type: "reasoning-start", id: "r1" },
          { type: "reasoning-delta", id: "r1", delta: "Let me think" },
          { type: "reasoning-end", id: "r1" }
        ],
        { type: "text", text: "Partial", state: "done" }
      ]
    ] as const) {
      const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
      await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
        await instance.lifecycle.start();
        const stop = new AbortController();
        const result = await chatTurnDefinition(
          {
            tasks: instance.tasks,
            streams: instance.streams,
            sessions: instance.sessions,
            kv: instance.kv,
            session: "s1"
          },
          {
            respond: async () =>
              new ReadableStream({
                start(controller) {
                  for (const chunk of chunks)
                    controller.enqueue(chunk as never);
                  setTimeout(() => stop.abort("stopped by the user"), 20);
                }
              })
          }
        )({ trigger: "server" }, laterAttempt("sr-1", 1, stop.signal));
        expect(result).toMatchObject({ status: "aborted" });
        const reply = await instance.sessions.session("s1").getMessage("a1");
        if (expected === undefined) expect(reply).toBeNull();
        else {
          const parts = (reply as unknown as { parts: unknown[] }).parts;
          expect(
            parts.some((p) => (p as { type: string }).type === "reasoning")
          ).toBe(false);
          expect(parts.at(-1)).toEqual(expected);
        }
      });
    }
  });

  it("text deltas a model sends with no start and no id are stored as one text part", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      instance.reply = [
        { type: "start", messageId: "a1" },
        { type: "text-delta", delta: "Hello " } as never,
        { type: "text-delta", delta: "there" } as never,
        { type: "finish" }
      ];
      const runId = await runTurn(instance, { trigger: "server" });
      expect(await instance.resultFor(runId)).toMatchObject({
        status: "completed"
      });
      const reply = await instance.sessions.session("s1").getMessage("a1");
      expect(
        (
          reply as unknown as { parts: Array<{ type: string; text?: string }> }
        ).parts
          .filter((part) => part.type === "text")
          .map((part) => part.text)
      ).toEqual(["Hello there"]);
    });
  });

  it("a reply the model fails partway keeps what it streamed, stored before the error frame", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const sent: Array<Record<string, unknown>> = [];
      const tab = {
        id: "tab-1",
        readyState: 1,
        send: (text: string) => sent.push(JSON.parse(text))
      };
      const result = await chatTurnDefinition(
        {
          tasks: instance.tasks,
          streams: instance.streams,
          sessions: instance.sessions,
          kv: instance.kv,
          session: "s1",
          webSockets: { getConnections: () => [tab] } as never
        },
        {
          respond: async () =>
            (async function* () {
              yield { type: "start", messageId: "a1" } as never;
              yield { type: "text-start", id: "t1" } as never;
              yield { type: "text-delta", id: "t1", delta: "Partial" } as never;
              throw new Error("The provider failed");
            })()
        }
      )({ trigger: "server" }, laterAttempt("er-1", 1));
      expect(result).toMatchObject({ status: "error", messageId: "a1" });
      const reply = await instance.sessions.session("s1").getMessage("a1");
      expect(JSON.stringify(reply)).toContain("Partial");
      const list = sent.findIndex((f) => f.type === "cf_agent_chat_messages");
      const end = sent.findIndex((f) => f.done === true);
      expect(list).toBeGreaterThanOrEqual(0);
      expect(list).toBeLessThan(end);
    });
  });

  it("the model's own error chunk reaches the tabs as an error frame after the stored partial, then the end", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const sent: Array<Record<string, unknown>> = [];
      const published: Array<{ type: string; payload: unknown }> = [];
      const tab = {
        id: "tab-1",
        readyState: 1,
        send: (text: string) => sent.push(JSON.parse(text))
      };
      await chatTurnDefinition(
        {
          tasks: instance.tasks,
          streams: instance.streams,
          sessions: instance.sessions,
          kv: instance.kv,
          session: "s1",
          webSockets: { getConnections: () => [tab] } as never,
          emit: (type, payload) => void published.push({ type, payload })
        },
        {
          respond: async () =>
            (async function* () {
              yield { type: "start", messageId: "a1" } as never;
              yield { type: "text-start", id: "t1" } as never;
              yield { type: "text-delta", id: "t1", delta: "Partial" } as never;
              yield { type: "error", errorText: "quota exceeded" } as never;
            })()
        }
      )({ trigger: "server" }, laterAttempt("ib-1", 1));
      const kinds = sent.map((frame) =>
        frame.type === "cf_agent_chat_messages"
          ? "messages"
          : frame.done === true
            ? "done"
            : frame.error === true
              ? "error"
              : "chunk"
      );
      expect(kinds.slice(-3)).toEqual(["messages", "error", "done"]);
      expect(sent.at(-2)).toMatchObject({
        body: "quota exceeded",
        error: true
      });
      // One error frame for the failure: the end does not repeat it.
      expect(sent.at(-1)).toMatchObject({ done: true, outcome: "error" });
      expect(sent.at(-1)?.error).toBe(false);
      // The failure is published for the host's observers.
      expect(published).toContainEqual({
        type: "chat:request:failed",
        payload: {
          requestId: "ib-1",
          stage: "stream",
          messagesPersisted: true,
          error: "quota exceeded"
        }
      });
      // A tab away meanwhile learns the error from the kept end.
      expect(recentChatTerminal(instance.kv, ["ib-1"])).toMatchObject({
        error: true,
        body: "quota exceeded"
      });
    });
  });

  it("keeps a turn's end for a tab that is away only when the host has tabs", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const deps = {
        tasks: instance.tasks,
        streams: instance.streams,
        sessions: instance.sessions,
        kv: instance.kv,
        session: "s1"
      };
      // No sockets: nothing would read the record, so none is written.
      await chatTurnDefinition(deps, instance.host)(
        { trigger: "server" },
        laterAttempt("nt-1", 1)
      );
      expect(recentChatTerminal(instance.kv, ["nt-1"])).toBeNull();
      await chatTurnDefinition(
        { ...deps, webSockets: { getConnections: () => [] } as never },
        instance.host
      )({ trigger: "server" }, laterAttempt("nt-2", 1));
      expect(recentChatTerminal(instance.kv, ["nt-2"])).toMatchObject({
        requestId: "nt-2"
      });
    });
  });

  it("a reply whose body cannot be read ends the turn as an error, before anything streamed", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      // Its body is already taken by a reader.
      const taken = new Response("hello");
      taken.body!.getReader();
      const result = await chatTurnDefinition(
        {
          tasks: instance.tasks,
          streams: instance.streams,
          sessions: instance.sessions,
          kv: instance.kv,
          session: "s1"
        },
        { respond: async () => taken }
      )({ trigger: "server" }, laterAttempt("lk-1", 1));
      expect(result).toMatchObject({ status: "error" });
    });
  });

  it("a new reply the model began without a start reaches the tabs as the model sent it", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const bodies: string[] = [];
      const tab = {
        id: "tab-1",
        readyState: 1,
        send: (text: string) => {
          const frame = JSON.parse(text);
          if (frame.type === "cf_agent_use_chat_response" && frame.body) {
            bodies.push(JSON.parse(frame.body).type);
          }
        }
      };
      await chatTurnDefinition(
        {
          tasks: instance.tasks,
          streams: instance.streams,
          sessions: instance.sessions,
          kv: instance.kv,
          session: "s1",
          webSockets: { getConnections: () => [tab] } as never
        },
        {
          respond: async () =>
            (async function* () {
              yield { type: "text-start", id: "t1" } as never;
              yield { type: "text-delta", id: "t1", delta: "Hi" } as never;
              yield { type: "text-end", id: "t1" } as never;
            })()
        }
      )({ trigger: "server" }, laterAttempt("ns-1", 1));
      expect(bodies).toEqual(["text-start", "text-delta", "text-end"]);
    });
  });

  it("a call's input that arrives after its approval request is followed by the request again", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      const types: string[] = [];
      const tab = {
        id: "tab-1",
        readyState: 1,
        send: (text: string) => {
          const frame = JSON.parse(text);
          if (frame.type === "cf_agent_use_chat_response" && frame.body) {
            const chunk = JSON.parse(frame.body);
            if (chunk.toolCallId === "c1") types.push(chunk.type);
          }
        }
      };
      await chatTurnDefinition(
        {
          tasks: instance.tasks,
          streams: instance.streams,
          sessions: instance.sessions,
          kv: instance.kv,
          session: "s1",
          webSockets: { getConnections: () => [tab] } as never
        },
        {
          respond: async () =>
            (async function* () {
              yield { type: "start", messageId: "a1" } as never;
              yield {
                type: "tool-input-start",
                toolCallId: "c1",
                toolName: "del"
              } as never;
              yield {
                type: "tool-approval-request",
                approvalId: "ap1",
                toolCallId: "c1"
              } as never;
              yield {
                type: "tool-input-available",
                toolCallId: "c1",
                toolName: "del",
                input: { f: 1 }
              } as never;
            })()
        }
      )({ trigger: "server" }, laterAttempt("li-1", 1));
      expect(types).toEqual([
        "tool-input-start",
        "tool-approval-request",
        "tool-input-available",
        "tool-approval-request"
      ]);
      const reply = await instance.sessions.session("s1").getMessage("a1");
      expect(JSON.stringify(reply)).toContain("approval-requested");
    });
  });

  it("a continuation's replay of a settled call's chunks is dropped by a host whose isReplay says so: not sent, and the call keeps its output", async () => {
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
            state: "output-available",
            input: {},
            output: { ok: true }
          }
        ]
      } as never);
      const types: string[] = [];
      const tab = {
        id: "tab-1",
        readyState: 1,
        send: (text: string) => {
          const frame = JSON.parse(text);
          if (frame.type === "cf_agent_use_chat_response" && frame.body) {
            types.push(JSON.parse(frame.body).type);
          }
        }
      };
      await chatTurnDefinition(
        {
          tasks: instance.tasks,
          streams: instance.streams,
          sessions: instance.sessions,
          kv: instance.kv,
          session: "s1",
          webSockets: { getConnections: () => [tab] } as never
        },
        {
          respond: async () =>
            (async function* () {
              yield { type: "start" } as never;
              yield {
                type: "tool-input-start",
                toolCallId: "c1",
                toolName: "pick"
              } as never;
              yield {
                type: "tool-input-available",
                toolCallId: "c1",
                toolName: "pick",
                input: {}
              } as never;
              yield { type: "text-start", id: "t1" } as never;
              yield { type: "text-delta", id: "t1", delta: "Done" } as never;
              yield { type: "text-end", id: "t1" } as never;
            })(),
          hooks: {
            isReplay: (parts, chunk) =>
              isReplayChunk(parts as never, chunk as never)
          }
        }
      )({ trigger: "tool-answer", replyId: "a1" }, laterAttempt("rp-9", 1));
      expect(types).not.toContain("tool-input-start");
      expect(types).not.toContain("tool-input-available");
      expect(types).toContain("text-delta");
      // The settled call keeps its output in the stored reply.
      expect(JSON.stringify(await session.getMessage("a1"))).toContain(
        "output-available"
      );
    });
  });

  it("a model that pauses between chunks has its buffer written at most every 250 ms, not once per pause", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
      await instance.lifecycle.start();
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      const written = () => {
        const sync = instance.streams.__DO_NOT_USE_WILL_BREAK__sync();
        return sync.readChunks(chatTurnStreamId("pf-1"), 0, 100).length;
      };
      const sent: number[] = [];
      // How many chunks were stored when each delta was sent, and when the
      // first and the last one were.
      const storedAtEachDelta: number[] = [];
      let firstDeltaAt = 0;
      let lastDeltaAt = 0;
      const pending = chatTurnDefinition(
        {
          tasks: instance.tasks,
          streams: instance.streams,
          sessions: instance.sessions,
          kv: instance.kv,
          session: "s1"
        },
        {
          respond: async () =>
            (async function* () {
              yield { type: "start", messageId: "a1" } as never;
              yield { type: "text-start", id: "t1" } as never;
              // Four deltas 60 ms apart: 180 ms in all, with a pause after
              // each that is longer than 50 ms and shorter than the window.
              for (let i = 0; i < 4; i++) {
                if (i > 0) {
                  await new Promise((resolve) => setTimeout(resolve, 60));
                }
                storedAtEachDelta.push(written());
                lastDeltaAt = Date.now();
                if (i === 0) firstDeltaAt = lastDeltaAt;
                yield { type: "text-delta", id: "t1", delta: `${i}` } as never;
                sent.push(i);
              }
              await held;
              yield { type: "text-end", id: "t1" } as never;
            })()
        }
      )({ trigger: "server" }, laterAttempt("pf-1", 1));
      await vi.waitFor(() => expect(sent).toHaveLength(4));
      // The first pause wrote what there was (the start, the text's start
      // and the first delta). The deltas since wrote again only as often as
      // the window allows: on a quick run they are all inside the window of
      // that first write, so there is one write; a run slow enough to
      // stretch the pauses past a window is allowed one more for each
      // window that passed. A write per pause would be four in 180 ms.
      // Judged by what was stored as each delta was sent, against the time
      // between the first and the last of them: not by when this test got
      // to look.
      const elapsed = lastDeltaAt - firstDeltaAt;
      const writes = [...new Set(storedAtEachDelta)].filter(
        (count) => count > 0
      );
      expect(writes[0]).toBe(3);
      expect(writes.length).toBeLessThanOrEqual(1 + Math.floor(elapsed / 250));
      // Once the window passes, all of it is written.
      await vi.waitFor(() => expect(written()).toBe(6), { timeout: 2000 });
      release();
      await pending;
    });
  });
});

describe("a chat turn the memory-limit breaker seals", () => {
  it("is given up before Tasks fails its run: the app's message, onExhausted with out_of_memory, one end", async () => {
    const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
    await runInDurableObject(
      stub,
      async (instance: ChatTurnHostObject, state) => {
        await instance.lifecycle.start();
        // A turn cut off while it streamed, its run still open.
        const cut = await instance.streams.open(chatTurnStreamId("run-1"), {
          tag: "run-1"
        });
        for (const chunk of [
          { type: "start", messageId: "a1" },
          { type: "text-start", id: "t1" },
          { type: "text-delta", id: "t1", delta: "Hel" }
        ]) {
          cut.append(chunk as never);
        }
        seedTaskRun(state.storage, {
          runId: "run-1",
          definition: "__cf_chat_turn_sealed",
          input: { trigger: "submit-message", session: "s1" },
          status: "running",
          generation: "dead",
          attempt: 2,
          nextAt: Date.now() + 60_000,
          retain: false
        });
        const exhausted: string[] = [];
        const host: ChatHost = {
          ...instance.host,
          options: {
            recovery: {
              terminalMessage: "Sorry, that did not work.",
              onExhausted: (context) => void exhausted.push(context.reason)
            }
          }
        };
        // A host that sends its frames through its own broadcast (as
        // AIChatAgent does) is given the turn's end through it.
        // One of its two tabs was told the end already: it is left out.
        const broadcasts: Array<{
          frame: Record<string, unknown>;
          without: string[];
        }> = [];
        const tabOf = (id: string) =>
          ({ id, readyState: 1, send: () => {} }) as never;
        tellEnd(instance.streams, "tab-told", "run-1");
        const sealedDeps = {
          ...instance.deps,
          webSockets: {
            getConnections: () => [tabOf("tab-told"), tabOf("tab-fresh")],
            broadcast: (text: string, without: string[] = []) =>
              void broadcasts.push({
                frame: JSON.parse(text) as Record<string, unknown>,
                without: [...without]
              })
          }
        };
        instance.tasks.register(
          "__cf_chat_turn_sealed",
          chatTurnDefinition(instance.deps, host, {
            name: "__cf_chat_turn_sealed"
          }),
          {
            onSealed: (runId) => giveUpSealedTurn(sealedDeps, host, runId)
          }
        );

        await instance.tasks.onMemoryLimit({
          sealed: true,
          executing: {
            id: "task:run-1",
            capability: "tasks",
            fn: "wake",
            time: Date.now() - 1_000,
            payload: undefined,
            retry: { maxAttempts: 1 },
            singleflight: false,
            exclusive: false,
            recoveryLoop: false,
            createdAt: Math.floor(Date.now() / 1000)
          }
        } as never);

        expect(exhausted).toEqual(["out_of_memory"]);
        expect(broadcasts).toEqual([
          {
            frame: expect.objectContaining({
              id: "run-1",
              done: true,
              error: true
            }),
            without: ["tab-told"]
          }
        ]);
        expect(
          instance.events.filter((event) => event.type.startsWith("chat:"))
        ).toMatchObject([
          {
            type: "chat:recovery:exhausted",
            payload: { requestId: "run-1", reason: "out_of_memory" }
          }
        ]);
        expect(instance.results).toEqual([
          {
            requestId: "run-1",
            status: "error",
            error: "Sorry, that did not work.",
            gaveUp: true,
            messageId: "a1"
          }
        ]);
        // What it streamed is stored, its stream is closed, a tab that
        // loads later learns the end, and the run is gone.
        const history = await instance.sessions.session("s1").getHistory();
        expect(JSON.stringify(history)).toContain("Hel");
        expect(
          (await instance.streams.status(chatTurnStreamId("run-1")))?.state
        ).not.toBe("streaming");
        expect(recentChatTerminal(state.storage.kv, ["run-1"])).toMatchObject({
          error: true,
          body: "Sorry, that did not work."
        });
        expect(instance.tasks.peek("run-1")).toBeUndefined();
      }
    );
  });
});
