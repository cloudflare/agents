import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { getAgentByName } from "..";

describe("probe: a parent's construction count over its sub-agent's first start", () => {
  for (const seeded of [true, false]) {
    it.each(Array.from({ length: 12 }, (_, at) => at))(
      `seeded=${seeded} #%i`,
      async () => {
        const name = `fiber-reset-${crypto.randomUUID()}`;
        const hub = () => getAgentByName(env.TestSubAgentParent, name);
        if (seeded) await (await hub()).subAgentSeedReleasedStorage("child");
        else await (await hub()).subAgentPing("child");
        await (await hub()).subAgentEndIsolate("child").catch(() => {});
        const before = await (await hub()).constructionsForTest();
        let threw = "";
        try {
          await (await hub()).subAgentPing("child");
        } catch (error) {
          threw = String(error).slice(0, 80);
        }
        const after = await (await hub()).constructionsForTest();
        expect({ before, after, threw }).toEqual({ before: 1, after: 1, threw: "" });
      },
      30_000
    );
  }
});
