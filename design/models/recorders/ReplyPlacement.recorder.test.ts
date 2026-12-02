// Records runs of the real Think as observations for `everystate conform` against
// design/models/ReplyPlacement.tla: the action that happened and the stored messages after it.
import { env } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { describe, expect, it, vi } from "vitest";

const E = env as unknown as Record<string, DurableObjectNamespace>;
type Snap = { roles: Array<{ id: string; role: string }>; leaf: string | null };
/** Model ids are 1, 2, … in the order the real ids first appear. */
function recorder() {
  const ids = new Map<string, number>();
  const num = (id: string | null) => {
    if (id === null) return 0;
    if (!ids.has(id)) ids.set(id, ids.size + 1);
    return ids.get(id) as number;
  };
  let ops = 0;
  let resets = 0;
  const trace: unknown[] = [
    {
      state: {
        leaf: 0,
        role: Array(6).fill("none"),
        ops: 0,
        resets: 0,
        clears: 0
      }
    }
  ];
  return {
    num,
    step(action: string, params: number[], snap: Snap) {
      const role = Array(6).fill("none");
      for (const m of snap.roles) role[num(m.id) - 1] = m.role;
      trace.push(params.length > 0 ? { action, params } : { action });
      if (action === "Reset") resets++;
      else ops++;
      trace.push({
        state: { role, leaf: num(snap.leaf), ops, resets, clears: 0 }
      });
    },
    done: () => JSON.stringify(trace)
  };
}
// oxlint-disable-next-line no-explicit-any
const open = async (name: string) =>
  // oxlint-disable-next-line typescript/no-explicit-any -- a recorder calls fixture methods by name
  (await getAgentByName(E.ModelReplyPlacement as never, name)) as any;

describe("ReplyPlacement: recorded runs", () => {
  it("two-questions", async () => {
    const agent = await open(crypto.randomUUID());
    const r = recorder();
    await agent.ask("q1", "one");
    r.step("Submit", [r.num("q1")], await agent.snap());
    await agent.ask("q2", "two");
    const snap = await agent.snap();
    r.step("Submit", [snap.roles.length - 1], snap);
    expect(r.done()).toBe("TRACE two-questions");
  });
  it("continue-last", async () => {
    const agent = await open(crypto.randomUUID());
    const r = recorder();
    await agent.ask("q1", "one");
    r.step("Submit", [r.num("q1")], await agent.snap());
    await agent.continueDirect();
    r.step("ContinueLast", [], await agent.snap());
    expect(r.done()).toBe("TRACE continue-last");
  });
  it("same-id-again", async () => {
    const agent = await open(crypto.randomUUID());
    const r = recorder();
    await agent.ask("q1", "one");
    r.step("Submit", [r.num("q1")], await agent.snap());
    await agent.ask("q1", "another text under the same id");
    r.step("Submit", [r.num("q1")], await agent.snap());
    expect(r.done()).toBe("TRACE same-id-again");
  });
  it("reset-mid-reply", async () => {
    const name = crypto.randomUUID();
    const r = recorder();
    await (await open(name)).beginSlow("q1");
    await vi.waitFor(
      async () => expect(await (await open(name)).streamedYet()).toBe(true),
      { timeout: 10_000, interval: 20 }
    );
    const before = await (await open(name)).snap();
    r.step("Submit", [r.num("q1")], before);
    await (await open(name)).goFast();
    await (await open(name)).reset().catch(() => {});
    await vi.waitFor(
      async () =>
        expect((await (await open(name)).snap()).roles.length).toBe(2),
      { timeout: 30_000, interval: 50 }
    );
    expect(await (await open(name)).stable()).toBe(true);
    r.step("Reset", [], await (await open(name)).snap());
    expect(r.done()).toBe("TRACE reset-mid-reply");
  }, 60_000);
});
