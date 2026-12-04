import { env } from "cloudflare:workers";
import { it } from "vitest";
import { getAgentByName } from "../index";

it("PROBE the failing statements of the hub's first start", async () => {
  const name = `fr1-hub-${crypto.randomUUID()}`;
  const hub = async () =>
    (await getAgentByName(env.TestChildAgent, name)) as unknown as {
      probeSeedAndEnd(): Promise<void>;
      probeRead(): Promise<string[]>;
    };
  await (await hub()).probeSeedAndEnd().catch(() => {});
  for (const line of await (await hub()).probeRead()) console.log(`FR1 ${line}`);
}, 60000);
