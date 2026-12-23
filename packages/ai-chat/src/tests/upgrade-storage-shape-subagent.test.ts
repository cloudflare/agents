import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { getAgentByName } from "agents";
import {
  RELEASE_FIBER_TABLES,
  settledShape,
  shapeDifferences
} from "../../../agents/src/tests/helpers/release-storage";
import type { StorageShape } from "../../../agents/src/tests/helpers/release-storage";

/**
 * An AIChatAgent that is a SUB-AGENT, started on this version over the
 * storage an ai-chat@0.12.3 sub-agent left (a full dump the release wrote
 * inside a sub-agent: 6 messages), read once it has come to rest, against
 * an AIChatAgent sub-agent born on this version that settled one turn. Its
 * target differs from a root's by the one allowance: the release's tables
 * a sub-agent keeps, EMPTY. Anything else it differs by is listed.
 *
 * This runs in the local test pool. It says what the storage is made of;
 * it cannot show what a deployment does to a sub-agent's storage at its
 * first start after the upgrade.
 */
describe("an AIChatAgent sub-agent upgraded over a release's storage", () => {
  it("is made of what an AIChatAgent sub-agent born on this version is made of, and the release's tables it keeps are empty", async () => {
    // A reset stub stays broken: each call takes a new one.
    const step = async (
      root: string,
      what: "seed" | "end" | "turn" | "busy" | "shape"
    ) =>
      JSON.parse(
        await (
          await getAgentByName(env.ResponseAgent, root)
        ).subAgentShapeStepForTest("child", what)
      ) as unknown;

    // What an AIChatAgent sub-agent keeps of the release, EMPTY: a
    // sub-agent empties a table where a root drops it.
    const mayStayEmpty: string[] = [
      // The M2 exception, as at a root.
      ...RELEASE_FIBER_TABLES,
      "cf_agent_tool_runs",
      "cf_agents_chat_progress",
      "cf_ai_chat_agent_tool_milestones",
      "cf_ai_chat_agent_tool_runs",
      "cf_ai_chat_request_context"
    ];

    const upgraded = `chat-sub-shape-${crypto.randomUUID()}`;
    await step(upgraded, "seed");
    await step(upgraded, "end").catch(() => {});
    const { shape: migrated } = await settledShape(
      async () => (await step(upgraded, "shape")) as StorageShape,
      { busy: async () => (await step(upgraded, "busy")) as boolean }
    );

    const born = `chat-sub-shape-born-here-${crypto.randomUUID()}`;
    expect(await step(born, "turn")).toBe("completed");
    const bornHere = (await step(born, "shape")) as StorageShape;

    expect(shapeDifferences(migrated, bornHere, { mayStayEmpty })).toEqual([]);
  }, 60_000);
});
