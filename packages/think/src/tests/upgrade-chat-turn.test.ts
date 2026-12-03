import { env, exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { getAgentByName, getSubAgentByName } from "agents";
import { ThinkUpgradeChatTurnAgent } from "./agents/upgrade-chat-turn";

/**
 * Upgrade test for a released row (H11): a chat turn think@0.24.0 was
 * running when the upgrade came. Its run and stash are left as the release
 * wrote them; after a real restart the question is answered once, and
 * `onChatRecovery` is asked once, with what the turn had stashed. Public
 * behaviour only.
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

describe.each(places)(
  "Think upgraded over a reply a release was streaming with submissions queued behind it (U29-1), $where",
  ({ open }) => {
    it.each([
      ["task", false],
      ["fiber", false],
      // The first submission claimed by the release, still waiting its turn.
      ["task", true],
      // The turn still in the release's own fiber table (0.24.0 in a
      // sub-agent), which this version carries after its start.
      ["release-fiber", false]
    ] as const)(
      "continues the cut reply first, then runs the submissions in their order (kept as a %s run; first one claimed: %s)",
      async (as, claimed) => {
        const { agent } = await open(`cut-first-${crypto.randomUUID()}`);
        const reach = async () =>
          (await agent()) as unknown as Upgraded & {
            leaveReleasedStreamingTurnWithQueuedSubmissionsForTest(
              as: "task" | "fiber" | "release-fiber",
              streamed: string,
              firstClaimed: boolean
            ): Promise<void>;
          };
        const streamed = `the release said ${crypto.randomUUID()}; `;
        await (
          await reach()
        )
          .leaveReleasedStreamingTurnWithQueuedSubmissionsForTest(
            as,
            streamed,
            claimed
          )
          .catch(() => {});

        await vi.waitFor(
          async () => {
            expect(await (await reach()).transcriptForTest()).toEqual([
              "user: asked before the upgrade",
              `assistant: ${streamed}answered after the upgrade`,
              "user: submitted 1",
              "assistant: answered after the upgrade",
              "user: submitted 2",
              "assistant: answered after the upgrade"
            ]);
          },
          { timeout: 10_000, interval: 100 }
        );
        // The cut request's hook is the first, for the reply it continued.
        expect((await (await reach()).responsesForTest())[0]).toMatchObject({
          requestId: "req-open",
          messageId: "a-partial",
          continuation: true
        });
      },
      25_000
    );
  }
);

describe.each(places)(
  "Think upgraded over a reply a release had finished, its hook owed, with submissions queued behind it, $where",
  ({ open }) => {
    it.each([
      ["task", false],
      ["fiber", false],
      ["release-fiber", false],
      // The submissions are only history: the lane is idle after the start.
      ["task", true],
      ["fiber", true],
      ["release-fiber", true]
    ] as const)(
      "does not reopen the finished reply: its hook runs once and only the submissions call the model (kept as a %s run; submissions already settled: %s)",
      async (as, settled) => {
        const { agent } = await open(`finished-first-${crypto.randomUUID()}`);
        const reach = async () =>
          (await agent()) as unknown as Upgraded & {
            leaveReleasedStreamingTurnWithQueuedSubmissionsForTest(
              as: "task" | "fiber" | "release-fiber",
              streamed: string,
              firstClaimed: boolean,
              finished: boolean,
              settled: boolean
            ): Promise<void>;
            promptsForTest(): Promise<string[][]>;
            askAndWaitForTest(text: string): Promise<string>;
          };
        await (
          await reach()
        )
          .leaveReleasedStreamingTurnWithQueuedSubmissionsForTest(
            as,
            "",
            false,
            true,
            settled
          )
          .catch(() => {});

        const expected = settled
          ? [
              "user: asked before the upgrade",
              "assistant: answered before the upgrade"
            ]
          : [
              "user: asked before the upgrade",
              "assistant: answered before the upgrade",
              "user: submitted 1",
              "assistant: answered after the upgrade",
              "user: submitted 2",
              "assistant: answered after the upgrade"
            ];
        // The barrier: the owed hook has run, and the queue with it.
        await vi.waitFor(
          async () => {
            expect(
              (await (await reach()).responsesForTest()).length
            ).toBeGreaterThan(settled ? 0 : 2);
            expect(await (await reach()).transcriptForTest()).toEqual(expected);
          },
          { timeout: 10_000, interval: 100 }
        );
        // A second restart, then a turn sent after it: by its end anything
        // a start had to take up (the release's fiber) was taken up.
        await (await reach()).resetIsolateForTest().catch(() => {});
        expect(await (await reach()).askAndWaitForTest("and after")).toBe(
          "completed"
        );
        // The finished reply stands, and the model was called only for the
        // submissions and the turn just sent.
        expect(
          (await (await reach()).transcriptForTest()).slice(0, expected.length)
        ).toEqual(expected);
        expect(await (await reach()).promptsForTest()).toHaveLength(
          settled ? 1 : 3
        );
        expect(
          (await (await reach()).responsesForTest()).filter(
            (seen) => (seen as { requestId?: string }).requestId === "req-open"
          )
        ).toEqual([
          expect.objectContaining({ messageId: "a-done", recovered: true })
        ]);
      },
      30_000
    );
  }
);

describe.each(places)(
  "Think upgraded over a request a release was waiting to retry (UPG-BO-1), $where",
  ({ open }) => {
    it("answers it once the release's retry comes due, under the request its tab named", async () => {
      const { agent } = await open(`backoff-${crypto.randomUUID()}`);
      const reach = async () =>
        (await agent()) as unknown as Upgraded & {
          leaveReleasedBackoffForTest(): Promise<void>;
        };
      await (await reach()).leaveReleasedBackoffForTest().catch(() => {});

      await vi.waitFor(
        async () => {
          expect(await (await reach()).transcriptForTest()).toEqual([
            "user: asked before the upgrade",
            "assistant: answered after the upgrade"
          ]);
        },
        { timeout: 10_000, interval: 100 }
      );
      // The app's hook hears the end, for the request the tab asked with.
      await vi.waitFor(async () => {
        expect(await (await reach()).responsesForTest()).toEqual([
          expect.objectContaining({ requestId: "req-open" })
        ]);
      });
    }, 25_000);
  }
);

describe("Think rolled forward over a submission it holds open that the release had taken up", () => {
  const reach = (name: string) => async () =>
    (await getAgentByName(
      env.ThinkUpgradeChatTurnAgent,
      name
    )) as unknown as Upgraded & {
      leaveOpenSubmissionTheReleaseWasStreamingForTest(
        streamed: string,
        shape:
          | "streaming"
          | "finished"
          | "finished-workflow"
          | "queue"
          | "behind-a-cut-reply",
        turn?: "task" | "fiber"
      ): Promise<void>;
      workflowEventsForTest(): Promise<unknown[]>;
      jobIdsForTest(): Promise<string[]>;
      releasedRowForTest(
        id: string
      ): Promise<{ status: string; request_id: string | null } | null>;
      recoverWithForTest(options: { continue?: boolean }): Promise<void>;
      recoveriesForTest(): Promise<unknown[]>;
      heldForTest(): Promise<string>;
      inspectForTest(id: string): Promise<{ status: string } | null>;
      promptsForTest(): Promise<string[][]>;
      statusesForTest(): Promise<string[]>;
      askAndWaitForTest(text: string): Promise<string>;
    };

  it.each(["streaming", "queue"] as const)(
    "keeps what the release streamed and answers the submission once, in its place (%s)",
    async (shape) => {
      const agent = reach(`streamed-held-${crypto.randomUUID()}`);
      const streamed = `the release said ${crypto.randomUUID()}; `;
      await (
        await agent()
      )
        .leaveOpenSubmissionTheReleaseWasStreamingForTest(streamed, shape)
        .catch(() => {});
      const held = await (await agent()).heldForTest();
      await vi.waitFor(
        async () => {
          expect(await (await agent()).inspectForTest(held)).toMatchObject({
            status: "completed"
          });
        },
        { timeout: 10_000, interval: 100 }
      );
      // The release's row never says running with its turn gone, which the
      // release would end as an error at another rollback: it says the
      // submission's end.
      expect(await (await agent()).releasedRowForTest(held)).toMatchObject({
        status: "completed",
        request_id: null
      });
      // The item the release was running it from is gone: this version
      // runs the submission itself.
      expect(await (await agent()).jobIdsForTest()).not.toContain(
        `submission:${held}`
      );
      // The barrier: a submission sent after it has run.
      expect(await (await agent()).askAndWaitForTest("and after")).toBe(
        "completed"
      );
      const transcript = await (await agent()).transcriptForTest();
      // What the user saw the release write is kept, and the submission
      // is answered once, right after it: nothing queued behind it here
      // runs first.
      expect(transcript.slice(0, 3)).toEqual([
        "user: asked before the upgrade",
        `assistant: ${streamed}`,
        "assistant: answered after the upgrade"
      ]);
      if (shape === "queue") {
        expect(transcript.slice(3, 5)).toEqual([
          "user: queued behind it",
          "assistant: answered after the upgrade"
        ]);
      }
      expect(
        (await (await agent()).statusesForTest()).filter(
          (seen) => seen === `${held}:completed`
        )
      ).toHaveLength(1);
    },
    30_000
  );

  it.each(["task", "fiber"] as const)(
    "asks onChatRecovery, with what the release streamed, before it answers (the release's turn a %s)",
    async (turn) => {
      const agent = reach(`streamed-asked-${crypto.randomUUID()}`);
      const streamed = `the release said ${crypto.randomUUID()}; `;
      await (await agent()).recoverWithForTest({ continue: false });
      await (
        await agent()
      )
        .leaveOpenSubmissionTheReleaseWasStreamingForTest(
          streamed,
          "streaming",
          turn
        )
        .catch(() => {});
      const held = await (await agent()).heldForTest();
      // The barrier: a submission sent after it has run.
      expect(await (await agent()).askAndWaitForTest("and after")).toBe(
        "completed"
      );
      // The app said not to go on: it was asked with the release's text,
      // and the model was asked the later question only.
      // and with what the release's turn had stashed for its recovery.
      expect(await (await agent()).recoveriesForTest()).toEqual([
        {
          partialText: streamed,
          recoveryData: { note: "stashed before the upgrade" }
        }
      ]);
      const prompts = await (await agent()).promptsForTest();
      expect(prompts).toHaveLength(1);
      expect(prompts[0].at(-1)).toBe("user: and after");
      expect((await (await agent()).inspectForTest(held))?.status).not.toBe(
        "pending"
      );
      expect((await (await agent()).transcriptForTest()).slice(0, 2)).toEqual([
        "user: asked before the upgrade",
        `assistant: ${streamed}`
      ]);
    },
    30_000
  );

  it("goes on with the exchange the release left, not with a turn of its own that the rollback cut before it", async () => {
    // Two cut turns are due at the roll-forward: this version's own (cut
    // by the rollback, nothing of its reply stored) and, after it, one the
    // release began during the rollback. The release stored its question
    // under the same one. The latest exchange goes on; this version's own
    // turn is not taken up again, which would put its reply beside the
    // release's exchange and take that out of the transcript.
    const name = `two-cut-turns-${crypto.randomUUID()}`;
    const reachIt = async () =>
      (await getAgentByName(
        env.ThinkUpgradeChatTurnAgent,
        name
      )) as unknown as {
        leaveOwnCutTurnThenReleasedTurnForTest(streamed: string): Promise<void>;
        recoveriesForTest(): Promise<unknown[]>;
        transcriptForTest(): Promise<string[]>;
        statusesForTest(): Promise<string[]>;
        inspectForTest(id: string): Promise<{ status: string } | null>;
        askAndWaitForTest(text: string): Promise<string>;
      };
    await (
      await reachIt()
    )
      .leaveOwnCutTurnThenReleasedTurnForTest("the release said; ")
      .catch(() => {});
    // The barrier: a question sent after both have had their turn.
    expect(await (await reachIt()).askAndWaitForTest("and after")).toBe(
      "completed"
    );
    // The app was asked about the release's turn only.
    expect(await (await reachIt()).recoveriesForTest()).toEqual([
      {
        partialText: "the release said; ",
        recoveryData: { note: "stashed before the upgrade" }
      }
    ]);
    // One conversation: this version's question stays unanswered, as the
    // user last saw it on the release, and the release's reply goes on.
    expect((await (await reachIt()).transcriptForTest()).slice(0, 3)).toEqual([
      "user: asked of this version",
      "user: asked before the upgrade",
      "assistant: the release said; answered after the upgrade"
    ]);
    // Its own turn ended, once, as not continued.
    expect(await (await reachIt()).inspectForTest("s-own")).toMatchObject({
      status: "error"
    });
    expect(
      (await (await reachIt()).statusesForTest()).filter((seen) =>
        ["s-own:error", "s-own:completed", "s-own:aborted"].includes(seen)
      )
    ).toEqual(["s-own:error"]);
  }, 40_000);

  it.each([0, 120])(
    "keeps an exchange the release finished during the rollback, and does not take up the turn the rollback cut before it (%i notes stored after it)",
    async (notes) => {
      const name = `own-cut-answered-${crypto.randomUUID()}`;
      const reachIt = async () =>
        (await getAgentByName(
          env.ThinkUpgradeChatTurnAgent,
          name
        )) as unknown as {
          leaveOwnCutTurnThenAnAnsweredExchangeForTest(
            notes: number
          ): Promise<void>;
          recoveriesForTest(): Promise<unknown[]>;
          transcriptForTest(): Promise<string[]>;
          inspectForTest(id: string): Promise<{ status: string } | null>;
          askAndWaitForTest(text: string): Promise<string>;
        };
      await (
        await reachIt()
      )
        .leaveOwnCutTurnThenAnAnsweredExchangeForTest(notes)
        .catch(() => {});
      // The barrier: a question sent after the start has dealt with the turn.
      expect(await (await reachIt()).askAndWaitForTest("and after")).toBe(
        "completed"
      );
      expect(await (await reachIt()).inspectForTest("s-own")).toMatchObject({
        status: "error"
      });
      expect(await (await reachIt()).recoveriesForTest()).toEqual([]);
      // What the user asked and saw on the release is still the transcript.
      expect((await (await reachIt()).transcriptForTest()).slice(0, 3)).toEqual(
        [
          "user: asked of this version",
          "user: asked on the release",
          "assistant: answered on the release"
        ]
      );
      // And every note stored after it is still there.
      expect(
        (await (await reachIt()).transcriptForTest()).filter((line) =>
          line.startsWith("system: note ")
        )
      ).toHaveLength(notes);
    },
    40_000
  );

  it("keeps a question the release stored for a submission it then stopped, and does not take up the turn cut before it", async () => {
    const name = `own-cut-stopped-${crypto.randomUUID()}`;
    const reachIt = async () =>
      (await getAgentByName(
        env.ThinkUpgradeChatTurnAgent,
        name
      )) as unknown as {
        leaveOwnCutTurnThenAStoppedSubmissionForTest(): Promise<void>;
        recoveriesForTest(): Promise<unknown[]>;
        transcriptForTest(): Promise<string[]>;
        inspectForTest(id: string): Promise<{ status: string } | null>;
        askAndWaitForTest(text: string): Promise<string>;
      };
    await (
      await reachIt()
    )
      .leaveOwnCutTurnThenAStoppedSubmissionForTest()
      .catch(() => {});
    expect(await (await reachIt()).askAndWaitForTest("and after")).toBe(
      "completed"
    );
    expect(await (await reachIt()).inspectForTest("s-own")).toMatchObject({
      status: "error"
    });
    expect(await (await reachIt()).recoveriesForTest()).toEqual([]);
    // The newer question is still in the conversation, after the older.
    expect((await (await reachIt()).transcriptForTest()).slice(0, 2)).toEqual([
      "user: asked of this version",
      "user: asked on the release, then stopped"
    ]);
  }, 40_000);

  it("still recovers its own cut turn after a rollback when only the app stored a message after its question", async () => {
    // What moves the conversation on is the user's next question. A
    // message the app itself stored during the turn does not.
    const name = `own-cut-app-note-${crypto.randomUUID()}`;
    const reachIt = async () =>
      (await getAgentByName(
        env.ThinkUpgradeChatTurnAgent,
        name
      )) as unknown as {
        leaveOwnCutTurnWithAnAppMessageForTest(): Promise<void>;
        recoveriesForTest(): Promise<unknown[]>;
        inspectForTest(id: string): Promise<{ status: string } | null>;
      };
    await (
      await reachIt()
    )
      .leaveOwnCutTurnWithAnAppMessageForTest()
      .catch(() => {});
    await vi.waitFor(
      async () => {
        expect(await (await reachIt()).inspectForTest("s-own")).toMatchObject({
          status: "completed"
        });
      },
      { timeout: 10_000, interval: 100 }
    );
    expect(await (await reachIt()).recoveriesForTest()).toHaveLength(1);
  }, 30_000);

  it("says in the release's row that it holds a submission the release was streaming, as soon as it has carried it", async () => {
    // The carry takes the release's stream and turn over at the start,
    // before the submission is attempted (here it waits behind another
    // turn). A rollback in that window must not find a row that says
    // running with nothing left to recover it from: the release would end
    // it as interrupted. It finds the status it leaves alone.
    const name = `carried-at-import-${crypto.randomUUID()}`;
    const reachIt = async () =>
      (await getAgentByName(
        env.ThinkUpgradeChatTurnAgent,
        name
      )) as unknown as {
        leaveReleasedStreamingSubmissionBehindOwnTurnForTest(): Promise<void>;
        hangStartedForTest(): Promise<boolean>;
        releasedRowForTest(id: string): Promise<{ status: string } | null>;
        inspectForTest(id: string): Promise<{ status: string } | null>;
      };
    await (
      await reachIt()
    )
      .leaveReleasedStreamingSubmissionBehindOwnTurnForTest()
      .catch(() => {});
    // The turn ahead of it is being recovered, and does not end.
    await vi.waitFor(
      async () =>
        expect(await (await reachIt()).hangStartedForTest()).toBe(true),
      { timeout: 10_000, interval: 50 }
    );
    // Carried and held here behind that turn: open, not yet answered.
    expect(["pending", "running"]).toContain(
      (await (await reachIt()).inspectForTest("s-streaming"))?.status
    );
    expect(await (await reachIt()).releasedRowForTest("s-streaming")).toEqual({
      status: "carried",
      request_id: null
    });
  }, 30_000);

  it("keeps a submission it is running out of the release's hands, and answers it once after a rollback in the middle of the run", async () => {
    const name = `running-here-${crypto.randomUUID()}`;
    const reachIt = async () =>
      (await getAgentByName(
        env.ThinkUpgradeChatTurnAgent,
        name
      )) as unknown as {
        leaveSubmissionRunningHereForTest(): Promise<void>;
        duringForTest(): Promise<string | null>;
        inspectForTest(id: string): Promise<{ status: string } | null>;
        releasedRowForTest(id: string): Promise<{ status: string } | null>;
        statusesForTest(): Promise<string[]>;
        promptsForTest(): Promise<string[][]>;
      };
    // While it runs here the release's row is under a status the release
    // neither runs (pending) nor ends as interrupted (running).
    await (await reachIt()).leaveSubmissionRunningHereForTest().catch(() => {});
    expect(await (await reachIt()).duringForTest()).toBe("carried");
    const held = "s-running-here";
    await vi.waitFor(
      async () => {
        expect(await (await reachIt()).inspectForTest(held)).toMatchObject({
          status: "completed"
        });
      },
      { timeout: 10_000, interval: 100 }
    );
    // Its own run was taken up again: answered once, and the release's row
    // has its end.
    expect(await (await reachIt()).releasedRowForTest(held)).toMatchObject({
      status: "completed"
    });
    const statuses = await (await reachIt()).statusesForTest();
    expect(
      statuses.filter((seen) => seen === `${held}:completed`)
    ).toHaveLength(1);
    expect(statuses).not.toContain(`${held}:aborted`);
    expect(statuses).not.toContain(`${held}:error`);
    expect(await (await reachIt()).promptsForTest()).toHaveLength(1);
  }, 30_000);

  it("drops what the release's turn had stashed when the release ended the submission during another rollback", async () => {
    const reachIt = async () =>
      (await getAgentByName(
        env.ThinkUpgradeChatTurnAgent,
        name
      )) as unknown as {
        leaveStashedSubmissionTheReleaseEndedForTest(): Promise<void>;
        heldForTest(): Promise<string>;
        inspectForTest(id: string): Promise<{ status: string } | null>;
        stashKeptForTest(id: string): Promise<boolean>;
        promptsForTest(): Promise<string[][]>;
      };
    const name = `stash-ended-${crypto.randomUUID()}`;
    await (
      await reachIt()
    )
      .leaveStashedSubmissionTheReleaseEndedForTest()
      .catch(() => {});
    const held = await (await reachIt()).heldForTest();
    await vi.waitFor(
      async () => {
        expect(await (await reachIt()).inspectForTest(held)).toMatchObject({
          status: "completed"
        });
      },
      { timeout: 10_000, interval: 100 }
    );
    expect(await (await reachIt()).stashKeptForTest(held)).toBe(false);
    // It ended as the release ended it: the model was not asked for it.
    expect(
      (await (await reachIt()).promptsForTest()).flat().join("\n")
    ).not.toContain("u-waits");
  }, 30_000);

  it("drops what the release's turn had stashed when the submission is cancelled before its turn", async () => {
    const agent = (await getAgentByName(
      env.ThinkUpgradeChatTurnAgent,
      `stash-cancelled-${crypto.randomUUID()}`
    )) as unknown as { stashKeptAfterCancelForTest(): Promise<boolean> };
    expect(await agent.stashKeptAfterCancelForTest()).toBe(false);
  }, 30_000);

  it("gives a waiting workflow the structured answer the release had kept", async () => {
    const agent = reach(`finished-answer-${crypto.randomUUID()}`);
    await (
      await agent()
    )
      .leaveOpenSubmissionTheReleaseWasStreamingForTest("", "finished-workflow")
      .catch(() => {});
    const held = await (await agent()).heldForTest();
    await vi.waitFor(
      async () => {
        expect(await (await agent()).workflowEventsForTest()).toEqual([
          {
            type: "draft-done",
            payload: {
              submissionId: held,
              status: "completed",
              output: { draft: "the release's answer" }
            }
          }
        ]);
      },
      { timeout: 10_000, interval: 100 }
    );
    expect(await (await agent()).promptsForTest()).toHaveLength(0);
  }, 30_000);

  it("takes the release's finished reply as the submission's, reports its end once, and asks the model nothing", async () => {
    const agent = reach(`finished-held-${crypto.randomUUID()}`);
    await (
      await agent()
    )
      .leaveOpenSubmissionTheReleaseWasStreamingForTest("", "finished")
      .catch(() => {});
    const held = await (await agent()).heldForTest();
    await vi.waitFor(
      async () => {
        expect(await (await agent()).inspectForTest(held)).toMatchObject({
          status: "completed"
        });
        // Whoever waits for the submission's end (a workflow) hears it.
        expect(await (await agent()).statusesForTest()).toContain(
          `${held}:completed`
        );
      },
      { timeout: 10_000, interval: 100 }
    );
    expect(await (await agent()).transcriptForTest()).toEqual([
      "user: asked before the upgrade",
      "assistant: answered before the upgrade"
    ]);
    expect(await (await agent()).promptsForTest()).toHaveLength(0);
    const statuses = await (await agent()).statusesForTest();
    expect(
      statuses.filter((seen) => seen === `${held}:completed`)
    ).toHaveLength(1);
    expect(statuses).not.toContain(`${held}:aborted`);
  }, 30_000);
});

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

// The lead's ruling: the reply carries on under the tab's request.
// think@0.24.0 ended that request aborted and continued under a new id.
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

// A question asked after the reset waits for the slow hook and ends.
describe.each(places)(
  "Think upgraded over a finished turn whose owed response hook is slow, $where",
  ({ open }) => {
    // Twenty seconds: a start waits ten for a fiber's recovery and then
    // goes on. The hook was run a second time by that start while its
    // first call was still running.
    it("runs the hook once, though it takes longer than a start waits for the turn's recovery (kept as a fiber run)", async () => {
      const { agent } = await open(`slow-hook-${crypto.randomUUID()}`);
      const reach = async () =>
        (await agent()) as unknown as Upgraded & {
          slowNextHookForTest(ms: number): Promise<void>;
          askAndWaitForTest(text: string): Promise<string>;
        };
      await (await reach()).slowNextHookForTest(20_000);
      await (
        await reach()
      )
        .leaveReleasedFinishedTurnForTest("fiber")
        .catch(() => {});
      // The barrier: a question asked now is answered only once the start
      // that found the hook's key has run to its end.
      await vi.waitFor(
        async () =>
          expect(await (await reach()).askAndWaitForTest("and then?")).toBe(
            "completed"
          ),
        { timeout: 60_000, interval: 500 }
      );
      const owed = (await (await reach()).responsesForTest()).filter(
        (response) =>
          (response as { requestId: string }).requestId === "req-open"
      );
      expect(owed).toEqual([
        {
          requestId: "req-open",
          messageId: "a-done",
          continuation: false,
          recovered: true
        }
      ]);
      // After a restart nothing of the turn is left: no hook runs again,
      // and the turn is not answered again.
      await (await reach()).resetIsolateForTest().catch(() => {});
      expect(await (await reach()).askAndWaitForTest("and after that?")).toBe(
        "completed"
      );
      expect(
        (await (await reach()).responsesForTest()).filter(
          (response) =>
            (response as { requestId: string }).requestId === "req-open"
        )
      ).toHaveLength(1);
      expect((await (await reach()).transcriptForTest()).slice(0, 2)).toEqual([
        "user: asked before the upgrade",
        "assistant: answered before the upgrade"
      ]);
      expect(await (await reach()).recoveriesForTest()).toEqual([]);
    }, 120_000);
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

describe.each(places)(
  "Think whose response hook is cut off by a reset while it reports a continued reply (U29-2), $where",
  ({ open }) => {
    it("is told continuation: true again when the hook is called again", async () => {
      const { agent } = await open(`hook-again-${crypto.randomUUID()}`);
      const reach = async () =>
        (await agent()) as unknown as Upgraded & {
          dieInNextHookForTest(): Promise<void>;
          leaveReleasedStreamingTurnForTest(
            as: "task" | "fiber",
            streamed: string
          ): Promise<void>;
        };
      await (await reach()).dieInNextHookForTest();
      await (
        await reach()
      )
        .leaveReleasedStreamingTurnForTest("task", "the release said this; ")
        .catch(() => {});
      // The hook ran, its isolate ended under it, and it ran again.
      await vi.waitFor(
        async () => {
          const seen = await (await reach()).responsesForTest().catch(() => []);
          expect(seen.length).toBeGreaterThan(1);
        },
        { timeout: 15_000, interval: 100 }
      );
      const seen = (await (await reach()).responsesForTest()) as {
        requestId: string;
        continuation: boolean;
      }[];
      expect(seen.map((call) => [call.requestId, call.continuation])).toEqual([
        ["req-open", true],
        ["req-open", true]
      ]);
    }, 40_000);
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
