import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentStaticOptions } from "../index";
import {
  isLiveWake,
  LIVE_WAKE_MS,
  liveWakePhase,
  nextLiveWake
} from "../lifecycle/live-wake";
import type { AgentToolEventMessage } from "../agent-tool-types";
import { LongRunRoot } from "./agents/long-run";
import {
  AlarmMeter,
  describeWakes,
  type AlarmWake
} from "./helpers/alarm-meter";

/**
 * When a parent that was reset asks the children of its awaited agent-tool
 * runs for news (cloudflare/agents#4046): at the live wakes its tree has
 * anyway. `long-turn-alarm.test.ts` in `packages/ai-chat` has what that adds
 * up to for a chat turn.
 */

type ResetParent = {
  root: LongRunRoot;
  meter: AlarmMeter;
  /** Where the live wakes of the root's tree lie. */
  phase: number;
};

/** The first checks come this long after a live wake: 8 s before the next. */
const FIRST_CHECK_AFTER_MS = 1_000;

/**
 * Let `before` start agent-tool runs on a root, reset the root, and run
 * `test` on its next instance, before that one has started.
 */
async function withResetParent(
  before: (root: LongRunRoot) => Promise<void>,
  test: (parent: ResetParent) => Promise<void>
): Promise<void> {
  const name = crypto.randomUUID();
  // A reset breaks the stubs there are: each step gets its own.
  const stub = () => env.LongRunRoot.getByName(name);
  await runInDurableObject(stub(), before);
  await runInDurableObject(stub(), (_root, state) => {
    state.abort("test reset");
  }).catch(() => {});

  await runInDurableObject(stub(), async (root: LongRunRoot, { storage }) => {
    const meter = new AlarmMeter(storage, () => root.alarm());
    const phase = liveWakePhase(`LongRunRoot:${name}`);
    try {
      meter.skip(
        nextLiveWake(phase, Date.now()) + FIRST_CHECK_AFTER_MS - Date.now()
      );
      await test({ root, meter, phase });
    } finally {
      root.endRun();
      meter.restoreClock();
    }
  });
}

const runIds = (count: number) =>
  Array.from({ length: count }, (_, index) => `run-${index}`);

const dueIds = (wake: AlarmWake) => wake.due.map(({ id }) => id).sort();

describe("the checks of re-attached agent-tool runs", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // With 10, the driver would warn about a backlog of ordinary jobs.
  it.each([2, 10])(
    "of %i runs are made at the parent's own live wake, in one alarm run",
    async (count) => {
      const runs = runIds(count);
      await withResetParent(
        async (root) => {
          for (const runId of runs) await root.startAgentToolRun(runId);
        },
        async ({ root, meter }) => {
          // The start makes every run's first check due at once.
          await meter.fire();
          await root.startRun("own");
          meter.reset();
          const warn = vi.spyOn(console, "warn");
          await meter.pass(3 * LIVE_WAKE_MS);
          console.log(describeWakes(`${count} re-attached runs`, meter));

          expect(meter.wakes.map(dueIds)).toEqual(
            Array(3).fill(["own", ...runs].map((id) => `task:${id}`).sort())
          );
          expect(
            meter.wakes
              .slice(1)
              .map((wake, i) => wake.scheduled - meter.wakes[i].scheduled)
          ).toEqual([LIVE_WAKE_MS, LIVE_WAKE_MS]);
          expect(meter.wakes.map(({ writes }) => writes.length)).toEqual([
            1, 1, 1
          ]);
          expect(
            warn.mock.calls.filter(([message]) =>
              String(message).includes("in a single alarm cycle")
            )
          ).toEqual([]);
        }
      );
    }
  );

  it("are made at the root's live wakes for a parent that is a sub-agent", async () => {
    await withResetParent(
      async (root) => {
        await root.startFacetAgentToolRun("parent", "run-0");
        await root.startFacetAgentToolRun("parent", "run-1");
      },
      async ({ root, meter, phase }) => {
        await root.startRun("own");
        // Its start makes the first checks due at once, through the root.
        await root.startFacetRun("parent");
        await meter.pass(1_000);
        meter.reset();
        await meter.pass(3 * LIVE_WAKE_MS);
        console.log(describeWakes("re-attached runs of a sub-agent", meter));

        expect(meter.wakes).toHaveLength(3);
        for (const wake of meter.wakes) {
          expect(wake.facetDue.sort()).toEqual([
            "parent:task:long",
            "parent:task:run-0",
            "parent:task:run-1"
          ]);
          expect(dueIds(wake)).toContain("task:own");
          expect(wake.writes).toHaveLength(1);
          expect(isLiveWake(phase, meter.zero + wake.scheduled)).toBe(true);
        }
      }
    );
  });
});

