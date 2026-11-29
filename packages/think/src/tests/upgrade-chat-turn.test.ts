import { env, exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { getAgentByName, getSubAgentByName } from "agents";
import { ThinkUpgradeChatTurnAgent } from "./agents/upgrade-chat-turn";
import { Think } from "../think";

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
};

/** Whether this run is the class Think (not the harness-backed one). */
const classThink = !String(
  (Think.prototype as unknown as Record<string, unknown>)._setupProtocolHandlers
).includes("not supported by the harness-backed Think");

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
        if (classThink) return;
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
