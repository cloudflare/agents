import { env } from "cloudflare:workers";
import { it } from "vitest";
import { getAgentByName } from "../index";

it("PROBE the root's internal methods called during a sub-agent's first start", async () => {
  const name = `fr1-${crypto.randomUUID()}`;
  const parent = async () =>
    (await getAgentByName(env.TestSubAgentParent, name)) as unknown as {
      probeSeed(name: string): Promise<void>;
      probeFirstCall(name: string): Promise<string[]>;
    };
  await (await parent()).probeSeed("kid").catch(() => {});
  const lines = await (await parent()).probeFirstCall("kid");
  for (const line of lines) console.log(`FR1 ${line}`);
}, 60000);
