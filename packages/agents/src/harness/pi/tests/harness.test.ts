import { env } from "cloudflare:workers";
import {
  abortAllDurableObjects,
  evictDurableObject,
  runDurableObjectAlarm
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { PiHarnessTestObject } from "./worker";

function fresh(
  name: string = crypto.randomUUID()
): DurableObjectStub<PiHarnessTestObject> {
  return env.PI_HARNESS_TEST.getByName(name);
}

/**
 * Make the wake job due now, with its dispatch failing, and return how far
 * out the failure reschedules it, from just before it was due.
 */
/**
 * Fail the wake job's dispatch once and return how far ahead it was put:
 * `delay` from before the alarm ran (at least the backoff), and `left`,
 * what is left of it once the new time was seen (at most the backoff, as
 * the job was put back before that, whatever its retries took).
 */
async function failOnce(
  stub: DurableObjectStub<PiHarnessTestObject>
): Promise<{ delay: number; left: number }> {
  const before = Date.now();
  await stub.wakeJobDueNow();
  // The alarm may already be running by itself.
  await runDurableObjectAlarm(stub);
  let time = await stub.wakeJobTime();
  for (let i = 0; i < 200 && (time === null || time <= Date.now()); i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    time = await stub.wakeJobTime();
  }
  expect(time).not.toBeNull();
  return { delay: time! - before, left: time! - Date.now() };
}

/**
 * Evict the object the way the runtime evicts an idle one: once nothing is
 * in flight. The pool never evicts an idle object by itself, so without
 * this a test cannot see work that only lives in memory being lost.
 *
 * `evictDurableObject` drains in-flight work first. Resolves "kept" if the
 * object is still holding work after `ms`; `evicted` then settles once
 * that work drains.
 */
async function evictWhenIdle(
  stub: DurableObjectStub<PiHarnessTestObject>,
  ms = 2_000
): Promise<{ result: "evicted" | "kept"; evicted: Promise<void> }> {
  const evicted = evictDurableObject(stub);
  const result = await Promise.race([
    evicted.then(() => "evicted" as const),
    new Promise<"kept">((resolve) => setTimeout(() => resolve("kept"), ms))
  ]);
  return { result, evicted };
}

/**
 * Poll the live reminder count until it is at most `count`, for up to `ms`.
 * Returns the last count read.
 */
async function liveRemindersWithin(
  stub: DurableObjectStub<PiHarnessTestObject>,
  count: number,
  ms: number
): Promise<number> {
  const deadline = Date.now() + ms;
  let live = await stub.liveReminders();
  while (live > count && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    live = await stub.liveReminders();
  }
  return live;
}

/** Whether the alarm clears within a second, as a completed wake leaves it. */
async function alarmCleared(
  stub: DurableObjectStub<PiHarnessTestObject>
): Promise<boolean> {
  let alarm = await stub.alarmTime();
  for (let i = 0; i < 50 && alarm !== null; i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    alarm = await stub.alarmTime();
  }
  return alarm === null;
}

/**
 * Wait until the wake's alarm is armed. A due wake's alarm may be firing at
 * the moment of the read (unset until the run re-arms it).
 */
async function alarmArmed(
  stub: DurableObjectStub<PiHarnessTestObject>
): Promise<boolean> {
  let alarm = await stub.alarmTime();
  for (let i = 0; i < 100 && alarm === null; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    alarm = await stub.alarmTime();
  }
  return alarm !== null;
}

/**
 * Run the wake's alarm once it is armed. The runtime may fire a due alarm
 * between the armed check and the run, leaving nothing to run: then wait for
 * the heartbeat to re-arm it and try again.
 */
async function runArmedAlarm(
  stub: DurableObjectStub<PiHarnessTestObject>
): Promise<boolean> {
  for (let attempt = 0; attempt < 5; attempt++) {
    if (!(await alarmArmed(stub))) return false;
    if (await runDurableObjectAlarm(stub)) return true;
  }
  return false;
}

describe("PiHarness on pi-durable", () => {
  it("answers a prompt with a tool call and keeps the transcript across eviction", async () => {
    const stub = fresh();
    const first = await stub.prompt("multiply 4");
    expect(first).toMatchObject({ status: "done", text: "tool said: 12" });
    expect(first.messages).toEqual(["multiply 4", "", "12", "tool said: 12"]);
    expect(await stub.pending()).toEqual([]);

    await evictDurableObject(stub);
    expect(await stub.messages()).toEqual(first.messages);

    const second = await stub.prompt("hello");
    expect(second).toMatchObject({ status: "done", text: "echo: hello" });
  });

  it("keeps long and unusual text exactly across eviction", async () => {
    // pi's SqliteStorage writes rows of little text as JSON arrays and longer
    // ones bound column by column; both must round-trip through Durable
    // Object SQLite, emoji and lone surrogates included. (Long enough for a
    // bound row, short enough not to start compaction.)
    const stub = fresh();
    const odd = 'big:emoji 🦊, lone \ud800 surrogate, quote " and \\';
    const long = `big:${"long text 🦊 ".repeat(1_500)}\udfff`;
    const short = await stub.prompt(odd);
    const big = await stub.prompt(long);
    expect(short).toMatchObject({ status: "done", text: `got ${odd.length}` });
    expect(big).toMatchObject({ status: "done", text: `got ${long.length}` });

    await evictDurableObject(stub);
    // Compared as JSON, which escapes lone surrogates: a raw one in a
    // failure report breaks the test pool's connection.
    expect(JSON.stringify(await stub.messages())).toBe(
      JSON.stringify([odd, `got ${odd.length}`, long, `got ${long.length}`])
    );
  });

  it("evicts an object with nothing in flight once its wake has completed", async () => {
    const stub = fresh();
    expect((await stub.prompt("hello")).text).toBe("echo: hello");
    expect(await alarmCleared(stub)).toBe(true);
    const before = await stub.instance();

    expect((await evictWhenIdle(stub)).result).toBe("evicted");
    expect(await stub.instance()).not.toBe(before);
  });

  it("holds the object while a tool waits without I/O, so the tool runs once", async () => {
    const stub = fresh();
    const receipt = await stub.submit("hold");
    await stub.holdStarted(1);
    const instance = await stub.instance();

    // Nothing but the wake's wait keeps the object alive while the tool
    // waits.
    const eviction = await evictWhenIdle(stub);
    expect(eviction.result).toBe("kept");
    // The alarm firing does not move the work to a new instance.
    expect(await runArmedAlarm(stub)).toBe(true);
    expect(await runArmedAlarm(stub)).toBe(true);
    expect(await stub.instance()).toBe(instance);

    expect(await stub.releaseHold()).toBe(true);
    expect(await stub.wait(receipt.operationId)).toMatchObject({
      status: "done",
      text: "tool said: held after 1 runs"
    });
    expect(await stub.holdRuns()).toBe(1);
    // With pi idle, the object drains and the eviction completes.
    await eviction.evicted;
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

  it("dedupes a submission by operation id", async () => {
    const stub = fresh();
    const receipt = await stub.submit("hello", { operationId: "op-1" });
    const again = await stub.submit("hello", { operationId: "op-1" });
    expect(receipt).toMatchObject({ operationId: "op-1", accepted: true });
    expect(again).toMatchObject({ operationId: "op-1", accepted: false });
    expect((await stub.wait("op-1")).status).toBe("done");
    expect(await stub.messages()).toEqual(["hello", "echo: hello"]);
  });

  it("refuses an operation id Pi cannot store as plain text", async () => {
    const stub = fresh();
    for (const operationId of ["", "op-\ud800", "op-\u0000"]) {
      expect(await stub.trySubmit("hello", { operationId })).toMatchObject({
        error: "StorageRequestError"
      });
    }
    expect(await stub.messages()).toEqual([]);
    await stub.submit("hello", { operationId: "op-ok" });
    expect((await stub.wait("op-ok")).status).toBe("done");
  });

  it("places an input as the entry the caller names, queued or not", async () => {
    const name = crypto.randomUUID();
    let stub = fresh(name);
    const scheduled = { kind: "app.scheduled", data: { job: "daily" } };
    const first = await stub.submit("hello", {
      operationId: "op-1",
      entry: scheduled
    });
    expect((await stub.wait(first.operationId)).text).toBe("echo: hello");
    const again = await stub.submit("hello", {
      operationId: "op-1",
      entry: scheduled
    });
    expect(again.accepted).toBe(false);

    // Queued behind a run, and across a crash while it waits.
    const gate = await stub.submit("gate");
    await stub.gateStarted(1);
    const approval = await stub.submit("approved: run the migration", {
      entry: { kind: "app.approval", data: { approved: true } }
    });
    await abortAllDurableObjects();
    stub = fresh(name);
    await runDurableObjectAlarm(stub);
    await stub.gateStarted(2);
    await stub.release();
    await stub.wait(gate.operationId);
    expect((await stub.wait(approval.operationId)).text).toBe(
      "echo: approved: run the migration"
    );

    const entries = await stub.entries();
    expect(entries.filter((entry) => entry.role === "user")).toEqual([
      {
        kind: "app.scheduled",
        data: '{"job":"daily"}',
        role: "user",
        text: "hello"
      },
      { kind: "pi.user", data: "null", role: "user", text: "gate" },
      {
        kind: "app.approval",
        data: '{"approved":true}',
        role: "user",
        text: "approved: run the migration"
      }
    ]);
  });

  it("lets a tool parked on a signal hibernate, then finish when it arrives", async () => {
    const name = crypto.randomUUID();
    let stub = fresh(name);
    const op = await stub.submit("approval");
    for (let i = 0; i < 200 && (await stub.parkedTask()) === null; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(await stub.parkedTask()).not.toBeNull();
    // Parked on a signal only: no work and no time, so no wake job or alarm.
    for (let i = 0; i < 200 && (await stub.wakeJobTime()) !== null; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(await stub.piWake()).toEqual({ active: false });
    expect(await stub.wakeJobTime()).toBeNull();
    expect(await stub.alarmTime()).toBeNull();

    await abortAllDurableObjects();
    stub = fresh(name);
    expect(await stub.approve("approved")).toBe("delivered");
    expect((await stub.wait(op.operationId)).text).toBe("tool said: approved");
  });

  it("settles an input as usual when the task to notify does not exist", async () => {
    const stub = fresh();
    const notify = { taskId: 999_999, key: "answered" };
    const receipt = await stub.submit("hello", { notify });
    expect(await stub.storedNotify(receipt.operationId)).toEqual(notify);
    expect((await stub.wait(receipt.operationId)).text).toBe("echo: hello");
  });

  it("hands pi the task to notify when a continue settles", async () => {
    const stub = fresh();
    const notify = { taskId: 999_999, key: "answered" };
    const receipt = await stub.continueSession(undefined, notify);
    expect(await stub.storedNotify(receipt.operationId)).toEqual(notify);
  });

  it("answers follow-ups queued while a run is going, in order", async () => {
    const stub = fresh();
    const gate = await stub.submit("gate");
    await stub.gateStarted(1);
    const one = await stub.submit("one");
    const two = await stub.submit("two");
    await stub.release();
    expect((await stub.wait(gate.operationId)).text).toBe(
      "tool said: released after 1 runs"
    );
    expect((await stub.wait(one.operationId)).text).toBe("echo: one");
    expect((await stub.wait(two.operationId)).text).toBe("echo: two");
    const messages = await stub.messages();
    expect(messages.slice(-4)).toEqual([
      "one",
      "echo: one",
      "two",
      "echo: two"
    ]);
  });

  it("steers a whenIdle: reject input into a run, and refuses it when idle", async () => {
    const stub = fresh();
    const idle = await stub.trySubmit("late", {
      whenBusy: "steer",
      whenIdle: "reject",
      operationId: "op-late"
    });
    expect(idle).toMatchObject({
      error: "ConversationIdle",
      conversationIdle: true
    });
    expect(await stub.pending()).toEqual([]);
    expect(await stub.messages()).toEqual([]);

    const gate = await stub.submit("gate");
    await stub.gateStarted(1);
    // Nothing was saved, so the same operation id is admitted while busy.
    const steered = await stub.trySubmit("late", {
      whenBusy: "steer",
      whenIdle: "reject",
      operationId: "op-late"
    });
    expect(steered).toMatchObject({ receipt: { accepted: true } });
    await stub.release();
    await stub.wait(gate.operationId);
    expect(await stub.wait("op-late")).toMatchObject({ status: "done" });
    expect(await stub.messages()).toContain("late");
    expect(await alarmCleared(stub)).toBe(true);
  });

  it("refuses a whenBusy: reject input while a run is going, saving nothing", async () => {
    const stub = fresh();
    // Idle: admitted like any other input.
    const idle = await stub.trySubmit("hello", {
      whenBusy: "reject",
      operationId: "op-idle"
    });
    expect(idle).toEqual({
      receipt: { operationId: "op-idle", session: "1", accepted: true }
    });
    expect((await stub.wait("op-idle")).text).toBe("echo: hello");

    const gate = await stub.submit("gate");
    await stub.gateStarted(1);
    const busy = await stub.trySubmit("nightly", {
      whenBusy: "reject",
      operationId: "op-nightly"
    });
    expect(busy).toMatchObject({
      error: "ConversationBusy",
      conversationBusy: true
    });
    expect(await stub.pending()).toEqual([
      { operationId: gate.operationId, session: "1", status: "running" }
    ]);
    // Retrying an admitted operation id is deduped, not refused.
    expect(
      await stub.trySubmit("gate", {
        whenBusy: "reject",
        operationId: gate.operationId
      })
    ).toMatchObject({ receipt: { accepted: false } });

    await stub.release();
    await stub.wait(gate.operationId);
    // Nothing was saved, so the same operation id is admitted once idle.
    const later = await stub.trySubmit("nightly", {
      whenBusy: "reject",
      operationId: "op-nightly"
    });
    expect(later).toMatchObject({ receipt: { accepted: true } });
    expect((await stub.wait("op-nightly")).text).toBe("echo: nightly");
    expect(
      (await stub.messages()).filter((text) => text === "nightly")
    ).toHaveLength(1);
    expect(await alarmCleared(stub)).toBe(true);
  });

  it("resumes a replay-safe tool after an eviction mid-call, woken by the wake job's alarm", async () => {
    const name = crypto.randomUUID();
    let stub = fresh(name);
    const receipt = await stub.submit("gate");
    await stub.gateStarted(1);
    // The wake job keeps a heartbeat while it waits on pi's running work.
    expect(await alarmArmed(stub)).toBe(true);

    // Graceful eviction waits for the in-flight step, which is the point of
    // the heartbeat, so crash the object instead.
    await abortAllDurableObjects();
    stub = fresh(name);
    // The alarm restarts the object; pi reopens and reruns the safe tool.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await stub.gateStarted(2);
    await stub.release();

    const result = await stub.wait(receipt.operationId);
    expect(result).toMatchObject({
      status: "done",
      text: "tool said: released after 2 runs"
    });
    expect(await stub.gateRuns()).toBe(2);
  });

  it("reports an unsafe tool interrupted by an eviction to the model instead of rerunning it", async () => {
    const name = crypto.randomUUID();
    let stub = fresh(name);
    const receipt = await stub.submit("gate-unsafe");
    await stub.gateStarted(1);
    await abortAllDurableObjects();
    stub = fresh(name);
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const result = await stub.wait(receipt.operationId);
    expect(result.status).toBe("done");
    expect(result.text).toMatch(/^tool failed: /);
    expect(await stub.gateRuns()).toBe(1);
  });

  it("waits on a run longer than the wait budget across several wakes", async () => {
    const stub = fresh();
    // pi's work runs inside the alarm that started it, and alarms have a
    // 15 minute wall-time limit, so one wake never waits longer than this.
    await stub.setWaitBudget(100);
    const receipt = await stub.submit("gate");
    await stub.gateStarted(1);

    // Each wait ends at the budget and steps the wake again, which starts
    // the next wait. Without the budget, one wait lasts the whole run.
    const start = await stub.wakeSteps();
    let steps = start;
    for (let i = 0; i < 100 && steps < start + 3; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      steps = await stub.wakeSteps();
    }
    expect(steps - start).toBeGreaterThanOrEqual(3);

    await stub.release();
    expect((await stub.wait(receipt.operationId)).text).toBe(
      "tool said: released after 1 runs"
    );
    expect(await stub.gateRuns()).toBe(1);
  });

  it("aborts the running work", async () => {
    const stub = fresh();
    const receipt = await stub.submit("gate");
    await stub.gateStarted(1);
    await stub.abort();
    const result = await stub.wait(receipt.operationId);
    expect(result.status).toBe("unanswered");
    expect(await stub.pending()).toEqual([]);
  });

  it("keeps an onAbort: keep input queued through a session abort", async () => {
    const stub = fresh();
    const running = await stub.submit("gate");
    await stub.gateStarted(1);
    const kept = await stub.submit("one", { onAbort: "keep" });
    const withdrawn = await stub.submit("two");
    const steered = await stub.submit("four", { whenBusy: "steer" });
    // The abort answers what it withdrew, to hand back to the senders.
    expect(await stub.abort()).toEqual({
      withdrawn: [
        {
          session: "1",
          operationId: withdrawn.operationId,
          input: "two",
          whenBusy: "followUp"
        },
        {
          session: "1",
          operationId: steered.operationId,
          input: "four",
          whenBusy: "steer"
        }
      ]
    });

    expect((await stub.wait(running.operationId)).status).toBe("unanswered");
    expect(await stub.wait(withdrawn.operationId)).toMatchObject({
      status: "unanswered",
      reason: "aborted"
    });
    expect(await stub.waitWithin(kept.operationId, 300)).toBe("waiting");
    expect(await stub.pending()).toEqual([
      { operationId: kept.operationId, session: "1", status: "queued" }
    ]);

    // The next input places the kept one first.
    const next = await stub.submit("three");
    expect(await stub.wait(kept.operationId)).toMatchObject({
      status: "done",
      text: "echo: one"
    });
    expect(await stub.wait(next.operationId)).toMatchObject({
      status: "done",
      text: "echo: three"
    });
  });

  it("watches the session's view through a run, and a late watch shows the same transcript", async () => {
    const stub = fresh();
    const watching = stub.watch();
    const receipt = await stub.submit("multiply 5");
    await stub.wait(receipt.operationId);
    const watched = await watching;
    expect(watched.sawRun).toBe(true);
    const messages = await stub.messages();
    expect(watched.texts).toEqual(messages);
    expect(await stub.watchTexts()).toEqual(messages);
    expect(await stub.pagedTexts(2)).toEqual(messages);
  });

  it("completes the wake once pi is idle, leaving no alarm", async () => {
    const stub = fresh();
    const receipt = await stub.submit("hello");
    await stub.wait(receipt.operationId);
    expect(await alarmCleared(stub)).toBe(true);
    // The next submit wakes it again.
    expect((await stub.prompt("again")).text).toBe("echo: again");
  });

  it("sets the alarm for pi's sleeping retry, so the object can be evicted until then", async () => {
    const name = `retry:${crypto.randomUUID()}`;
    const stub = fresh(name);
    const receipt = await stub.submit("flaky");
    // The first generation fails as retryable; pi sleeps until its retry.
    let wake = await stub.piWake();
    for (let i = 0; i < 100 && wake.at === undefined; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      wake = await stub.piWake();
    }
    expect(wake).toEqual({ active: false, at: expect.any(Number) });
    // onWake moved the wake job to the retry, not the heartbeat.
    let alarm = await stub.alarmTime();
    for (let i = 0; i < 50 && alarm !== wake.at; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      alarm = await stub.alarmTime();
    }
    expect(alarm).toBe(wake.at);
    // pi holds no timer, so nothing keeps the object in memory.
    await evictDurableObject(stub);

    // The alarm restarts the object at the retry, and pi runs it.
    const result = await stub.wait(receipt.operationId);
    expect(result).toMatchObject({ status: "done", text: "echo: flaky" });
  });

  it.each(["", "nowake:"])(
    "resumes a due sleep while other work keeps pi active (%s)",
    async (variant) => {
      const stub = fresh(`${variant}${crypto.randomUUID()}`);
      // A foreground run stays active: its tool waits in memory, committing
      // nothing, so nothing else kicks pi's scheduler.
      const receipt = await stub.submit("hold");
      await stub.holdStarted(1);
      // A background task sleeps briefly, as a retry backoff does.
      await stub.remindAt(Date.now() + 1_000);
      expect(await stub.liveReminders()).toBe(1);

      expect(await liveRemindersWithin(stub, 0, 5_000)).toBe(0);

      expect(await stub.releaseHold()).toBe(true);
      expect((await stub.wait(receipt.operationId)).text).toBe(
        "tool said: held after 1 runs"
      );
    }
  );

  it.each(["retry:", "nowake:retry:"])(
    "runs pi's retry in one session while another session's run stays active (%s)",
    async (variant) => {
      const stub = fresh(`${variant}${crypto.randomUUID()}`);
      const held = await stub.submit("hold");
      await stub.holdStarted(1);
      // The first generation fails as retryable, and pi sleeps two seconds
      // before its retry, beside the held run.
      const session = await stub.createSession();
      const flaky = await stub.submit("flaky", { session });
      expect(
        await stub.waitWithin(flaky.operationId, 8_000, session)
      ).toMatchObject({
        status: "done",
        text: "echo: flaky"
      });

      expect(await stub.releaseHold()).toBe(true);
      expect((await stub.wait(held.operationId)).text).toBe(
        "tool said: held after 1 runs"
      );
    }
  );

  it("resumes a sleep that became the earliest during the wait", async () => {
    const stub = fresh();
    const receipt = await stub.submit("hold");
    await stub.holdStarted(1);
    const start = Date.now();
    await stub.remindAt(start + 6_000);
    // A sooner sleep moves pi's `at` while the wait is sleeping toward the
    // later one.
    await stub.remindAt(start + 1_000);

    expect(await liveRemindersWithin(stub, 1, 4_000)).toBe(1);
    expect(Date.now() - start).toBeLessThan(6_000);

    expect(await stub.releaseHold()).toBe(true);
    await stub.wait(receipt.operationId);
  });

  it("resumes a sleep due after the wait budget, in the next wait", async () => {
    const stub = fresh();
    await stub.setWaitBudget(100);
    const receipt = await stub.submit("hold");
    await stub.holdStarted(1);
    await stub.remindAt(Date.now() + 1_000);

    expect(await liveRemindersWithin(stub, 0, 5_000)).toBe(0);

    expect(await stub.releaseHold()).toBe(true);
    await stub.wait(receipt.operationId);
  });

  it("continues a run that ended unanswered, without a new message", async () => {
    const stub = fresh();
    expect(await stub.prompt("flaky")).toMatchObject({
      status: "unanswered",
      reason: "model_error"
    });

    const receipt = await stub.continueSession("again");
    expect(receipt).toEqual({
      operationId: "again",
      session: "1",
      accepted: true
    });
    expect(await stub.continueSession("again")).toMatchObject({
      accepted: false
    });
    expect(await stub.wait(receipt.operationId)).toMatchObject({
      status: "done",
      text: "echo: flaky"
    });
    // The failed answer stays in the transcript, empty; the model never sees it.
    expect(await stub.messages()).toEqual(["flaky", "", "echo: flaky"]);
  });

  it("ends a run at the session's turn limit, and a continue answers it", async () => {
    const stub = fresh(`turns:${crypto.randomUUID()}`);
    // The round that reaches the limit still runs its tool.
    expect(await stub.prompt("multiply 3")).toMatchObject({
      status: "unanswered",
      reason: "turn_limit",
      messages: ["multiply 3", "", "9"]
    });
    const receipt = await stub.continueSession();
    expect(await stub.wait(receipt.operationId)).toMatchObject({
      status: "done",
      text: "tool said: 9"
    });
  });

  it("settles a continue with nothing to answer as unanswered", async () => {
    const stub = fresh();
    await stub.prompt("hello");
    const receipt = await stub.continueSession();
    expect(await stub.wait(receipt.operationId)).toMatchObject({
      status: "unanswered",
      reason: "nothing_to_answer"
    });
    expect(await stub.messages()).toEqual(["hello", "echo: hello"]);
  });

  it("answers after a sleeping retry without onWake, on pi's own timer", async () => {
    const stub = fresh(`nowake:retry:${crypto.randomUUID()}`);
    const result = await stub.prompt("flaky");
    expect(result).toMatchObject({ status: "done", text: "echo: flaky" });
  });

  it.each(["park:", "nowake:park:"])(
    "ends a tool call pi's restart limit cut off, and the wake completes (%s)",
    async (variant) => {
      const name = `${variant}${crypto.randomUUID()}`;
      let stub = fresh(name);
      const receipt = await stub.submit("gate");
      await stub.gateStarted(1);
      await abortAllDurableObjects();
      stub = fresh(name);
      // The alarm restarts the object. pi ends the cut-off tool call with an
      // error result instead of running it again, and the run goes on.
      await runDurableObjectAlarm(stub);
      const result = await stub.wait(receipt.operationId);
      expect(result.status).toBe("done");
      expect(result.text).toContain("Tool gate was interrupted once");
      expect(await stub.gateRuns()).toBe(1);
      expect(await stub.pending()).toEqual([]);
      let jobs = await stub.wakeJobs();
      for (let i = 0; i < 100 && jobs.length > 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        jobs = await stub.wakeJobs();
      }
      expect(jobs).toEqual([]);
      expect(await stub.alarmTime()).toBeNull();
      expect(await stub.piWake()).toEqual({ active: false });
    }
  );

  it("hands a per-session wake job from before Pi 1.4 over to the one wake", async () => {
    const stub = fresh();
    await stub.addLegacyWakeJob();
    expect(await stub.wakeJobs()).toContain("pi-wake:1");
    await runDurableObjectAlarm(stub);
    let jobs = await stub.wakeJobs();
    for (let i = 0; i < 100 && jobs.length > 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      jobs = await stub.wakeJobs();
    }
    // pi has nothing to do, so the one wake completed too.
    expect(jobs).toEqual([]);
    expect((await stub.prompt("hello")).text).toBe("echo: hello");
  });

  it("answers every one of many submissions made to one session at once", async () => {
    const stub = fresh();
    const inputs = Array.from({ length: 12 }, (_, n) => `burst ${n}`);
    const receipts = await Promise.all(
      inputs.map((input) => stub.submit(input))
    );
    const results = await Promise.all(
      receipts.map((receipt) => stub.wait(receipt.operationId))
    );
    expect(results.map((result) => result.text)).toEqual(
      inputs.map((input) => `echo: ${input}`)
    );
    // Each input is followed by its own answer, whatever order they ran in.
    const messages = await stub.messages();
    expect(messages).toHaveLength(inputs.length * 2);
    for (let i = 0; i < messages.length; i += 2) {
      expect(messages[i + 1]).toBe(`echo: ${messages[i]}`);
    }
    expect(await stub.pending()).toEqual([]);
  });

  it("recovers every session's run after a crash, from one alarm", async () => {
    const name = crypto.randomUUID();
    let stub = fresh(name);
    const sessions = [
      "1",
      await stub.createSession(),
      await stub.createSession()
    ];
    const receipts = await Promise.all(
      sessions.map((session) => stub.submit("gate", { session }))
    );
    await stub.gateStarted(3);

    await abortAllDurableObjects();
    stub = fresh(name);
    // Run the wake alarm, unless its 1s heartbeat already fired on its own
    // while the three gates started. The gate runs below prove the recovery.
    await runDurableObjectAlarm(stub);
    // Each session's safe tool runs again.
    await stub.gateStarted(6);
    await stub.release();

    const results = await Promise.all(
      receipts.map((receipt, i) => stub.wait(receipt.operationId, sessions[i]))
    );
    expect(results.map((result) => result.status)).toEqual([
      "done",
      "done",
      "done"
    ]);
    expect(await stub.pending()).toEqual([]);
  });

  it("reopens pi from what it committed after a storage error fails its Session", async () => {
    const stub = fresh();
    const first = await stub.prompt("hello");
    expect(first.text).toBe("echo: hello");

    // A commit hits the error, which fails pi's Session: the submit rejects,
    // with the error or with SessionFailed.
    expect(await stub.submitThroughStorageError("lost")).not.toBe("submitted");

    // The next call opens pi again, over what it had committed.
    const again = await stub.prompt("again");
    expect(again).toMatchObject({ status: "done", text: "echo: again" });
    expect(again.messages).toEqual([
      "hello",
      "echo: hello",
      "again",
      "echo: again"
    ]);
  });

  it("resumes a run a storage error interrupted, woken by the wake job", async () => {
    const stub = fresh();
    const receipt = await stub.submit("gate");
    await stub.gateStarted(1);

    // Fails pi's Session mid-run, which aborts the gate tool.
    expect(await stub.submitThroughStorageError("one")).not.toBe("submitted");

    // Nothing calls pi from here until the gate reruns: the wake job reopens
    // pi, which resumes the replay-safe tool. With onWake wired, the wake
    // job was sleeping on the failed pi until the wait budget, which pi no
    // longer ends by calling onWake; pi closing must end that sleep.
    await stub.gateStarted(2);
    await stub.release();
    expect(await stub.wait(receipt.operationId)).toMatchObject({
      status: "done",
      text: "tool said: released after 2 runs"
    });
  });

  it("keeps the wake job when its dispatch keeps failing, backing off to 10 minutes", async () => {
    const stub = fresh();
    expect((await stub.prompt("hello")).text).toBe("echo: hello");
    // Let the prompt's wake complete first.
    let jobs = await stub.wakeJobs();
    for (let i = 0; i < 100 && jobs.length > 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      jobs = await stub.wakeJobs();
    }
    expect(jobs).toEqual([]);
    await stub.failWakeSteps(true);

    // Each alarm dispatches the job three times before it gives up. The
    // delay starts at the 1s test heartbeat and doubles up to 10 minutes.
    const delays: { delay: number; left: number }[] = [];
    for (let i = 0; i < 12; i++) {
      delays.push(await failOnce(stub));
    }
    const expected = [
      1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 256_000,
      512_000, 600_000, 600_000
    ];
    for (const [i, { delay, left }] of delays.entries()) {
      expect(delay).toBeGreaterThanOrEqual(expected[i]);
      // Put back once its retries ended, however long they took: no more
      // than the backoff is left when the new time is seen.
      expect(left).toBeLessThanOrEqual(expected[i]);
    }

    // A dispatch that gets through resets the backoff. pi is idle, so the
    // job completes.
    await stub.failWakeSteps(false);
    await stub.wakeJobDueNow();
    await runDurableObjectAlarm(stub);
    let time = await stub.wakeJobTime();
    for (let i = 0; i < 200 && time !== null; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      time = await stub.wakeJobTime();
    }
    expect(time).toBeNull();

    await stub.failWakeSteps(true);
    const { delay, left } = await failOnce(stub);
    expect(delay).toBeGreaterThanOrEqual(1_000);
    expect(left).toBeLessThanOrEqual(1_000);
  });

  it("counts a memory-limit reset that fails pi during the wake's wait against the alarm breaker", async () => {
    const name = crypto.randomUUID();
    const stub = fresh(name);
    await stub.submit("gate");
    // The wake's alarm is waiting on the running gate tool.
    await stub.gateStarted(1);

    // The storage error that fails pi's Session is a memory-limit reset.
    expect(
      await stub.submitThroughStorageError(
        "one",
        "Durable Object's isolate exceeded its memory limit and was reset."
      )
    ).not.toBe("submitted");

    // The breaker resets the object once it records the strike. The reopened
    // pi reruns the gate tool, which keeps the alarm's work outstanding, so
    // nothing clears the strike while the test reads it.
    // The reset and pi's reopening take seconds on a loaded machine: the
    // wait is on the strike, bounded well past that.
    let strikes = 0;
    for (let i = 0; i < 1000 && strikes === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      strikes = await fresh(name)
        .memoryLimitStrikes()
        .catch(() => 0);
    }
    expect(strikes).toBe(1);
  }, 40_000);

  it("leaves one alarm, at the deadline, for a background task sleeping days out", async () => {
    const stub = fresh();
    expect((await stub.prompt("hello")).text).toBe("echo: hello");
    const until = Date.now() + 3 * 24 * 60 * 60_000;
    await stub.remindAt(until);

    let alarm = await stub.alarmTime();
    for (let i = 0; i < 100 && alarm !== until; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      alarm = await stub.alarmTime();
    }
    expect(await stub.piWake()).toEqual({ active: false, at: until });
    expect(alarm).toBe(until);
    expect(await stub.wakeJobs()).toEqual(["pi-wake"]);
    expect(await stub.wakeJobTime()).toBe(until);

    // No heartbeat: past two of them, the alarm is still the deadline.
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(await stub.alarmTime()).toBe(until);
    expect(await stub.wakeJobTime()).toBe(until);
  });

  it("opens pi again on the next call after dispose()", async () => {
    const stub = fresh();
    expect((await stub.prompt("hello")).text).toBe("echo: hello");
    await stub.dispose();
    const again = await stub.prompt("again");
    expect(again).toMatchObject({ status: "done", text: "echo: again" });
    expect(again.messages).toEqual([
      "hello",
      "echo: hello",
      "again",
      "echo: again"
    ]);
  });

  it("keeps sessions separate", async () => {
    const stub = fresh();
    const other = await stub.createSession();
    await stub.prompt("root");
    await stub.prompt("side", other);
    expect(await stub.messages()).toEqual(["root", "echo: root"]);
    expect(await stub.messages(other)).toEqual(["side", "echo: side"]);
    expect((await stub.listSessions()).map((session) => session.id)).toEqual([
      "1",
      other
    ]);
  });
});

describe("PiHarness after a failed run (settings.afterFailedRun)", () => {
  /** Fail a run with a follow-up queued behind it; return the follow-up's id. */
  async function failWithFollowUp(
    stub: DurableObjectStub<PiHarnessTestObject>
  ) {
    const failing = await stub.submit("gate-fail");
    await stub.gateStarted(1);
    const followUp = await stub.submit("one");
    await stub.release();
    expect(await stub.wait(failing.operationId)).toMatchObject({
      status: "unanswered",
      reason: "model_error"
    });
    return followUp.operationId;
  }

  it("keeps the follow-up queued, with no wake, until the next submit", async () => {
    const stub = fresh();
    const followUp = await failWithFollowUp(stub);
    expect(await stub.waitWithin(followUp, 300)).toBe("waiting");
    expect(await stub.pending()).toEqual([
      { operationId: followUp, session: "1", status: "queued" }
    ]);
    expect(await alarmCleared(stub)).toBe(true);

    // The next input runs a boundary: the kept follow-up goes first.
    const next = await stub.submit("two");
    expect(await stub.wait(followUp)).toMatchObject({
      status: "done",
      text: "echo: one"
    });
    expect(await stub.wait(next.operationId)).toMatchObject({
      status: "done",
      text: "echo: two"
    });
    expect(await stub.pending()).toEqual([]);
  });

  it("withdraws a kept follow-up on abort", async () => {
    const stub = fresh();
    const followUp = await failWithFollowUp(stub);
    expect(await stub.abort(followUp)).toBe(true);
    expect(await stub.wait(followUp)).toMatchObject({
      status: "unanswered",
      reason: "aborted"
    });
    expect(await stub.pending()).toEqual([]);
  });
});

/** Poll until the fixture's parked tool or gate has recorded its task id. */
async function parked(stub: DurableObjectStub<PiHarnessTestObject>) {
  for (let i = 0; i < 300 && (await stub.parkedTask()) === null; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(await stub.parkedTask()).not.toBeNull();
}

/** Poll until the harness has no wake job, as a call parked on a signal leaves it. */
async function quiet(stub: DurableObjectStub<PiHarnessTestObject>) {
  for (let i = 0; i < 300 && (await stub.wakeJobTime()) !== null; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(await stub.wakeJobTime()).toBeNull();
}

describe("PiHarness with parked tool calls", () => {
  // Without onWake, nothing but the harness arms the wake for the work a
  // signal starts, so a crash while it runs would leave it stranded.
  it("schedules the wake before a signal, so the woken call survives a crash", async () => {
    const name = `nowake:${crypto.randomUUID()}`;
    let stub = fresh(name);
    const op = await stub.submit("approval-gate");
    await parked(stub);
    await quiet(stub);

    expect(await stub.approve("ok")).toBe("delivered");
    expect(await stub.wakeJobTime()).not.toBeNull();
    expect(await alarmArmed(stub)).toBe(true);
    await stub.gateStarted(1);

    await abortAllDurableObjects();
    // Only the alarm can restart the call now: nothing touches the object.
    await new Promise((resolve) => setTimeout(resolve, 4_000));
    stub = fresh(name);
    expect(await stub.gateRuns()).toBe(2);
    await stub.release();
    expect((await stub.wait(op.operationId)).text).toBe(
      "tool said: ok after 2 runs"
    );
  }, 30_000);

  it("wakes a call parked with a deadline from the alarm after eviction", async () => {
    const name = crypto.randomUUID();
    let stub = fresh(name);
    const op = await stub.submit("deadline");
    await parked(stub);
    // A deadline is a time pi needs a wake for.
    expect(await stub.wakeJobTime()).not.toBeNull();
    await evictDurableObject(stub);
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    stub = fresh(name);
    // Already answered by the time anything asks.
    const result = await stub.waitWithin(op.operationId, 100);
    expect(result).toMatchObject({
      status: "done",
      text: "tool said: woke expired"
    });
  }, 30_000);

  it("runs a parked call's cancel() when the session is aborted after eviction", async () => {
    const name = crypto.randomUUID();
    let stub = fresh(name);
    const op = await stub.submit("approval-gate");
    await parked(stub);
    await quiet(stub);
    await evictDurableObject(stub);
    stub = fresh(name);
    expect(await stub.abort()).toEqual({ withdrawn: [] });
    expect(await stub.wait(op.operationId)).toMatchObject({
      status: "unanswered",
      reason: "aborted"
    });
    expect(await stub.cancels()).toBe(1);
    expect(await stub.pending()).toEqual([]);
    expect(await alarmCleared(stub)).toBe(true);
  }, 30_000);

  it("holds a tool call at a beforeTool gate until its signal, rerunning the hook on each open", async () => {
    const name = crypto.randomUUID();
    let stub = fresh(name);
    const op = await stub.submit("multiply 77");
    await parked(stub);
    await quiet(stub);
    expect(await stub.gateHookRuns()).toBe(1);
    // While held, pi still counts the call as running work.
    expect(await stub.pending()).toMatchObject([{ status: "running" }]);
    await evictDurableObject(stub);
    stub = fresh(name);
    // Pi runs the gate again when it reopens, so it must be idempotent.
    await stub.pending();
    for (let i = 0; i < 100 && (await stub.gateHookRuns()) < 2; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(await stub.gateHookRuns()).toBe(2);
    await quiet(stub);
    expect(await stub.approve("go", "gate")).toBe("delivered");
    expect((await stub.wait(op.operationId)).text).toBe("tool said: 231");
  }, 30_000);

  it("wakes a tool waiting on its subagent with the subagent's answer", async () => {
    const stub = fresh();
    const op = await stub.submit("subagent:hello");
    expect((await stub.wait(op.operationId)).text).toBe(
      "tool said: echo: hello"
    );
    const child = (await stub.listSessions()).find((s) => s.id !== "1");
    expect(child).toBeDefined();
    expect(await stub.sessionTexts(child!.id)).toEqual([
      "hello",
      "echo: hello"
    ]);
  }, 30_000);

  it("wakes a tool waiting on its subagent after a crash while the subagent runs", async () => {
    const name = crypto.randomUUID();
    let stub = fresh(name);
    const op = await stub.submit("subagent:gate");
    await parked(stub);
    await stub.gateStarted(1);
    await abortAllDurableObjects();
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    stub = fresh(name);
    await stub.release();
    expect((await stub.wait(op.operationId)).text).toBe(
      "tool said: tool said: released after 2 runs"
    );
  }, 30_000);

  it("stops a subagent the waiting call owns when its session is aborted", async () => {
    const stub = fresh();
    const op = await stub.submit("subagent:gate");
    await parked(stub);
    await stub.gateStarted(1);
    expect(await stub.abort()).toEqual({ withdrawn: [] });
    expect(await stub.wait(op.operationId)).toMatchObject({
      status: "unanswered",
      reason: "aborted"
    });
    for (let i = 0; i < 100 && (await stub.pending()).length > 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(await stub.pending()).toEqual([]);
    const child = (await stub.listSessions()).find((s) => s.id !== "1");
    expect(child?.busy).toBe(false);
  }, 30_000);
});

describe("PiHarness's root session", () => {
  /** The seeded history, as `entryTexts` shows it: the tool call has no text. */
  const SEEDED = ["multiply 4", "", "12", "tool said: 12"];
  /** The seeded history, as the model is sent it. */
  const SEEDED_REQUEST = [
    "user: multiply 4",
    'assistant: multiply({"value":4})',
    "toolResult: 12",
    "assistant: tool said: 12"
  ];

  /** The last model request without its system messages. */
  async function lastRequest(stub: DurableObjectStub<PiHarnessTestObject>) {
    return (await stub.lastRequest()).filter(
      (message) => !message.startsWith("system: ")
    );
  }

  it("does not exist on a new object until its first use creates it with defaults", async () => {
    const stub = fresh();
    // Opening pi and reading around the root does not create it.
    expect(await stub.pending()).toEqual([]);
    expect(await stub.busy()).toBe(false);
    expect(await stub.listSessions()).toEqual([]);
    expect(await stub.rootExists()).toBe(false);

    // The first prompt creates it, with the defaults' model.
    expect(await stub.prompt("hello")).toMatchObject({
      status: "done",
      text: "echo: hello"
    });
    expect(await stub.listSessions()).toEqual([{ id: "1", busy: false }]);
  });

  it("seeds a new root in the commit that creates it, applying agent over defaults", async () => {
    const stub = fresh();
    expect(
      await stub.seedRoot({ instructions: "Answer like a pirate." })
    ).toEqual({ session: "1", created: true, initRan: true });
    expect(await stub.messages()).toEqual(SEEDED);

    // The next prompt is answered after the seeded history, on the defaults'
    // model, with the agent's instructions.
    expect(await stub.prompt("hello")).toMatchObject({
      status: "done",
      text: "echo: hello",
      messages: [...SEEDED, "hello", "echo: hello"]
    });
    expect(await lastRequest(stub)).toEqual([...SEEDED_REQUEST, "user: hello"]);
    expect(
      (await stub.lastRequest()).some(
        (message) =>
          message.startsWith("system: ") &&
          message.includes("Answer like a pirate.")
      )
    ).toBe(true);
  });

  it("writes nothing and runs no init when the root already exists", async () => {
    const prompted = fresh();
    await prompted.prompt("hello");
    expect(await prompted.seedRoot()).toEqual({
      session: "1",
      created: false,
      initRan: false
    });
    expect(await prompted.messages()).toEqual(["hello", "echo: hello"]);

    const seeded = fresh();
    expect(await seeded.seedRoot()).toMatchObject({ created: true });
    expect(await seeded.seedRoot({ value: 5 })).toEqual({
      session: "1",
      created: false,
      initRan: false
    });
    expect(await seeded.messages()).toEqual(SEEDED);
  });

  it("creates the root only once when a seed and a prompt race for it", async () => {
    const stub = fresh();
    const [seeded, prompted] = await Promise.all([
      stub.seedRoot(),
      stub.prompt("hello")
    ]);
    expect(prompted).toMatchObject({ status: "done", text: "echo: hello" });
    const messages = await stub.messages();
    if ("created" in seeded && seeded.created) {
      expect(messages).toEqual([...SEEDED, "hello", "echo: hello"]);
    } else {
      expect(seeded).toEqual({ session: "1", created: false, initRan: false });
      expect(messages).toEqual(["hello", "echo: hello"]);
    }
  });

  it("does not create the root when init throws, so a later root() seeds it", async () => {
    const stub = fresh();
    expect(await stub.seedRoot({ fail: true })).toEqual({
      error: "import failed",
      initRan: true
    });
    expect(await stub.rootExists()).toBe(false);
    expect(await stub.listSessions()).toEqual([]);

    expect(await stub.seedRoot()).toEqual({
      session: "1",
      created: true,
      initRan: true
    });
    expect(await stub.messages()).toEqual(SEEDED);
    expect((await stub.prompt("hello")).text).toBe("echo: hello");
  });

  it("keeps the root's id when a session is created before the root", async () => {
    const stub = fresh();
    const other = await stub.createSession();
    expect(other).not.toBe("1");
    expect(await stub.rootExists()).toBe(false);

    expect(await stub.seedRoot()).toEqual({
      session: "1",
      created: true,
      initRan: true
    });
    expect(await stub.messages()).toEqual(SEEDED);
    expect(await stub.messages(other)).toEqual([]);
    expect(
      (await stub.listSessions()).map((session) => session.id).sort()
    ).toEqual(["1", other].sort());
  });

  it("seeds the root after the object restarts before its root was created", async () => {
    const name = crypto.randomUUID();
    let stub = fresh(name);
    // pi opens in startup, with no root.
    expect(await stub.pending()).toEqual([]);
    expect(await stub.rootExists()).toBe(false);
    const before = await stub.instance();
    // The first open's wake, if any, has run: one still due would survive
    // the restart below and be read as the second open's.
    expect(await alarmCleared(stub)).toBe(true);

    await abortAllDurableObjects();
    stub = fresh(name);
    // pi reopens and resumes with nothing to do, so no wake is left once
    // the wake its startup pushed has run. Run its alarm rather than wait for
    // the runtime to fire it.
    expect(await stub.instance()).not.toBe(before);
    expect(await stub.rootExists()).toBe(false);
    let jobs = await stub.wakeJobs();
    for (let i = 0; i < 5 && jobs.length > 0; i++) {
      await runArmedAlarm(stub);
      jobs = await stub.wakeJobs();
    }
    expect(jobs).toEqual([]);
    // The alarm that ran the wake clears its fallback alarm after the job
    // rows are gone.
    expect(await alarmCleared(stub)).toBe(true);

    expect(await stub.seedRoot()).toMatchObject({ created: true });
    expect((await stub.prompt("hello")).messages).toEqual([
      ...SEEDED,
      "hello",
      "echo: hello"
    ]);
  });

  it("seeds a session sessions.create() makes, applying agent over defaults", async () => {
    const stub = fresh();
    const session = await stub.createSeededSession(5, "Answer like a pirate.");
    expect(await stub.messages(session)).toEqual([
      "multiply 5",
      "",
      "15",
      "tool said: 15"
    ]);
    expect(await stub.prompt("hello", session)).toMatchObject({
      status: "done",
      text: "echo: hello"
    });
    expect(await lastRequest(stub)).toEqual([
      "user: multiply 5",
      'assistant: multiply({"value":5})',
      "toolResult: 15",
      "assistant: tool said: 15",
      "user: hello"
    ]);
    expect(
      (await stub.lastRequest()).some((message) =>
        message.includes("Answer like a pirate.")
      )
    ).toBe(true);
    // Creating a session does not create the root.
    expect(await stub.rootExists()).toBe(false);
  });

  for (const create of [false, true]) {
    const target = create ? "sessions.create()" : "root()";

    it(`keeps a default that ${target}'s agent leaves undefined`, async () => {
      const stub = fresh(`configured:${crypto.randomUUID()}`);
      const session = await stub.createWithAgent("undefined", create);
      expect(await stub.agentState(session)).toMatchObject({
        model: { provider: "faux", modelId: expect.any(String) },
        thinkingLevel: "high",
        maxTurns: 5
      });
      expect(await stub.prompt("hello", session)).toMatchObject({
        status: "done",
        text: "echo: hello"
      });
    });

    it(`clears a default that ${target}'s agent sets to null`, async () => {
      const stub = fresh(`configured:${crypto.randomUUID()}`);
      const session = await stub.createWithAgent("null", create);
      const state = await stub.agentState(session);
      expect(state).toBeDefined();
      expect(state).not.toHaveProperty("model");
      expect(state).not.toHaveProperty("thinkingLevel");
      expect(state).not.toHaveProperty("maxTurns");
      expect(await stub.prompt("hello", session)).toMatchObject({
        status: "unanswered",
        reason: "no_model"
      });
    });
  }

  it("seeds a fork after the history it copies", async () => {
    const stub = fresh();
    await stub.prompt("hello");
    const fork = await stub.forkSeeded("1", 6);
    expect(await stub.messages(fork)).toEqual([
      "hello",
      "echo: hello",
      "multiply 6",
      "",
      "18",
      "tool said: 18"
    ]);
    // The fork keeps the root's configuration, so it is answered.
    expect((await stub.prompt("again", fork)).text).toBe("echo: again");
    expect(await stub.messages()).toEqual(["hello", "echo: hello"]);
  });
});
