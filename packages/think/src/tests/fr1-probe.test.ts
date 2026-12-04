import { env } from "cloudflare:workers";
import { it } from "vitest";
import { getAgentByName } from "agents";

it("PROBE the writes of a Think sub-agent's first start", async () => {
  const name = `fr1-think-${crypto.randomUUID()}`;
  const parent = async () =>
    (await getAgentByName(env.ThinkToolsTestAgent, name)) as unknown as {
      probeSeedChild(name: string): Promise<void>;
      probeFirstCall(name: string): Promise<string[]>;
    };
  await (await parent()).probeSeedChild("kid").catch(() => {});
  const lines = await (await parent()).probeFirstCall("kid");
  for (const line of lines) console.log(`FR1 ${line}`);
}, 60000);
