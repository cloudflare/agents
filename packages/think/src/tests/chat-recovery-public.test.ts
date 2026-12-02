/**
 * Chat recovery as an app sees it: a model stream that stalls, the app's
 * `chatRecovery` and `onChatRecovery`, and what the conversation holds once
 * the agent is stable. Public API only, so it runs on Think and on the
 * harness-backed Think alike.
 */
import { env, exports } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { describe, expect, it, vi } from "vitest";
import { subscribe } from "agents/observability";

async function freshAgent(name: string) {
  return getAgentByName(env.ThinkTestAgent, `${name}-${crypto.randomUUID()}`);
}

/** Reset the agent's isolate mid-turn, as an eviction does, and wait for
 * the next start's recovery to ask onChatRecovery. */
async function resetDuringTurn(
  name: string,
  chunksBeforeReset: number,
  answer?: { continue?: boolean; persist?: boolean },
  options?: {
    holdRecovery?: boolean;
    openedStream?: boolean;
    stash?: string;
    /** More of the request body, beside its messages. */
    body?: Record<string, unknown>;
  }
) {
  const room = `${name}-${crypto.randomUUID()}`;
  const agent = () => getAgentByName(env.ThinkTestAgent, room);
  if (answer) await (await agent()).answerRecoveryForTest(answer);
  if (options?.stash !== undefined) {
    await (await agent()).stashInNextTurnForTest(options.stash);
  }
  if (options?.holdRecovery) await (await agent()).holdRecoveryOnceForTest();
  const startedAt = Date.now();
  if (options?.openedStream) {
    // A stream opens, and its first chunk is slow to come.
    await (await agent()).useSlowModelForTest(["late "], 5_000);
  } else if (chunksBeforeReset === 0) {
    // No stream at all: the model call waits on the provider.
    await (await agent()).hangModelAtConnectForTest();
  } else {
    await (
      await agent()
    ).useSlowModelForTest(
      ["one ", "two ", "three ", "four ", "five ", "six "],
      150
    );
  }
  const res = await exports.default.fetch(
    `http://example.com/agents/think-test-agent/${room}`,
    { headers: { Upgrade: "websocket" } }
  );
  const ws = res.webSocket;
  if (!ws) throw new Error("no socket");
  ws.accept();
  const requestId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  let chunks = 0;
  let opened = false;
  ws.addEventListener("message", (event) => {
    const frame = JSON.parse(String(event.data)) as {
      type?: string;
      body?: string;
      done?: boolean;
    };
    if (frame.type !== "cf_agent_use_chat_response" || frame.done) return;
    opened = true;
    if (frame.body?.includes("text-delta")) chunks++;
  });
  ws.send(
    JSON.stringify({
      type: "cf_agent_use_chat_request",
      id: requestId,
      init: {
        method: "POST",
        body: JSON.stringify({
          ...options?.body,
          messages: [
            {
              id: userId,
              role: "user",
              parts: [{ type: "text", text: "reset me" }]
            }
          ]
        })
      }
    })
  );
  // Mid-reply: after some text. Before the first chunk: while the model
  // call waits on the provider, before any stream.
  await vi.waitFor(
    async () => {
      expect(
        options?.openedStream
          ? opened && chunks === 0
          : chunksBeforeReset === 0
            ? await (await agent()).modelConnectingForTest()
            : chunks >= chunksBeforeReset
      ).toBe(true);
    },
    { timeout: 10_000, interval: 10 }
  );
  const resetAt = Date.now();
  await (await agent()).resetIsolateForTest().catch(() => undefined);
  ws.close();
  // The next start recovers the turn and asks onChatRecovery.
  let calls: Array<{
    partialText: string;
    recoveryData: string | null;
    streamId: string;
    createdAt: number;
    recoveryRootRequestId: string;
  }> = [];
  await vi.waitFor(
    async () => {
      calls = [...(await (await agent()).recoveryCallsForTest())];
      expect(calls.length).toBeGreaterThanOrEqual(1);
    },
    { timeout: 15_000, interval: 50 }
  );
  return { requestId, calls, startedAt, resetAt, agent, room, userId };
}

