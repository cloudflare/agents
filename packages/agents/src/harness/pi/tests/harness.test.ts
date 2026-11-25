import { env } from "cloudflare:workers";
import {
  abortAllDurableObjects,
  evictDurableObject,
  runDurableObjectAlarm
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { PiHarnessTestObject } from "./worker";

/**
 * What `PiHarness` itself promises: pi opens over the object's SQLite, and
 * one wake job keeps pi's work going across eviction and crashes. Pi's own
 * features (the inbox, aborts, continues, forks, …) are pi's to test; the
 * fixture reaches them through pi's API, as an app does.
 */

type Stub = DurableObjectStub<PiHarnessTestObject>;

function fresh(name: string = crypto.randomUUID()): Stub {
  return env.PI_HARNESS_TEST.getByName(name);
}

/** Poll `read` until `done` says yes, for up to `ms`; returns the last value. */
async function poll<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  ms = 2_000
): Promise<T> {
  const deadline = Date.now() + ms;
  let value = await read();
  while (!done(value) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    value = await read();
  }
  return value;
}

/**
 * Evict the object the way the runtime evicts an idle one: once nothing is
 * in flight. Resolves "kept" if the object still holds work after `ms`.
 */
async function evictWhenIdle(
  stub: Stub,
  ms = 2_000
): Promise<"evicted" | "kept"> {
  return Promise.race([
    evictDurableObject(stub).then(() => "evicted" as const),
    new Promise<"kept">((resolve) => setTimeout(() => resolve("kept"), ms))
  ]);
}

/** Whether the alarm clears, as a wake with nothing to do leaves it. */
async function alarmCleared(stub: Stub): Promise<boolean> {
  return (
    (await poll(
      () => stub.alarmTime(),
      (alarm) => alarm === null
    )) === null
  );
}

/** Poll until the fixture's parked tool or gate has recorded its task id. */
async function parked(stub: Stub) {
  expect(
    await poll(
      () => stub.parkedTask(),
      (id) => id !== null
    )
  ).not.toBe(null);
}

/** Poll until the harness has no wake job, as a call parked on a signal leaves it. */
async function quiet(stub: Stub) {
  expect(
    await poll(
      () => stub.wakeJobTime(),
      (time) => time === null
    )
  ).toBe(null);
}

