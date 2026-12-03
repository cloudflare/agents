import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { getAgentByName } from "../index";
import { settledShape } from "./helpers/release-storage";
import releasedFibers from "./helpers/release-dumps/plain-fibers.json";

/**
 * The migration's step for fibers (M2): the fiber rows an agents@0.34 Agent
 * kept in `cf_agents_runs` and `cf_agents_fibers` become fiber runs on
 * Tasks, and the two tables go. Seeded from a dump the release wrote, with
 * at the dump: a `runFiber` body still running with a stashed snapshot, a
 * managed fiber still running, and managed fibers that completed, threw
 * and were cancelled.
 */
describe("Agent upgraded over a release's fibers", () => {
  // A reset stub stays broken: each call takes a new one.
  const agent = (name: string) => getAgentByName(env.TestRunFiberAgent, name);
  const fiberTables = ["cf_agents_fibers", "cf_agents_runs"];

  /** An object started on this version over the release's storage. */
  async function upgraded(): Promise<string> {
    const name = `fibers-upgraded-${crypto.randomUUID()}`;
    const seeded = await (await agent(name)).seedReleasedStorageForTest();
    // The release's storage is there before the restart.
    expect(Object.keys(seeded.tables)).toEqual(
      releasedFibers.master
        .filter((entry) => entry.type === "table")
        .map((entry) => entry.name)
        .sort()
    );
    await (await agent(name)).endIsolateForTest().catch(() => {});
    return name;
  }

  const read = async (name: string) => {
    const stub = await agent(name);
    const byKey = async (key: string) => {
      const fiber = await stub.inspectManagedFiberByKey(key);
      return fiber
        ? {
            name: fiber.name,
            status: fiber.status,
            error: fiber.error ?? null,
            metadata: fiber.metadata ?? null,
            snapshot: fiber.snapshot ?? null
          }
        : null;
    };
    return {
      running: await byKey("k-running"),
      completed: await byKey("k-completed"),
      error: await byKey("k-error"),
      aborted: await byKey("k-aborted")
    };
  };

  it("OBSERVE", async () => {
    const name = await upgraded();
    const { shape } = await settledShape(async () =>
      (await agent(name)).storageShapeForTest()
    );
    const recovered = (await (await agent(name)).getRecoveredFibers()).map(
      (fiber) => ({ name: fiber.name, snapshot: fiber.snapshot })
    );
    expect({
      left: fiberTables.filter((table) => table in shape.tables),
      recovered,
      fibers: await read(name)
    }).toEqual("DUMP");
  });
});
