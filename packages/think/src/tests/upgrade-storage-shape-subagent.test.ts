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
 * A Think that is a SUB-AGENT, started on this version over the storage a
 * think@0.24.0 sub-agent left (a full dump the release wrote inside a
 * sub-agent: 12 messages, a parked approval), read once it has come to
 * rest, against a Think sub-agent born on this version that settled one
 * turn. Its target differs from a root's by the one allowance: the
 * release's tables a sub-agent keeps, EMPTY. Anything else it differs by
 * is listed.
 *
 * This runs in the local test pool. It says what the storage is made of;
 * it cannot show what a deployment does to a sub-agent's storage at its
 * first start after the upgrade.
 */
describe("a Think sub-agent upgraded over a release's storage", () => {
  it("is made of what a Think sub-agent born on this version is made of, and the release's tables it keeps are empty", async () => {
    // A reset stub stays broken: each call takes a new one.
    const step = async (
      root: string,
      what: "seed" | "end" | "turn" | "busy" | "shape"
    ) =>
      JSON.parse(
        await (
          await getAgentByName(env.ThinkActionsAgent, root)
        ).subAgentShapeStepForTest("child", what)
      ) as unknown;

    // What a Think sub-agent keeps of the release, EMPTY: a sub-agent
    // empties a table where a root drops it.
    const mayStayEmpty = [
      // The M2 exception, as at a root.
      ...RELEASE_FIBER_TABLES,
      "cf_agent_tool_runs",
      "cf_agents_chat_progress",
      // Empty for THIS dump: its one stream is the reply that was being
      // streamed, which the upgrade continues. A sub-agent's ENDED reply
      // streams are not moved at its first start; they stay here, with
      // their rows, until a turn that is continued asks for one.
      "cf_agents_stream_blocks",
      "cf_agents_streams",
      "cf_think_action_ledger",
      "cf_think_action_pending_approvals",
      "cf_think_scheduled_tasks",
      "cf_think_submissions"
    ];

    const upgraded = `think-sub-shape-${crypto.randomUUID()}`;
    await step(upgraded, "seed");
    await step(upgraded, "end").catch(() => {});
    const { shape: migrated } = await settledShape(
      async () => (await step(upgraded, "shape")) as StorageShape,
      { busy: async () => (await step(upgraded, "busy")) as boolean }
    );

    const born = `think-sub-shape-born-here-${crypto.randomUUID()}`;
    expect(await step(born, "turn")).toBe("completed");
    const bornHere = (await step(born, "shape")) as StorageShape;

    expect(shapeDifferences(migrated, bornHere, { mayStayEmpty })).toEqual([
      // Kept by a sub-agent with its emptied Streams tables: the release's
      // mark of their schema.
      "KV key cf_agents:streams_schema_version: only in the upgraded object"
    ]);
  }, 60_000);
});