describe("PiHarness", () => {
  it("answers a prompt with a tool call and keeps the transcript across eviction", async () => {
    const stub = fresh();
    const first = await stub.prompt("multiply 4");
    expect(first).toMatchObject({ status: "done", text: "tool said: 12" });
    expect(first.messages).toEqual(["multiply 4", "", "12", "tool said: 12"]);

    await evictDurableObject(stub);
    expect(await stub.messages()).toEqual(first.messages);
    expect(await stub.prompt("hello")).toMatchObject({ text: "echo: hello" });
  });

  it("keeps long and unusual text exactly across eviction", async () => {
    // pi's SqliteStorage writes short rows as JSON arrays and long ones
    // column by column; both must round-trip through Durable Object SQLite.
    const stub = fresh();
    const odd = 'big:emoji 🦊, lone \ud800 surrogate, quote " and \\';
    const long = `big:${"long text 🦊 ".repeat(1_500)}\udfff`;
    await stub.prompt(odd);
    await stub.prompt(long);

    await evictDurableObject(stub);
    // Compared as JSON, which escapes lone surrogates: a raw one in a
    // failure report breaks the test pool's connection.
    expect(JSON.stringify(await stub.messages())).toBe(
      JSON.stringify([odd, `got ${odd.length}`, long, `got ${long.length}`])
    );
  });

  it("leaves no wake job or alarm once pi is idle, so the object can be evicted", async () => {
    const stub = fresh();
    expect((await stub.prompt("hello")).text).toBe("echo: hello");
    expect(await alarmCleared(stub)).toBe(true);
    expect(await stub.wakeJobs()).toEqual([]);
    const before = await stub.instance();

    expect(await evictWhenIdle(stub)).toBe("evicted");
    expect(await stub.instance()).not.toBe(before);
  });

  it("keeps a heartbeat while work runs", async () => {
    const stub = fresh();
    const submission = await stub.submit("gate");
    await stub.gateStarted(1);
    const time = await poll(
      () => stub.wakeJobTime(),
      (at) => at !== null && at > Date.now()
    );
    // The test heartbeat is a second.
    expect(time).toBeGreaterThan(Date.now());
    expect(time! - Date.now()).toBeLessThanOrEqual(1_000);
    await stub.release();
    await stub.wait(submission);
    expect(await alarmCleared(stub)).toBe(true);
  });

  it("lets an object whose tool waits in memory be evicted, and reruns the replay-safe tool from the heartbeat", async () => {
    const name = crypto.randomUUID();
    let stub = fresh(name);
    const submission = await stub.submit("hold");
    await stub.holdStarted(1);
    const instance = await stub.instance();

    // Nothing holds the object while the tool waits without I/O.
    expect(await evictWhenIdle(stub)).toBe("evicted");
    // The heartbeat restarts it, and pi runs the tool again.
    stub = fresh(name);
    await runDurableObjectAlarm(stub);
    await stub.holdStarted(2);
    expect(await stub.instance()).not.toBe(instance);
    expect(await stub.releaseHold()).toBe(true);
    expect(await stub.wait(submission)).toMatchObject({
      status: "done",
      text: "tool said: held after 2 runs"
    });
  });

  it("lets evicted objects' harnesses be collected", async () => {
    const name = crypto.randomUUID();
    for (let i = 0; i < 5; i++) {
      const stub = fresh(name);
      expect(await stub.prompt("hello")).toMatchObject({ status: "done" });
      await evictDurableObject(stub);
    }
    const stub = fresh(name);
    expect(await stub.messages()).toHaveLength(10);
    expect(await stub.countLiveHarnesses()).toBe(1);
  });

  it("resumes a replay-safe tool after a crash mid-call, from the wake job's alarm", async () => {
    const name = crypto.randomUUID();
    let stub = fresh(name);
    const submission = await stub.submit("gate");
    await stub.gateStarted(1);

    await abortAllDurableObjects();
    stub = fresh(name);
    await runDurableObjectAlarm(stub);
    await stub.gateStarted(2);
    await stub.release();
    expect(await stub.wait(submission)).toMatchObject({
      status: "done",
      text: "tool said: released after 2 runs"
    });
  });

  it("reports an unsafe tool interrupted by a crash to the model instead of rerunning it", async () => {
    const name = crypto.randomUUID();
    let stub = fresh(name);
    const submission = await stub.submit("gate-unsafe");
    await stub.gateStarted(1);
    await abortAllDurableObjects();
    stub = fresh(name);
    await runDurableObjectAlarm(stub);

    const result = await stub.wait(submission);
    expect(result.status).toBe("done");
    expect(result.text).toMatch(/^tool failed: /);
    expect(await stub.gateRuns()).toBe(1);
  });

  it("recovers every conversation's run after a crash, from one alarm", async () => {
    const name = crypto.randomUUID();
    let stub = fresh(name);
    const sessions = [
      undefined,
      await stub.createSession(),
      await stub.createSession()
    ];
    const submissions = await Promise.all(
      sessions.map((session) => stub.submit("gate", session))
    );
    await stub.gateStarted(3);

    await abortAllDurableObjects();
    stub = fresh(name);
    await runDurableObjectAlarm(stub);
    await stub.gateStarted(6);
    await stub.release();
    const results = await Promise.all(submissions.map((id) => stub.wait(id)));
    expect(results.map((result) => result.status)).toEqual([
      "done",
      "done",
      "done"
    ]);
    expect(await stub.pending()).toBe(0);
  });

  it("sets the alarm for pi's sleeping retry, so the object can be evicted until then", async () => {
    const stub = fresh(`retry:${crypto.randomUUID()}`);
    const submission = await stub.submit("flaky");
    // The first generation fails as retryable; pi sleeps until its retry.
    const wake = await poll(
      () => stub.piWake(),
      (value) => value.at !== undefined
    );
    expect(wake).toEqual({ active: false, at: expect.any(Number) });
    expect(
      await poll(
        () => stub.alarmTime(),
        (at) => at === wake.at
      )
    ).toBe(wake.at);
    await evictDurableObject(stub);

    // The alarm restarts the object at the retry, and pi runs it.
    expect(await stub.wait(submission)).toMatchObject({
      status: "done",
      text: "echo: flaky"
    });
  });

  it("resumes a due sleep while other work keeps pi active", async () => {
    const stub = fresh();
    // A foreground run stays active: its tool waits in memory.
    const submission = await stub.submit("hold");
    await stub.holdStarted(1);
    // A background task sleeps briefly, as a retry backoff does.
    await stub.remindAt(Date.now() + 1_000);
    expect(await stub.liveReminders()).toBe(1);

    expect(
      await poll(
        () => stub.liveReminders(),
        (n) => n === 0,
        5_000
      )
    ).toBe(0);
    expect(await stub.releaseHold()).toBe(true);
    await stub.wait(submission);
  });

  it("leaves one alarm, at the deadline, for a background task sleeping days out", async () => {
    const stub = fresh();
    await stub.prompt("hello");
    const until = Date.now() + 3 * 24 * 60 * 60_000;
    await stub.remindAt(until);

    expect(
      await poll(
        () => stub.alarmTime(),
        (at) => at === until
      )
    ).toBe(until);
    expect(await stub.piWake()).toEqual({ active: false, at: until });
    expect(await stub.wakeJobs()).toEqual(["pi-wake"]);
    // No heartbeat: past two of them, the alarm is still the deadline.
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(await stub.alarmTime()).toBe(until);
  });

  it("completes the wake after pi ends a tool call its restart limit cut off", async () => {
    const name = `park:${crypto.randomUUID()}`;
    let stub = fresh(name);
    const submission = await stub.submit("gate");
    await stub.gateStarted(1);
    await abortAllDurableObjects();
    stub = fresh(name);
    await runDurableObjectAlarm(stub);
    const result = await stub.wait(submission);
    expect(result.text).toContain("Tool gate was interrupted once");
    expect(await stub.gateRuns()).toBe(1);
    expect(
      await poll(
        () => stub.wakeJobs(),
        (jobs) => jobs.length === 0
      )
    ).toEqual([]);
    expect(await stub.alarmTime()).toBeNull();
  });

  it("completes a per-session wake job left by a version before Pi 1.4", async () => {
    const stub = fresh();
    await stub.addLegacyWakeJob();
    expect(await stub.wakeJobs()).toContain("pi-wake:1");
    await runDurableObjectAlarm(stub);
    expect(
      await poll(
        () => stub.wakeJobs(),
        (jobs) => jobs.length === 0
      )
    ).toEqual([]);
    expect((await stub.prompt("hello")).text).toBe("echo: hello");
  });

  it("keeps the wake job, a heartbeat later, when its dispatch keeps failing", async () => {
    const stub = fresh();
    await stub.prompt("hello");
    await stub.failWakes(true);
    const before = Date.now();
    await stub.wakeJobDueNow();
    await runDurableObjectAlarm(stub);
    const time = await poll(
      () => stub.wakeJobTime(),
      (at) => at !== null && at > Date.now()
    );
    expect(time).not.toBeNull();
    expect(time! - before).toBeGreaterThanOrEqual(1_000);

    // Once a dispatch gets through, pi is idle and the job completes.
    await stub.failWakes(false);
    await stub.wakeJobDueNow();
    await runDurableObjectAlarm(stub);
    await quiet(stub);
  });

  it("reopens pi from what it committed after a storage error fails its Session", async () => {
    const stub = fresh();
    await stub.prompt("hello");
    expect(await stub.submitThroughStorageError("lost")).not.toBe("submitted");
    const again = await stub.prompt("again");
    expect(again).toMatchObject({ status: "done", text: "echo: again" });
    expect(again.messages).toEqual([
      "hello",
      "echo: hello",
      "again",
      "echo: again"
    ]);
  });

  it("resumes a run a storage error interrupted, from the wake job", async () => {
    const stub = fresh();
    const submission = await stub.submit("gate");
    await stub.gateStarted(1);
    // Fails pi's Session mid-run, which aborts the gate tool. Nothing calls
    // pi until the gate reruns: the heartbeat reopens pi, which resumes it.
    expect(await stub.submitThroughStorageError("one")).not.toBe("submitted");
    await stub.gateStarted(2);
    await stub.release();
    expect(await stub.wait(submission)).toMatchObject({
      status: "done",
      text: "tool said: released after 2 runs"
    });
  });

  it("opens pi again on the next call after dispose()", async () => {
    const stub = fresh();
    await stub.prompt("hello");
    await stub.dispose();
    expect((await stub.prompt("again")).messages).toEqual([
      "hello",
      "echo: hello",
      "again",
      "echo: again"
    ]);
  });
});

