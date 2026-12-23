import { env } from "cloudflare:workers";
import {
  abortAllDurableObjects,
  evictDurableObject,
  runDurableObjectAlarm
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { OpenCodeHarnessTestObject } from "./worker";

/**
 * Resolve once the object has no alarm: its wakes have parked and the
 * harness has closed the idle OpenCode host, so the object can be evicted.
 */
async function settle(stub: DurableObjectStub<OpenCodeHarnessTestObject>) {
  for (let i = 0; i < 200; i++) {
    if ((await stub.alarmTime()) === null) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("The object never parked");
}

/**
 * Whether the object has an alarm. The alarm reads as unset for a moment
 * while a job dispatches, so look a few times.
 */
async function alarmed(stub: DurableObjectStub<OpenCodeHarnessTestObject>) {
  for (let i = 0; i < 50; i++) {
    if ((await stub.alarmTime()) !== null) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
}

function fresh(
  name: string = crypto.randomUUID()
): DurableObjectStub<OpenCodeHarnessTestObject> {
  return env.OPENCODE_HARNESS_TEST.getByName(name);
}

describe("OpenCodeHarness on OpenCode v2", () => {
  it("answers a prompt and keeps the transcript across eviction", async () => {
    const stub = fresh();
    const first = await stub.prompt("hello");
    expect(first).toMatchObject({ status: "done", text: "echo: hello" });
    expect(first.messages).toEqual(["hello", "echo: hello"]);
    expect(await stub.pending()).toEqual([]);

    await settle(stub);
    await evictDurableObject(stub);
    expect(await stub.messages()).toEqual(first.messages);

    const second = await stub.prompt("again");
    expect(second).toMatchObject({ status: "done", text: "echo: again" });
    expect(await stub.history()).toEqual([
      "hello",
      "echo: hello",
      "again",
      "echo: again"
    ]);
  });

  it("keeps OpenCode's tables under its prefix, beside the host's own", async () => {
    const stub = fresh();
    await stub.prompt("hello");
    const tables = await stub.tables();
    expect(tables).toContain("session");
    expect(tables).toContain("cf_agents_jobs");
    expect(tables).toContain("opencode_session_v2");
    expect(tables).toContain("opencode_session_message");
    const unprefixed = tables.filter(
      (name) =>
        !name.startsWith("opencode_") &&
        !name.startsWith("cf_") &&
        !name.startsWith("_cf_")
    );
    expect(unprefixed).toEqual(["session"]);
  });

  it("offers the model no automation tools with automations off", async () => {
    const off = await fresh().prompt("namespaces");
    const on = await fresh(`automations-on-${crypto.randomUUID()}`).prompt(
      "namespaces"
    );
    const offered = (text: string | undefined) =>
      (text ?? "").replace(/^namespaces: /, "").split(", ");
    // The catalog is read the same way in both: `opencode` is always there.
    expect(offered(off.text)).toContain("opencode");
    expect(offered(on.text)).toContain("automation");
    expect(offered(off.text)).not.toContain("automation");
  });

  it("dedupes a submission by operation id", async () => {
    const stub = fresh();
    const receipt = await stub.submit("hello", { operationId: "op-1" });
    const again = await stub.submit("hello", { operationId: "op-1" });
    expect(receipt).toMatchObject({ operationId: "op-1", accepted: true });
    expect(again).toMatchObject({ operationId: "op-1", accepted: false });
    expect(await stub.wait("op-1")).toMatchObject({
      status: "done",
      text: "echo: hello"
    });
    expect(await stub.messages()).toEqual(["hello", "echo: hello"]);
  });

  it("answers follow-ups queued while a run is going, in order", async () => {
    const stub = fresh();
    const held = await stub.submit("hold");
    await stub.holdStarted(1);
    const one = await stub.submit("one");
    const two = await stub.submit("two");
    expect(await stub.pending()).toEqual([
      { operationId: held.operationId, session: "ses_root", status: "running" },
      { operationId: one.operationId, session: "ses_root", status: "queued" },
      { operationId: two.operationId, session: "ses_root", status: "queued" }
    ]);
    await stub.release();
    expect((await stub.wait(held.operationId)).text).toBe("echo: hold");
    expect((await stub.wait(one.operationId)).text).toBe("echo: one");
    expect((await stub.wait(two.operationId)).text).toBe("echo: two");
    expect((await stub.messages()).slice(-4)).toEqual([
      "one",
      "echo: one",
      "two",
      "echo: two"
    ]);
  });

  it("reports a failed model call as unanswered, with OpenCode's reason", async () => {
    const stub = fresh();
    const result = await stub.prompt("fail");
    expect(result.status).toBe("unanswered");
    expect(result.reason).toMatch(/scripted failure|failed/);
  });

  it("resumes a run after a crash mid-call, woken by the wake job's alarm", async () => {
    const name = crypto.randomUUID();
    let stub = fresh(name);
    const receipt = await stub.submit("hold");
    await stub.holdStarted(1);
    // The wake job keeps a heartbeat while it waits on OpenCode.
    expect(await alarmed(stub)).toBe(true);

    // Graceful eviction waits for the in-flight call, which is the point of
    // the heartbeat, so crash the object instead.
    await abortAllDurableObjects();
    stub = fresh(name);
    // The alarm restarts the object, unless it already fired on its own;
    // OpenCode boots and replays the turn.
    await runDurableObjectAlarm(stub);
    // Busy from the moment the object is back, before OpenCode's background
    // resume has started the turn again.
    expect(
      (await stub.listSessions()).find((info) => info.id === "ses_root")?.busy
    ).toBe(true);
    await stub.holdStarted(2);
    await stub.release();

    expect(await stub.wait(receipt.operationId)).toMatchObject({
      status: "done",
      text: "echo: hold"
    });
    expect(await stub.holdRuns()).toBe(2);
  });

  it("answers a wait as soon as its run ends", async () => {
    const stub = fresh();
    // The pause for a run resuming after an eviction is heartbeatMs / 30:
    // a minute here, past the test timeout.
    await stub.setHeartbeat(30 * 60_000);
    const receipt = await stub.submit("hold");
    await stub.holdStarted(1);
    const waiting = stub.wait(receipt.operationId);
    await stub.release();
    expect(await waiting).toMatchObject({ status: "done", text: "echo: hold" });
  });

  it("withdraws a queued operation, and aborts the running work", async () => {
    const stub = fresh();
    const held = await stub.submit("hold");
    await stub.holdStarted(1);
    const queued = await stub.submit("queued");
    expect(await stub.abort(queued.operationId)).toBe(true);
    expect(await stub.wait(queued.operationId)).toMatchObject({
      status: "unanswered",
      reason: "not_found"
    });

    expect(await stub.abort()).toBe(true);
    expect(await stub.wait(held.operationId)).toMatchObject({
      status: "unanswered",
      reason: "interrupted"
    });
    expect(await stub.pending()).toEqual([]);
  });

  it("streams a run as session events, live deltas included", async () => {
    const stub = fresh();
    const { id, snapshot } = await stub.openStream();
    expect(snapshot).toMatchObject({
      session: "ses_root",
      messages: [],
      pending: [],
      busy: false,
      permissions: []
    });
    const receipt = await stub.submit("hello");
    const events = await stub.drain(id, "run_end");
    const types = events.map((event) => event.type);
    for (const type of [
      "operation_start",
      "run_start",
      "message_start",
      "text_delta",
      "text_end",
      "message_end",
      "operation_end",
      "run_end"
    ]) {
      expect(types).toContain(type);
    }
    expect(types.indexOf("operation_end")).toBeLessThan(
      types.indexOf("run_end")
    );
    expect(events).toContainEqual({
      type: "operation_start",
      operationId: receipt.operationId
    });
    const end = events.find((event) => event.type === "operation_end");
    expect(end).toEqual({
      type: "operation_end",
      result: await stub.wait(receipt.operationId)
    });
    expect(events.at(-1)).toEqual({ type: "run_end", outcome: "succeeded" });
    const text = events
      .flatMap((event) => (event.type === "text_delta" ? [event.delta] : []))
      .join("");
    expect(text).toBe("echo: hello");

    // OpenCode's own events are in the durable log; deltas are not.
    const log = await stub.logTypes();
    expect(log).toContain("session.execution.succeeded");
    expect(log).not.toContain("session.text.delta");
  });

  it("delivers nothing from a stream started after it stopped", async () => {
    const stub = fresh();
    expect(await stub.startAfterStop()).toBe(0);
  });

  it("names the tool on tool_start and tool_end", async () => {
    const stub = fresh();
    const { id } = await stub.openStream();
    const receipt = await stub.submit("tool");
    const events = await stub.drain(id, "run_end");
    const start = events.find((event) => event.type === "tool_start");
    const end = events.find((event) => event.type === "tool_end");
    expect(start).toMatchObject({ name: "shout", input: { text: "hi" } });
    expect(end).toMatchObject({ name: "shout", error: false, output: "HI" });
    expect(start?.type === "tool_start" && start.toolCallId).toBe(
      end?.type === "tool_end" && end.toolCallId
    );
    expect(await stub.wait(receipt.operationId)).toMatchObject({
      status: "done",
      text: "tool said: HI"
    });
  });

  it("ends each queued follow-up with its own answer", async () => {
    const stub = fresh();
    const held = await stub.submit("hold");
    await stub.holdStarted(1);
    // Opened mid-run: the snapshot has the running input.
    const { id, snapshot } = await stub.openStream();
    expect(snapshot.busy).toBe(true);
    expect(snapshot.pending).toEqual([
      { operationId: held.operationId, session: "ses_root", status: "running" }
    ]);
    const one = await stub.submit("one");
    const two = await stub.submit("two");
    await stub.release();
    const events = await stub.drain(id, "operation_end", 3);
    expect(
      events.flatMap((event) =>
        event.type === "operation_queued" ? [event.operationId] : []
      )
    ).toEqual([one.operationId, two.operationId]);
    expect(
      events.flatMap((event) =>
        event.type === "operation_end"
          ? [[event.result.operationId, event.result.text]]
          : []
      )
    ).toEqual([
      [held.operationId, "echo: hold"],
      [one.operationId, "echo: one"],
      [two.operationId, "echo: two"]
    ]);
  });

  it("reports a withdrawn input and an interrupted run", async () => {
    const stub = fresh();
    const held = await stub.submit("hold");
    await stub.holdStarted(1);
    const { id } = await stub.openStream();
    const queued = await stub.submit("queued");
    await stub.abort(queued.operationId);
    await stub.abort();
    const events = await stub.drain(id, "run_end");
    expect(events).toContainEqual({
      type: "operation_withdrawn",
      operationId: queued.operationId
    });
    expect(events).toContainEqual({
      type: "operation_end",
      result: {
        operationId: held.operationId,
        session: "ses_root",
        status: "unanswered",
        reason: "interrupted"
      }
    });
    expect(events.at(-1)).toEqual({ type: "run_end", outcome: "interrupted" });
  });

  it("reports a failed model call on message_end, operation_end and run_end", async () => {
    const stub = fresh();
    const { id } = await stub.openStream();
    const receipt = await stub.submit("fail");
    const events = await stub.drain(id, "run_end");
    const result = await stub.wait(receipt.operationId);
    expect(result.status).toBe("unanswered");
    expect(events).toContainEqual({ type: "operation_end", result });
    expect(events.at(-1)).toMatchObject({ type: "run_end" });
  });

  it("parks the session's wake and closes OpenCode once idle, leaving no alarm", async () => {
    const stub = fresh();
    const receipt = await stub.submit("hello");
    await stub.wait(receipt.operationId);
    await settle(stub);
    // OpenCode's background timers are gone, so the object can be evicted.
    await evictDurableObject(stub);
    // The next submit wakes it again.
    expect((await stub.prompt("again")).text).toBe("echo: again");
  });

  it("answers every one of many submissions made to one session at once", async () => {
    const stub = fresh();
    const inputs = Array.from({ length: 8 }, (_, n) => `burst ${n}`);
    const receipts = await Promise.all(
      inputs.map((input) => stub.submit(input))
    );
    const results = await Promise.all(
      receipts.map((receipt) => stub.wait(receipt.operationId))
    );
    expect(results.map((result) => result.status)).toEqual(
      inputs.map(() => "done")
    );
    expect(await stub.pending()).toEqual([]);
  });

  it("recovers every session's run after a crash, from one alarm", async () => {
    const name = crypto.randomUUID();
    let stub = fresh(name);
    const sessions = [
      "ses_root",
      await stub.createSession(),
      await stub.createSession()
    ];
    const receipts = await Promise.all(
      sessions.map((session) => stub.submit("hold", { session }))
    );
    await stub.holdStarted(3);

    await abortAllDurableObjects();
    stub = fresh(name);
    // Run the wake alarm, unless it already fired on its own.
    await runDurableObjectAlarm(stub);
    await stub.holdStarted(6);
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

  it("keeps sessions separate, and forks one", async () => {
    const stub = fresh();
    const other = await stub.createSession();
    await stub.prompt("root");
    await stub.prompt("side", other);
    expect(await stub.messages()).toEqual(["root", "echo: root"]);
    expect(await stub.messages(other)).toEqual(["side", "echo: side"]);

    const fork = await stub.forkSession(other);
    expect(await stub.messages(fork)).toEqual(["side", "echo: side"]);
    const listed = await stub.listSessions();
    expect(listed.map((info) => info.id).sort()).toEqual(
      ["ses_root", other, fork].sort()
    );
    expect(listed.find((info) => info.id === fork)?.parent).toBe(other);
  });
});
