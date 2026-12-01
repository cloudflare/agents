import { describe, expect, it } from "vitest";
import { createTaskStepEngine } from "../../tasks/engine-port";
import { MAX_STEPS_PER_RUN } from "../../tasks/replay";
import type { TaskStore } from "../../tasks/store";

/** A store that holds no step rows and records each read of one. */
function emptyStore() {
  const reads: string[] = [];
  const store = {
    tables: { runs: "runs", steps: "steps" },
    sql: (strings: TemplateStringsArray) => {
      const query = strings.join("?");
      if (query.includes("COUNT(*)")) return [{ count: 0 }];
      reads.push(query);
      return [];
    },
    write: () => 1,
    fencedWrite: () => true
  };
  // SAFETY: the engine port uses only these four members of the store.
  return { reads, store: store as unknown as TaskStore };
}

describe("the step engine's cache of the step names an attempt inserted", () => {
  it("is dropped once it holds as many names as a run may have steps", () => {
    const { reads, store } = emptyStore();
    const engine = createTaskStepEngine({
      store,
      runId: "run-1",
      generation: "g1",
      signal: new AbortController().signal,
      claimTimeoutMs: () => 60_000,
      claimedAtMs: Date.now(),
      claimRefreshAfterMs: 30_000,
      defaults: {} as never,
      emit: () => {},
      stepKeyPrefix: ""
    });
    // The journal is empty: every step from here on is this attempt's.
    expect(engine.countSteps()).toBe(0);
    expect(engine.readStep("never-inserted")).toBeUndefined();
    expect(reads).toHaveLength(0);

    // Elapsed sleeps are not held to the step limit: a run can have more.
    for (let i = 0; i <= MAX_STEPS_PER_RUN; i++) {
      engine.insertCompletedSleep(`sleep:${i}`);
    }
    // The names are no longer kept, so a step is read for again.
    expect(engine.readStep("never-inserted")).toBeUndefined();
    expect(reads).toHaveLength(1);
  });
});
