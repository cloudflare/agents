// Records runs of the real Think for `everystate conform` against design/models/Admission.tla
// (Policy = "queue": submissions always queue).
import { env } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { recorded } from "./model-traces";
import { describe, expect, it, vi } from "vitest";
const open = (name: string) => getAgentByName(env.ModelAdmission, name);
const IDS = ["s1", "s2", "s3"];
const obs = async (name: string, arrived: number, resets = 0) => ({
  state: { shown: await (await open(name)).shown(IDS), arrived, resets }
});
const atModel = (name: string) =>
  vi.waitFor(
    async () => expect(await (await open(name)).atModel()).toBe(true),
    { timeout: 10_000, interval: 20 }
  );

describe("Admission: recorded runs", () => {
  it("two-in-order", async () => {
    const name = crypto.randomUUID();
    const trace: unknown[] = [await obs(name, 0)];
    await (await open(name)).hold(true);
    await (await open(name)).submit("s1");
    await atModel(name);
    trace.push(await obs(name, 1));
    await (await open(name)).submit("s2");
    trace.push(await obs(name, 2));
    await (await open(name)).release();
    await (await open(name)).settle("s1");
    await (await open(name)).settle("s2");
    trace.push(await obs(name, 2));
    await recorded("Admission.two-in-order", trace);
  }, 40_000);
  it("cancel-while-waiting", async () => {
    const name = crypto.randomUUID();
    const trace: unknown[] = [await obs(name, 0)];
    await (await open(name)).hold(true);
    await (await open(name)).submit("s1");
    await atModel(name);
    await (await open(name)).submit("s2");
    trace.push(await obs(name, 2));
    await (await open(name)).cancel("s2");
    trace.push(await obs(name, 2));
    await (await open(name)).release();
    await (await open(name)).settle("s1");
    trace.push(await obs(name, 2));
    expect(await (await open(name)).modelCalls()).toBe(1);
    await recorded("Admission.cancel-while-waiting", trace);
  }, 40_000);
  it("reset-while-running", async () => {
    const name = crypto.randomUUID();
    const trace: unknown[] = [await obs(name, 0)];
    await (await open(name)).hold(true);
    await (await open(name)).submit("s1");
    await atModel(name);
    await (await open(name)).submit("s2");
    trace.push(await obs(name, 2));
    await (await open(name)).hold(false);
    await (await open(name)).reset().catch(() => {});
    await vi.waitFor(
      async () =>
        expect(await (await open(name)).settle("s2")).toBe("completed"),
      { timeout: 30_000, interval: 100 }
    );
    trace.push(await obs(name, 2, 1));
    await recorded("Admission.reset-while-running", trace);
  }, 60_000);
});
