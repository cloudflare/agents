import type { ToolExecutionOptions } from "ai";
import { describe, expect, it } from "vitest";
import type { Workspace } from "./apps";
import { catalogTools, turnCatalogFor } from "./catalog";
import {
  createToolSearchTools,
  guardCatalogTools,
  type TurnCatalog
} from "./tool-search";

const member: Workspace = { connected: ["github", "calendar"], role: "member" };

const options: ToolExecutionOptions<Record<string, unknown>> = {
  toolCallId: "call-1",
  messages: [],
  context: {}
};

/** The two tools, over a catalog the test can change between "turns". */
function toolsFor(workspace: Workspace) {
  let catalog: TurnCatalog = turnCatalogFor(workspace);
  const tools = createToolSearchTools(() => catalog);
  return {
    tools,
    nextTurn(next: Workspace) {
      catalog = turnCatalogFor(next);
    }
  };
}

type Tools = ReturnType<typeof createToolSearchTools>;

/** A tool's result. These tools return one value, never a stream. */
async function settle<T>(result: T | PromiseLike<T> | AsyncIterable<T>) {
  const value = await result;
  if (typeof value === "object" && value && Symbol.asyncIterator in value) {
    throw new Error("expected one result, got a stream");
  }
  return value as T;
}

async function search(tools: Tools, query: string) {
  const execute = tools.search_tools.execute;
  if (!execute) throw new Error("search_tools has no execute");
  return settle(execute({ query }, options));
}

async function call(
  tools: Tools,
  name: string,
  input: Record<string, unknown>
) {
  const execute = tools.call_tool.execute;
  if (!execute) throw new Error("call_tool has no execute");
  return settle(execute({ name, input }, options));
}

describe("search_tools", () => {
  it("finds reachable tools, with their input schema", async () => {
    const { tools } = toolsFor(member);
    const result = await search(tools, "list open pull requests");
    expect(result.tools[0]?.name).toBe("github_list_pull_requests");
    expect(result.tools[0]?.inputSchema).toMatchObject({
      type: "object",
      required: ["repo"]
    });
  });

  it("names tools out of reach, and why, without their schema", async () => {
    const { tools } = toolsFor(member);
    const result = await search(tools, "slack channel messages");
    expect(result.tools.map((found) => found.name)).not.toContain(
      "slack_read_channel"
    );
    expect(result.outOfReach).toContainEqual({
      name: "slack_read_channel",
      reason: "Slack is not connected. Ask the user to connect it."
    });
  });

  it("finds what the next turn's catalog reaches", async () => {
    const { tools, nextTurn } = toolsFor(member);
    nextTurn({ ...member, connected: [...member.connected, "slack"] });
    const result = await search(tools, "slack channel messages");
    expect(result.tools.map((found) => found.name)).toContain(
      "slack_read_channel"
    );
  });
});

describe("call_tool", () => {
  it("runs a reachable tool with validated input", async () => {
    const { tools } = toolsFor(member);
    const result = await call(tools, "calendar_list_events", { day: "today" });
    expect(result).toMatchObject({ day: "today" });
  });

  it("refuses a tool whose app was disconnected", async () => {
    const { tools, nextTurn } = toolsFor({
      ...member,
      connected: [...member.connected, "slack"]
    });
    nextTurn(member);
    await expect(
      call(tools, "slack_send_message", { channel: "#web", text: "hi" })
    ).rejects.toThrow("Slack is not connected");
  });

  it("refuses an admin-only tool for a member", async () => {
    const { tools } = toolsFor({ ...member, connected: ["stripe"] });
    await expect(
      call(tools, "stripe_refund_payment", { paymentId: "pi_3A" })
    ).rejects.toThrow("for admins only");
  });

  it("refuses input that does not match the tool's schema", async () => {
    const { tools } = toolsFor(member);
    await expect(call(tools, "calendar_list_events", {})).rejects.toThrow(
      "Invalid input for calendar_list_events"
    );
  });

  it("keeps the tool's own approval rule", async () => {
    const admin: Workspace = { connected: ["stripe"], role: "admin" };
    const { tools, nextTurn } = toolsFor(admin);
    const needsApproval = tools.call_tool.needsApproval;
    if (typeof needsApproval !== "function") throw new Error("expected a rule");
    const refund = { name: "stripe_refund_payment", input: { paymentId: "x" } };
    const revenue = { name: "stripe_get_revenue", input: { period: "week" } };
    expect(await needsApproval(refund, options)).toBe(true);
    expect(await needsApproval(revenue, options)).toBe(false);
    // Out of reach: no approval prompt, the call is refused instead.
    nextTurn({ ...admin, role: "member" });
    expect(await needsApproval(refund, options)).toBe(false);
  });
});

describe("guardCatalogTools (naive mode)", () => {
  function guarded(workspace: Workspace) {
    let catalog: TurnCatalog = turnCatalogFor(workspace);
    return {
      tools: guardCatalogTools(catalogTools(), () => catalog),
      nextTurn(next: Workspace) {
        catalog = turnCatalogFor(next);
      }
    };
  }

  it("registers every catalog tool, reachable or not", () => {
    const { tools } = guarded(member);
    expect(Object.keys(tools)).toEqual(Object.keys(catalogTools()));
  });

  it("runs a reachable tool", async () => {
    const { tools } = guarded(member);
    const execute = tools.calendar_list_events?.execute;
    if (!execute) throw new Error("expected execute");
    expect(await settle(execute({ day: "today" }, options))).toMatchObject({
      day: "today"
    });
  });

  it("refuses a call approved after access was revoked", async () => {
    const admin: Workspace = { connected: ["stripe"], role: "admin" };
    const { tools, nextTurn } = guarded(admin);
    const refund = tools.stripe_refund_payment;
    if (typeof refund?.needsApproval !== "function" || !refund.execute) {
      throw new Error("expected an approval rule and execute");
    }
    const input = { paymentId: "pi_3A" };
    expect(await refund.needsApproval(input, options)).toBe(true);
    nextTurn({ ...admin, role: "member" });
    await expect(settle(refund.execute(input, options))).rejects.toThrow(
      "for admins only"
    );
  });
});
