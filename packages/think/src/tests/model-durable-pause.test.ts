// Records runs of the real Think as observations for `everystate conform` against
// models/DurablePause.tla, with the actions-public fixture (no new agent).
import { env } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { recorded } from "./model-traces";
import { describe, expect, it } from "vitest";

const open = () => getAgentByName(env.ThinkActionsAgent, crypto.randomUUID());
/**
 * The modelled variables the fixture can read: each call's state (parked while
 * `pendingApprovals()` lists it; afterwards what its decision returned), the
 * charges, the later messages.
 */
async function observe(
  agent: Awaited<ReturnType<typeof open>>,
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
/** What a decision did: the action ran and returned something, or it was denied. */
const outcome = (result: unknown) => {
  if (result === undefined || result === null) return undefined;
  const status = (result as { status?: string }).status;
  if (status === "rejected") return "denied";
  return status === "error" ? undefined : "ran";
};
/** The user messages stored after the one that parked the pause. */
const laterMessages = async (agent: Awaited<ReturnType<typeof open>>) =>
  ((await agent.getMessages()) as Array<{ role: string }>).filter(
    (message) => message.role === "user"
  ).length - 1;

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
    await recorded("DurablePause.approve-both", r.trace);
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
    await recorded("DurablePause.approve-twice", r.trace);
  }, 30_000);
  it("reject", async () => {
    const r = await start("pause and charge 5");
    r.trace.push(await observe(r.agent, r.ids, r.decided, 0, 0));
    await decide(r, r.ids[0], false);
    r.trace.push(
      await observe(r.agent, r.ids, r.decided, 0, await r.agent.charged())
    );
    await recorded("DurablePause.reject", r.trace);
  }, 30_000);
  it("later-message-then-approve", async () => {
    const r = await start("pause and charge 5");
    r.trace.push(await observe(r.agent, r.ids, r.decided, 0, 0));
    await r.agent.say("just talk, one");
    r.trace.push(
      await observe(
        r.agent,
        r.ids,
        r.decided,
        await laterMessages(r.agent),
        await r.agent.charged()
      )
    );
    await decide(r, r.ids[0], true);
    r.trace.push(
      await observe(
        r.agent,
        r.ids,
        r.decided,
        await laterMessages(r.agent),
        await r.agent.charged()
      )
    );
    await recorded("DurablePause.later-message-then-approve", r.trace);
  }, 30_000);
});
