import { env, runDurableObjectAlarm } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";

/**
 * `PiHarnessOptions` requires only the `harness` factory. Without
 * `defaults`, a session has no model, so pi leaves its prompts unanswered
 * until one is set.
 */
describe("a harness without defaults", () => {
  function stub() {
    return env.PI_NO_DEFAULTS_TEST.get(
      env.PI_NO_DEFAULTS_TEST.idFromName(crypto.randomUUID())
    );
  }

  it("leaves a prompt unanswered while no model is set", async () => {
    const harness = stub();
    const response = await harness.prompt("hello");

    expect(response.status).toBe("unanswered");
    expect(response.reason).toBe("no_model");
    // Nothing stays scheduled. The prompt's own wake can still be armed or
    // running when the response returns. While it runs, the alarm reads null
    // until the driver arms its fallback, so wait for the job to go first.
    await vi.waitFor(
      async () => {
        expect(await harness.wakeJobs()).toEqual([]);
        expect(await harness.alarmTime()).toBeNull();
      },
      { timeout: 5000, interval: 20 }
    );
    // And nothing re-armed: there is no alarm left to run.
    expect(await runDurableObjectAlarm(harness)).toBe(false);
    expect(await harness.alarmTime()).toBeNull();
  });

  it("answers once the session's model is set", async () => {
    const harness = stub();
    await harness.setFauxModel();
    const response = await harness.prompt("hello");

    expect(response.status).toBe("done");
    expect(response.text).toBe("echo: hello");
  });
});
