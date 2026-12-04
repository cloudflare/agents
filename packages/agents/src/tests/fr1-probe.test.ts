import { env } from "cloudflare:workers";
import { it } from "vitest";
import { getAgentByName } from "../index";

it("PROBE the writes of a plain root's first start", async () => {
  const name = `fr1-root-${crypto.randomUUID()}`;
  const root = async () =>
    (await getAgentByName(env.TestRunFiberAgent, name)) as unknown as {
      probeSeedHub(): Promise<void>;
      probeRead(): Promise<string[]>;
    };
  await (await root()).probeSeedHub().catch(() => {});
  for (const line of await (await root()).probeRead()) console.log(`FR1 ${line}`);
}, 60000);