describe("chat recovery, through public behaviour", () => {
  it("continues a stalled turn and calls onChatRecovery with its partial", async () => {
    const agent = await freshAgent("recover-stall");
    const result = await agent.stallRecoveryForTest({
      afterParts: 2,
      stalledCalls: 1,
      timeoutMs: 50
    });

    expect(result.stable).toBe(true);
    expect(result.recoveryCalls.length).toBeGreaterThanOrEqual(1);
    expect(result.recoveryCalls[0]).toMatchObject({
      attempt: 1,
      recoveryKind: "continue",
      partialText: "Hello from the assistant!"
    });
    expect(result.roles).toEqual(["user", "assistant"]);
  });

  type Stored = { id: string; role: string; parts: Array<{ type: string }> };
  const textOf = (message: Stored) =>
    message.parts
      .map((part) =>
        part.type === "text" ? (part as { text?: string }).text : ""
      )
      .join("");
  /**
   * The conversation once the stalled question has its answer. The class
   * answers from a scheduled retry, after the turn that stalled has ended.
   */
  async function answered(agent: {
    getMessages(): Promise<unknown>;
  }): Promise<Stored[]> {
    let messages: Stored[] = [];
    await vi.waitFor(
      async () => {
        messages = (await agent.getMessages()) as Stored[];
        expect(messages.at(-1)?.role).toBe("assistant");
        expect(textOf(messages.at(-1) as Stored)).not.toBe("First answer.");
      },
      { timeout: 10_000, interval: 20 }
    );
    return messages;
  }

  it("answers the question when the reply stalls before its first chunk (#1941)", async () => {
    const agent = await freshAgent("recover-stall-first-chunk");
    const result = await agent.stallRecoveryForTest({
      afterParts: 0,
      stalledCalls: 1,
      timeoutMs: 50
    });

    expect(result.first.error).toBeUndefined();
    expect(result.stable).toBe(true);
    // Nothing had streamed: the question is asked again, not continued.
    expect(result.recoveryCalls).toMatchObject([
      { recoveryKind: "retry", attempt: 1, partialText: "" }
    ]);
    // The original message is answered, once.
    const messages = await answered(agent);
    expect(messages.map((message) => message.role)).toEqual([
      "user",
      "assistant"
    ]);
    expect(textOf(messages[1]).length).toBeGreaterThan(0);
  });

  it("asks the question again when the stalled reply held only the model's internal final-answer call", async () => {
    const agent = await freshAgent("recover-stall-final-answer-only");
    const result = await agent.testStallRecoveryForTest({
      afterChunks: 0,
      timeoutMs: 50,
      finalAnswerOnly: true
    });

    expect(result.first.error).toBeUndefined();
    // The stalled call did begin the internal call, on either Think.
    expect(await agent.finalAnswerCallsStalledForTest()).toBe(1);
    // Nothing an app keeps had streamed: the hook is handed no partial.
    // And it is told what follows: the question is asked again.
    expect(result.recoveryCalls).toMatchObject([
      { attempt: 1, partialText: "", recoveryKind: "retry" }
    ]);
    // The question is asked again: the
    // model's next request ends in it and holds no reply to continue.
    const prompts = await agent.getModelPromptsForTest();
    expect(prompts.length).toBeGreaterThanOrEqual(2);
    const again = prompts.at(-1) ?? [];
    // The same question, word for word, as the first request ended in.
    expect(again.at(-1)).toBe("user: stall recovery");
    expect(again.at(-1)).toBe(prompts[0].at(-1));
    expect(again.filter((line) => line.startsWith("assistant: "))).toEqual([]);
    // And no tool call or result: the internal call is not sent back.
    expect((await agent.getModelPromptToolNamesForTest()).at(-1)).toEqual([]);
    // One answer, and the internal call is in no stored message.
    const messages = (await agent.getMessages()) as Stored[];
    expect(messages.map((message) => message.role)).toEqual([
      "user",
      "assistant"
    ]);
    expect(textOf(messages[1]).length).toBeGreaterThan(0);
    expect(JSON.stringify(messages)).not.toContain("think_final_answer");
  });

  describe("a reply over a socket that stalls", () => {
    async function tab(room: string) {
      const res = await exports.default.fetch(
        `http://example.com/agents/think-test-agent/${room}`,
        { headers: { Upgrade: "websocket" } }
      );
      const ws = res.webSocket;
      if (!ws) throw new Error("no socket");
      ws.accept();
      /** Send a chat request and wait for the frame that ends it. */
      const ask = (body: Record<string, unknown>) =>
        new Promise<{ error?: boolean; body?: string }>((resolve) => {
          const id = crypto.randomUUID();
          const onMessage = (event: MessageEvent) => {
            const frame = JSON.parse(String(event.data)) as {
              type?: string;
              id?: string;
              done?: boolean;
              error?: boolean;
              body?: string;
            };
            if (
              frame.type !== "cf_agent_use_chat_response" ||
              frame.id !== id ||
              !frame.done
            ) {
              return;
            }
            ws.removeEventListener("message", onMessage);
            resolve(frame);
          };
          ws.addEventListener("message", onMessage);
          ws.send(
            JSON.stringify({
              type: "cf_agent_use_chat_request",
              id,
              init: { method: "POST", body: JSON.stringify(body) }
            })
          );
        });
      return { ws, ask };
    }
    it("answers the question when it stalls before its first chunk (#1941)", async () => {
      const room = `recover-stall-first-chunk-ws-${crypto.randomUUID()}`;
      const agent = await getAgentByName(env.ThinkTestAgent, room);
      await agent.armModelStallForTest(0, 50);
      const { ws, ask } = await tab(room);
      try {
        const done = await ask({
          messages: [
            {
              id: crypto.randomUUID(),
              role: "user",
              parts: [{ type: "text", text: "hello" }]
            }
          ]
        });
        // The tab is not told of an error: the question is answered.
        expect(done.error).toBeFalsy();
        const messages = await answered(agent);
        // The first call did stall, and the question was asked again:
        // the recovery hook was given the retry, with nothing streamed.
        expect(await agent.recoveryCallsForTest()).toMatchObject([
          { recoveryKind: "retry", attempt: 1, partialText: "" }
        ]);
        expect(await agent.modelStallsLeftForTest()).toBe(0);
        expect(messages.map((message) => message.role)).toEqual([
          "user",
          "assistant"
        ]);
        expect(textOf(messages[1]).length).toBeGreaterThan(0);
      } finally {
        ws.close();
      }
    });

    it("tells the tab the configured terminalMessage, not the stall's own error, once its attempts are spent", async () => {
      const room = `recover-stall-exhausted-ws-${crypto.randomUUID()}`;
      const agent = await getAgentByName(env.ThinkTestAgent, room);
      await agent.armStallUntilGivenUpForTest(
        2,
        "We could not finish this reply. Please try again."
      );
      const { ws, ask } = await tab(room);
      // The frame that tells the tab the turn was given up: an error end.
      // (The class ends the stalled request cleanly first, and sends this
      // when its recovery gives up.)
      const givenUp = new Promise<{ body?: string }>((resolve) => {
        ws.addEventListener("message", (event) => {
          const frame = JSON.parse(String(event.data)) as {
            type?: string;
            done?: boolean;
            error?: boolean;
            body?: string;
          };
          if (
            frame.type === "cf_agent_use_chat_response" &&
            frame.done &&
            frame.error
          ) {
            resolve(frame);
          }
        });
      });
      try {
        void ask({
          messages: [
            {
              id: crypto.randomUUID(),
              role: "user",
              parts: [{ type: "text", text: "hello" }]
            }
          ]
        });
        expect((await givenUp).body).toBe(
          "We could not finish this reply. Please try again."
        );
      } finally {
        ws.close();
      }
    }, 30_000);

    it("tells the tab the stream's error when onChatRecovery declines to continue a stalled reply", async () => {
      const room = `recover-stall-decline-ws-${crypto.randomUUID()}`;
      const agent = await getAgentByName(env.ThinkTestAgent, room);
      await agent.setRecoveryHookForTest({ continue: false });
      await agent.armModelStallForTest(2, 50);
      const { ws, ask } = await tab(room);
      try {
        const done = await ask({
          messages: [
            {
              id: crypto.randomUUID(),
              role: "user",
              parts: [{ type: "text", text: "hello" }]
            }
          ]
        });
        // The frame that ends the request carries the error and its text:
        // the stream's own, not a note that recovery was declined.
        expect(done.error).toBe(true);
        expect(done.body).toBeTruthy();
        expect(done.body).not.toContain("declined");
      } finally {
        ws.close();
      }
    });

    it("answers a regeneration that stalls before its first chunk on a new branch and keeps the earlier answer (#2028)", async () => {
      const room = `recover-stall-first-chunk-regen-${crypto.randomUUID()}`;
      const agent = await getAgentByName(env.ThinkTestAgent, room);
      const { ws, ask } = await tab(room);
      const user = {
        id: crypto.randomUUID(),
        role: "user",
        parts: [{ type: "text", text: "hello" }]
      };
      try {
        await agent.setResponse("First answer.");
        await ask({ messages: [user] });

        await agent.setResponse("Second answer.");
        await agent.armModelStallForTest(0, 50);
        const done = await ask({
          messages: [user],
          trigger: "regenerate-message"
        });
        expect(done.error).toBeFalsy();

        // The conversation reads the new answer; the earlier one is kept
        // as the question's other branch.
        expect((await answered(agent)).map(textOf)).toEqual([
          "hello",
          "Second answer."
        ]);
        const branches = (await agent.getBranchesForTest(user.id)) as Stored[];
        expect(branches.map(textOf).sort()).toEqual([
          "First answer.",
          "Second answer."
        ]);
        // The first answer, the stalled attempt and the one that answered
        // were each asked the user's message alone: the earlier answer is
        // in no request.
        const prompts = await agent.getModelPromptsForTest();
        expect(prompts).toHaveLength(3);
        for (const prompt of prompts) {
          expect(prompt.slice(1)).toEqual(["user: hello"]);
        }
      } finally {
        ws.close();
      }
    });
  });

  it("gives up a stalled turn when onChatRecovery declines to continue", async () => {
    const agent = await freshAgent("recover-decline");
    const result = await agent.stallRecoveryForTest({
      afterParts: 2,
      stalledCalls: 1,
      timeoutMs: 50,
      recovery: { continue: false }
    });

    // The caller is handed the stream's own error, not a note that the
    // recovery was declined.
    expect(result.first.error).toBe(
      "Chat stream stalled: no activity for 50ms; the turn was aborted by the stall watchdog."
    );
    expect(result.recoveryCalls).toHaveLength(1);
    expect(result.stable).toBe(true);
    // Nothing continues it: the model is not called again.
    expect(result.modelCalls).toBe(1);
  });

  it("answers a stalled turn's question again, from the start, when onChatRecovery says persist: false", async () => {
    const agent = await freshAgent("recover-stall-no-persist");
    const result = await agent.stallRecoveryForTest({
      afterParts: 2,
      stalledCalls: 1,
      timeoutMs: 50,
      recovery: { persist: false }
    });

    expect(result.first.error).toBeUndefined();
    expect(result.recoveryCalls).toHaveLength(1);
    // One question, one answer, once the question has been answered again:
    // the stalled partial was not kept.
    const messages = await vi.waitFor(
      async () => {
        const stored = (await agent.getStoredMessages()) as unknown as Array<{
          role: string;
          parts: Array<{ type: string; text?: string }>;
        }>;
        expect(stored.map((message) => message.role)).toEqual([
          "user",
          "assistant"
        ]);
        return stored;
      },
      { timeout: 10_000, interval: 50 }
    );
    expect(
      messages[1].parts.some(
        (part) => part.type === "text" && (part.text ?? "").length > 0
      )
    ).toBe(true);
    // The model was asked again with the question alone, not the partial.
    const prompts = await agent.getModelPromptsForTest();
    expect(prompts).toHaveLength(2);
    expect(prompts[1].slice(1)).toEqual(["user: stall, then recover"]);
  });

  // Successors of the #2085 classifier tests (think-session, "Think — error
  // handling"): what classifyChatError's verdict does to a failed turn.
  describe("a model error classifyChatError gives a verdict on", () => {
    type Stored = Array<{
      role: string;
      parts: Array<{ type: string; text?: string }>;
    }>;

    it.each([
      { classification: "transient" as const, inStream: false },
      { classification: "transient" as const, inStream: true },
      { classification: "rate_limit" as const, inStream: false },
      { classification: "rate_limit" as const, inStream: true }
    ])(
      "tries the turn again after a $classification error (inStream: $inStream), and answers it once",
      async ({ classification, inStream }) => {
        const agent = await freshAgent(`classified-${classification}`);
        const first = await agent.chatWithClassifiedErrorForTest({
          classification,
          inStream
        });

        // The caller is not handed the error.
        expect(first.error).toBeUndefined();
        // The question is answered again: one question, one reply.
        const stored = await vi.waitFor(
          async () => {
            const messages =
              (await agent.getStoredMessages()) as unknown as Stored;
            expect(messages.map((message) => message.role)).toEqual([
              "user",
              "assistant"
            ]);
            expect(
              messages[1].parts.some(
                (part) => part.type === "text" && (part.text ?? "").length > 0
              )
            ).toBe(true);
            return messages;
          },
          { timeout: 10_000, interval: 50 }
        );
        expect(stored).toHaveLength(2);
        expect(await agent.classifiedErrorModelCallsForTest()).toBe(2);
      }
    );

    it("asks classifyChatError once for an in-stream error when overflow recovery is on, and answers once", async () => {
      const agent = await freshAgent("classified-overflow-on");
      const first = await agent.chatWithClassifiedErrorForTest({
        classification: "transient",
        inStream: true,
        overflowRecovery: true
      });

      expect(first.error).toBeUndefined();
      expect(await agent.classifiedErrorNamesForTest()).toHaveLength(1);
      await vi.waitFor(
        async () => {
          const messages =
            (await agent.getStoredMessages()) as unknown as Stored;
          expect(messages.map((message) => message.role)).toEqual([
            "user",
            "assistant"
          ]);
        },
        { timeout: 10_000, interval: 50 }
      );
      expect(await agent.classifiedErrorModelCallsForTest()).toBe(2);
    });

    it("hands classifyChatError the provider's error object, and tries a 503 it gives no verdict on again", async () => {
      const agent = await freshAgent("classified-provider-object");
      const first = await agent.chatWithClassifiedErrorForTest({
        classification: undefined,
        inStream: true,
        providerError: { statusCode: 503 }
      });

      expect(first.error).toBeUndefined();
      expect(await agent.classifiedErrorNamesForTest()).toEqual([
        "AI_APICallError"
      ]);
      await vi.waitFor(
        async () => {
          const messages =
            (await agent.getStoredMessages()) as unknown as Stored;
          expect(messages.map((message) => message.role)).toEqual([
            "user",
            "assistant"
          ]);
        },
        { timeout: 10_000, interval: 50 }
      );
      expect(await agent.classifiedErrorModelCallsForTest()).toBe(2);
    });

    it.each([
      {
        name: "Retry-After",
        classification: "rate_limit" as const,
        inStream: true,
        headers: { "retry-after": "2" } as Record<string, string>,
        waitMs: 2000
      },
      {
        name: "Retry-After",
        classification: "rate_limit" as const,
        inStream: false,
        headers: { "retry-after": "2" } as Record<string, string>,
        waitMs: 2000
      },
      {
        name: "retry-after",
        classification: "transient" as const,
        inStream: true,
        headers: { "retry-after": "2" } as Record<string, string>,
        waitMs: 2000
      },
      {
        name: "retry-after",
        classification: "transient" as const,
        inStream: false,
        headers: { "retry-after": "2" } as Record<string, string>,
        waitMs: 2000
      },
      {
        name: "retry-after-ms",
        classification: "transient" as const,
        inStream: false,
        headers: { "retry-after-ms": "1500" } as Record<string, string>,
        waitMs: 1500
      },
      {
        name: "retry-after-ms",
        classification: "transient" as const,
        inStream: true,
        headers: { "retry-after-ms": "1500" } as Record<string, string>,
        waitMs: 1500
      }
    ])(
      "waits the provider's $name before it tries a $classification error again (inStream: $inStream)",
      async ({ classification, inStream, headers, waitMs }) => {
        const agent = await freshAgent(`classified-wait-${classification}`);
        const first = await agent.chatWithClassifiedErrorForTest({
          classification,
          inStream,
          providerError: { statusCode: 503, responseHeaders: headers }
        });

        expect(first.error).toBeUndefined();
        await vi.waitFor(
          async () => {
            const messages =
              (await agent.getStoredMessages()) as unknown as Stored;
            expect(messages.map((message) => message.role)).toEqual([
              "user",
              "assistant"
            ]);
          },
          { timeout: 10_000, interval: 50 }
        );
        const times = await agent.classifiedErrorModelCallTimesForTest();
        expect(times).toHaveLength(2);
        // The second attempt starts no sooner than the provider asked.
        expect(times[1] - times[0]).toBeGreaterThanOrEqual(waitMs);
      }
    );

    it("tries a tab's turn again after a transient error, once, after the backoff's first step", async () => {
      const room = `classified-ws-${crypto.randomUUID()}`;
      const agent = await getAgentByName(env.ThinkTestAgent, room);
      await agent.armClassifiedErrorForTest({
        classification: "transient",
        inStream: true
      });
      const res = await exports.default.fetch(
        `http://example.com/agents/think-test-agent/${room}`,
        { headers: { Upgrade: "websocket" } }
      );
      const ws = res.webSocket;
      if (!ws) throw new Error("no socket");
      const ends: Array<{ error?: boolean }> = [];
      ws.addEventListener("message", (event) => {
        const frame = JSON.parse(String(event.data)) as {
          type?: string;
          done?: boolean;
          error?: boolean;
        };
        if (frame.type === "cf_agent_use_chat_response" && frame.done) {
          ends.push(frame);
        }
      });
      ws.accept();
      ws.send(
        JSON.stringify({
          type: "cf_agent_use_chat_request",
          id: crypto.randomUUID(),
          init: {
            method: "POST",
            body: JSON.stringify({
              messages: [
                {
                  id: crypto.randomUUID(),
                  role: "user",
                  parts: [{ type: "text", text: "over a socket" }]
                }
              ]
            })
          }
        })
      );
      await vi.waitFor(
        async () => {
          const messages =
            (await agent.getStoredMessages()) as unknown as Stored;
          expect(messages.map((message) => message.role)).toEqual([
            "user",
            "assistant"
          ]);
          expect(ends.length).toBeGreaterThan(0);
        },
        { timeout: 10_000, interval: 50 }
      );
      ws.close();
      // The tab's request ends without an error: the retry answered it.
      expect(ends.at(-1)?.error).toBeFalsy();
      const times = await agent.classifiedErrorModelCallTimesForTest();
      expect(times).toHaveLength(2);
      // Bounded recovery: the retry waits the backoff's first step.
      expect(times[1] - times[0]).toBeGreaterThanOrEqual(500);
      expect(times[1] - times[0]).toBeLessThan(5_000);
    });

    it("tries a rate-limited turn again at once when its Retry-After is 0, and answers it once", async () => {
      const agent = await freshAgent("classified-retry-after-zero");
      const first = await agent.chatWithClassifiedErrorForTest({
        classification: "rate_limit",
        inStream: true,
        providerError: {
          statusCode: 503,
          responseHeaders: { "retry-after": "0" }
        }
      });

      expect(first.error).toBeUndefined();
      await vi.waitFor(
        async () => {
          const messages =
            (await agent.getStoredMessages()) as unknown as Stored;
          expect(messages.map((message) => message.role)).toEqual([
            "user",
            "assistant"
          ]);
        },
        { timeout: 10_000, interval: 50 }
      );
      const times = await agent.classifiedErrorModelCallTimesForTest();
      expect(times).toHaveLength(2);
      // No wait was asked, so the retry keeps to the backoff: it still
      // waits its first step (at least half a second), and no longer.
      expect(times[1] - times[0]).toBeGreaterThanOrEqual(500);
      expect(times[1] - times[0]).toBeLessThan(5_000);
    });

    it.each([false, true])(
      "does not try a turn the user stopped again when its model then fails with an error classified transient (inStream: %s)",
      async (inStream) => {
        const agent = await freshAgent(`classified-stopped-${inStream}`);
        await agent.chatWithClassifiedErrorForTest({
          classification: "transient",
          inStream,
          stopFirst: true
        });

        expect(await agent.stableWithinForTest(5_000)).toBe(true);
        expect(await agent.classifiedErrorModelCallsForTest()).toBe(1);
      }
    );

    it.each([
      { classification: "fatal" as const, inStream: false },
      { classification: "unknown" as const, inStream: true },
      { classification: undefined, inStream: false },
      { classification: undefined, inStream: true }
    ])(
      "ends the turn on a $classification error (inStream: $inStream), and asks the model nothing more",
      async ({ classification, inStream }) => {
        const agent = await freshAgent(`classified-${classification}`);
        const first = await agent.chatWithClassifiedErrorForTest({
          classification,
          inStream,
          message: "provider rejected the request"
        });

        expect(first.error).toContain("provider rejected the request");
        expect(await agent.stableWithinForTest(5_000)).toBe(true);
        expect(await agent.classifiedErrorModelCallsForTest()).toBe(1);
      }
    );
  });

  it("asks onChatRecovery no more often than chatRecovery's attempts allow", async () => {
    const agent = await freshAgent("recover-spent");
    const result = await agent.stallRecoveryForTest({
      afterParts: 2,
      stalledCalls: 5,
      timeoutMs: 50,
      chatRecovery: { maxAttempts: 1 }
    });

    expect(result.stable).toBe(true);
    expect(result.recoveryCalls).toHaveLength(1);
    // The interrupted reply's text is kept.
    expect(result.lastAssistantText).toContain("Hello from the assistant!");
  });

  it("ends a stalled turn with an error when onChatRecovery throws", async () => {
    const agent = await freshAgent("recover-throw");
    const result = await agent.stallRecoveryForTest({
      afterParts: 2,
      stalledCalls: 1,
      timeoutMs: 50,
      recovery: "throw"
    });

    expect(result.first.error).toBeTruthy();
    expect(result.recoveryCalls).toHaveLength(1);
    expect(result.stable).toBe(true);
    expect(result.modelCalls).toBe(1);
  });

  it("ends a stalled turn with an error when onChatRecovery throws an application SQL error", async () => {
    const agent = await freshAgent("recover-throw-sql");
    const result = await agent.stallRecoveryForTest({
      afterParts: 2,
      stalledCalls: 1,
      timeoutMs: 50,
      recovery: "throw-sql"
    });

    // An application's own SQL error is not a platform reset: the turn
    // ends with it, once, and nothing is asked of the model again.
    expect(result.first.error).toBeTruthy();
    expect(result.recoveryCalls).toHaveLength(1);
    expect(result.stable).toBe(true);
    expect(result.modelCalls).toBe(1);
  });

  it("recovers a stall when only beforeTurn sets the stall timeout", async () => {
    const agent = await freshAgent("recover-per-turn");
    const result = await agent.stallRecoveryForTest({
      afterParts: 2,
      stalledCalls: 1,
      timeoutMs: 50,
      perTurn: true
    });

    expect(result.stable).toBe(true);
    expect(result.recoveryCalls[0]).toMatchObject({ attempt: 1 });
    expect(result.roles).toEqual(["user", "assistant"]);
  });

  it("gives onChatRecovery the time the turn was asked for, not the time of the stall", async () => {
    const agent = await freshAgent("recover-created-at");
    const result = await agent.stallRecoveryForTest({
      afterParts: 2,
      stalledCalls: 1,
      timeoutMs: 1500
    });

    const createdAt = result.recoveryCalls[0]?.createdAt ?? 0;
    expect(createdAt).toBeGreaterThanOrEqual(result.askedAt - 50);
    // The stall fires 1500 ms after the reply starts; the turn started
    // well before that.
    expect(createdAt).toBeLessThan(result.askedAt + 1000);
  });

  // Successors of onChatRecovery's context tests (think-session, "Think —
  // onChatRecovery"): what the hook is told about the turn it recovers.
  describe("onChatRecovery's context", () => {
    it("tells onChatRecovery the interrupted turn's partial text and when it was interrupted", async () => {
      const agent = await freshAgent("recover-context");
      const result = await agent.stallRecoveryForTest({
        afterParts: 2,
        stalledCalls: 1,
        timeoutMs: 50
      });

      const [first] = result.recoveryCalls;
      expect(first?.partialText).toBe("Hello from the assistant!");
      expect(first?.streamId).toEqual(expect.any(String));
      expect(first?.streamId).not.toBe("");
      expect(first?.createdAt).toBeGreaterThanOrEqual(result.startedAt);
      expect(first?.createdAt).toBeLessThanOrEqual(Date.now());
    });

    it("hands onChatRecovery the data the turn stashed", async () => {
      const agent = await freshAgent("recover-stash");
      const result = await agent.stallRecoveryForTest({
        afterParts: 2,
        stalledCalls: 1,
        timeoutMs: 50,
        stash: "the turn's own notes"
      });

      expect(result.recoveryCalls[0]?.recoveryData).toBe(
        "the turn's own notes"
      );
    });

    it("tells onChatRecovery of a turn interrupted before it streamed anything, with no partial", async () => {
      const agent = await freshAgent("recover-pre-stream");
      const result = await agent.stallRecoveryForTest({
        afterParts: 0,
        stalledCalls: 1,
        timeoutMs: 50
      });

      expect(result.recoveryCalls.length).toBeGreaterThanOrEqual(1);
      expect(result.recoveryCalls[0]?.partialText).toBe("");
    });

    it("names the interrupted turn as the root of its recovery", async () => {
      const agent = await freshAgent("recover-root");
      const result = await agent.stallRecoveryForTest({
        afterParts: 2,
        stalledCalls: 1,
        timeoutMs: 50
      });

      const [first] = result.recoveryCalls;
      expect(first?.recoveryRootRequestId).toEqual(expect.any(String));
      expect(first?.recoveryRootRequestId).toBe(first?.requestId);
    });
  });

  // The same context after a real reset of the isolate mid-turn, as an
  // eviction or a deploy leaves a turn: the recovery runs on the next start.
  describe("onChatRecovery's context after a reset", () => {
    it("tells onChatRecovery the partial a reset cut off mid-reply", async () => {
      const { requestId, calls } = await resetDuringTurn("reset-mid", 2);
      const [first] = calls;
      // What the reset left of the reply: text the tab had seen, not empty.
      expect(first?.partialText).toMatch(/^one /);
      expect(first?.streamId).toEqual(expect.any(String));
      expect(first?.streamId).not.toBe("");
      expect(first?.createdAt).toEqual(expect.any(Number));
      expect(first?.recoveryRootRequestId).toBe(requestId);
    }, 30_000);

    // Successor of think-session's "continues a partial stream with request
    // context from the recovered snapshot".
    it("continues a reset-cut reply with the request's body and client tools", async () => {
      const { agent } = await resetDuringTurn("reset-context", 2, undefined, {
        body: {
          mode: "snapshot",
          clientTools: [{ name: "snapshotTool", description: "A client tool" }]
        }
      });
      await vi.waitFor(
        async () => {
          expect(await (await agent()).stableWithinForTest(2_000)).toBe(true);
        },
        { timeout: 15_000, interval: 50 }
      );

      // The new isolate's only turn is the recovery's continuation.
      const turns = await (await agent()).getBeforeTurnLog();
      expect(turns).toHaveLength(1);
      expect(turns[0]?.continuation).toBe(true);
      expect(turns[0]?.body).toMatchObject({ mode: "snapshot" });
      expect(turns[0]?.toolNames).toContain("snapshotTool");
    }, 30_000);

    // Successor of think-session's "stashed data round-trips through fiber
    // recovery".
    it("hands onChatRecovery the data the turn stashed before a reset", async () => {
      const { calls } = await resetDuringTurn("reset-stash", 2, undefined, {
        stash: "notes that outlive the isolate"
      });

      expect(calls[0]?.recoveryData).toBe("notes that outlive the isolate");
    }, 30_000);

    it("dates a reset-interrupted turn by when it started, not by when it was recovered", async () => {
      const { calls, startedAt, resetAt } = await resetDuringTurn(
        "reset-created-at",
        2
      );
      // `createdAt` is the interrupted turn's start: before the reset that
      // cut it off, so before the recovery that runs after it.
      expect(calls[0]?.createdAt).toBeGreaterThanOrEqual(startedAt);
      expect(calls[0]?.createdAt).toBeLessThanOrEqual(resetAt);
    }, 30_000);

    it("tells onChatRecovery of a turn a reset cut off before its first chunk, with no partial", async () => {
      const { requestId, calls } = await resetDuringTurn("reset-pre", 0);
      const [first] = calls;
      expect(first?.partialText).toBe("");
      expect(first?.recoveryRootRequestId).toBe(requestId);
    }, 30_000);
  });
  it("recovers a continuation a reset cut off after a tool answer: the tool's result once, then the text to its end", async () => {
    const room = `slow-continuation-${crypto.randomUUID()}`;
    const agent = () => getAgentByName(env.ThinkTestAgent, room);
    await (await agent()).askClientToolThenAnswerSlowlyForTest();
    const tab = async () => {
      const res = await exports.default.fetch(
        `http://example.com/agents/think-test-agent/${room}`,
        { headers: { Upgrade: "websocket" } }
      );
      const ws = res.webSocket;
      if (!ws) throw new Error("no socket");
      ws.accept();
      return ws;
    };
    const frames: Array<{ type?: string; body?: string; done?: boolean }> = [];
    const ws = await tab();
    ws.addEventListener("message", (event) => {
      const frame = JSON.parse(String(event.data)) as {
        type?: string;
        id?: string;
      };
      frames.push(frame);
      // As useAgentChat does: take the continuation's stream when offered.
      if (frame.type === "cf_agent_stream_resuming") {
        ws.send(
          JSON.stringify({ type: "cf_agent_stream_resume_ack", id: frame.id })
        );
      }
    });
    ws.send(
      JSON.stringify({
        type: "cf_agent_use_chat_request",
        id: crypto.randomUUID(),
        init: {
          method: "POST",
          body: JSON.stringify({
            messages: [
              {
                id: crypto.randomUUID(),
                role: "user",
                parts: [{ type: "text", text: "confirm it with me" }]
              }
            ],
            clientTools: [
              { name: "client_action", description: "A client tool" }
            ]
          })
        }
      })
    );
    // The model has asked the client's tool; the client answers it.
    await vi.waitFor(
      () =>
        expect(
          frames.some((frame) => frame.body?.includes('"tool-input-available"'))
        ).toBe(true),
      { timeout: 10_000, interval: 20 }
    );
    ws.send(
      JSON.stringify({
        type: "cf_agent_tool_result",
        toolCallId: "tc-slow",
        toolName: "client_action",
        output: { confirmed: true },
        autoContinue: true
      })
    );
    // The continuation streams a little; then the isolate resets.
    await vi.waitFor(
      () =>
        expect(
          frames.filter((frame) => frame.body?.includes('"text-delta"')).length
        ).toBeGreaterThanOrEqual(2),
      { timeout: 10_000, interval: 20 }
    );
    await (await agent()).resetIsolateForTest().catch(() => undefined);
    ws.close();

    await vi.waitFor(
      async () =>
        expect(await (await agent()).lastAssistantTextForTest()).toContain(
          "c11 "
        ),
      { timeout: 20_000, interval: 100 }
    );
    const messages = (await (await agent()).getMessages()) as Array<{
      role: string;
      parts: Array<{
        type: string;
        toolCallId?: string;
        state?: string;
        output?: unknown;
      }>;
    }>;
    // Whether the continuation is the answered message or a second one is
    // Q10's ground; either way the recovery repeats nothing: the tool's call
    // and result once, and the continued text ends the reply once.
    const parts = messages
      .filter((message) => message.role === "assistant")
      .flatMap((message) => message.parts)
      .filter((part) => part.type !== "step-start");
    expect(parts.filter((part) => part.toolCallId === "tc-slow")).toMatchObject(
      [{ state: "output-available", output: { confirmed: true } }]
    );
    const text = parts
      .map((part) =>
        part.type === "text" ? (part as { text?: string }).text : ""
      )
      .join("");
    // What the reset cut off is kept, and the recovered call ends it once.
    expect(text.startsWith("c0 ")).toBe(true);
    expect(text.split("c11 ").length - 1).toBe(1);
    expect(parts.at(-1)?.type).toBe("text");
  }, 60_000);

  it("finishes a reply a reset cut off in that same message, and a runTurn after it adds one question and one answer", async () => {
    const { agent } = await resetDuringTurn("reset-then-runturn", 2);
    await vi.waitFor(
      async () =>
        expect(await (await agent()).stableWithinForTest(1_000)).toBe(true),
      { timeout: 20_000, interval: 100 }
    );
    const text = (message: { parts: Array<{ type: string; text?: string }> }) =>
      message.parts
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("");
    const recovered = (await (
      await agent()
    ).getMessages()) as unknown as Array<{
      id: string;
      role: string;
      parts: Array<{ type: string; text?: string }>;
    }>;
    // One reply, continued from what the reset left of it, not a second one.
    expect(recovered.map((message) => message.role)).toEqual([
      "user",
      "assistant"
    ]);
    expect(text(recovered[1])).toMatch(/^one /);

    await (await agent()).runChannelTurnForTest({ input: "a follow-up" });
    const after = (await (await agent()).getMessages()) as unknown as Array<{
      id: string;
      role: string;
      parts: Array<{ type: string; text?: string }>;
    }>;
    expect(after.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant"
    ]);
    expect(after[1].id).toBe(recovered[1].id);
  }, 40_000);

  it("gives every recovery hook one incident id and stream id", async () => {
    const agent = await freshAgent("recover-one-incident");
    await agent.armGiveUpForTest(2);

    let ids = await agent.recoveryIdsForTest();
    const deadline = Date.now() + 20_000;
    while (
      !ids.hooks.some((entry) => entry.hook === "onExhausted") &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      ids = await agent.recoveryIdsForTest();
    }

    const incident = ids.onChatRecovery[0];
    expect(incident).toBeDefined();
    const hooks = ids.hooks.map((entry) => entry.hook);
    expect(hooks).toContain("onExhausted");
    expect(hooks).toContain("shouldKeepRecovering");
    // One incident across the hooks. (Stream ids are not compared: Think
    // opens a new stream for each attempt, the harness keeps one.)
    for (const entry of ids.hooks) {
      expect(entry.incidentId).toBe(incident.incidentId);
    }
  }, 30_000);

  // Successors of the budget and seal tests (think-session, "Think —
  // onChatRecovery"): when recovery gives up, and what onExhausted is told.
  describe("the recovery budget", () => {
    async function recoverUntil(
      name: string,
      options: {
        afterParts: number;
        stalledCalls: number;
        maxAttempts: number;
        keepRecovering?: boolean;
        progressing?: boolean;
        maxRecoveryWork?: number;
        noProgressTimeoutMs?: number;
        exhaustedThrows?: boolean;
      },
      done: (progress: {
        recoveryCalls: Array<{ calledAt: number }>;
        exhausted: unknown[];
        lastAssistantText: string;
      }) => boolean
    ) {
      const room = `${name}-${crypto.randomUUID()}`;
      const agent = await getAgentByName(env.ThinkTestAgent, room);
      await agent.armLastingStallForTest({ ...options, timeoutMs: 50 });
      await agent.testChat("stall, then recover");
      let progress = await agent.recoveryProgressForTest();
      await vi.waitFor(
        async () => {
          progress = await agent.recoveryProgressForTest();
          expect(done(progress)).toBe(true);
        },
        { timeout: 20_000, interval: 50 }
      );
      // A give-up has ended the turn only once the agent is idle, with no
      // turn running and no recovery left to run: count after that, not at
      // the first onExhausted. (Think sends the terminal message to the
      // tabs; it is not stored as the reply, so the reply can't be the
      // barrier.)
      if (progress.exhausted.length > 0) {
        await vi.waitFor(
          async () => {
            expect(await agent.stableWithinForTest(2_000)).toBe(true);
          },
          { timeout: 20_000, interval: 50 }
        );
        progress = await agent.recoveryProgressForTest();
      }
      return { ...progress, room };
    }

    it("gives up through onExhausted with max_attempts_exceeded once the attempts are spent", async () => {
      const progress = await recoverUntil(
        "budget-spent",
        { afterParts: 0, stalledCalls: 10, maxAttempts: 2 },
        (p) => p.exhausted.length > 0
      );

      expect(progress.exhausted).toHaveLength(1);
      const [given] = progress.exhausted;
      expect(given?.reason).toBe("max_attempts_exceeded");
      expect(given?.terminalMessage.length).toBeGreaterThan(0);
      expect(given?.recoveryRootRequestId).toBe(
        progress.recoveryCalls[0]?.recoveryRootRequestId
      );
      // Both attempts were spent before the give-up.
      expect(progress.recoveryCalls).toHaveLength(2);
    }, 30_000);

    // Arch's ruling: a live interruption (a stall) is one more scheduled
    // retry, capped by maxAttempts whatever the progress. onChatRecovery's
    // `attempt` is the count that resets when the last attempt made progress.
    it("tells onChatRecovery attempt 1 each time a stalled turn has made progress", async () => {
      const progress = await recoverUntil(
        "attempt-progress",
        { afterParts: 25, stalledCalls: 2, maxAttempts: 5, progressing: true },
        (p) => p.lastAssistantText.includes("a3-29")
      );

      expect(progress.recoveryCalls.map((call) => call.attempt)).toEqual([
        1, 1
      ]);
      expect(progress.exhausted).toEqual([]);
    }, 30_000);

    it("gives a stalled turn up at stall maxAttempts + 1 even when every attempt makes progress", async () => {
      const progress = await recoverUntil(
        "give-up-with-progress",
        { afterParts: 25, stalledCalls: 10, maxAttempts: 2, progressing: true },
        (p) => p.exhausted.length > 0
      );

      expect(progress.recoveryCalls).toHaveLength(2);
      expect(progress.exhausted.map((entry) => entry.reason)).toEqual([
        "max_attempts_exceeded"
      ]);
    }, 30_000);

    it("seals a turn that keeps making progress once the work budget is spent", async () => {
      const progress = await recoverUntil(
        "work-budget",
        {
          afterParts: 25,
          stalledCalls: 10,
          maxAttempts: 10,
          progressing: true,
          maxRecoveryWork: 2
        },
        (p) => p.exhausted.length > 0
      );

      expect(progress.exhausted.map((entry) => entry.reason)).toEqual([
        "work_budget_exceeded"
      ]);
    }, 30_000);

    // The no-progress window (#1637), with a short `noProgressTimeoutMs` in
    // place of the 5-minute default: elapsed time ends recovery only when
    // nothing moved.
    it("keeps recovering a turn that makes progress past the no-progress window, then answers", async () => {
      const progress = await recoverUntil(
        "progress-survives",
        {
          afterParts: 25,
          stalledCalls: 12,
          maxAttempts: 50,
          progressing: true,
          noProgressTimeoutMs: 300
        },
        (p) => p.exhausted.length > 0 || p.lastAssistantText.includes("a13-29")
      );

      expect(progress.exhausted).toEqual([]);
      expect(progress.recoveryCalls.length).toBeGreaterThanOrEqual(12);
      // The window was crossed: recovery went on checking well after
      // noProgressTimeoutMs had passed since the first interruption.
      const calledAt = progress.recoveryCalls.map((call) => call.calledAt);
      expect(calledAt.at(-1)! - calledAt[0]!).toBeGreaterThan(300);
    }, 30_000);

    // Successor of think-session's "onExhausted context carries
    // terminalMessage, recoveryRootRequestId, and the partial (#1631)".
    it("tells onExhausted the turn's root request, a terminal message and the partial, and keeps the partial", async () => {
      const progress = await recoverUntil(
        "exhausted-context",
        { afterParts: 25, stalledCalls: 10, maxAttempts: 1, progressing: true },
        (p) => p.exhausted.length > 0
      );

      expect(progress.exhausted).toHaveLength(1);
      const [ctx] = progress.exhausted as Array<{
        reason: string;
        terminalMessage: string;
        recoveryRootRequestId: string;
        partialText: string;
      }>;
      const [first] = progress.recoveryCalls as unknown as Array<{
        recoveryRootRequestId: string;
      }>;
      expect(ctx?.recoveryRootRequestId).toBe(first?.recoveryRootRequestId);
      expect(ctx?.terminalMessage.length).toBeGreaterThan(0);
      expect(ctx?.partialText.length).toBeGreaterThan(0);
      // What the turn had written is kept for the user.
      expect(progress.lastAssistantText).toContain(ctx?.partialText.trim());
    }, 30_000);

    it("still gives up once, and settles, when onExhausted throws", async () => {
      const progress = await recoverUntil(
        "budget-spent-hook-throws",
        {
          afterParts: 0,
          stalledCalls: 10,
          maxAttempts: 2,
          exhaustedThrows: true
        },
        (p) => p.exhausted.length > 0
      );

      // recoverUntil waited for the agent to settle after the give-up: the
      // hook's error ended nothing early and started nothing more.
      expect(progress.exhausted.map((entry) => entry.reason)).toEqual([
        "max_attempts_exceeded"
      ]);
      expect(progress.recoveryCalls).toHaveLength(2);
    }, 30_000);

    /** The error bodies a tab that comes back to `room` is told. */
    async function tabErrors(room: string): Promise<string[]> {
      const res = await exports.default.fetch(
        `http://example.com/agents/think-test-agent/${room}`,
        { headers: { Upgrade: "websocket" } }
      );
      const ws = res.webSocket;
      if (!ws) throw new Error("no socket");
      const errors: string[] = [];
      ws.addEventListener("message", (event) => {
        const frame = JSON.parse(String(event.data)) as {
          type?: string;
          error?: boolean;
          body?: string;
          id?: string;
        };
        if (frame.type === "cf_agent_stream_resuming") {
          ws.send(
            JSON.stringify({ type: "cf_agent_stream_resume_ack", id: frame.id })
          );
        }
        if (frame.type === "cf_agent_use_chat_response" && frame.error) {
          errors.push(frame.body ?? "");
        }
      });
      ws.accept();
      ws.send(JSON.stringify({ type: "cf_agent_stream_resume_request" }));
      await vi.waitFor(() => expect(errors.length).toBeGreaterThan(0), {
        timeout: 10_000,
        interval: 20
      });
      ws.close();
      return errors;
    }

    it.each([false, true])(
      "tells a tab that comes back the terminal message once the attempts are spent, not the stall's error (onExhausted throws: %s)",
      async (exhaustedThrows) => {
        const progress = await recoverUntil(
          `budget-spent-tab-${exhaustedThrows}`,
          { afterParts: 0, stalledCalls: 10, maxAttempts: 2, exhaustedThrows },
          (p) => p.exhausted.length > 0
        );
        const [given] = progress.exhausted;
        expect(given?.terminalMessage.length).toBeGreaterThan(0);

        const errors = await tabErrors(progress.room);
        expect(errors).toEqual([given?.terminalMessage]);
        expect(errors[0]).not.toContain("stalled");
      },
      30_000
    );

    it("ends recovery with recovery_aborted when shouldKeepRecovering says no", async () => {
      const progress = await recoverUntil(
        "budget-declined",
        {
          afterParts: 0,
          stalledCalls: 10,
          maxAttempts: 10,
          keepRecovering: false
        },
        (p) => p.exhausted.length > 0
      );

      expect(progress.exhausted.map((entry) => entry.reason)).toEqual([
        "recovery_aborted"
      ]);
    }, 30_000);
  });

  // Successors of the persist/continue tests (think-session, "Think —
  // onChatRecovery"): what a reset-interrupted turn leaves when
  // onChatRecovery declines.
  describe("onChatRecovery's answer after a reset", () => {
    async function settle(
      agent: Awaited<ReturnType<typeof resetDuringTurn>>["agent"]
    ) {
      await vi.waitFor(
        async () => {
          expect(await (await agent()).stableWithinForTest(2_000)).toBe(true);
        },
        { timeout: 15_000, interval: 50 }
      );
      return (await (await agent()).getMessages()) as Array<{
        id: string;
        role: string;
        parts: Array<{ type: string; text?: string }>;
      }>;
    }

    it("keeps the partial but runs no continuation when onChatRecovery says continue: false", async () => {
      const { agent } = await resetDuringTurn("answer-no-continue", 2, {
        continue: false
      });
      const messages = await settle(agent);

      expect(messages.map((message) => message.role)).toEqual([
        "user",
        "assistant"
      ]);
      const text = messages[1]?.parts
        .map((part) => (part.type === "text" ? part.text : ""))
        .join("");
      // Only what the reset left: the reply was not continued.
      expect(text).toMatch(/^one /);
      expect(text).not.toContain("six");
      // No model call or continuation ran after the reset.
      expect(await (await agent()).modelCallsForTest()).toBe(0);
    }, 30_000);

    it("tells a tab that reconnects after onChatRecovery says continue: false that the turn ended in an error", async () => {
      const { agent, room } = await resetDuringTurn(
        "answer-no-continue-tab",
        2,
        {
          continue: false
        }
      );
      await settle(agent);

      // A tab coming back finds the turn ended, not frozen half-streamed.
      const res = await exports.default.fetch(
        `http://example.com/agents/think-test-agent/${room}`,
        { headers: { Upgrade: "websocket" } }
      );
      const ws = res.webSocket;
      if (!ws) throw new Error("no socket");
      const errors: string[] = [];
      ws.addEventListener("message", (event) => {
        const frame = JSON.parse(String(event.data)) as {
          type?: string;
          error?: boolean;
          body?: string;
          id?: string;
        };
        // The tab takes up the stream it is offered, as useChat does.
        if (frame.type === "cf_agent_stream_resuming") {
          ws.send(
            JSON.stringify({ type: "cf_agent_stream_resume_ack", id: frame.id })
          );
        }
        if (frame.type === "cf_agent_use_chat_response" && frame.error) {
          errors.push(frame.body ?? "");
        }
      });
      ws.accept();
      ws.send(JSON.stringify({ type: "cf_agent_stream_resume_request" }));
      await vi.waitFor(() => expect(errors).toHaveLength(1), {
        timeout: 10_000,
        interval: 20
      });
      ws.close();

      expect(errors[0]).toContain("automatic continuation was declined");
    }, 30_000);

    // Successors of the pre-stream retry tests (think-session, "Think —
    // onChatRecovery"): a turn cut off before its first chunk is asked again.
    it("answers a turn a reset cut off after its stream opened but before any text", async () => {
      const { agent, userId } = await resetDuringTurn(
        "retry-opened",
        0,
        undefined,
        {
          openedStream: true
        }
      );
      const messages = await settle(agent);

      expect(messages.map((message) => message.role)).toEqual([
        "user",
        "assistant"
      ]);
      // The same question, asked once more: one model call after the reset.
      expect(messages[0]?.id).toBe(userId);
      expect(await (await agent()).modelCallsForTest()).toBe(1);
      expect(
        messages[1]?.parts.some(
          (part) => part.type === "text" && (part.text ?? "").length > 0
        )
      ).toBe(true);
    }, 30_000);

    it("answers a turn a reset cut off before its first chunk, with its user message once", async () => {
      const { agent } = await resetDuringTurn("retry-pre-stream", 0);
      const messages = await settle(agent);

      expect(messages.map((message) => message.role)).toEqual([
        "user",
        "assistant"
      ]);
      expect(
        messages[1]?.parts.some(
          (part) => part.type === "text" && (part.text ?? "").length > 0
        )
      ).toBe(true);
    }, 30_000);

    it("drops the partial and answers the question again when onChatRecovery says persist: false", async () => {
      const { agent } = await resetDuringTurn("answer-persist-false", 2, {
        persist: false
      });
      const messages = await settle(agent);

      expect(messages.map((message) => message.role)).toEqual([
        "user",
        "assistant"
      ]);
      const text = messages[1]?.parts
        .map((part) => (part.type === "text" ? part.text : ""))
        .join("");
      // A new answer, with nothing of what the reset cut off.
      expect(text).not.toMatch(/one /);
      expect(text?.length).toBeGreaterThan(0);
      expect(await (await agent()).modelCallsForTest()).toBe(1);
    }, 30_000);

    // Successor of think-session's "answers the question again when
    // onChatRecovery drops a new turn's partial" and "honors { persist:
    // false } for a text-only partial with no settled work".
    it("answers the question again, from the start, when onChatRecovery says persist: false", async () => {
      const { agent, userId } = await resetDuringTurn(
        "answer-persist-false",
        2,
        {
          persist: false
        }
      );
      const messages = await settle(agent);

      expect(messages.map((message) => message.role)).toEqual([
        "user",
        "assistant"
      ]);
      expect(messages[0]?.id).toBe(userId);
      // Asked once more (the slow model doesn't survive the reset, so the
      // default one answers): a whole answer, with nothing of the dropped
      // partial ("one two …") before it.
      const text = messages[1]?.parts
        .map((part) => (part.type === "text" ? part.text : ""))
        .join("");
      expect(text).toBe("Hello from the assistant!");
      expect(await (await agent()).modelCallsForTest()).toBe(1);
    }, 30_000);

    it("keeps nothing and runs nothing when onChatRecovery says persist: false, continue: false", async () => {
      const { agent } = await resetDuringTurn("answer-drop", 2, {
        persist: false,
        continue: false
      });
      const messages = await settle(agent);

      expect(messages.map((message) => message.role)).toEqual(["user"]);
    }, 30_000);
  });

  // Successor of the interrupted-attempts bound (think-session, "Think —
  // onChatRecovery", the work-budget and progress tests): resets that each
  // land after some progress go on past maxAttempts, and stop at
  // maxInterruptedAttempts, which never resets.
  it("recovers past maxAttempts across resets that each follow progress, until maxInterruptedAttempts", async () => {
    const room = `resets-bound-${crypto.randomUUID()}`;
    const agent = () => getAgentByName(env.ThinkTestAgent, room);
    const exhausted: Array<{ reason?: string }> = [];
    const unsubscribe = subscribe("chat", (event) => {
      if (event.type === "chat:recovery:exhausted" && event.name === room) {
        exhausted.push(event.payload as { reason?: string });
      }
    });
    /** A tab, counting the text chunks it is sent. */
    async function connect() {
      const res = await exports.default.fetch(
        `http://example.com/agents/think-test-agent/${room}`,
        { headers: { Upgrade: "websocket" } }
      );
      const ws = res.webSocket;
      if (!ws) throw new Error("no socket");
      ws.accept();
      const tab = { ws, chunks: 0 };
      ws.addEventListener("message", (event) => {
        const frame = JSON.parse(String(event.data)) as {
          type?: string;
          id?: string;
          body?: string;
          replay?: boolean;
        };
        // As a chat client does: take up a stream it is offered.
        if (frame.type === "cf_agent_stream_resuming") {
          ws.send(
            JSON.stringify({ type: "cf_agent_stream_resume_ack", id: frame.id })
          );
        }
        // New text only: a replay of what was streamed is not progress.
        if (
          frame.type === "cf_agent_use_chat_response" &&
          !frame.replay &&
          frame.body?.includes("text-delta")
        ) {
          tab.chunks++;
        }
      });
      return tab;
    }
    try {
      await (
        await agent()
      ).keepAcrossResetsForTest({
        chunks: Array.from({ length: 200 }, (_, k) => `w${k} `),
        delayMs: 40,
        config: { maxAttempts: 1, maxInterruptedAttempts: 3 }
      });
      let tab = await connect();
      tab.ws.send(
        JSON.stringify({
          type: "cf_agent_use_chat_request",
          id: crypto.randomUUID(),
          init: {
            method: "POST",
            body: JSON.stringify({
              messages: [
                {
                  id: crypto.randomUUID(),
                  role: "user",
                  parts: [{ type: "text", text: "reset me, again" }]
                }
              ]
            })
          }
        })
      );
      let resets = 0;
      for (;;) {
        // Some new text reached the tab: this attempt made progress.
        await vi.waitFor(
          () => {
            expect(tab.chunks >= 3 || exhausted.length > 0).toBe(true);
          },
          { timeout: 15_000, interval: 20 }
        );
        if (exhausted.length > 0 || resets >= 6) break;
        await (await agent()).resetIsolateForTest().catch(() => undefined);
        resets++;
        tab.ws.close();
        // A new tab wakes the agent, whose start recovers the turn.
        tab = await connect();
      }
      tab.ws.close();

      // Past maxAttempts (1): more than one reset was recovered. Stopped at
      // maxInterruptedAttempts (3), which progress does not reset.
      // maxInterruptedAttempts 3: the first two resets are recovered, past
      // maxAttempts (1); the third ends it.
      expect(resets).toBe(3);
      expect(exhausted.map((entry) => entry.reason)).toEqual([
        "interrupted_attempts_exceeded"
      ]);
    } finally {
      unsubscribe();
    }
  }, 90_000);

  // Successor of the regeneration tests (think-session, "Think —
  // onChatRecovery", #2028): a regeneration a reset cut off is finished on
  // its own new branch, and the earlier answer is kept.
  it("finishes a regeneration a reset cut off on its new branch, keeping the earlier answer", async () => {
    const room = `regen-reset-${crypto.randomUUID()}`;
    const agent = () => getAgentByName(env.ThinkTestAgent, room);
    async function tab() {
      const res = await exports.default.fetch(
        `http://example.com/agents/think-test-agent/${room}`,
        { headers: { Upgrade: "websocket" } }
      );
      const ws = res.webSocket;
      if (!ws) throw new Error("no socket");
      ws.accept();
      const seen = { chunks: 0, done: 0 };
      ws.addEventListener("message", (event) => {
        const frame = JSON.parse(String(event.data)) as {
          type?: string;
          body?: string;
          done?: boolean;
        };
        if (frame.type !== "cf_agent_use_chat_response") return;
        if (frame.done) seen.done++;
        else if (frame.body?.includes("text-delta")) seen.chunks++;
      });
      return { ws, seen };
    }
    const send = (ws: WebSocket, body: Record<string, unknown>) =>
      ws.send(
        JSON.stringify({
          type: "cf_agent_use_chat_request",
          id: crypto.randomUUID(),
          init: { method: "POST", body: JSON.stringify(body) }
        })
      );
    const user = {
      id: crypto.randomUUID(),
      role: "user",
      parts: [{ type: "text", text: "explain monads" }]
    };

    const first = await tab();
    send(first.ws, { messages: [user] });
    await vi.waitFor(() => expect(first.seen.done).toBe(1), {
      timeout: 10_000,
      interval: 20
    });
    const [, earlier] = (await (await agent()).getMessages()) as Array<{
      id: string;
    }>;

    // The regeneration stops after "one " and "two ", so the reset below
    // cuts it off there however slowly it gets to it.
    await (
      await agent()
    ).useSlowModelHeldAfterForTest(
      ["one ", "two ", "three ", "four ", "five ", "six "],
      150,
      2
    );
    send(first.ws, { messages: [user], trigger: "regenerate-message" });
    await vi.waitFor(
      async () => {
        expect(first.seen.chunks).toBeGreaterThanOrEqual(2);
        expect(await (await agent()).slowModelHeldForTest()).toBe(true);
      },
      {
        timeout: 10_000,
        interval: 20
      }
    );
    await (await agent()).resetIsolateForTest().catch(() => undefined);
    first.ws.close();

    // A new tab wakes the agent; its start recovers the regeneration.
    const second = await tab();
    await vi.waitFor(
      async () => {
        expect(await (await agent()).stableWithinForTest(2_000)).toBe(true);
        const branches = await (await agent()).getBranchesForTest(user.id);
        expect(branches).toHaveLength(2);
      },
      { timeout: 20_000, interval: 100 }
    );
    second.ws.close();

    const branches = [
      ...((await (await agent()).getBranchesForTest(user.id)) as Array<{
        id: string;
        parts: Array<{ type: string; text?: string }>;
      }>)
    ];
    expect(branches.map((message) => message.id)).toContain(earlier?.id);
    const regenerated = branches.find((message) => message.id !== earlier?.id);
    const text = (regenerated?.parts ?? [])
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("");
    expect(text).toMatch(/^one /);
    // Finished after the reset: the fresh isolate's model wrote the rest.
    expect(text).toContain("Hello from the assistant!");
    // The regenerated branch is the one the conversation now shows.
    const shown = (await (await agent()).getMessages()) as Array<{
      id: string;
    }>;
    expect(shown.at(-1)?.id).toBe(regenerated?.id);
  }, 60_000);

  it("retries a regeneration a reset cut off before its first chunk as a new branch, keeping the earlier answer", async () => {
    const room = `regen-pre-${crypto.randomUUID()}`;
    const agent = () => getAgentByName(env.ThinkTestAgent, room);
    async function tab() {
      const res = await exports.default.fetch(
        `http://example.com/agents/think-test-agent/${room}`,
        { headers: { Upgrade: "websocket" } }
      );
      const ws = res.webSocket;
      if (!ws) throw new Error("no socket");
      ws.accept();
      const seen = { chunks: 0, done: 0 };
      ws.addEventListener("message", (event) => {
        const frame = JSON.parse(String(event.data)) as {
          type?: string;
          body?: string;
          done?: boolean;
        };
        if (frame.type !== "cf_agent_use_chat_response") return;
        if (frame.done) seen.done++;
        else if (frame.body?.includes("text-delta")) seen.chunks++;
      });
      return { ws, seen };
    }
    const send = (ws: WebSocket, body: Record<string, unknown>) =>
      ws.send(
        JSON.stringify({
          type: "cf_agent_use_chat_request",
          id: crypto.randomUUID(),
          init: { method: "POST", body: JSON.stringify(body) }
        })
      );
    const user = {
      id: crypto.randomUUID(),
      role: "user",
      parts: [{ type: "text", text: "explain monads" }]
    };

    const first = await tab();
    send(first.ws, { messages: [user] });
    await vi.waitFor(() => expect(first.seen.done).toBe(1), {
      timeout: 10_000,
      interval: 20
    });
    const [, earlier] = (await (await agent()).getMessages()) as Array<{
      id: string;
      parts: unknown[];
    }>;

    await (await agent()).hangModelAtConnectForTest();
    send(first.ws, { messages: [user], trigger: "regenerate-message" });
    // Before any stream: the regeneration's model call waits on the provider.
    await vi.waitFor(
      async () => {
        expect(await (await agent()).modelConnectingForTest()).toBe(true);
      },
      { timeout: 10_000, interval: 20 }
    );
    await (await agent()).resetIsolateForTest().catch(() => undefined);
    first.ws.close();

    // A new tab wakes the agent; its start recovers the regeneration.
    const second = await tab();
    await vi.waitFor(
      async () => {
        expect(await (await agent()).stableWithinForTest(2_000)).toBe(true);
        const branches = await (await agent()).getBranchesForTest(user.id);
        expect(branches).toHaveLength(2);
      },
      { timeout: 20_000, interval: 100 }
    );
    second.ws.close();

    const branches = [
      ...((await (await agent()).getBranchesForTest(user.id)) as Array<{
        id: string;
        parts: Array<{ type: string; text?: string }>;
      }>)
    ];
    expect(branches.map((message) => message.id)).toContain(earlier?.id);
    const regenerated = branches.find((message) => message.id !== earlier?.id);
    const text = (regenerated?.parts ?? [])
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("");
    // Asked again from the start, so a whole answer.
    expect(text.length).toBeGreaterThan(0);
    // The earlier answer is unchanged, and the regenerated one is shown.
    expect(
      branches.find((message) => message.id === earlier?.id)?.parts
    ).toEqual(earlier?.parts);
    const shown = (await (await agent()).getMessages()) as Array<{
      id: string;
    }>;
    expect(shown.at(-1)?.id).toBe(regenerated?.id);
    // One model call after the reset, and it was not sent the old answer.
    const prompts = await (await agent()).getModelPromptsForTest();
    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.some((line) => line.startsWith("assistant:"))).toBe(
      false
    );
  }, 60_000);

  // Successor of the platform-reset tests (think-session, "Think —
  // onChatRecovery", #1730/#2613): a recovery attempt the platform cuts
  // (here, a reset while onChatRecovery is running) does not end the turn:
  // the next start runs the recovery again, and no terminal is sent.
  // Successor of think-session's "continues a cut-off turn whose stream a
  // reconnecting tab closed before recovery ran": the tab's resume closes
  // the cut-off stream first, and the recovery still continues the reply.
  it("continues a reset-cut reply whose stream a reconnecting tab closed before the recovery decided", async () => {
    const first = await resetDuringTurn("tab-closed-first", 2, undefined, {
      holdRecovery: true
    });
    const agent = first.agent;
    await vi.waitFor(
      async () => {
        expect((await (await agent()).recoveryHoldForTest()).held).toBe(true);
      },
      { timeout: 15_000, interval: 50 }
    );
    const cutOff = first.calls[0]?.partialText ?? "";
    expect(cutOff.length).toBeGreaterThan(0);

    // A tab reconnects and resumes, as useChat does, while onChatRecovery
    // waits: its ack closes the stream nobody is producing.
    const res = await exports.default.fetch(
      `http://example.com/agents/think-test-agent/${first.room}`,
      { headers: { Upgrade: "websocket" } }
    );
    const ws = res.webSocket;
    if (!ws) throw new Error("no socket");
    let resumed = false;
    ws.addEventListener("message", (event) => {
      const frame = JSON.parse(String(event.data)) as {
        type?: string;
        id?: string;
        done?: boolean;
        replayComplete?: boolean;
      };
      if (frame.type === "cf_agent_stream_resuming") {
        ws.send(
          JSON.stringify({ type: "cf_agent_stream_resume_ack", id: frame.id })
        );
      }
      // The tab has what the cut-off stream held: Think ends that stream
      // for it (`done`); a turn that keeps its request across the recovery
      // marks the end of the replay and ends once, later.
      if (
        frame.type === "cf_agent_use_chat_response" &&
        (frame.done || frame.replayComplete)
      ) {
        resumed = true;
      }
    });
    ws.accept();
    ws.send(JSON.stringify({ type: "cf_agent_stream_resume_request" }));
    await vi.waitFor(() => expect(resumed).toBe(true), {
      timeout: 10_000,
      interval: 20
    });

    await (await agent()).releaseRecoveryHoldForTest();
    await vi.waitFor(
      async () => {
        expect(await (await agent()).stableWithinForTest(2_000)).toBe(true);
      },
      { timeout: 20_000, interval: 100 }
    );
    ws.close();

    const messages = (await (await agent()).getMessages()) as Array<{
      role: string;
      parts: Array<{ type: string; text?: string }>;
    }>;
    expect(messages.map((message) => message.role)).toEqual([
      "user",
      "assistant"
    ]);
    const text = messages[1]?.parts
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("");
    // Continued: the partial, then more after it.
    expect(text.startsWith(cutOff)).toBe(true);
    expect(text.length).toBeGreaterThan(cutOff.length);
  }, 60_000);

  // Successor of think-session's "re-reconstructing the same interrupted
  // stream is idempotent (no duplicate, no loss)": the same cut-off reply is
  // recovered twice (a second reset cuts the first recovery), and with
  // continue: false it is kept once, whole.
  it("keeps a reply recovered twice once, with its partial once, when onChatRecovery says continue: false", async () => {
    const first = await resetDuringTurn(
      "recovered-twice",
      2,
      { continue: false },
      {
        holdRecovery: true
      }
    );
    const agent = first.agent;
    await vi.waitFor(
      async () => {
        expect((await (await agent()).recoveryHoldForTest()).held).toBe(true);
      },
      { timeout: 15_000, interval: 50 }
    );
    const cutOff = first.calls[0]?.partialText ?? "";
    expect(cutOff.length).toBeGreaterThan(0);
    await (await agent()).resetIsolateForTest().catch(() => undefined);

    // A tab wakes the agent; its start recovers the same reply again.
    const res = await exports.default.fetch(
      `http://example.com/agents/think-test-agent/${first.room}`,
      { headers: { Upgrade: "websocket" } }
    );
    const ws = res.webSocket;
    if (!ws) throw new Error("no socket");
    ws.accept();
    await vi.waitFor(
      async () => {
        expect(
          (await (await agent()).recoveryHoldForTest()).calls
        ).toBeGreaterThanOrEqual(2);
        expect(await (await agent()).stableWithinForTest(2_000)).toBe(true);
      },
      { timeout: 20_000, interval: 100 }
    );
    ws.close();

    const messages = (await (await agent()).getMessages()) as Array<{
      role: string;
      parts: Array<{ type: string; text?: string }>;
    }>;
    expect(messages.map((message) => message.role)).toEqual([
      "user",
      "assistant"
    ]);
    const text = messages[1]?.parts
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("");
    // Nothing lost, nothing written twice.
    expect(text).toBe(cutOff);
  }, 60_000);

  it("re-runs a recovery a reset cut while onChatRecovery ran, and sends no terminal", async () => {
    const exhausted: unknown[] = [];
    let room = "";
    const unsubscribe = subscribe("chat", (event) => {
      if (event.type === "chat:recovery:exhausted" && event.name === room) {
        exhausted.push(event.payload);
      }
    });
    try {
      // First reset: mid-reply. Its recovery's onChatRecovery is held.
      const first = await resetDuringTurn("platform-cut", 2, undefined, {
        holdRecovery: true
      });
      room = first.room;
      const agent = first.agent;
      await vi.waitFor(
        async () => {
          expect((await (await agent()).recoveryHoldForTest()).held).toBe(true);
        },
        { timeout: 15_000, interval: 50 }
      );
      // The platform cuts the recovery attempt: reset while the hook runs.
      await (await agent()).resetIsolateForTest().catch(() => undefined);

      // A tab wakes the agent; its start runs the recovery again.
      const res = await exports.default.fetch(
        `http://example.com/agents/think-test-agent/${room}`,
        { headers: { Upgrade: "websocket" } }
      );
      const ws = res.webSocket;
      if (!ws) throw new Error("no socket");
      ws.accept();
      const errors: unknown[] = [];
      ws.addEventListener("message", (event) => {
        const frame = JSON.parse(String(event.data)) as {
          type?: string;
          error?: boolean;
        };
        if (frame.type === "cf_agent_use_chat_response" && frame.error) {
          errors.push(frame);
        }
      });
      await vi.waitFor(
        async () => {
          expect(
            (await (await agent()).recoveryHoldForTest()).calls
          ).toBeGreaterThanOrEqual(2);
          expect(await (await agent()).stableWithinForTest(2_000)).toBe(true);
        },
        { timeout: 20_000, interval: 100 }
      );
      ws.close();

      expect(exhausted).toEqual([]);
      expect(errors).toEqual([]);
      expect(
        (await (await agent()).lastAssistantTextForTest()).length
      ).toBeGreaterThan(0);
    } finally {
      unsubscribe();
    }
  }, 60_000);

  // The no-progress window (#1637, 4704's promise for a parent whose child
  // is silent): interruptions found after resets, with nothing written in
  // between, end once the window has passed, with a short
  // `noProgressTimeoutMs` in place of the 5-minute default.
  it("seals a turn whose resets bring no progress once the no-progress window passes", async () => {
    const room = `no-progress-${crypto.randomUUID()}`;
    const agent = () => getAgentByName(env.ThinkTestAgent, room);
    const exhausted: Array<{ reason?: string }> = [];
    const unsubscribe = subscribe("chat", (event) => {
      if (event.type === "chat:recovery:exhausted" && event.name === room) {
        exhausted.push(event.payload as { reason?: string });
      }
    });
    // Terminal errors the last tab opened was sent; earlier tabs don't count.
    let terminalErrors = 0;
    let tabs = 0;
    async function tab() {
      const res = await exports.default.fetch(
        `http://example.com/agents/think-test-agent/${room}`,
        { headers: { Upgrade: "websocket" } }
      );
      const ws = res.webSocket;
      if (!ws) throw new Error("no socket");
      ws.accept();
      const tabNumber = ++tabs;
      terminalErrors = 0;
      ws.addEventListener("message", (event) => {
        if (tabNumber !== tabs) return;
        const frame = JSON.parse(String(event.data)) as {
          type?: string;
          error?: boolean;
        };
        if (frame.type === "cf_agent_use_chat_response" && frame.error) {
          terminalErrors++;
        }
      });
      return ws;
    }
    try {
      await (
        await agent()
      ).hangAcrossResetsForTest({
        maxAttempts: 50,
        maxInterruptedAttempts: 50,
        noProgressTimeoutMs: 300
      });
      let ws = await tab();
      ws.send(
        JSON.stringify({
          type: "cf_agent_use_chat_request",
          id: crypto.randomUUID(),
          init: {
            method: "POST",
            body: JSON.stringify({
              messages: [
                {
                  id: crypto.randomUUID(),
                  role: "user",
                  parts: [{ type: "text", text: "never answered" }]
                }
              ]
            })
          }
        })
      );
      // Reset until it is given up. The window is checked when a reset is
      // recovered, so the resets go on past it, however fast they are: a
      // count would end them before 300 ms had passed on a quick machine.
      const deadline = Date.now() + 10_000;
      let resets = 0;
      for (;;) {
        // The attempt waits on the provider: no progress.
        await vi.waitFor(
          async () => {
            expect(
              exhausted.length > 0 ||
                (await (await agent()).modelConnectingForTest())
            ).toBe(true);
          },
          { timeout: 15_000, interval: 20 }
        );
        if (exhausted.length > 0 || Date.now() > deadline) break;
        await (await agent()).resetIsolateForTest().catch(() => undefined);
        resets++;
        ws.close();
        ws = await tab();
      }
      // The open tab is told the turn ended in an error.
      await vi.waitFor(() => expect(terminalErrors).toBeGreaterThan(0), {
        timeout: 15_000,
        interval: 20
      });
      await vi.waitFor(
        async () => {
          expect(await (await agent()).stableWithinForTest(2_000)).toBe(true);
        },
        { timeout: 15_000, interval: 50 }
      );
      // The open tab is told the turn ended in an error, once.
      expect(terminalErrors).toBe(1);
      ws.close();

      expect(exhausted.map((entry) => entry.reason)).toEqual([
        "no_progress_timeout"
      ]);
    } finally {
      unsubscribe();
    }
  }, 90_000);

  // Successor of think-session's "PARKS a continuation … while a CLIENT
  // interaction is pending": a turn waiting on
  // the client's tool is not stuck, so a reset there spends no attempt and
  // gives nothing up, and the client's answer finishes the reply.
  it("waits for the client's tool answer after a reset, giving nothing up, then finishes the reply", async () => {
    const room = `client-wait-${crypto.randomUUID()}`;
    const agent = () => getAgentByName(env.ThinkTestAgent, room);
    const exhausted: unknown[] = [];
    const skipped: Array<{ reason?: string; recoveryKind?: string }> = [];
    const unsubscribe = subscribe("chat", (event) => {
      if (event.name !== room) return;
      if (event.type === "chat:recovery:exhausted") {
        exhausted.push(event.payload);
      }
      if (event.type === "chat:recovery:skipped") {
        skipped.push(
          event.payload as { reason?: string; recoveryKind?: string }
        );
      }
    });
    const frames: Array<{ type?: string; body?: string; error?: boolean }> = [];
    async function tab() {
      const res = await exports.default.fetch(
        `http://example.com/agents/think-test-agent/${room}`,
        { headers: { Upgrade: "websocket" } }
      );
      const ws = res.webSocket;
      if (!ws) throw new Error("no socket");
      ws.addEventListener("message", (event) => {
        frames.push(JSON.parse(String(event.data)));
      });
      ws.accept();
      return ws;
    }
    try {
      await (
        await agent()
      ).askClientToolAcrossResetsForTest({
        stableTimeoutMs: 200
      });
      let ws = await tab();
      ws.send(
        JSON.stringify({
          type: "cf_agent_use_chat_request",
          id: crypto.randomUUID(),
          init: {
            method: "POST",
            body: JSON.stringify({
              messages: [
                {
                  id: crypto.randomUUID(),
                  role: "user",
                  parts: [{ type: "text", text: "confirm it with me" }]
                }
              ],
              clientTools: [
                { name: "client_action", description: "A client tool" }
              ]
            })
          }
        })
      );
      // The model has asked the client's tool.
      await vi.waitFor(
        () =>
          expect(
            frames.some((frame) =>
              frame.body?.includes('"tool-input-available"')
            )
          ).toBe(true),
        { timeout: 10_000, interval: 20 }
      );
      await (await agent()).resetIsolateForTest().catch(() => undefined);
      ws.close();
      ws = await tab();
      // Recovery finds the turn waiting on the client, and leaves it to the
      // client's answer.
      await vi.waitFor(
        () =>
          expect(skipped).toMatchObject([
            { reason: "awaiting_client_interaction", recoveryKind: "continue" }
          ]),
        { timeout: 15_000, interval: 20 }
      );

      // Nothing given up, and the model not asked again: the turn waits.
      expect(exhausted).toEqual([]);
      expect(await (await agent()).modelCallsForTest()).toBe(0);
      const waiting = (await (await agent()).getMessages()) as Array<{
        role: string;
        parts: Array<{ type: string; state?: string }>;
      }>;
      expect(waiting.map((message) => message.role)).toEqual([
        "user",
        "assistant"
      ]);
      expect(
        waiting[1]?.parts.find((part) => part.type === "tool-client_action")
          ?.state
      ).toBe("input-available");

      // The client answers, and the reply goes on.
      ws.send(
        JSON.stringify({
          type: "cf_agent_tool_result",
          toolCallId: "tc-client",
          toolName: "client_action",
          output: { confirmed: true },
          autoContinue: true
        })
      );
      await vi.waitFor(
        async () => {
          expect(await (await agent()).lastAssistantTextForTest()).toContain(
            "Done after the client"
          );
        },
        { timeout: 15_000, interval: 50 }
      );
      ws.close();
      expect(exhausted).toEqual([]);
      expect(frames.some((frame) => frame.error)).toBe(false);
    } finally {
      unsubscribe();
    }
  }, 60_000);
});
