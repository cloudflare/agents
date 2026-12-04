import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { getAgentByName } from "..";

describe("probe: the alarm beside a 0.34 hub's first request", () => {
  it.each([0, 1, 2])(
    "run %i",
    async () => {
      const name = `hub-alarm-${crypto.randomUUID()}`;
      const hub = () => getAgentByName(env.TestChildAgent, name);
      expect(await (await hub()).seedReleasedHubJobsForTest()).toEqual([
        "cf:housekeeping",
        "cf:keep-alive"
      ]);
      await (await hub()).endIsolateForTest().catch(() => {});
      // The first request after the upgrade.
      await (await hub()).parentMethod();
      await new Promise((resolve) => setTimeout(resolve, 1500));
      const work = await (await hub()).alarmWorkForTest();
      expect(work).toEqual({ runs: 0, writes: [] });
    },
    30_000
  );
});
