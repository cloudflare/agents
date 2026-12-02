import { env, exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { getAgentByName, getSubAgentByName } from "agents";
import { ThinkUpgradeChatTurnAgent } from "./agents/upgrade-chat-turn";

/**
 * Upgrade test for a released row (H11): a chat turn think@0.24.0 was
 * running when the upgrade came. Its run and stash are left as the release
 * wrote them; after a real restart the question is answered once, and
 * `onChatRecovery` is asked once, with what the turn had stashed. Public
 * behaviour only, so it runs on Think and on the harness-backed Think alike.
 */
/** What the test drives on the agent, at the root or in a sub-agent. */
type Upgraded = {
  leaveReleasedChatTurnForTest(as: "task" | "fiber"): Promise<void>;
  transcriptForTest(): Promise<string[]>;
  recoveriesForTest(): Promise<unknown[]>;
  leaveReleasedFinishedTurnForTest(as: "task" | "fiber"): Promise<void>;
  responsesForTest(): Promise<unknown[]>;
  resetIsolateForTest(): Promise<void>;
  leaveReleasedStreamingTurnForTest(as: "task" | "fiber"): Promise<void>;
  repliesForTest(): Promise<{ id: string; text: string }[]>;
};

const places = [
  {
    where: "at the root",
    async open(name: string) {
      return {
        agent: async () =>
          (await getAgentByName(
            env.ThinkUpgradeChatTurnAgent,
            name
          )) as unknown as Upgraded,
        path: `/agents/think-upgrade-chat-turn-agent/${name}`
      };
    }
  },
  {
    where: "in a sub-agent",
    async open(name: string) {
      return {
        agent: async () =>
          (await getSubAgentByName(
            (await getAgentByName(
              env.ThinkUpgradeChatTurnAgent,
              name
            )) as never,
            ThinkUpgradeChatTurnAgent,
            "kid"
          )) as unknown as Upgraded,
        path: `/agents/think-upgrade-chat-turn-agent/${name}/sub/think-upgrade-chat-turn-agent/kid`
      };
    }
  }
];

describe.each(places)(
  "Think upgraded over a chat turn a release left running, $where",
  ({ open }) => {
    it.each(["task", "fiber"] as const)(
      "answers the question once, hands onChatRecovery the stash, and ends the request its tab names (kept as a %s run)",
      async (as) => {
        const { agent, path } = await open(`chat-turn-${crypto.randomUUID()}`);
        // Ends the isolate itself, as the deploy does. A reset stub stays
        // broken: each call takes a new one.
        await (await agent()).leaveReleasedChatTurnForTest(as).catch(() => {});

        await vi.waitFor(
          async () => {
            expect(await (await agent()).transcriptForTest()).toEqual([
              "user: asked before the upgrade",
              "assistant: answered after the upgrade"
            ]);
          },
          { timeout: 10_000, interval: 100 }
        );
        expect(await (await agent()).recoveriesForTest()).toEqual([
          {
            recoveryData: { note: "stashed before the upgrade" },
            partialText: ""
          }
        ]);

        // The tab that sent the request comes back and names it: it is
        // told that request ended. (The class tells only a tab connected
        // while the turn recovers, so this part is the harness-backed
        // Think's.)

        const res = await exports.default.fetch(`http://example.com${path}`, {
          headers: { Upgrade: "websocket" }
        });
        expect(res.status).toBe(101);
        const ws = res.webSocket as WebSocket;
        ws.accept();
        const ended = new Promise<Record<string, unknown>>(
          (resolve, reject) => {
            const timer = setTimeout(
              () => reject(new Error("the request's end never came")),
              8000
            );
            ws.addEventListener("message", (event: MessageEvent) => {
              const frame = JSON.parse(event.data as string) as Record<
                string,
                unknown
              >;
              if (frame.type === "cf_agent_stream_resuming") {
                ws.send(
                  JSON.stringify({
                    type: "cf_agent_stream_resume_ack",
                    id: frame.id
                  })
                );
              }
              if (
                frame.type === "cf_agent_use_chat_response" &&
                frame.id === "req-open" &&
                frame.done === true
              ) {
                clearTimeout(timer);
                resolve(frame);
              }
            });
          }
        );
        ws.send(
          JSON.stringify({
            type: "cf_agent_stream_resume_request",
            requestIds: ["req-open"]
          })
        );
        expect((await ended).error).toBeUndefined();
        ws.close();
      },
      25_000
    );
  }
);

describe.each(places)(
  "Think upgraded over a turn a release had finished but for its response hook, $where",
  ({ open }) => {
    it.each(["task", "fiber"] as const)(
      "does not answer it again: the owed hook runs once, marked recovered (kept as a %s run)",
      async (as) => {
        const { agent } = await open(`done-turn-${crypto.randomUUID()}`);
        await (
          await agent()
        )
          .leaveReleasedFinishedTurnForTest(as)
          .catch(() => {});

        await vi.waitFor(
          async () => {
            expect(await (await agent()).responsesForTest()).toEqual([
              {
                requestId: "req-open",
                messageId: "a-done",
                continuation: false,
                recovered: true
              }
            ]);
          },
          { timeout: 10_000, interval: 100 }
        );
        // A second restart: nothing of the turn is left to take up, so the
        // reply stands as the release stored it and no hook runs again.
        await (await agent()).resetIsolateForTest().catch(() => {});
        expect(await (await agent()).transcriptForTest()).toEqual([
          "user: asked before the upgrade",
          "assistant: answered before the upgrade"
        ]);
        expect(await (await agent()).recoveriesForTest()).toEqual([]);
        expect(await (await agent()).responsesForTest()).toHaveLength(1);
      },
      25_000
    );
  }
);

describe("Think upgraded over a chat turn a release left running with questions queued behind it (F33)", () => {
  it("answers the latest question: the release's queue was in memory and is gone", async () => {
    const name = `chat-turn-queue-${crypto.randomUUID()}`;
    const agent = () =>
      getAgentByName(
        env.ThinkUpgradeChatTurnAgent,
        name
      ) as unknown as Promise<{
        leaveReleasedChatTurnForTest(
          as: "task",
          finished: boolean,
          queued: number
        ): Promise<void>;
        transcriptForTest(): Promise<string[]>;
      }>;
    await (
      await agent()
    )
      .leaveReleasedChatTurnForTest("task", false, 4)
      .catch(() => {});

    await vi.waitFor(
      async () => {
        expect(await (await agent()).transcriptForTest()).toEqual([
          "user: asked before the upgrade",
          "user: queued 1",
          "user: queued 2",
          "user: queued 3",
          "user: queued 4",
          "assistant: answered after the upgrade"
        ]);
      },
      { timeout: 10_000, interval: 100 }
    );
  }, 20_000);
});

// The harness-backed Think's (the lead's ruling): the class ends the tab's
// request aborted and continues under a new id.
describe.each(places)(
  "Think upgraded over a reply a release was streaming, $where",
  ({ open }) => {
    it.each(["task", "fiber"] as const)(
      "keeps what was streamed and continues it under the same request (kept as a %s run)",
      async (as) => {
        const { agent } = await open(`streaming-${crypto.randomUUID()}`);
        const reach = async () =>
          (await agent()) as unknown as Upgraded & {
            leaveReleasedStreamingTurnForTest(
              as: "task" | "fiber",
              streamed: string
            ): Promise<void>;
            promptsForTest(): Promise<string[][]>;
          };
        // Text no second call could produce again: what is kept must be
        // the release's own.
        const streamed = `the release said ${crypto.randomUUID()}; `;
        await (
          await reach()
        )
          .leaveReleasedStreamingTurnForTest(as, streamed)
          .catch(() => {});

        // One reply, under the id the release streamed it with: what the
        // tab was shown, then what the model added after the upgrade.
        await vi.waitFor(
          async () => {
            expect(await (await reach()).repliesForTest()).toEqual([
              { id: "a-partial", text: `${streamed}answered after the upgrade` }
            ]);
          },
          { timeout: 10_000, interval: 100 }
        );
        // The app is told what was streamed.
        expect(await (await reach()).recoveriesForTest()).toEqual([
          {
            recoveryData: { note: "stashed before the upgrade" },
            partialText: streamed
          }
        ]);
        // One end, under the request the release's tab asked with: the
        // response hook is called once, for that request and that reply.
        expect(await (await reach()).responsesForTest()).toEqual([
          expect.objectContaining({
            requestId: "req-open",
            messageId: "a-partial"
          })
        ]);
        // The model is asked once, with the kept partial and then the
        // user message asking it to continue.
        const prompts = await (await reach()).promptsForTest();
        expect(prompts).toHaveLength(1);
        expect(prompts[0].slice(-3)).toEqual([
          "user: asked before the upgrade",
          `assistant: ${streamed}`,
          "user: Continue your previous response from exactly where it left off. Do not repeat any of it."
        ]);
      },
      25_000
    );

    it("answers the question again, without what was streamed, when onChatRecovery says persist: false", async () => {
      const { agent } = await open(`streaming-again-${crypto.randomUUID()}`);
      const reach = async () =>
        (await agent()) as unknown as Upgraded & {
          leaveReleasedStreamingTurnForTest(
            as: "task" | "fiber",
            streamed: string
          ): Promise<void>;
          recoverWithForTest(options: { persist?: boolean }): Promise<void>;
          promptsForTest(): Promise<string[][]>;
          askAndWaitForTest(text: string): Promise<string>;
        };
      await (await reach()).recoverWithForTest({ persist: false });
      await (
        await reach()
      )
        .leaveReleasedStreamingTurnForTest("task", "half a reply; ")
        .catch(() => {});

      // A later question runs after the carried turn: by its end the first
      // question has its own answer, with nothing of the dropped partial.
      await (await reach()).askAndWaitForTest("a new question");
      const replies = (await (await reach()).repliesForTest()) as Array<{
        text: string;
      }>;
      expect(replies.map((reply) => reply.text)).toEqual([
        "answered after the upgrade",
        "answered after the upgrade"
      ]);
      // The first question was asked again from the start: its request
      // ends in the user's message, not in a partial to continue.
      const prompts = await (await reach()).promptsForTest();
      expect(prompts).toHaveLength(2);
      expect(prompts[0].at(-1)).toBe("user: asked before the upgrade");
      expect(prompts.flat().join("\n")).not.toContain("half a reply");
    }, 25_000);

    it("drops what was streamed when onChatRecovery says persist: false and does not continue", async () => {
      const { agent } = await open(`streaming-dropped-${crypto.randomUUID()}`);
      const reach = async () =>
        (await agent()) as unknown as Upgraded & {
          leaveReleasedStreamingTurnForTest(
            as: "task" | "fiber",
            streamed: string
          ): Promise<void>;
          recoverWithForTest(options: {
            persist?: boolean;
            continue?: boolean;
          }): Promise<void>;
          promptsForTest(): Promise<string[][]>;
          askAndWaitForTest(text: string): Promise<string>;
        };
      await (
        await reach()
      ).recoverWithForTest({
        persist: false,
        continue: false
      });
      await (
        await reach()
      )
        .leaveReleasedStreamingTurnForTest("task", "half a reply; ")
        .catch(() => {});

      // A later question is answered after the carried turn has ended:
      // the app was asked, and what the release streamed is not kept.
      await (await reach()).askAndWaitForTest("a new question");
      expect(await (await reach()).recoveriesForTest()).toEqual([
        expect.objectContaining({ partialText: "half a reply; " })
      ]);
      const replies = (await (await reach()).repliesForTest()) as Array<{
        text: string;
      }>;
      expect(replies).toHaveLength(1);
      expect(replies[0].text).not.toContain("half a reply");
      // The model was asked the new question only, without the partial.
      const prompts = await (await reach()).promptsForTest();
      expect(prompts).toHaveLength(1);
      expect(prompts[0].join("\n")).not.toContain("half a reply");
    }, 25_000);
  }
);

// The harness-backed Think's: on the class the task seed's barrier (a
// question asked after the reset) does not end.
describe.each(places)(
  "Think upgraded over a finished turn whose owed response hook is slow, $where",
  ({ open }) => {
    it("runs the hook once: the start that finds its key while the hook is still running does not run it again (kept as a fiber run)", async () => {
      const { agent } = await open(`slow-hook-${crypto.randomUUID()}`);
      const reach = async () =>
        (await agent()) as unknown as Upgraded & {
          holdNextHookForTest(): Promise<void>;
          hookHeldForTest(): Promise<boolean>;
          releaseHookForTest(): Promise<void>;
          askAndWaitForTest(text: string): Promise<string>;
        };
      await (await reach()).holdNextHookForTest();
      await (
        await reach()
      )
        .leaveReleasedFinishedTurnForTest("fiber")
        .catch(() => {});
      // The owed hook is running, and stays open. The start waits up to
      // ten seconds for a fiber's recovery before it goes on without it,
      // so the agent answers only after that.
      await vi.waitFor(
        async () => expect(await (await reach()).hookHeldForTest()).toBe(true),
        { timeout: 25_000, interval: 100 }
      );
      // The barrier: a question asked now is answered only once the start
      // that found the hook's key has run to its end.
      expect(await (await reach()).askAndWaitForTest("and then?")).toBe(
        "completed"
      );
      expect(await (await reach()).responsesForTest()).toEqual([
        {
          requestId: "req-open",
          messageId: "a-done",
          continuation: false,
          recovered: true
        },
        expect.objectContaining({ recovered: false })
      ]);
      await (await reach()).releaseHookForTest();
      // After a restart nothing of the turn is left: no hook runs again,
      // and the turn is not answered again.
      await (await reach()).resetIsolateForTest().catch(() => {});
      expect(await (await reach()).askAndWaitForTest("and after that?")).toBe(
        "completed"
      );
      const responses = await (await reach()).responsesForTest();
      expect(
        responses.filter(
          (response) =>
            (response as { requestId: string }).requestId === "req-open"
        )
      ).toHaveLength(1);
      expect((await (await reach()).transcriptForTest()).slice(0, 2)).toEqual([
        "user: asked before the upgrade",
        "assistant: answered before the upgrade"
      ]);
      expect(await (await reach()).recoveriesForTest()).toEqual([]);
    }, 60_000);
  }
);

describe.each(places)(
  "Think upgraded over a finished turn, reset while its owed response hook runs, $where",
  ({ open }) => {
    it.each(["task", "fiber"] as const)(
      "does not answer the turn again after the reset (kept as a %s run)",
      async (as) => {
        const { agent } = await open(`hook-reset-${crypto.randomUUID()}`);
        const reach = async () =>
          (await agent()) as unknown as Upgraded & {
            dieInNextHookForTest(): Promise<void>;
            askAndWaitForTest(text: string): Promise<string>;
          };
        await (await reach()).dieInNextHookForTest();
        await (
          await reach()
        )
          .leaveReleasedFinishedTurnForTest(as)
          .catch(() => {});
        // The hook started, and its isolate ended under it.
        await vi.waitFor(
          async () => {
            const seen = await (
              await reach()
            )
              .responsesForTest()
              .catch(() => []);
            expect(seen.length).toBeGreaterThan(0);
          },
          { timeout: 10_000, interval: 100 }
        );
        // The barrier: a question asked after the reset has been answered,
        // so a turn carried at that start has had its turn.
        await vi.waitFor(
          async () => {
            expect(await (await reach()).askAndWaitForTest("and then?")).toBe(
              "completed"
            );
          },
          { timeout: 15_000, interval: 200 }
        );
        const transcript = await (await reach()).transcriptForTest();
        expect(transcript.slice(0, 2)).toEqual([
          "user: asked before the upgrade",
          "assistant: answered before the upgrade"
        ]);
        expect(await (await reach()).recoveriesForTest()).toEqual([]);
      },
      40_000
    );
  }
);

describe("Think upgraded over a chat turn a release left running", () => {
  it("answers the question once, and hands onChatRecovery what the turn stashed", async () => {
    const name = `chat-turn-${crypto.randomUUID()}`;
    // A reset stub stays broken: each call takes a new one.
    const agent = () => getAgentByName(env.ThinkUpgradeChatTurnAgent, name);
    // Ends the isolate itself, as the deploy does.
    await (await agent()).leaveReleasedChatTurnForTest().catch(() => {});

    await vi.waitFor(
      async () => {
        expect(await (await agent()).transcriptForTest()).toEqual([
          "user: asked before the upgrade",
          "assistant: answered after the upgrade"
        ]);
      },
      { timeout: 10_000, interval: 100 }
    );
    expect(await (await agent()).recoveriesForTest()).toEqual([
      {
        recoveryData: { note: "stashed before the upgrade" },
        partialText: ""
      }
    ]);
    expect(await (await agent()).snapshotLeftForTest()).toBe(false);
  }, 20_000);
});

describe.each(places)(
  "Think upgraded over a conversation a release answered through a tool, $where",
  ({ open }) => {
    type Shaped = {
      leaveReleasedToolTranscriptForTest(answered: boolean): Promise<void>;
      storedShapeForTest(): Promise<
        { id: string; role: string; parts: string[] }[]
      >;
      askAndWaitForTest(text: string): Promise<string>;
      promptsForTest(): Promise<string[][]>;
      compactForTest(): Promise<unknown>;
      toolOutputsForTest(): Promise<Record<string, unknown>>;
    };

    it("keeps the release's two-message reply as stored, and answers and compacts over it", async () => {
      const { agent } = await open(`two-messages-${crypto.randomUUID()}`);
      const reach = async () => (await agent()) as unknown as Shaped;
      await (
        await reach()
      )
        .leaveReleasedToolTranscriptForTest(true)
        .catch(() => {});

      // The release stored the tool's reply and its continuation as two
      // assistant messages: both are there, as they were.
      const released = [
        { id: "u-tool", role: "user", parts: ["text"] },
        {
          id: "a-call",
          role: "assistant",
          parts: ["step-start", "tool-pick:output-available"]
        },
        {
          id: "a-continued",
          role: "assistant",
          parts: ["step-start", "text:done"]
        }
      ];
      expect(await (await reach()).storedShapeForTest()).toEqual(released);
      // With the result the release recorded.
      expect(await (await reach()).toolOutputsForTest()).toEqual({
        "tc-pick": { picked: 42 }
      });

      // A new question is answered with both in its request, in order.
      await (await reach()).askAndWaitForTest("and one more?");
      const [prompt] = await (await reach()).promptsForTest();
      const asked = prompt.join("\n");
      expect(asked.indexOf("pick a number")).toBeLessThan(
        asked.indexOf("the release said 42")
      );
      expect(asked.indexOf("the release said 42")).toBeLessThan(
        asked.indexOf("and one more?")
      );
      const after = await (await reach()).storedShapeForTest();
      expect(after.slice(0, 3)).toEqual(released);
      expect(after).toHaveLength(5);

      // Compacting takes the two-message reply into its summary: what is
      // left to read is the summary's range replaced and the newest reply.
      await (await reach()).compactForTest();
      const compacted = await (await reach()).storedShapeForTest();
      expect(compacted.length).toBeLessThan(after.length);
      expect(compacted.at(-1)?.id).toBe(after.at(-1)?.id);
    }, 25_000);

    // The class stores the continuation as a second assistant message.
    it("puts the answer of a tool call a release left waiting, and its continuation, into the one reply", async () => {
      const { agent, path } = await open(`pending-tool-${crypto.randomUUID()}`);
      const reach = async () => (await agent()) as unknown as Shaped;
      await (
        await reach()
      )
        .leaveReleasedToolTranscriptForTest(false)
        .catch(() => {});

      const res = await exports.default.fetch(`http://example.com${path}`, {
        headers: { Upgrade: "websocket" }
      });
      const ws = res.webSocket;
      if (!ws) throw new Error("no socket");
      ws.accept();
      const ended = new Promise<void>((resolve) => {
        ws.addEventListener("message", (event) => {
          const frame = JSON.parse(String(event.data)) as {
            type?: string;
            done?: boolean;
          };
          if (frame.type === "cf_agent_use_chat_response" && frame.done) {
            resolve();
          }
        });
      });
      // The tab answers the call the release left waiting.
      ws.send(
        JSON.stringify({
          type: "cf_agent_tool_result",
          toolCallId: "tc-pick",
          toolName: "pick",
          output: { picked: 7 },
          autoContinue: true
        })
      );
      await ended;
      ws.close();

      // One reply: the call with its answer, once, then the continuation.
      // No second assistant message, no part twice, none lost.
      expect(await (await reach()).storedShapeForTest()).toEqual([
        { id: "u-tool", role: "user", parts: ["text"] },
        {
          id: "a-call",
          role: "assistant",
          parts: [
            "step-start",
            "tool-pick:output-available",
            "step-start",
            "text:done"
          ]
        }
      ]);
      // The stored answer is the one the tab gave.
      expect(await (await reach()).toolOutputsForTest()).toEqual({
        "tc-pick": { picked: 7 }
      });
      // The model was asked once, after the answer.
      expect(await (await reach()).promptsForTest()).toHaveLength(1);
    }, 25_000);
  }
);
