import { env, exports } from "cloudflare:workers";
import { evictDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { subscribe } from "agents/observability";
import { describe, expect, it } from "vitest";
import type { UIMessage } from "ai";
import type {
  OnStartDegradationForTest,
  TestChatResult
} from "./agents/think-session";

/**
 * Steps 2 and 3 of #1710.
 *
 * Step 2 — `hydrationByteBudget`: an oversized stored transcript hydrates
 * as a bounded recent window instead of materializing fully in memory on
 * every wake.
 *
 * Media eviction itself lives in `media-eviction.test.ts`.
 */

type WindowedHydrationStub = {
  getHydrationInfoForTest(): Promise<{
    truncated: boolean;
    totalContentBytes: number;
    hydratedMessages: number;
  } | null>;
  getCachedMessageIdsForTest(): Promise<string[]>;
  getFullHistoryIdsForTest(): Promise<string[]>;
  getOnStartDegradationsForTest(): Promise<OnStartDegradationForTest[]>;
  getPublicDegradationsForTest(): Promise<OnStartDegradationForTest[]>;
  resyncForTest(): Promise<number>;
  testChat(message: string): Promise<TestChatResult>;
  applyToolResultOutsideWindowForTest(): Promise<{
    inCache: boolean;
    cacheCoversPath: boolean;
    storedState: string | undefined;
  }>;
  growCachePastBudgetForTest(): Promise<{
    coversAfterSync: boolean;
    coversAfterUpdate: boolean;
    coversAfterMultibyteAppend: boolean;
  }>;
};

type MediaEvictionStub = {
  getHydrationBudgetForTest(): Promise<number>;
};

type PointerHydrationStub = {
  getHydrationInfoForTest(): Promise<{
    truncated: boolean;
    totalContentBytes: number;
    hydratedMessages: number;
  } | null>;
  getCachedMessageIdsForTest(): Promise<string[]>;
  getFullHistoryIdsForTest(): Promise<string[]>;
  getStoredPathBytesForTest(): Promise<number>;
  getCachedFileUrlsForTest(): Promise<string[]>;
};

function uniqueName(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

type SocketStub = {
  deliverNextReconcileOverSocketForTest(): Promise<void>;
  incomingToSendForTest(): Promise<UIMessage[] | null>;
  incomingSentForTest(): Promise<void>;
};

/**
 * Run a reconciliation fixture with its client transcript sent the public
 * way: as a tab's chat request over a socket. Returns the fixture's result.
 */
async function overSocket<T>(
  room: string,
  agent: SocketStub,
  fixture: () => Promise<T>
): Promise<T> {
  await agent.deliverNextReconcileOverSocketForTest();
  const result = fixture();
  let incoming: UIMessage[] | null = null;
  const deadline = Date.now() + 60_000;
  while (!incoming && Date.now() < deadline) {
    incoming = await agent.incomingToSendForTest();
    if (!incoming) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  if (!incoming) throw new Error("the fixture built no client transcript");
  const res = await exports.default.fetch(
    `http://example.com/agents/think-windowed-hydration-agent/${room}`,
    { headers: { Upgrade: "websocket" } }
  );
  const ws = res.webSocket;
  if (!ws) throw new Error("no socket");
  ws.accept();
  const id = crypto.randomUUID();
  const done = new Promise<void>((resolve) => {
    ws.addEventListener("message", (event) => {
      const frame = JSON.parse(String(event.data)) as {
        type?: string;
        id?: string;
        done?: boolean;
      };
      if (
        frame.type === "cf_agent_use_chat_response" &&
        frame.id === id &&
        frame.done
      ) {
        resolve();
      }
    });
  });
  ws.send(
    JSON.stringify({
      type: "cf_agent_use_chat_request",
      id,
      init: {
        method: "POST",
        body: JSON.stringify({ messages: incoming })
      }
    })
  );
  await done;
  ws.close();
  await agent.incomingSentForTest();
  return result;
}

describe("hydrationByteBudget — windowed hydration (#1710)", () => {
  it("boots an oversized transcript as a bounded recent window", async () => {
    const agent = (await getAgentByName(
      env.ThinkWindowedHydrationAgent,
      uniqueName("seeded-windowed")
    )) as unknown as WindowedHydrationStub;

    // No degradation: windowing is the SUCCESS path for oversized sessions.
    expect(await agent.getOnStartDegradationsForTest()).toEqual([]);

    const info = await agent.getHydrationInfoForTest();
    expect(info).not.toBeNull();
    expect(info!.truncated).toBe(true);
    // ~300KB stored vs 64KB budget.
    expect(info!.totalContentBytes).toBeGreaterThan(250_000);
    // The budget is a hard ceiling with no message-count floor beneath it. A
    // floor that admitted rows regardless of size would defeat the bound it
    // sits under, so a window of unusually large messages is simply shorter:
    // 4 × 30KB does not fit 64KB, and is not admitted because it does not.
    expect(info!.hydratedMessages).toBeGreaterThanOrEqual(1);
    expect(info!.hydratedMessages).toBeLessThan(4);

    // The in-memory view is the SUFFIX of the seeded chain, ending at the
    // leaf — and durable storage still holds the full transcript.
    const cached = await agent.getCachedMessageIdsForTest();
    expect(cached).toHaveLength(info!.hydratedMessages);
    expect(cached.at(-1)).toBe("seed-9");
    expect(cached).toEqual(
      Array.from(
        { length: cached.length },
        (_, i) => `seed-${10 - cached.length + i}`
      )
    );
    const full = await agent.getFullHistoryIdsForTest();
    expect(full).toEqual(Array.from({ length: 10 }, (_, i) => `seed-${i}`));
  });

  it("charges updates and multibyte appends against the budget in bytes", async () => {
    const agent = (await getAgentByName(
      env.ThinkWindowedHydrationAgent,
      uniqueName("windowed-growth")
    )) as unknown as WindowedHydrationStub;

    // Turn starts no longer refresh a cache that covers the path, so the
    // cache's own growth accounting is what re-windows an oversized
    // conversation. An update that enlarges a cached message counts, and
    // growth is measured in the budget's unit — bytes — not string length.
    const result = await agent.growCachePastBudgetForTest();
    expect(result.coversAfterSync).toBe(true);
    expect(result.coversAfterUpdate).toBe(false);
    expect(result.coversAfterMultibyteAppend).toBe(false);
  });

  it("stores a client's tool result for a call older than the hydration window", async () => {
    const room = uniqueName("windowed-tool-result");
    const agent = (await getAgentByName(
      env.ThinkWindowedHydrationAgent,
      room
    )) as unknown as WindowedHydrationStub & {
      seedClientCallOutsideWindowForTest(): Promise<void>;
      storedToolStateForTest(
        messageId: string,
        toolCallId: string
      ): Promise<string | undefined>;
    };
    await agent.seedClientCallOutsideWindowForTest();
    const res = await exports.default.fetch(
      `http://example.com/agents/think-windowed-hydration-agent/${room}`,
      { headers: { Upgrade: "websocket" } }
    );
    const ws = res.webSocket;
    if (!ws) throw new Error("no socket");
    ws.accept();
    ws.send(
      JSON.stringify({
        type: "cf_agent_tool_result",
        toolCallId: "tc-old",
        toolName: "client_action",
        output: "late result",
        autoContinue: false
      })
    );
    const deadline = Date.now() + 10_000;
    let state = await agent.storedToolStateForTest("old-owner", "tc-old");
    while (state !== "output-available" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      state = await agent.storedToolStateForTest("old-owner", "tc-old");
    }
    ws.close();
    expect(state).toBe("output-available");
  });

  it("applies a tool result to a row the hydration window no longer holds", async () => {
    const agent = (await getAgentByName(
      env.ThinkWindowedHydrationAgent,
      uniqueName("windowed-tool-update")
    )) as unknown as WindowedHydrationStub;

    // Tool updates resolve their target from the live cache. On a windowed
    // hydration the owner may be older than the window, so the lookup falls
    // back to a newest-first storage read — the result must still land.
    const result = await agent.applyToolResultOutsideWindowForTest();
    expect(result.inCache).toBe(false);
    expect(result.cacheCoversPath).toBe(false);
    expect(result.storedState).toBe("output-available");
  });

  it("reconciles a client message older than the window by id, without reading the whole path", async () => {
    const agent = (await getAgentByName(
      env.ThinkWindowedHydrationAgent,
      uniqueName("seeded-windowed-reconcile")
    )) as unknown as WindowedHydrationStub & {
      reconcileOlderThanWindowForTest(): Promise<string[]>;
    };
    expect((await agent.getHydrationInfoForTest())?.truncated).toBe(true);
    // The old message is matched to its stored row, not stored again.
    expect(await agent.reconcileOlderThanWindowForTest()).toEqual([
      ...Array.from({ length: 10 }, (_, i) => `seed-${i}`),
      "new-user"
    ]);
  });

  it("matches an older reply the client holds under another id, storing it once", async () => {
    const agent = (await getAgentByName(
      env.ThinkWindowedHydrationAgent,
      uniqueName("seeded-windowed-copy")
    )) as unknown as WindowedHydrationStub & {
      reconcileOptimisticCopyForTest(): Promise<string[]>;
    };
    expect((await agent.getHydrationInfoForTest())?.truncated).toBe(true);
    const ids = await agent.reconcileOptimisticCopyForTest();
    expect(ids).not.toContain("client-copy");
    expect(ids).toEqual([
      ...Array.from({ length: 10 }, (_, i) => `seed-${i}`),
      "new-user"
    ]);
  });

  it("keeps a compacted reply's tool result when the client resends it stale", async () => {
    const agent = (await getAgentByName(
      env.ThinkWindowedHydrationAgent,
      uniqueName("seeded-windowed-hidden-tool")
    )) as unknown as WindowedHydrationStub & {
      reconcileHiddenToolResultForTest(): Promise<string | undefined>;
    };
    expect(await agent.reconcileHiddenToolResultForTest()).toBe(
      "output-available"
    );
  });

  it("does not let a stale copy take the id of a reply the client also sent", async () => {
    const agent = (await getAgentByName(
      env.ThinkWindowedHydrationAgent,
      uniqueName("seeded-windowed-stale-copy")
    )) as unknown as WindowedHydrationStub & {
      reconcileStaleCopyForTest(): Promise<string | undefined>;
    };
    expect(await agent.reconcileStaleCopyForTest()).toBe("output-available");
  });

  it("pairs a reused tool call with the oldest unclaimed reply past the window", async () => {
    const agent = (await getAgentByName(
      env.ThinkWindowedHydrationAgent,
      uniqueName("seeded-windowed-reused-call")
    )) as unknown as WindowedHydrationStub & {
      reconcileReusedCallForTest(): Promise<{
        earlier: unknown;
        later: unknown;
      }>;
    };
    expect(await agent.reconcileReusedCallForTest()).toEqual({
      earlier: "early",
      later: "late"
    });
  });

  it("looks a bounded distance past the window for an older reply under another id", async () => {
    const name = uniqueName("windowed-lookback");
    const agent = (await getAgentByName(
      env.ThinkWindowedHydrationAgent,
      name
    )) as unknown as WindowedHydrationStub & {
      seedLongPathForTest(count: number): Promise<void>;
      reconcileCopiesOnLongPathForTest(ids: string[]): Promise<string[]>;
    };
    await agent.seedLongPathForTest(20_000);
    await evictDurableObject(env.ThinkWindowedHydrationAgent.getByName(name));
    // m17000 is 3,000 back and pairs with its row; m100 is past the
    // lookback (the newest 10,001 messages), so its copy is stored as new.
    expect(
      await agent.reconcileCopiesOnLongPathForTest(["m17000", "m100"])
    ).toEqual(["copy-m100"]);
  }, 120_000);

  it("does not re-hydrate a window after appends at its tail", async () => {
    const agent = (await getAgentByName(
      env.ThinkWindowedHydrationAgent,
      uniqueName("seeded-windowed-hydrations")
    )) as unknown as WindowedHydrationStub & {
      hydrationsPerRequestForTest(): Promise<{ submit: number; turn: number }>;
    };
    expect((await agent.getHydrationInfoForTest())?.truncated).toBe(true);
    expect(await agent.hydrationsPerRequestForTest()).toEqual({
      submit: 0,
      turn: 0
    });
  });

  it("re-windows after a batch of short messages outgrows the allowance", async () => {
    const agent = (await getAgentByName(
      env.ThinkWindowedHydrationAgent,
      uniqueName("seeded-windowed-batch")
    )) as unknown as WindowedHydrationStub & {
      hydrationsForBatchForTest(count: number): Promise<number>;
    };
    expect((await agent.getHydrationInfoForTest())?.truncated).toBe(true);
    // 150 short messages are about 12 KiB of stored bytes, past an eighth
    // of 64 KiB: growth is counted as the budgeted read counts, by stored
    // bytes.
    expect(await agent.hydrationsForBatchForTest(150)).toBe(1);
  });

  it("does not re-window for a few short messages", async () => {
    const agent = (await getAgentByName(
      env.ThinkWindowedHydrationAgent,
      uniqueName("seeded-windowed-few")
    )) as unknown as WindowedHydrationStub & {
      hydrationsForBatchForTest(count: number): Promise<number>;
    };
    expect((await agent.getHydrationInfoForTest())?.truncated).toBe(true);
    // 20 short messages are under 2 KiB of stored bytes: no message is
    // charged more than it stores.
    expect(await agent.hydrationsForBatchForTest(20)).toBe(0);
  });

  it("pairs the oldest reply the lookback reaches", async () => {
    const name = uniqueName("windowed-lookback-edge");
    const agent = (await getAgentByName(
      env.ThinkWindowedHydrationAgent,
      name
    )) as unknown as WindowedHydrationStub & {
      seedLongPathForTest(count: number): Promise<void>;
      reconcileCopiesOnLongPathForTest(ids: string[]): Promise<string[]>;
    };
    const count = 20_000;
    await agent.seedLongPathForTest(count);
    await evictDurableObject(env.ThinkWindowedHydrationAgent.getByName(name));
    // The window holds the newest w messages; the lookback covers the
    // max(1,000, 10,001 - w) messages below it.
    const window = (await agent.getCachedMessageIdsForTest()).length;
    const edge = count - window - Math.max(1_000, 10_001 - window) + 1;
    expect(edge % 2).toBe(0); // a seeded reply
    expect(await agent.reconcileCopiesOnLongPathForTest([`m${edge}`])).toEqual(
      []
    );
  }, 120_000);

  it("reconciles on a path too long to read root-first", async () => {
    const name = uniqueName("windowed-long-path");
    const agent = (await getAgentByName(
      env.ThinkWindowedHydrationAgent,
      name
    )) as unknown as WindowedHydrationStub & {
      seedLongPathForTest(count: number): Promise<void>;
      reconcileOnLongPathForTest(): Promise<string | null>;
    };
    await agent.seedLongPathForTest(200_005);
    // Start again on the seeded rows: a windowed cache, a fresh tail.
    await evictDurableObject(env.ThinkWindowedHydrationAgent.getByName(name));
    expect(await agent.reconcileOnLongPathForTest()).toBe("m200005");
  }, 120_000);

  describe("a tab's resent transcript, over a socket", () => {
    async function stub<T>(prefix: string) {
      const room = uniqueName(prefix);
      const agent = (await getAgentByName(
        env.ThinkWindowedHydrationAgent,
        room
      )) as unknown as WindowedHydrationStub & SocketStub & T;
      return { room, agent };
    }
    const seeds = Array.from({ length: 10 }, (_, i) => `seed-${i}`);

    it("matches a message older than the window by id", async () => {
      const { room, agent } = await stub<{
        reconcileOlderThanWindowForTest(): Promise<string[]>;
      }>("seeded-windowed-reconcile-socket");
      const ids = await overSocket(room, agent, () =>
        agent.reconcileOlderThanWindowForTest()
      );
      // Then the turn's own reply.
      expect(ids).toEqual([...seeds, "new-user", expect.any(String)]);
    });

    it("matches an older reply the tab holds under another id, storing it once", async () => {
      const { room, agent } = await stub<{
        reconcileOptimisticCopyForTest(): Promise<string[]>;
      }>("seeded-windowed-copy-socket");
      const ids = await overSocket(room, agent, () =>
        agent.reconcileOptimisticCopyForTest()
      );
      expect(ids).not.toContain("client-copy");
      expect(ids).toEqual([...seeds, "new-user", expect.any(String)]);
    });

    it("keeps a compacted reply's tool result when the tab resends it stale", async () => {
      const { room, agent } = await stub<{
        reconcileHiddenToolResultForTest(): Promise<string | undefined>;
      }>("seeded-windowed-hidden-tool-socket");
      expect(
        await overSocket(room, agent, () =>
          agent.reconcileHiddenToolResultForTest()
        )
      ).toBe("output-available");
    });

    it("does not let a stale copy take the id of a reply the tab also sent", async () => {
      const { room, agent } = await stub<{
        reconcileStaleCopyForTest(): Promise<string | undefined>;
      }>("seeded-windowed-stale-copy-socket");
      expect(
        await overSocket(room, agent, () => agent.reconcileStaleCopyForTest())
      ).toBe("output-available");
    });

    it("pairs a reused tool call with the oldest unclaimed reply past the window", async () => {
      const { room, agent } = await stub<{
        reconcileReusedCallForTest(): Promise<{
          earlier: unknown;
          later: unknown;
        }>;
      }>("seeded-windowed-reused-call-socket");
      expect(
        await overSocket(room, agent, () => agent.reconcileReusedCallForTest())
      ).toEqual({ earlier: "early", later: "late" });
    });

    it("looks a bounded distance past the window for an older reply under another id", async () => {
      const { room, agent } = await stub<{
        seedLongPathForTest(count: number): Promise<void>;
        reconcileCopiesOnLongPathForTest(ids: string[]): Promise<string[]>;
      }>("windowed-lookback-socket");
      await agent.seedLongPathForTest(20_000);
      await evictDurableObject(env.ThinkWindowedHydrationAgent.getByName(room));
      expect(
        await overSocket(room, agent, () =>
          agent.reconcileCopiesOnLongPathForTest(["m17000", "m100"])
        )
      ).toEqual(["copy-m100"]);
    }, 120_000);

    it("pairs the oldest reply the lookback reaches", async () => {
      const { room, agent } = await stub<{
        seedLongPathForTest(count: number): Promise<void>;
        reconcileCopiesOnLongPathForTest(ids: string[]): Promise<string[]>;
      }>("windowed-lookback-edge-socket");
      const count = 20_000;
      await agent.seedLongPathForTest(count);
      await evictDurableObject(env.ThinkWindowedHydrationAgent.getByName(room));
      const window = (await agent.getCachedMessageIdsForTest()).length;
      const edge = count - window - Math.max(1_000, 10_001 - window) + 1;
      expect(
        await overSocket(room, agent, () =>
          agent.reconcileCopiesOnLongPathForTest([`m${edge}`])
        )
      ).toEqual([]);
    }, 120_000);

    it("matches on a path too long to read root-first", async () => {
      const { room, agent } = await stub<{
        seedLongPathForTest(count: number): Promise<void>;
        reconcileOnLongPathForTest(): Promise<string | null>;
      }>("windowed-long-path-socket");
      await agent.seedLongPathForTest(200_005);
      await evictDurableObject(env.ThinkWindowedHydrationAgent.getByName(room));
      expect(
        await overSocket(room, agent, () => agent.reconcileOnLongPathForTest())
      ).toBe("m200005");
    }, 120_000);
  });

  it("emits chat:hydration:windowed on change, not on every sync", async () => {
    const events: Array<{
      type: string;
      payload: { hydratedMessages?: number; budgetBytes?: number };
    }> = [];
    const unsubscribe = subscribe("chat", (event) => {
      if (event.type === "chat:hydration:windowed") {
        events.push(
          event as unknown as {
            type: string;
            payload: { hydratedMessages?: number; budgetBytes?: number };
          }
        );
      }
    });

    try {
      const agent = (await getAgentByName(
        env.ThinkWindowedHydrationAgent,
        uniqueName("seeded-windowed-events")
      )) as unknown as WindowedHydrationStub;

      // Boot hydration windowed the transcript → exactly one event.
      const info = await agent.getHydrationInfoForTest();
      expect(info!.truncated).toBe(true);
      expect(events).toHaveLength(1);
      expect(events[0].payload).toMatchObject({
        budgetBytes: 64 * 1024,
        hydratedMessages: info!.hydratedMessages
      });

      // Re-syncing an unchanged oversized transcript must NOT re-emit —
      // a chronically oversized session syncs many times per turn and
      // would otherwise spam identical events.
      await agent.resyncForTest();
      await agent.resyncForTest();
      expect(events).toHaveLength(1);
    } finally {
      unsubscribe();
    }
  });

  it("exposes degraded onStart steps via the public accessor", async () => {
    const agent = (await getAgentByName(
      env.ThinkWindowedHydrationAgent,
      uniqueName("seeded-windowed-accessor")
    )) as unknown as WindowedHydrationStub;

    // Windowed hydration is the success path — no degradations — and the
    // public accessor agrees with the protected field.
    expect(await agent.getPublicDegradationsForTest()).toEqual([]);
  });

  it("a small transcript hydrates fully (not truncated)", async () => {
    const agent = (await getAgentByName(
      env.ThinkWindowedHydrationAgent,
      uniqueName("empty-boot")
    )) as unknown as WindowedHydrationStub;

    const info = await agent.getHydrationInfoForTest();
    expect(info).not.toBeNull();
    expect(info!.truncated).toBe(false);
    expect(await agent.getCachedMessageIdsForTest()).toEqual([]);
  });

  it("chat works on a windowed-boot agent and persists past the window", async () => {
    const agent = (await getAgentByName(
      env.ThinkWindowedHydrationAgent,
      uniqueName("seeded-windowed-chat")
    )) as unknown as WindowedHydrationStub;

    const result = await agent.testChat("hello there");
    expect(result.done).toBe(true);
    expect(result.error).toBeUndefined();

    // The new turn is persisted on top of the full stored history.
    const full = await agent.getFullHistoryIdsForTest();
    expect(full.length).toBeGreaterThanOrEqual(12);
    expect(full.slice(0, 10)).toEqual(
      Array.from({ length: 10 }, (_, i) => `seed-${i}`)
    );
  });

  it("defaults the budget to 32 MiB", async () => {
    // Read off an agent that does not override the field.
    const agent = (await getAgentByName(
      env.ThinkMediaEvictionAgent,
      uniqueName("default-budget")
    )) as unknown as MediaEvictionStub;

    expect(await agent.getHydrationBudgetForTest()).toBe(32 * 1024 * 1024);
  });

  it("charges a message the payloads it points at, not just its row", async () => {
    const agent = (await getAgentByName(
      env.ThinkPointerHydrationAgent,
      uniqueName("pointer-hydration")
    )) as unknown as PointerHydrationStub;

    // Ten messages, each carrying a 1.6 MB image. The image is an attachment,
    // so each message ROW is a few hundred bytes — but a read inlines the
    // payload again, so the memory a hydration actually takes is the whole
    // 16 MB. Row stats charge the payload for exactly that reason; counting
    // rows alone would let the budget admit a window far larger than it
    // measured.
    const storedBytes = await agent.getStoredPathBytesForTest();
    expect(storedBytes).toBeGreaterThan(10 * 1_600_000);

    const info = await agent.getHydrationInfoForTest();
    expect(info).not.toBeNull();
    expect(info!.truncated).toBe(true);
    expect(info!.totalContentBytes).toBe(storedBytes);
    // One row × 1.6 MB already overshoots 64KB, so nothing beyond the newest
    // message can be admitted. Durable storage is untouched — this bounds what
    // a wake materializes, not what is stored.
    expect(info!.hydratedMessages).toBe(1);

    const cached = await agent.getCachedMessageIdsForTest();
    expect(cached).toEqual(["ptr-9"]);
    // Durable storage still holds every row.
    expect(await agent.getFullHistoryIdsForTest()).toEqual(
      Array.from({ length: 10 }, (_, i) => `ptr-${i}`)
    );

    // What the window does hold reads back byte for byte.
    const urls = await agent.getCachedFileUrlsForTest();
    expect(urls).toEqual([
      `data:image/png;base64,${String.fromCharCode(65 + 9).repeat(1_600_000)}`
    ]);
  });
});
