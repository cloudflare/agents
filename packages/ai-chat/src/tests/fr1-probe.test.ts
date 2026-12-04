import { env } from "cloudflare:workers";
import { it } from "vitest";
import { getAgentByName } from "agents";

it("PROBE the writes of an AIChatAgent's first start", async () => {
  const name = `fr1-chat-${crypto.randomUUID()}`;
  const root = async () =>
    (await getAgentByName(
      (env as unknown as { ResponseAgent: never }).ResponseAgent,
      name
    )) as unknown as {
      probeEnd(): Promise<void>;
      probeRead(): Promise<string[]>;
    };
  await (await root()).probeEnd().catch(() => {});
  for (const line of await (await root()).probeRead()) console.log(`FR1 ${line}`);
}, 60000);