describe("a re-attached agent-tool run's budget", () => {
  afterEach(() => {
    LongRunRoot.options = {};
  });

  /** A run's checks after its first, until a budget in `options` ended it. */
  type EndedRun = {
    /** When each was due, from the first check on, and if at a live wake. */
    checks: { afterMs: number; live: boolean }[];
    result: unknown;
  };

  async function runToItsEnd(
    options: AgentStaticOptions,
    during?: (parent: ResetParent) => Promise<void>
  ): Promise<EndedRun> {
    LongRunRoot.options = options;
    let ended!: EndedRun;
    await withResetParent(
      (root) => root.startAgentToolRun("run-0"),
      async (parent) => {
        const { root, meter, phase } = parent;
        await meter.fire();
        // The budgets count from here.
        const [{ checkpoint }] = root.sql<{ checkpoint: string }>`
          SELECT checkpoint FROM cf_agents_task_runs WHERE run_id = 'run-0'
        `;
        const firstAt = JSON.parse(checkpoint).reattachFirstAt as number;
        await during?.(parent);
        await meter.pass(60_000);
        ended = {
          checks: meter.wakes.slice(1).map(({ scheduled }) => {
            const at = meter.zero + scheduled;
            return { afterMs: at - firstAt, live: isLiveWake(phase, at) };
          }),
          result: root.tasks.peek("run-0")?.result
        };
      }
    );
    return ended;
  }

  it.each([
    {
      budget: "agentToolReattachNoProgressTimeoutMs",
      ends: { reason: "no-progress", childStillRunning: true }
    },
    {
      budget: "agentToolReattachMaxWindowMs",
      ends: { reason: "window-exceeded", childStillRunning: false }
    }
  ])("$budget ends it at its own time", async ({ budget, ends }) => {
    const interrupted = { status: "interrupted", ...ends };

    // Longer than two live wakes, and over before the third.
    const long = await runToItsEnd({ [budget]: 20_000 });
    expect(long.checks.map(({ live }) => live)).toEqual([true, true, false]);
    expect(long.checks.at(-1)?.afterMs).toBe(20_000);
    expect(long.result).toMatchObject(interrupted);

    // Over before the first live wake.
    const short = await runToItsEnd({ [budget]: 4_000 });
    expect(short.checks).toEqual([{ afterMs: 4_000, live: false }]);
    expect(short.result).toMatchObject(interrupted);
  });

  it("counts from the check that last found progress", async () => {
    const { checks, result } = await runToItsEnd(
      { agentToolReattachNoProgressTimeoutMs: 20_000 },
      async ({ root, meter }) => {
        await meter.pass(10_000);
        const child = await root.agentToolChild("run-0");
        await child.appendChunkForTest("run-0", "later");
      }
    );
    expect(checks.map(({ live }) => live)).toEqual([
      true,
      true,
      true,
      true,
      false
    ]);
    // Found at the second check; that one's own time is a little late.
    const sinceFound = checks[4].afterMs - checks[1].afterMs;
    expect(sinceFound).toBeGreaterThanOrEqual(20_000);
    expect(sinceFound).toBeLessThan(21_000);
    expect(result).toMatchObject({ reason: "no-progress" });
  });
});

describe("a child that goes on after its parent's reset", () => {
  it("has its later output, and its end, reach clients at the next live wake", async () => {
    await withResetParent(
      (root) => root.startAgentToolRun("run-0", ["one", "two"]),
      async ({ root, meter, phase }) => {
        const frames: string[] = [];
        Object.assign(root, {
          broadcast: (message: string) => {
            const { type, sequence, event } = JSON.parse(
              message
            ) as AgentToolEventMessage;
            if (type !== "agent-tool-event") return;
            const what = event.kind === "chunk" ? event.body : event.kind;
            frames.push(`${sequence} ${what}`);
          }
        });
        /** What clients were sent since the last call. */
        const received = () => frames.splice(0);
        await meter.fire();
        expect(received()).toEqual(["1 one", "2 two"]);

        const child = await root.agentToolChild("run-0");
        await meter.pass(2_000);
        await child.appendChunkForTest("run-0", "three");
        const next = nextLiveWake(phase, Date.now());
        await meter.pass(next - Date.now() - 100);
        expect(received()).toEqual([]);
        await meter.pass(200);
        expect(received()).toEqual(["3 three"]);

        await child.appendChunkForTest("run-0", "four");
        await child.completeRunForTest("run-0");
        await meter.pass(LIVE_WAKE_MS);
        // The end sends what is stored again, under the same numbers, which
        // a client that has them drops.
        expect(received()).toEqual([
          "1 one",
          "2 two",
          "3 three",
          "4 four",
          "5 finished"
        ]);
        expect(meter.wakes).toHaveLength(3);
        expect(root.tasks.peek("run-0")?.result).toMatchObject({
          status: "completed"
        });
      }
    );
  });
});