describe("PiHarness with parked tool calls", () => {
  it("lets a tool parked on a signal hibernate, then finish when it arrives", async () => {
    const name = crypto.randomUUID();
    let stub = fresh(name);
    const submission = await stub.submit("approval");
    await parked(stub);
    // Parked on a signal only: no work and no time, so no wake job or alarm.
    await quiet(stub);
    expect(await stub.piWake()).toEqual({ active: false });
    expect(await stub.alarmTime()).toBeNull();

    await abortAllDurableObjects();
    stub = fresh(name);
    expect(await stub.approve("approved")).toBe("delivered");
    expect((await stub.wait(submission)).text).toBe("tool said: approved");
  });

  it("arms the wake before a signal, so the woken call survives a crash", async () => {
    const name = crypto.randomUUID();
    let stub = fresh(name);
    const submission = await stub.submit("approval-gate");
    await parked(stub);
    await quiet(stub);

    expect(await stub.approve("ok")).toBe("delivered");
    expect(await stub.wakeJobTime()).not.toBeNull();
    await stub.gateStarted(1);

    await abortAllDurableObjects();
    // Only the alarm can restart the call now: nothing touches the object.
    await new Promise((resolve) => setTimeout(resolve, 4_000));
    stub = fresh(name);
    expect(await stub.gateRuns()).toBe(2);
    await stub.release();
    expect((await stub.wait(submission)).text).toBe(
      "tool said: ok after 2 runs"
    );
  }, 30_000);

  it("wakes a call parked with a deadline from the alarm after eviction", async () => {
    const name = crypto.randomUUID();
    let stub = fresh(name);
    const submission = await stub.submit("deadline");
    await parked(stub);
    expect(await stub.wakeJobTime()).not.toBeNull();
    await evictDurableObject(stub);
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    stub = fresh(name);
    // Already answered by the time anything asks.
    expect(await stub.waitWithin(submission, 100)).toMatchObject({
      status: "done",
      text: "tool said: woke expired"
    });
  }, 30_000);

  it("runs a parked call's cancel() when the session is aborted after eviction", async () => {
    const name = crypto.randomUUID();
    let stub = fresh(name);
    const submission = await stub.submit("approval-gate");
    await parked(stub);
    await quiet(stub);
    await evictDurableObject(stub);
    stub = fresh(name);
    await stub.abort();
    expect(await stub.wait(submission)).toMatchObject({
      status: "unanswered",
      reason: "aborted"
    });
    expect(await stub.cancels()).toBe(1);
    expect(await alarmCleared(stub)).toBe(true);
  }, 30_000);

  it("holds a tool call at a beforeTool gate until its signal, rerunning the hook on each open", async () => {
    const name = crypto.randomUUID();
    let stub = fresh(name);
    const submission = await stub.submit("multiply 77");
    await parked(stub);
    await quiet(stub);
    expect(await stub.gateHookRuns()).toBe(1);
    await evictDurableObject(stub);
    stub = fresh(name);
    // Pi runs the gate again when it reopens, so it must be idempotent.
    await stub.pending();
    expect(
      await poll(
        () => stub.gateHookRuns(),
        (runs) => runs >= 2
      )
    ).toBe(2);
    await quiet(stub);
    expect(await stub.approve("go", "gate")).toBe("delivered");
    expect((await stub.wait(submission)).text).toBe("tool said: 231");
  }, 30_000);

  it("wakes a tool waiting on its subagent with the subagent's answer", async () => {
    const stub = fresh();
    const submission = await stub.submit("subagent:hello");
    expect((await stub.wait(submission)).text).toBe("tool said: echo: hello");
    const child = (await stub.sessions()).find((id) => id !== 1);
    expect(await stub.messages(child)).toEqual(["hello", "echo: hello"]);
  }, 30_000);

  it("wakes a tool waiting on its subagent after a crash while the subagent runs", async () => {
    const name = crypto.randomUUID();
    let stub = fresh(name);
    const submission = await stub.submit("subagent:gate");
    await parked(stub);
    await stub.gateStarted(1);
    await abortAllDurableObjects();
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    stub = fresh(name);
    await stub.release();
    expect((await stub.wait(submission)).text).toBe(
      "tool said: tool said: released after 2 runs"
    );
  }, 30_000);
});
