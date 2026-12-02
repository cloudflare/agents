// Records runs of the real Think as observations for `everystate conform` against
// design/models/DurablePause.tla, with the actions-public fixture (no new agent).
import { env } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { describe, expect, it } from "vitest";

// oxlint-disable-next-line no-explicit-any
const open = async () =>
  (await getAgentByName(
    // oxlint-disable-next-line typescript/no-explicit-any -- a recorder calls fixture methods by name
    (env as any).ThinkActionsAgent,
    crypto.randomUUID()
    // oxlint-disable-next-line typescript/no-explicit-any -- a recorder calls fixture methods by name
  )) as any;
/**
 * The modelled variables the fixture can read: each call's state (parked while
 * `pendingApprovals()` lists it; afterwards what its decision returned), the
 * charges, the later messages.
 */
async function observe(
  // oxlint-disable-next-line typescript/no-explicit-any -- a recorder calls fixture methods by name
  agent: any,
  ids: string[],
  decided: Record<string, string>,
  messages: number,
  exec?: number
) {
  const pending = new Set(
    ((await agent.pendingApprovals()) as Array<{ executionId: string }>).map(
      (p) => p.executionId
    )
  );
  const st: Record<string, unknown> = { "...": 0 };
  ids.forEach((id, i) => {
    if (pending.has(id)) st[String(i + 1)] = "parked";
    else if (decided[id]) st[String(i + 1)] = decided[id];
  });
  return {
    state: {
      st,
      messages,
      resets: 0,
      ...(exec !== undefined && { exec: { "1": exec, "...": 0 } })
    }
  };
}
const outcome = (result: unknown) =>
  (result as { status?: string } | null)?.status === "rejected"
    ? "denied"
    : (result as { status?: string } | null)?.status === "error"
      ? undefined
      : "ran";

describe("DurablePause: recorded runs", () => {
  const start = async (text: string) => {
    const agent = await open();
    await agent.say(text);
    const ids = (
      (await agent.pendingApprovals()) as Array<{ executionId: string }>
    ).map((p) => p.executionId);
    return {
      agent,
      ids,
      decided: {} as Record<string, string>,
      trace: [] as unknown[]
    };
  };
  const decide = async (
    r: Awaited<ReturnType<typeof start>>,
    id: string,
    approve: boolean
  ) => {
    const result = approve
      ? await r.agent.approveExecution(id)
      : await r.agent.rejectExecution(id, "too much");
    const o = outcome(result);
    if (o && !r.decided[id]) r.decided[id] = o;
    expect(await r.agent.idleForTest()).toBe(true);
  };
  it("approve-both", async () => {
    const r = await start("pause twice");
    r.trace.push(await observe(r.agent, r.ids, r.decided, 0));
    await decide(r, r.ids[0], true);
    r.trace.push(await observe(r.agent, r.ids, r.decided, 0));
    await decide(r, r.ids[1], true);
    r.trace.push(await observe(r.agent, r.ids, r.decided, 0));
    expect(JSON.stringify(r.trace)).toBe("TRACE approve-both");
  }, 30_000);
  it("approve-twice", async () => {
    const r = await start("pause and charge 5");
    r.trace.push(await observe(r.agent, r.ids, r.decided, 0, 0));
    await decide(r, r.ids[0], true);
    r.trace.push(
      await observe(r.agent, r.ids, r.decided, 0, await r.agent.charged())
    );
    await decide(r, r.ids[0], true);
    r.trace.push(
      await observe(r.agent, r.ids, r.decided, 0, await r.agent.charged())
    );
    expect(JSON.stringify(r.trace)).toBe("TRACE approve-twice");
  }, 30_000);
  it("reject", async () => {
    const r = await start("pause and charge 5");
    r.trace.push(await observe(r.agent, r.ids, r.decided, 0, 0));
    await decide(r, r.ids[0], false);
    r.trace.push(
      await observe(r.agent, r.ids, r.decided, 0, await r.agent.charged())
    );
    expect(JSON.stringify(r.trace)).toBe("TRACE reject");
  }, 30_000);
  it("later-message-then-approve", async () => {
    const r = await start("pause and charge 5");
    r.trace.push(await observe(r.agent, r.ids, r.decided, 0, 0));
    await r.agent.say("just talk, one");
    r.trace.push(
      await observe(r.agent, r.ids, r.decided, 1, await r.agent.charged())
    );
    await decide(r, r.ids[0], true);
    r.trace.push(
      await observe(r.agent, r.ids, r.decided, 1, await r.agent.charged())
    );
    expect(JSON.stringify(r.trace)).toBe("TRACE later-message-then-approve");
  }, 30_000);
});
