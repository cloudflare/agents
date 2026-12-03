import { env, exports } from "cloudflare:workers";
import { runDurableObjectAlarm } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { getAgentByName } from "../index";
import { MessageType } from "../types";

function uniqueName() {
  return `sub-agent-test-${Math.random().toString(36).slice(2)}`;
}

async function connectWS(path: string): Promise<WebSocket> {
  const res = await exports.default.fetch(`http://example.com${path}`, {
    headers: { Upgrade: "websocket" }
  });
  expect(res.status).toBe(101);
  const ws = res.webSocket as WebSocket;
  expect(ws).toBeDefined();
  ws.accept();
  return ws;
}

function waitForJsonMessage<T>(
  ws: WebSocket,
  predicate: (data: T) => boolean,
  timeoutMs = 5000
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.removeEventListener("message", handler);
      reject(new Error(`waitForJsonMessage timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const handler = (event: MessageEvent) => {
      try {
        const data = JSON.parse(event.data as string) as T;
        if (predicate(data)) {
          clearTimeout(timer);
          ws.removeEventListener("message", handler);
          resolve(data);
        }
      } catch {
        // Ignore non-JSON protocol frames.
      }
    };
    ws.addEventListener("message", handler);
  });
}

function waitForClose(
  ws: WebSocket,
  timeoutMs = 5000
): Promise<{ code: number; reason: string }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.removeEventListener("close", handler);
      reject(new Error(`waitForClose timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const handler = (event: CloseEvent) => {
      clearTimeout(timer);
      ws.removeEventListener("close", handler);
      resolve({ code: event.code, reason: event.reason });
    };
    ws.addEventListener("close", handler);
  });
}

/**
 * Wait for the root's mirrored fiber wakes to reach `expected`. Arming
 * happens before the fiber body starts, but removing the wake when a fiber
 * settles is routed to the root after the call that released it returns.
 */
async function expectFiberWakeOwners(
  agent: { fiberWakeOwners(): Promise<string[]> },
  expected: number
) {
  for (let attempt = 0; attempt < 50; attempt++) {
    if ((await agent.fiberWakeOwners()).length === expected) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(await agent.fiberWakeOwners()).toHaveLength(expected);
}

async function expectRootKeepAliveRefCount(
  agent: { getRootKeepAliveRefCount(): Promise<number> },
  expected: number
) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const count = await agent.getRootKeepAliveRefCount();
    if (count === expected) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(await agent.getRootKeepAliveRefCount()).toBe(expected);
}

/**
 * Wait until no fiber wake the root mirrors is due. A wake armed due now
 * fires on the real alarm, so wait for that first; run the alarm by hand
 * only if it has not. Running it by hand while the real one runs would let
 * both drive the same due jobs.
 */
async function drainDueFiberWakes(agent: {
  dueFiberWakeCount(): Promise<number>;
}) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if ((await agent.dueFiberWakeCount()) === 0) return;
    if (attempt >= 50) {
      await runDurableObjectAlarm(agent as unknown as DurableObjectStub);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(await agent.dueFiberWakeCount()).toBe(0);
}

describe("SubAgent", () => {
  it("should create a sub-agent and call RPC methods on it", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    const result = await agent.subAgentPing("counter-a");
    expect(result).toBe("pong");
  });

  it("should persist data in a sub-agent's own SQLite", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    const v1 = await agent.subAgentIncrement("counter-a", "clicks");
    expect(v1).toBe(1);

    const v2 = await agent.subAgentIncrement("counter-a", "clicks");
    expect(v2).toBe(2);

    const current = await agent.subAgentGet("counter-a", "clicks");
    expect(current).toBe(2);
  });

  it("writes a sub-agent's identity to its storage once, not on every subAgent() call", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);
    const child = `identity-${name}`;

    await agent.subAgentIncrement(child, "clicks");
    await agent.subAgentIncrement(child, "clicks");
    await agent.subAgentIncrement(child, "clicks");
    expect(await agent.subAgentIdentityWrites(child)).toBe(1);
  });

  it("writes a sub-agent's identity again after the sub-agent wiped its own storage", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);
    const child = `wiped-${name}`;
    await agent.subAgentIncrement(child, "clicks");
    expect(await agent.subAgentNameAfterWipe(child)).toBe(child);
  });

  it("should isolate storage between different named sub-agents", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    await agent.subAgentIncrement("child-x", "hits");
    await agent.subAgentIncrement("child-x", "hits");
    await agent.subAgentIncrement("child-y", "hits");

    const xHits = await agent.subAgentGet("child-x", "hits");
    const yHits = await agent.subAgentGet("child-y", "hits");

    expect(xHits).toBe(2);
    expect(yHits).toBe(1);
  });

  it("should run multiple sub-agents in parallel", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    const results = await agent.subAgentIncrementMultiple(
      ["parallel-a", "parallel-b", "parallel-c"],
      "counter"
    );

    expect(results).toEqual([1, 1, 1]);
  });

  it("should abort a sub-agent and restart it on next access", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    await agent.subAgentIncrement("resettable", "val");
    const before = await agent.subAgentGet("resettable", "val");
    expect(before).toBe(1);

    // Abort the sub-agent
    await agent.subAgentAbort("resettable");

    // Sub-agent restarts on next access — data persists because
    // abort doesn't delete storage, only kills the running instance
    const after = await agent.subAgentGet("resettable", "val");
    expect(after).toBe(1);

    // Should still be functional after abort+restart
    const incremented = await agent.subAgentIncrement("resettable", "val");
    expect(incremented).toBe(2);
  });

  it("should delete a sub-agent and its storage", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    await agent.subAgentIncrement("deletable", "count");
    await agent.subAgentIncrement("deletable", "count");
    const before = await agent.subAgentGet("deletable", "count");
    expect(before).toBe(2);

    // Delete the sub-agent (kills instance + wipes storage)
    await agent.subAgentDelete("deletable");

    // Re-accessing should create a fresh sub-agent with empty storage
    const after = await agent.subAgentGet("deletable", "count");
    expect(after).toBe(0);
  });

  it("should set this.name to the facet name", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    const childName = await agent.subAgentGetName("my-counter");
    expect(childName).toBe("my-counter");

    const otherName = await agent.subAgentGetName("other-counter");
    expect(otherName).toBe("other-counter");
  });

  it("should expose the logical facet name during construction", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    expect(await agent.subAgentGetConstructorName("constructor-counter")).toBe(
      "constructor-counter"
    );
  });

  it("should throw descriptive error for non-exported sub-agent class", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    const { error } = await agent.subAgentMissingExport();
    expect(error).toMatch(/not found in worker exports/);
  });

  it("should throw descriptive error when the root class is exported under a different name than its declaration", async () => {
    // Top-level roots still need a namespace for named facet IDs. If
    // the root class identifier and export/binding name differ, the
    // framework cannot find that namespace by constructor name.
    const parentName = uniqueName();
    const childName = uniqueName();
    const agent = await getAgentByName(env.TestUnboundParentAgent, parentName);

    const error = await agent.tryToSpawn(childName);
    expect(error).toMatch(
      /Sub-agent bootstrap requires the root agent class "_UnboundParent" to be available/
    );
    expect(error).toMatch(/wrangler\.jsonc durable_objects\.bindings/);
    // Class identifier doesn't look minified — no minification hint.
    expect(error).not.toMatch(/looks minified/);
  });

  it("should hint at minification when the root class name looks minified", async () => {
    // Same scenario, but the root class identifier is `_a` — matches
    // the minification heuristic. The error message should include
    // the bundler hint so users with minified production builds get a
    // helpful pointer.
    const parentName = uniqueName();
    const childName = uniqueName();
    const agent = await getAgentByName(
      env.TestMinifiedNameParentAgent,
      parentName
    );

    const error = await agent.tryToSpawn(childName);
    expect(error).toMatch(/root agent class "_a" to be available/);
    expect(error).toMatch(/looks minified/);
    expect(error).toMatch(/keepNames/);
  });

  it("should allow same name with different classes", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    const { counterPing, callbackLog } =
      await agent.subAgentSameNameDifferentClass("shared-name");
    expect(counterPing).toBe("pong");
    expect(callbackLog).toEqual([]);
  });

  it("should keep parent and sub-agent storage fully isolated", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    // Write to parent's own SQLite
    await agent.writeParentStorage("color", "blue");

    // Write to a sub-agent's SQLite
    await agent.subAgentIncrement("child", "color");

    // Read back both — neither should affect the other
    const parentVal = await agent.readParentStorage("color");
    expect(parentVal).toBe("blue");

    const childVal = await agent.subAgentGet("child", "color");
    expect(childVal).toBe(1);

    // Parent storage should not have the counter table, and
    // sub-agent should not have the parent_kv table.
    // Verify by writing more to each side independently.
    await agent.writeParentStorage("color", "red");
    await agent.subAgentIncrement("child", "color");

    expect(await agent.readParentStorage("color")).toBe("red");
    expect(await agent.subAgentGet("child", "color")).toBe(2);
  });

  describe("RpcTarget callback streaming", () => {
    it("should pass an RpcTarget callback to a sub-agent and receive chunks", async () => {
      const name = uniqueName();
      const agent = await getAgentByName(env.TestSubAgentParent, name);

      const { received, done } = await agent.subAgentStreamViaCallback(
        "streamer-a",
        ["Hello", " ", "world", "!"]
      );

      // Each chunk should be the accumulated text so far
      expect(received).toEqual([
        "Hello",
        "Hello ",
        "Hello world",
        "Hello world!"
      ]);
      expect(done).toBe("Hello world!");
    });

    it("should persist data in the sub-agent after callback streaming", async () => {
      const name = uniqueName();
      const agent = await getAgentByName(env.TestSubAgentParent, name);

      await agent.subAgentStreamViaCallback("streamer-b", ["foo", "bar"]);
      const log = await agent.subAgentGetStreamLog("streamer-b");
      expect(log).toEqual(["foobar"]);
    });

    it("should handle multiple callback streams to the same sub-agent", async () => {
      const name = uniqueName();
      const agent = await getAgentByName(env.TestSubAgentParent, name);

      await agent.subAgentStreamViaCallback("streamer-c", ["first"]);
      await agent.subAgentStreamViaCallback("streamer-c", ["second"]);

      const log = await agent.subAgentGetStreamLog("streamer-c");
      expect(log).toEqual(["first", "second"]);
    });

    it("should isolate callback streaming across sub-agents", async () => {
      const name = uniqueName();
      const agent = await getAgentByName(env.TestSubAgentParent, name);

      await agent.subAgentStreamViaCallback("iso-a", ["alpha"]);
      await agent.subAgentStreamViaCallback("iso-b", ["beta"]);

      expect(await agent.subAgentGetStreamLog("iso-a")).toEqual(["alpha"]);
      expect(await agent.subAgentGetStreamLog("iso-b")).toEqual(["beta"]);
    });

    it("should handle single-chunk callback stream", async () => {
      const name = uniqueName();
      const agent = await getAgentByName(env.TestSubAgentParent, name);

      const { received, done } = await agent.subAgentStreamViaCallback(
        "single",
        ["only-one"]
      );

      expect(received).toEqual(["only-one"]);
      expect(done).toBe("only-one");
    });
  });

  describe("nested sub-agents", () => {
    it("should support sub-agents spawning their own sub-agents", async () => {
      const name = uniqueName();
      const agent = await getAgentByName(env.TestSubAgentParent, name);

      // Write via outer → inner chain
      await agent.nestedSetValue("outer-1", "inner-1", "greeting", "hello");

      // Read it back through the same chain
      const value = await agent.nestedGetValue(
        "outer-1",
        "inner-1",
        "greeting"
      );
      expect(value).toBe("hello");
    });

    it("should isolate nested sub-agent storage", async () => {
      const name = uniqueName();
      const agent = await getAgentByName(env.TestSubAgentParent, name);

      await agent.nestedSetValue("outer-1", "inner-a", "key", "value-a");
      await agent.nestedSetValue("outer-1", "inner-b", "key", "value-b");

      const a = await agent.nestedGetValue("outer-1", "inner-a", "key");
      const b = await agent.nestedGetValue("outer-1", "inner-b", "key");

      expect(a).toBe("value-a");
      expect(b).toBe("value-b");
    });

    it("empties a nested sub-agent's storage when its parent sub-agent is deleted", async () => {
      const name = uniqueName();
      const agent = await getAgentByName(env.TestSubAgentParent, name);
      await agent.nestedSetValue("outer-del", "inner", "key", "kept?");

      await agent.nestedDeleteOuter("outer-del");

      expect(await agent.nestedGetValue("outer-del", "inner", "key")).toBe(
        null
      );
    });

    it("empties a nested sub-agent's storage when its parent sub-agent destroys itself", async () => {
      const name = uniqueName();
      const agent = await getAgentByName(env.TestSubAgentParent, name);
      await agent.nestedSetValue("outer-gone", "inner", "key", "kept?");

      await agent.outerSelfDestruct("outer-gone");

      expect(await agent.nestedGetValue("outer-gone", "inner", "key")).toBe(
        null
      );
    });

    it("still deletes a sub-agent that fails to empty itself", async () => {
      const name = uniqueName();
      const agent = await getAgentByName(env.TestSubAgentParent, name);

      expect(await agent.deleteUnemptiableForTest("stubborn")).toEqual({
        deleted: true,
        listed: false
      });
    });

    it("refuses a new sub-agent in a sub-agent that is being deleted", async () => {
      const name = uniqueName();
      const agent = await getAgentByName(env.TestSubAgentParent, name);
      await agent.nestedSetValue("outer-busy", "inner", "key", "value");

      expect(await agent.newSubAgentWhileEmptyingForTest("outer-busy")).toMatch(
        /being deleted/
      );
    });

    it("should isolate nested sub-agents that share the same logical name", async () => {
      const name = uniqueName();
      const agent = await getAgentByName(env.TestSubAgentParent, name);

      await agent.nestedSetValue("same-name", "same-name", "key", "value");

      expect(await agent.nestedGetValue("same-name", "same-name", "key")).toBe(
        "value"
      );
      expect(
        await agent.subAgentNestedParentPath("same-name", "same-name")
      ).toEqual([
        { className: "TestSubAgentParent", name },
        { className: "OuterSubAgent", name: "same-name" }
      ]);
    });

    it("should isolate same-class nested sub-agents under different parents", async () => {
      const name = uniqueName();
      const agent = await getAgentByName(env.TestSubAgentParent, name);

      await agent.nestedSetValue("outer-a", "shared-inner", "key", "value-a");
      await agent.nestedSetValue("outer-b", "shared-inner", "key", "value-b");

      expect(await agent.nestedGetValue("outer-a", "shared-inner", "key")).toBe(
        "value-a"
      );
      expect(await agent.nestedGetValue("outer-b", "shared-inner", "key")).toBe(
        "value-b"
      );
    });

    it("should call methods on outer sub-agent directly", async () => {
      const name = uniqueName();
      const agent = await getAgentByName(env.TestSubAgentParent, name);

      const result = await agent.nestedPing("outer-1");
      expect(result).toBe("outer-pong");
    });

    it("should not require the immediate facet parent to expose namespace helpers", async () => {
      const name = uniqueName();
      const agent = await getAgentByName(env.TestSubAgentParent, name);

      const error = await agent.nestedSpawnWithFacetParentNamespaceHidden(
        "outer-1",
        "inner-1"
      );

      expect(error).toBe("");
    });
  });

  it("should schedule delayed callbacks from a sub-agent and execute inside the child", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    const scheduleId = await agent.subAgentScheduleDelayed(
      "sched-child",
      60,
      "hello"
    );
    const rows = await agent.rootScheduleRows();
    const row = rows.find((r) => r.id === scheduleId);
    expect(row).toMatchObject({
      callback: "scheduledCallback",
      type: "delayed"
    });
    expect(row?.ownerPath).toContain("CounterSubAgent");

    await agent.backdateSchedule(scheduleId);
    // The real alarm may be the one that drives it; wait for the drive.
    await drainDueFiberWakes(agent);

    const log = await agent.subAgentScheduleLog("sched-child");
    expect(log).toEqual([
      {
        value: "hello",
        agentName: "sched-child",
        currentAgentName: "sched-child",
        parentClass: "TestSubAgentParent",
        scheduleId,
        callback: "scheduledCallback"
      }
    ]);
  });

  it("should queue background work from a sub-agent and execute inside the child", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    // The item lives in the facet's own queue; the root holds only the
    // facet's wake.
    const itemId = await agent.subAgentQueue("queue-child", "hello");
    expect(await agent.rootQueueRows()).toEqual([]);

    // The item is due immediately; the root's alarm wakes the facet, which
    // runs it.
    const deadline = Date.now() + 5_000;
    let log = await agent.subAgentScheduleLog("queue-child");
    while (log.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      log = await agent.subAgentScheduleLog("queue-child");
    }
    expect(log).toEqual([
      {
        value: "hello",
        agentName: "queue-child",
        currentAgentName: "queue-child",
        parentClass: "TestSubAgentParent",
        scheduleId: itemId,
        callback: "queuedCallback"
      }
    ]);
    expect(await agent.subAgentQueueRowIds("queue-child")).toEqual([]);
  });

  it("runs a declared schedule inside a sub-agent", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    const ids = await agent.subAgentDeclareLoggingSchedule(
      "declared-child",
      "declared"
    );
    expect(ids).toHaveLength(1);
    await agent.backdateSchedule(ids[0]!);
    // The real alarm may be the one that drives it; wait for the drive.
    await drainDueFiberWakes(agent);

    await vi.waitFor(async () => {
      expect(await agent.subAgentScheduleLog("declared-child")).toEqual([
        expect.objectContaining({ value: "declared" })
      ]);
    });
  });

  it("hands over a schedule the root held for a sub-agent on the root's next start, at its own time", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    const before = Date.now();
    await agent.insertLegacyRootSchedule(
      "sched-soon",
      "old-later",
      "later",
      120_000
    );
    await agent.restartSchedulerForTest();
    await runDurableObjectAlarm(agent);

    await vi.waitFor(async () => {
      const [row] = await agent.subAgentScheduleTimes("sched-soon");
      expect(row?.id).toBe("old-later");
      // Its own time, not the hand-over time.
      expect(row!.time).toBeGreaterThanOrEqual(before + 119_000);
    });
    expect(
      (await agent.rootScheduleRows()).filter((r) => r.ownerPath === null)
    ).toEqual([]);
  });

  it("drops a held schedule for the released detached agent-tool backbone instead of handing it over", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    await agent.insertLegacyRootSchedule(
      "sched-retired",
      "old-tick",
      "tick",
      120_000,
      "_cfDetachedReconcileTick"
    );
    await agent.restartSchedulerForTest();
    await runDurableObjectAlarm(agent);

    await vi.waitFor(async () => {
      expect(
        (await agent.rootScheduleRows()).filter((r) => r.id === "old-tick")
      ).toEqual([]);
    });
    expect(await agent.subAgentScheduleTimes("sched-retired")).toEqual([]);
  });

  it("keeps one copy when a sub-agent scheduled the same thing again before the hand-over", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    await agent.insertLegacyRootSchedule(
      "sched-dup",
      "old-dup",
      "same",
      60_000
    );
    // The sub-agent's start schedules it again, idempotently, without seeing
    // the root's copy.
    const own = await agent.subAgentScheduleDelayed("sched-dup", 300, "same", {
      idempotent: true
    });
    await agent.restartSchedulerForTest();
    await runDurableObjectAlarm(agent);

    await vi.waitFor(async () => {
      const rows = await agent.subAgentScheduleTimes("sched-dup");
      // One schedule, at the earlier of the two times.
      expect(rows.map((row) => row.id)).toEqual([own]);
      expect(rows[0]!.time).toBeLessThan(Date.now() + 61_000);
    });
  });

  it("drops a schedule the root held for a deleted sub-agent", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    await agent.insertLegacyRootSchedule(
      "sched-gone",
      "old-gone",
      "lost",
      60_000
    );
    await agent.subAgentDelete("sched-gone");
    expect(
      (await agent.rootScheduleRows()).some((row) => row.id === "old-gone")
    ).toBe(false);
  });

  it("hands a schedule the root held for a sub-agent to that sub-agent", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    await agent.insertLegacyRootSchedule("sched-handover", "old-sched", "kept");
    // The insert re-armed the alarm for now, so it runs on its own. A
    // forced run beside it would be a second drive (see #3305).

    await vi.waitFor(async () => {
      expect(await agent.subAgentScheduleLog("sched-handover")).toEqual([
        expect.objectContaining({ value: "kept", scheduleId: "old-sched" })
      ]);
    });
    expect(
      (await agent.rootScheduleRows()).some((row) => row.id === "old-sched")
    ).toBe(false);
  });

  it("hands a queue item the root held for a sub-agent to that sub-agent", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    await agent.insertLegacyRootQueueItem("handover-child", "old-item", "kept");
    // The insert re-armed the alarm for now, so it runs on its own. A
    // forced run beside it would be a second drive (see #3305).

    await vi.waitFor(async () => {
      expect(await agent.subAgentScheduleLog("handover-child")).toEqual([
        expect.objectContaining({ value: "kept", scheduleId: "old-item" })
      ]);
    });
    expect(await agent.rootQueueRows()).toEqual([]);
  });

  it("keeps a held queue item when handing it to its sub-agent fails", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    await agent.failNextAdoptsForTest(1);
    const before = Date.now();
    await agent.insertLegacyRootQueueItem("handover-fails", "kept-item", "v");
    // The insert re-armed the alarm for now, so it runs on its own. A
    // forced run beside it would be a second drive (see #3305).

    // Not given up as a failure of its own: still on the root, for a later
    // try, and nothing ran.
    await vi.waitFor(async () => {
      const [row] = await agent.rootQueueTimes();
      expect(row?.id).toBe("kept-item");
      expect(row!.time).toBeGreaterThanOrEqual(before + 25_000);
    });
    expect(await agent.subAgentScheduleLog("handover-fails")).toEqual([]);
  });

  it("keeps a sub-agent's held queue items in order when one hand-over fails", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    await agent.failNextAdoptsForTest(1);
    await agent.insertLegacyRootQueueItem(
      "order-child",
      "first-item",
      "1",
      60_000
    );
    // Pushed 50 s later: the gap must not become a wait once both are due.
    await agent.insertLegacyRootQueueItem(
      "order-child",
      "second-item",
      "2",
      110_000
    );
    // Due now, so the alarm runs on its own. No runDurableObjectAlarm here:
    // a second drive alongside it can adopt the first item while the first
    // drive is failing it.
    await agent.makeRootQueueDueForTest();

    // The second item waits behind the first, not ahead of it.
    await vi.waitFor(async () => {
      const rows = (await agent.rootQueueTimes()).sort(
        (a, b) => a.time - b.time
      );
      expect(rows.map((row) => row.id)).toEqual(["first-item", "second-item"]);
      expect(rows[0]!.time).toBeGreaterThan(Date.now() + 20_000);
      expect(rows[1]!.time - rows[0]!.time).toBeLessThan(1_000);
    });
  });

  it("does not bring back a held schedule dropped while its hand-over fails", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    await agent.holdNextFailingAdoptForTest();
    await agent.insertLegacyRootSchedule("sched-drop", "old-drop", "v");
    const alarm = runDurableObjectAlarm(agent).catch(() => {});
    await vi.waitFor(async () => {
      expect(await agent.failingAdoptEnteredForTest()).toBe(true);
    });
    // Dropped while the hand-over is in flight, as a sub-agent delete does.
    await agent.dropRootJobForTest("old-drop");
    await agent.releaseFailingAdoptForTest();
    await alarm;
    // Whichever alarm reached the gate, wait for its failure to come back;
    // what is left of the hand-over then is one row check and its outcome.
    await vi.waitFor(async () => {
      expect(await agent.failingAdoptThrownForTest()).toBe(true);
    });
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(await agent.rootJobPayload("old-drop")).toBeUndefined();
  });

  it("keeps a held schedule's own time when its hand-over fails", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    await agent.failNextAdoptsForTest(1);
    const before = Date.now();
    await agent.insertLegacyRootSchedule("sched-fail", "old-fail", "v");
    // The insert re-armed the alarm for now, so it runs on its own. A
    // forced run beside it would be a second drive (see #3305).

    await vi.waitFor(async () => {
      const payload = (await agent.rootJobPayload("old-fail")) as {
        handover_time?: number;
      };
      expect(payload?.handover_time).toBeGreaterThanOrEqual(before);
      expect(payload!.handover_time).toBeLessThan(before + 5_000);
    });
  });

  it("leaves other owners' jobs alone when a sub-agent is deleted", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    await agent.insertOtherOwnerJobNamingSubAgent("named-child");
    await agent.subAgentDelete("named-child");
    expect(await agent.otherOwnerJobCount()).toBe(1);
  });

  it("drops a queue item the root held for a deleted sub-agent", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    // Not due yet, so it is still on the root when the sub-agent goes.
    await agent.insertLegacyRootQueueItem(
      "gone-child",
      "orphan",
      "lost",
      60_000
    );
    await agent.subAgentDelete("gone-child");
    // Deleting the sub-agent drops the item at once: a sub-agent created
    // later on the same path must not receive it.
    expect(await agent.rootQueueRows()).toEqual([]);
    await runDurableObjectAlarm(agent);
    expect(await agent.subAgentScheduleLog("gone-child")).toEqual([]);
  });

  it("should keep sub-agent interval schedules recurring and idempotent", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    const first = await agent.subAgentScheduleInterval(
      "interval-child",
      60,
      "tick"
    );
    const second = await agent.subAgentScheduleInterval(
      "interval-child",
      60,
      "tick"
    );
    expect(second).toBe(first);

    await agent.backdateSchedule(first);
    // The real alarm may be the one that drives it; wait for the drive.
    await drainDueFiberWakes(agent);

    expect(await agent.subAgentScheduleLog("interval-child")).toHaveLength(1);
    const rows = await agent.rootScheduleRows();
    expect(rows.find((r) => r.id === first)?.type).toBe("interval");
  });

  it("should cancel a sub-agent schedule from the child API", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    const scheduleId = await agent.subAgentScheduleDelayed(
      "cancel-child",
      60,
      "cancelled"
    );
    expect(await agent.subAgentCancelSchedule("cancel-child", scheduleId)).toBe(
      true
    );

    await agent.backdateSchedule(scheduleId);
    // The real alarm may be the one that drives it; wait for the drive.
    await drainDueFiberWakes(agent);

    expect(await agent.subAgentScheduleLog("cancel-child")).toEqual([]);
    expect(
      (await agent.rootScheduleRows()).some((r) => r.id === scheduleId)
    ).toBe(false);
  });

  it("does not retry a sub-agent schedule cancelled while it waits to retry", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    const scheduleId = await agent.subAgentScheduleFlaky("flaky-child", "x");
    await agent.backdateSchedule(scheduleId);

    expect(
      await agent.runAlarmCancellingDuringRetry("flaky-child", scheduleId)
    ).toBe(1);
    expect(
      (await agent.rootScheduleRows()).some((r) => r.id === scheduleId)
    ).toBe(false);
  });

  it("stops a sub-agent queue retry once the item is pushed again, even unchanged", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    // First attempt fails; the replacement then runs once. The old item's
    // retry must not run as well.
    expect(await agent.subAgentQueueReplacedDuringRetry("replace-child")).toBe(
      2
    );
  });

  it("should read sub-agent schedules through the async APIs", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    const scheduleId = await agent.subAgentScheduleDelayed(
      "query-child",
      60,
      "query"
    );

    const schedule = await agent.subAgentGetSchedule("query-child", scheduleId);
    expect(schedule?.id).toBe(scheduleId);
    expect(schedule?.callback).toBe("scheduledCallback");

    const schedules = await agent.subAgentGetSchedulesByType(
      "query-child",
      "delayed"
    );
    expect(schedules).toContain(scheduleId);
  });

  it("does not expose root storage columns from sub-agent schedule APIs", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    await agent.subAgentScheduleDelayed("public-shape-child", 60, "shape");

    expect(
      await agent.subAgentGetScheduleKeysByType("public-shape-child", "delayed")
    ).toEqual([
      ["callback", "delayInSeconds", "id", "payload", "retry", "time", "type"]
    ]);
  });

  it("reads a sub-agent's schedules through the sync query APIs", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    const scheduleId = await agent.subAgentScheduleDelayed(
      "sync-query-child",
      60,
      "query"
    );

    await expect(
      agent.subAgentTrySyncGetSchedule("sync-query-child", scheduleId)
    ).resolves.toBe(scheduleId);
    await expect(
      agent.subAgentTrySyncGetSchedules("sync-query-child")
    ).resolves.toBe(scheduleId);
  });

  it("should prune a stale sub-agent schedule when the registry entry is gone", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    const scheduleId = await agent.subAgentScheduleDelayed(
      "missing-registry-child",
      60,
      "kept"
    );
    await agent.forgetCounterSubAgentRegistry("missing-registry-child");
    await agent.backdateSchedule(scheduleId);

    await runDurableObjectAlarm(agent);

    const rows = await agent.rootScheduleRows();
    expect(rows.some((r) => r.id === scheduleId)).toBe(false);
    expect(await agent.subAgentScheduleLog("missing-registry-child")).toEqual(
      []
    );
  });

  it("should dispatch nested sub-agent schedules through each parent hop", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    const scheduleId = await agent.nestedScheduleSet(
      "outer-scheduler",
      "inner-scheduler",
      60,
      "scheduled-key",
      "scheduled-value"
    );

    await agent.backdateSchedule(scheduleId);
    // The real alarm may be the one that drives it; wait for the drive.
    await drainDueFiberWakes(agent);

    expect(
      await agent.nestedGetValue(
        "outer-scheduler",
        "inner-scheduler",
        "scheduled-key"
      )
    ).toBe("scheduled-value");
  });

  it("should remove pending schedules when deleting a sub-agent", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    const scheduleId = await agent.subAgentScheduleDelayed(
      "delete-scheduled-child",
      60,
      "orphan"
    );
    await agent.subAgentDelete("delete-scheduled-child");

    expect(
      (await agent.rootScheduleRows()).some((r) => r.id === scheduleId)
    ).toBe(false);
  });

  it("should not treat slashes in sub-agent names as schedule path separators", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    const siblingId = await agent.subAgentScheduleDelayed(
      "slash-child/nested-looking",
      60,
      "kept"
    );
    await agent.subAgentScheduleDelayed("slash-child", 60, "deleted");

    await agent.subAgentDelete("slash-child");

    const rows = await agent.rootScheduleRows();
    expect(rows.some((r) => r.id === siblingId)).toBe(true);
  });

  it("should not treat SQL LIKE wildcard characters in names as schedule path wildcards", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    const siblingId = await agent.subAgentScheduleDelayed(
      "wildXchild/nested",
      60,
      "kept"
    );
    await agent.subAgentScheduleDelayed("wild%child", 60, "deleted");

    await agent.subAgentDelete("wild%child");

    const rows = await agent.rootScheduleRows();
    expect(rows.some((r) => r.id === siblingId)).toBe(true);
  });

  it("supports cron schedules from inside a sub-agent", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    // "Every minute" — written as a row, not yet executed.
    const scheduleId = await agent.subAgentScheduleCron(
      "cron-child",
      "* * * * *",
      "tick"
    );

    const rows = await agent.rootScheduleRows();
    const row = rows.find((r) => r.id === scheduleId);
    expect(row).toBeDefined();
    expect(row?.type).toBe("cron");
    expect(row?.ownerPath).toContain("CounterSubAgent");
    expect(row?.ownerPathKey).toContain("CounterSubAgent");

    // Backdate and run the alarm; the cron callback should dispatch
    // into the facet, then the row's `time` is rescheduled forward.
    await agent.backdateSchedule(scheduleId);
    // The real alarm may be the one that drives it; wait for the drive.
    await drainDueFiberWakes(agent);

    const log = await agent.subAgentScheduleLog("cron-child");
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({
      value: "tick",
      agentName: "cron-child",
      currentAgentName: "cron-child",
      callback: "scheduledCallback"
    });

    // The cron row stays alive (it just rescheduled itself forward).
    const after = await agent.rootScheduleRows();
    expect(after.some((r) => r.id === scheduleId)).toBe(true);
  });

  it("isolates cancelSchedule(id) by owner — siblings can't cancel each other", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    const idA = await agent.subAgentScheduleDelayed(
      "isolation-a",
      60,
      "from-a"
    );
    const idB = await agent.subAgentScheduleDelayed(
      "isolation-b",
      60,
      "from-b"
    );
    expect(idA).not.toBe(idB);

    // Sibling tries to cancel A's schedule by id — must miss.
    expect(await agent.subAgentCancelSiblingSchedule("isolation-b", idA)).toBe(
      false
    );

    // Top-level tries to cancel A's schedule by id — must also miss
    // (top-level only owns rows where owner_path is null).
    expect(await agent.parentCancelByIdNoFacet(idA)).toBe(false);

    // Owner can still cancel its own.
    expect(await agent.subAgentCancelSchedule("isolation-a", idA)).toBe(true);

    const rows = await agent.rootScheduleRows();
    expect(rows.some((r) => r.id === idA)).toBe(false);
    expect(rows.some((r) => r.id === idB)).toBe(true);
  });

  it("treats same callback+payload across sibling sub-agents as distinct schedules", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    // Idempotent insert with identical payload — but different
    // siblings, so the owner_path_key differs and the row dedup
    // must NOT match across siblings.
    const idA = await agent.subAgentScheduleInterval(
      "idemp-sib-a",
      60,
      "shared"
    );
    const idB = await agent.subAgentScheduleInterval(
      "idemp-sib-b",
      60,
      "shared"
    );

    expect(idA).not.toBe(idB);

    const rows = await agent.rootScheduleRows();
    const matched = rows.filter((r) => r.id === idA || r.id === idB);
    expect(matched).toHaveLength(2);
  });

  it("cleans up grandchild schedules when an ancestor sub-agent is deleted", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    // root → outer → inner; schedule lives on inner.
    const grandchildId = await agent.nestedScheduleSet(
      "deep-outer",
      "deep-inner",
      60,
      "key",
      "value"
    );

    let rows = await agent.rootScheduleRows();
    expect(rows.some((r) => r.id === grandchildId)).toBe(true);

    // Tearing down OUTER must transitively clear the inner's schedule.
    // We exercise the destroy-from-facet path here (outerSelfDestruct
    // calls `this.destroy()` from inside the outer facet) — the same
    // bulk-cancel logic also runs from a parent-side
    // `deleteSubAgent`.
    await agent.outerSelfDestruct("deep-outer");

    rows = await agent.rootScheduleRows();
    expect(rows.some((r) => r.id === grandchildId)).toBe(false);
  });

  it("self-cancel from inside a dispatched callback completes without deadlock", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    const scheduleId = await agent.subAgentScheduleSelfCancellingCallback(
      "self-cancel-child",
      60,
      "boom"
    );

    await agent.backdateSchedule(scheduleId);
    // The real alarm may be the one that drives it; wait for the drive.
    await drainDueFiberWakes(agent);

    // The callback ran (log entry written) and the row is gone
    // (one-shot rows are deleted post-execute regardless).
    const log = await agent.subAgentScheduleLog("self-cancel-child");
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({
      value: "boom",
      callback: "selfCancellingCallback"
    });

    const rows = await agent.rootScheduleRows();
    expect(rows.some((r) => r.id === scheduleId)).toBe(false);
  });

  it("destroy() inside a sub-agent clears its schedules and its parent registry entry", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    const scheduleId = await agent.subAgentScheduleDelayed(
      "self-destruct",
      60,
      "gone"
    );

    // Sanity: schedule + registry entry both exist.
    expect(
      (await agent.rootScheduleRows()).some((r) => r.id === scheduleId)
    ).toBe(true);
    expect(
      (await agent.subAgentRegistryRows()).some(
        (r) => r.class === "CounterSubAgent" && r.name === "self-destruct"
      )
    ).toBe(true);

    // Have the sub-agent destroy itself. The RPC frame may or may
    // not return cleanly — the helper swallows abort errors.
    await agent.subAgentSelfDestruct("self-destruct");

    // After destruction:
    // - Parent-owned schedule rows for this facet are gone.
    // - Parent's `cf_agents_sub_agents` registry entry is cleared.
    expect(
      (await agent.rootScheduleRows()).some((r) => r.id === scheduleId)
    ).toBe(false);
    expect(
      (await agent.subAgentRegistryRows()).some(
        (r) => r.class === "CounterSubAgent" && r.name === "self-destruct"
      )
    ).toBe(false);

    // Re-accessing the same name spawns a fresh facet with empty
    // storage. Schedule log from the previous instance must NOT
    // survive.
    const log = await agent.subAgentScheduleLog("self-destruct");
    expect(log).toEqual([]);
  });

  it("deleteSubAgent clears root-side fiber wakes for that sub-tree", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    await agent.insertSubAgentInterruptedFiber(
      "delete-fiber-child",
      "delete-fiber-1",
      "delete-work"
    );
    expect(await agent.fiberWakeOwners()).toHaveLength(1);

    await agent.subAgentDelete("delete-fiber-child");

    expect(await agent.fiberWakeOwners()).toEqual([]);
  });

  it("destroy() inside a sub-agent clears root-side fiber wakes immediately", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    await agent.insertSubAgentInterruptedFiber(
      "self-destruct-fiber-child",
      "self-destruct-fiber-1",
      "self-destruct-work"
    );
    expect(await agent.fiberWakeOwners()).toHaveLength(1);

    await agent.subAgentSelfDestruct("self-destruct-fiber-child");

    expect(await agent.fiberWakeOwners()).toEqual([]);
  });

  it("destroy() inside an outer sub-agent transitively cleans up inner descendants", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    // root → outer → inner with a schedule on inner.
    const innerScheduleId = await agent.nestedScheduleSet(
      "outer-self-destruct",
      "inner-victim",
      60,
      "key",
      "value"
    );

    expect(
      (await agent.rootScheduleRows()).some((r) => r.id === innerScheduleId)
    ).toBe(true);

    await agent.outerSelfDestruct("outer-self-destruct");

    expect(
      (await agent.rootScheduleRows()).some((r) => r.id === innerScheduleId)
    ).toBe(false);

    // Outer's registry entry on the root is cleared.
    expect(
      (await agent.subAgentRegistryRows()).some(
        (r) => r.class === "OuterSubAgent" && r.name === "outer-self-destruct"
      )
    ).toBe(false);
  });

  it("emits schedule:create / schedule:cancel observability on the facet, not the alarm-owning root", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    await agent.installRecordersOn("emit-source-child");

    const scheduleId = await agent.subAgentScheduleDelayed(
      "emit-source-child",
      60,
      "ev"
    );

    // schedule:create must fire on the FACET, not the parent.
    const childCreate = (
      await agent.subAgentObservabilityLog("emit-source-child")
    ).filter((e) => e.type === "schedule:create");
    expect(childCreate).toHaveLength(1);
    expect(childCreate[0].agent).toBe("CounterSubAgent");
    expect(childCreate[0].agentName).toBe("emit-source-child");
    expect(childCreate[0].payload).toMatchObject({
      callback: "scheduledCallback",
      id: scheduleId
    });

    const parentCreate = (await agent.getObservabilityLog()).filter(
      (e) => e.type === "schedule:create"
    );
    expect(parentCreate).toHaveLength(0);

    // schedule:cancel must also fire on the FACET, not the parent.
    expect(
      await agent.subAgentCancelSchedule("emit-source-child", scheduleId)
    ).toBe(true);

    const childCancel = (
      await agent.subAgentObservabilityLog("emit-source-child")
    ).filter((e) => e.type === "schedule:cancel");
    expect(childCancel).toHaveLength(1);
    expect(childCancel[0].agent).toBe("CounterSubAgent");
    expect(childCancel[0].agentName).toBe("emit-source-child");
    expect(childCancel[0].payload).toMatchObject({
      callback: "scheduledCallback",
      id: scheduleId
    });

    const parentCancel = (await agent.getObservabilityLog()).filter(
      (e) => e.type === "schedule:cancel"
    );
    expect(parentCancel).toHaveLength(0);
  });

  it("prunes stale interval rows when facet dispatch cannot reach the owner", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    const intervalId = await agent.subAgentScheduleInterval(
      "running-reset-child",
      60,
      "tick"
    );

    // Wipe the registry entry so dispatch fails on the next alarm.
    await agent.forgetCounterSubAgentRegistry("running-reset-child");
    await agent.backdateSchedule(intervalId);

    await runDurableObjectAlarm(agent);

    const rows = await agent.rootScheduleRows();
    const row = rows.find((r) => r.id === intervalId);
    expect(row).toBeUndefined();
  });

  it("returns no outcome for a routed Task wake whose owner facet is gone", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    expect(await agent.driveStaleRoutedTaskWake("task_stale_direct")).toBe(
      "undefined"
    );
  });

  it("keepAlive() delegates heartbeat refs from a sub-agent to the root", async () => {
    // Regression: earlier versions banned keepAlive on facets, which
    // crashed every streaming turn in an AIChatAgent facet
    // (`_reply` uses `keepAliveWhile` to guard stream commit).
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    expect(await agent.getRootKeepAliveRefCount()).toBe(0);
    const error = await agent.subAgentTryKeepAlive("keepalive-ok");
    expect(error).toBe("");
    await expectRootKeepAliveRefCount(agent, 0);
  });

  it("keeps the jurisdiction its root hands down (#2470)", async () => {
    const agent = await getAgentByName(env.TestSubAgentParent, uniqueName());
    // Its later calls to the root resolve the root in that jurisdiction;
    // the same name outside it is another Durable Object. Checked on a
    // deployment: local runs have no jurisdictions.
    expect(await agent.childRootJurisdictionForTest("jur-child", "eu")).toBe(
      "eu"
    );
  });

  it("lets many new sub-agents reach the root in one call", async () => {
    // Each sub-agent's keep-alive is a call to the root. Through a root stub,
    // calls from more than about 14 new sub-agents in one invocation hit the
    // subrequest depth limit (measured on a deployment).
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    const errors = await agent.keepAliveInNewSubAgentsForTest(30);
    expect(errors.filter((error) => error !== "")).toEqual([]);
  });

  it("a sub-agent lets go of the channel to its root once it is quiet, so neither object is kept in memory by it", async () => {
    // A sub-agent that kept the channel kept a live call path into its
    // root: neither object was ever evicted (measured on a deployment, which
    // is the proof: the pool evicts nothing). This pins the release; without
    // the change it fails for the missing probe, and with the probe alone
    // because the channel is still held after ten seconds.
    const agent = await getAgentByName(env.TestSubAgentParent, uniqueName());
    expect(await agent.subAgentLetsGoOfRootChannelForTest("quiet")).toEqual({
      held: true,
      released: true,
      after: ""
    });
  });

  it("keepAliveWhile() runs to completion inside a sub-agent", async () => {
    // Mirror AIChatAgent._reply's exact call shape.
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    const result = await agent.subAgentTryKeepAliveWhile("keepalive-while-ok");
    expect(result).toBe("ok");
  });

  it("keepAliveWhile() releases delegated refs when a sub-agent callback throws", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    const result = await agent.subAgentTryKeepAliveWhileError(
      "keepalive-while-error"
    );

    expect(result).toBe("keepalive failure");
    await expectRootKeepAliveRefCount(agent, 0);
  });

  it("tracks multiple delegated keepAlive refs across sibling sub-agents", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    await agent.subAgentAcquireHeldKeepAlive("keepalive-sibling-a");
    await agent.subAgentAcquireHeldKeepAlive("keepalive-sibling-a");
    await agent.subAgentAcquireHeldKeepAlive("keepalive-sibling-b");

    // Each sub-agent holds its own heartbeat; the root holds one wake per
    // sub-agent path, which keeps the whole tree awake.
    expect(await agent.getRootKeepAliveRefCount()).toBe(0);
    await expectFiberWakeOwners(agent, 2);

    await agent.subAgentReleaseHeldKeepAlives("keepalive-sibling-a");
    await expectFiberWakeOwners(agent, 1);

    await agent.subAgentReleaseHeldKeepAlives("keepalive-sibling-b");
    await expectFiberWakeOwners(agent, 0);
  });

  it("mirrors a sub-agent's fiber wake on the root while the fiber is active", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    await agent.subAgentHoldFiber("fiber-child", "held");

    // The mirrored wake is the heartbeat; the fiber takes no keepAlive ref.
    await expectRootKeepAliveRefCount(agent, 0);
    expect(await agent.subAgentRunningFiberCount("fiber-child")).toBe(1);
    await expectFiberWakeOwners(agent, 1);

    // The root alarm may check the active fiber, but the child knows it
    // runs there, so recovery must not run.
    await drainDueFiberWakes(agent);
    expect(await agent.subAgentRecoveredFibers("fiber-child")).toEqual([]);
    await expectFiberWakeOwners(agent, 1);

    await agent.subAgentReleaseHeldFiber("fiber-child");

    expect(await agent.subAgentRunningFiberCount("fiber-child")).toBe(0);
    await expectFiberWakeOwners(agent, 0);
    await expectRootKeepAliveRefCount(agent, 0);
  });

  it.each([
    ["succeeded", false],
    ["failed", true]
  ])(
    "cleans up a %s sub-agent fiber's leftover row from the root's wake (#2305)",
    async (_outcome, failBody) => {
      const name = uniqueName();
      const agent = await getAgentByName(env.TestSubAgentParent, name);

      await expect(
        agent.subAgentRunFiberWithFailingCleanup(
          "cleanup-child",
          "done",
          failBody
        )
      ).resolves.toBe("done");

      // The leftover row keeps a wake, due now, so the root's alarm (real
      // or run here) cleans it up without calling the recovery hook.
      await drainDueFiberWakes(agent);

      expect(await agent.subAgentRunningFiberCount("cleanup-child")).toBe(0);
      await expectFiberWakeOwners(agent, 0);
      expect(await agent.subAgentRecoveredFibers("cleanup-child")).toEqual([]);
    }
  );

  it("keeps a wake for a sub-agent fiber that started while another fiber's wake write failed", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    const first =
      await agent.subAgentStartTwoFibersFirstWakeFails("wake-failure-child");

    // The first fiber's report to the root fails. The held second one found
    // the wake row in place, but its start asks the Lifecycle to arm it, so
    // the root has the wake at once, without waiting for the report retry.
    expect(first).toBe("simulated fiber wake route failure");
    expect(await agent.subAgentRunningFiberCount("wake-failure-child")).toBe(1);
    expect(await agent.fiberWakeOwners()).toHaveLength(1);

    await agent.subAgentReleaseHeldFiber("wake-failure-child");
    for (let attempt = 0; attempt < 50; attempt++) {
      if ((await agent.fiberWakeOwners()).length === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(await agent.fiberWakeOwners()).toEqual([]);
  });

  it("mirrors the fiber wake on the root for managed sub-agent fibers", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    const fiberId = await agent.subAgentHoldManagedFiber(
      "managed-fiber-child",
      "held-managed",
      "managed-key"
    );

    await expectRootKeepAliveRefCount(agent, 0);
    expect(await agent.subAgentRunningFiberCount("managed-fiber-child")).toBe(
      1
    );
    await expectFiberWakeOwners(agent, 1);
    await expect(
      agent.subAgentManagedFiber("managed-fiber-child", fiberId)
    ).resolves.toMatchObject({
      fiberId,
      status: "running",
      idempotencyKey: "managed-key"
    });

    await agent.subAgentReleaseHeldFiber("managed-fiber-child");
    await expectFiberWakeOwners(agent, 0);
    await expect(
      agent.subAgentManagedFiber("managed-fiber-child", fiberId)
    ).resolves.toMatchObject({
      fiberId,
      status: "completed"
    });
  });

  it("recovers an interrupted sub-agent fiber from the root alarm", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    await agent.insertSubAgentInterruptedFiber(
      "recover-child",
      "fiber-recover-1",
      "recover-work",
      { value: "checkpoint" }
    );
    expect(await agent.fiberWakeOwners()).toHaveLength(1);

    await drainDueFiberWakes(agent);

    expect(await agent.subAgentRunningFiberCount("recover-child")).toBe(0);
    expect(await agent.fiberWakeOwners()).toEqual([]);
    // A facet empties the old tables instead of dropping them: a facet's
    // drop reset its tree's storage on a deployment (RUNTIME-FACTS).
    expect(await agent.subAgentLegacyFiberTables("recover-child")).toEqual({
      cf_agents_runs: 0,
      cf_agents_fibers: 0
    });
    expect(await agent.subAgentRecoveredFibers("recover-child")).toEqual([
      expect.objectContaining({
        id: "fiber-recover-1",
        name: "recover-work",
        snapshot: { value: "checkpoint" }
      })
    ]);
  });

  it("leaves host jobs to the root while a sub-agent's fiber recovery is pending (#2299)", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    await agent.insertSubAgentInterruptedFiber(
      "orphan-wake-child",
      "fiber-orphan-wake-1",
      "recovery-throws"
    );

    // Startup recovery throws, so the orphaned row survives the wake. The
    // root's mirrored wake owns the retry; the facet queues nothing.
    await expect(
      agent.subAgentLocalJobIdsAfterRestart("orphan-wake-child")
    ).resolves.toEqual([]);
    expect(await agent.subAgentRunningFiberCount("orphan-wake-child")).toBe(1);
    expect(await agent.fiberWakeOwners()).toHaveLength(1);
  });

  it("keeps the root's alarm within 5 s while a facet's run executes past its dispatch (#2847)", async () => {
    const agent = await getAgentByName(env.TestSubAgentParent, uniqueName());
    const { status, alarmIn } =
      await agent.subAgentRootAlarmDuringLongRun("long-child");
    expect(status).toBe("running");
    expect(alarmIn).not.toBeNull();
    expect(alarmIn!).toBeLessThanOrEqual(5_000);
  }, 20_000);

  it("restarts a facet with an open Task run through a stub it already had", async () => {
    // Tasks wakes open runs while capabilities start, before Agent's own
    // startup reads the stored facet flag. A wake that took the facet for a
    // root would arm an alarm the facet does not have, and the first call
    // after the reset would fail.
    const agent = await getAgentByName(env.TestSubAgentParent, uniqueName());
    await expect(
      agent.subAgentHangingRunAfterKeptStubRestart("hanging-child")
    ).resolves.toBe("running");
  });

  it("keeps a facet's terminal report alive across a reset with the facet's report job", async () => {
    const agent = await getAgentByName(env.TestSubAgentParent, uniqueName());
    await expect(
      agent.subAgentJobsDuringTerminalReport("report-child")
    ).resolves.toContain("tasks:reports");
  });

  it("runs a facet's lane runs one after the other, woken through the root", async () => {
    const agent = await getAgentByName(env.TestSubAgentParent, uniqueName());
    await expect(agent.subAgentRunLane("lane-child")).resolves.toEqual([
      "completed",
      "completed"
    ]);
  });

  it("keeps a named Streams in a facet apart from the facet's own Streams", async () => {
    const agent = await getAgentByName(env.TestSubAgentParent, uniqueName());
    await expect(
      agent.subAgentWriteNamedStreams("named-streams-child")
    ).resolves.toEqual([["default"], ["audit"]]);
  });

  it("retries a delivery in a facet until its sink acknowledges, woken through the root", async () => {
    const agent = await getAgentByName(env.TestSubAgentParent, uniqueName());
    await expect(
      agent.subAgentDeliverThroughFlakySink("delivery-child")
    ).resolves.toEqual({ status: "completed", attempts: [1, 2] });
  });

  it("runs a named Tasks in a facet apart from the facet's own Tasks", async () => {
    const agent = await getAgentByName(env.TestSubAgentParent, uniqueName());
    await expect(
      agent.subAgentRunNamedTasks("named-tasks-child")
    ).resolves.toEqual(["kept", "imports:1"]);
  });

  it("runs a Task in a facet with its local and checkpoint, and clears the checkpoint on settle", async () => {
    const agent = await getAgentByName(env.TestSubAgentParent, uniqueName());
    await expect(
      agent.subAgentRunRememberTask("remember-child")
    ).resolves.toEqual({
      status: "completed",
      seen: [{ local: { from: "caller" }, rows: 1 }],
      rowsAfter: 0
    });
  });

  it("drops host jobs an earlier release left in a sub-agent's queue (#2299)", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    await agent.subAgentInsertStaleHostJob(
      "stale-jobs-child",
      "cf:housekeeping",
      "housekeeping"
    );
    await agent.subAgentInsertStaleHostJob(
      "stale-jobs-child",
      "cf:keep-alive",
      "keepAlive"
    );

    await expect(
      agent.subAgentLocalJobIdsAfterRestart("stale-jobs-child")
    ).resolves.toEqual([]);
    await expect(
      agent.subAgentIncrement("stale-jobs-child", "c")
    ).resolves.toBe(1);
  });

  it("applies managed sub-agent fiber recovery outcomes from the child", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    await agent.insertSubAgentInterruptedManagedFiber(
      "managed-recover-child",
      "managed-fiber-recover-1",
      "managed-recovery-complete",
      { value: "checkpoint" }
    );

    await drainDueFiberWakes(agent);

    await expect(
      agent.subAgentManagedFiber(
        "managed-recover-child",
        "managed-fiber-recover-1"
      )
    ).resolves.toMatchObject({
      status: "completed",
      snapshot: { recovered: true }
    });
    expect(await agent.fiberWakeOwners()).toEqual([]);
  });

  it("lets internal sub-agent fiber recovery schedule continuation work in the child", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    await agent.insertSubAgentInterruptedFiber(
      "chat-recovery-child",
      "chat-fiber-1",
      "__test_internal_chat"
    );

    await drainDueFiberWakes(agent);

    expect(await agent.fiberWakeOwners()).toEqual([]);
    expect(await agent.subAgentRecoveredFibers("chat-recovery-child")).toEqual(
      []
    );

    // The continuation is a schedule due now, on the root's real alarm,
    // which reaches the child through its facet wake: allow it 5 s.
    for (let attempt = 0; attempt < 500; attempt++) {
      if ((await agent.subAgentScheduleLog("chat-recovery-child")).length > 0) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(await agent.subAgentScheduleLog("chat-recovery-child")).toEqual([
      expect.objectContaining({
        value: "recovered:chat-fiber-1",
        callback: "scheduledCallback"
      })
    ]);
  });

  it("recovers an interrupted nested sub-agent fiber through each parent hop", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    await agent.insertNestedInterruptedFiber(
      "fiber-outer",
      "fiber-inner",
      "nested-fiber-1",
      "nested-work",
      { value: "nested-checkpoint" }
    );

    expect(await agent.fiberWakeOwners()).toHaveLength(1);

    await drainDueFiberWakes(agent);

    expect(await agent.fiberWakeOwners()).toEqual([]);
    expect(
      await agent.nestedRecoveredFibers("fiber-outer", "fiber-inner")
    ).toEqual([
      expect.objectContaining({
        id: "nested-fiber-1",
        name: "nested-work",
        snapshot: { value: "nested-checkpoint" }
      })
    ]);
  });

  it("wakes its sub-agents once at the first start after a rollback", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);
    expect(await agent.subAgentPing("idle-after-rollback")).toBeTruthy();
    // The release ran in between: this version's wakes are gone from the
    // job table it shares, and the release's key is back.
    await agent.removeFacetWakesAsTheReleaseDoes();
    expect(await agent.facetWakes()).toEqual([]);

    // The root starts, and nobody calls the sub-agent: the root holds a
    // wake for it again, so it starts and picks up its own work.
    await agent.startStepsAfterRollback();
    expect(await agent.facetWakes()).toEqual([
      expect.stringContaining("idle-after-rollback")
    ]);

    // Once: the start ends, the release's key goes with it, and the next
    // start (no rollback in between) arms nothing.
    await agent.finishStartAfterRollback();
    await agent.removeFacetWakesWithoutTheReleaseKey();
    await agent.startStepsAfterRollback();
    expect(await agent.facetWakes()).toEqual([]);
  });

  it("does not wake its sub-agents at the first upgrade from the release", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);
    expect(await agent.subAgentPing("idle-at-upgrade")).toBeTruthy();
    // The release's key, and no sign this version ever ran here: an
    // upgrade, not a rollback. An idle sub-agent with no work is left be.
    await agent.leaveAsTheReleaseNeverUpgraded();
    await agent.startStepsAfterRollback();
    expect(await agent.facetWakes()).toEqual([]);
  });

  it("moves the old root facet fiber index onto facet wakes", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    await agent.insertSubAgentInterruptedFiberWithLegacyIndex(
      "legacy-index-child",
      "legacy-index-fiber-1",
      "legacy-work",
      { value: "legacy-checkpoint" }
    );
    await agent.restartFibers();

    // The table stays, for a rollback: the release makes it only once.
    expect(await agent.legacyFacetRunIndexExists()).toBe(true);

    // The index became a wake for the sub-agent's path, due now: the
    // sub-agent starts and recovers the fiber, and then the wake goes.
    await vi.waitFor(async () => {
      expect(await agent.subAgentRecoveredFibers("legacy-index-child")).toEqual(
        [
          expect.objectContaining({
            id: "legacy-index-fiber-1",
            snapshot: { value: "legacy-checkpoint" }
          })
        ]
      );
      expect(await agent.fiberWakeOwners()).toEqual([]);
    });
  });

  it("prunes a stale root fiber wake when the facet has no run rows", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    await agent.armSubAgentFiberWakeOnly("stale-fiber-child");
    expect(await agent.fiberWakeOwners()).toHaveLength(1);

    // There is a root-side wake but no child cf_agents_runs row. The
    // wake dispatches into the child, finds nothing, and is dropped.
    await drainDueFiberWakes(agent);

    expect(await agent.fiberWakeOwners()).toEqual([]);
  });

  it("drops a root fiber wake when the facet registry entry is gone", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    await agent.armSubAgentFiberWakeOnly("missing-fiber-child");
    await agent.forgetCounterSubAgentRegistry("missing-fiber-child");

    await drainDueFiberWakes(agent);

    expect(await agent.fiberWakeOwners()).toEqual([]);
  });

  describe("parentAgent()", () => {
    it("resolves the parent stub from within a facet", async () => {
      const parentName = uniqueName();
      const parent = await getAgentByName(env.TestSubAgentParent, parentName);

      // Child uses `this.parentAgent(env.TestSubAgentParent)` to
      // open a stub and calls `getOwnName()` on it. The returned
      // name should match the parent's.
      const observed = await parent.subAgentCallParentName("parent-probe");
      expect(observed).toBe(parentName);
    });

    it("resolves a top-level parent whose binding name differs from the class name", async () => {
      const parentName = uniqueName();
      const parent = await getAgentByName(
        env.CUSTOM_BOUND_SUB_AGENT_PARENT,
        parentName
      );

      // `CustomBoundSubAgentParent` is registered under the
      // `CUSTOM_BOUND_SUB_AGENT_PARENT` binding, so `env[Cls.name]`
      // is absent. `parentAgent(CustomBoundSubAgentParent)` should
      // still resolve via the worker `exports` namespace.
      const observed = await parent.subAgentCallParentName(
        "custom-binding-parent-probe"
      );
      expect(observed).toBe(parentName);
    });

    it("throws a clear error when called on a non-facet (top-level agent)", async () => {
      const parentName = uniqueName();
      const parent = await getAgentByName(env.TestSubAgentParent, parentName);

      const err = await parent.tryParentAgent();
      expect(err).toMatch(/not a facet/i);
    });

    it("throws when the passed class doesn't match the recorded parent class", async () => {
      // Regression guard: the previous signature accepted a namespace
      // and would happily resolve a stub for the wrong DO if the
      // caller passed the wrong binding. The class-ref form checks
      // that `cls.name` equals the recorded direct-parent class at
      // runtime.
      const parentName = uniqueName();
      const parent = await getAgentByName(env.TestSubAgentParent, parentName);

      const err =
        await parent.subAgentTryParentAgentWithWrongClass("wrong-class-probe");
      expect(err).toMatch(/parentAgent/);
      expect(err).toMatch(/recorded parent class/i);
      // Both class names should be named in the error so the user
      // can see what went wrong.
      expect(err).toMatch(/CallbackSubAgent/);
      expect(err).toMatch(/TestSubAgentParent/);
    });

    it("resolves the direct parent, not the root, in a doubly-nested chain", async () => {
      // Regression guard for root-vs-direct-parent ordering. The
      // chain is:
      //
      //   TestSubAgentParent (root)
      //     └─ OuterSubAgent
      //          └─ InnerSubAgent (test subject)
      //
      // InnerSubAgent.parentPath is root-first:
      //   [TestSubAgentParent, OuterSubAgent]
      //
      // A naive `parentPath[0]` grabs the root. The fixed
      // implementation uses `parentPath.at(-1)` — the direct parent.
      //
      // We probe this through the class-mismatch error: calling
      // `parentAgent(TestSubAgentParent)` from an Inner facet should
      // throw "recorded parent class is OuterSubAgent" — NOT
      // succeed (which is what would happen if `parentPath[0]` was
      // still being used).
      const rootName = uniqueName();
      const outerName = uniqueName();
      const innerName = uniqueName();
      const root = await getAgentByName(env.TestSubAgentParent, rootName);

      const err = await root.subAgentNestedTryParentAgentWithRoot(
        outerName,
        innerName
      );
      expect(err).toMatch(/parentAgent/);
      expect(err).toMatch(/recorded parent class/i);
      expect(err).toMatch(/OuterSubAgent/);
      // And the class the caller (wrongly) passed is named too.
      expect(err).toMatch(/TestSubAgentParent/);
    });

    it("resolves a facet-only direct parent through the root bridge", async () => {
      const rootName = uniqueName();
      const outerName = uniqueName();
      const innerName = uniqueName();
      const root = await getAgentByName(env.TestSubAgentParent, rootName);

      const observed = await root.subAgentNestedCallFacetParent(
        outerName,
        innerName
      );

      expect(observed).toBe(`outer:${outerName}`);
    });

    it("fetches through a facet-parent proxy", async () => {
      const rootName = uniqueName();
      const outerName = uniqueName();
      const innerName = uniqueName();
      const root = await getAgentByName(env.TestSubAgentParent, rootName);

      const observed = await root.subAgentNestedFetchFacetParent(
        outerName,
        innerName,
        "/parent-path?x=1"
      );

      expect(observed).toEqual({
        agentName: outerName,
        body: "hello from inner",
        header: "yes",
        method: "POST",
        path: "/parent-path",
        search: "?x=1"
      });
    });

    it("fetches through a facet-parent proxy with a Request object", async () => {
      const rootName = uniqueName();
      const outerName = uniqueName();
      const innerName = uniqueName();
      const root = await getAgentByName(env.TestSubAgentParent, rootName);

      const observed = await root.subAgentNestedFetchFacetParentWithRequest(
        outerName,
        innerName,
        "/request-object?source=request"
      );

      expect(observed).toEqual({
        agentName: outerName,
        body: "hello from request",
        header: "request",
        method: "POST",
        path: "/request-object",
        search: "?source=request"
      });
    });

    it("resolves a deeper facet-only parent through the recursive bridge", async () => {
      const rootName = uniqueName();
      const outerName = uniqueName();
      const innerName = uniqueName();
      const leafName = uniqueName();
      const root = await getAgentByName(env.TestSubAgentParent, rootName);

      const observed = await root.subAgentDeepCallFacetParent(
        outerName,
        innerName,
        leafName
      );

      expect(observed).toBe(`inner:${innerName}`);
    });

    it("fetches through a deeper facet-parent proxy", async () => {
      const rootName = uniqueName();
      const outerName = uniqueName();
      const innerName = uniqueName();
      const leafName = uniqueName();
      const root = await getAgentByName(env.TestSubAgentParent, rootName);

      const observed = await root.subAgentDeepFetchFacetParent(
        outerName,
        innerName,
        leafName,
        "/deep-parent?mode=recursive"
      );

      expect(observed).toEqual({
        agentName: innerName,
        body: "hello from leaf",
        header: "yes",
        method: "POST",
        path: "/deep-parent",
        search: "?mode=recursive"
      });
    });

    it("throws a clear error for facet-parent WebSocket upgrades", async () => {
      const rootName = uniqueName();
      const outerName = uniqueName();
      const innerName = uniqueName();
      const leafName = uniqueName();
      const root = await getAgentByName(env.TestSubAgentParent, rootName);

      const observed = await root.subAgentDeepTryFetchFacetParentWebSocket(
        outerName,
        innerName,
        leafName
      );

      expect(observed).toMatch(/parentAgent\(InnerSubAgent\)\.fetch\(\)/);
      expect(observed).toMatch(/WebSocket upgrade requests/i);
      expect(observed).toMatch(/externally routed sub-agent URLs/i);
    });
  });

  it("should allow cancelSchedule in a sub-agent", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    const error = await agent.subAgentTryCancelSchedule("cancel-guard");
    expect(error).toBe("");
  });

  it("should preserve the facet flag after abort and re-access", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    // This test aborts the sub-agent (killing the instance) then
    // re-accesses it. The _isFacet flag must survive via storage.
    const error = await agent.subAgentTryScheduleAfterAbort("persist-flag");
    expect(error).toBe("");
  });

  it("should restart a new same-name sub-agent with a path-scoped identity", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    expect(await agent.subAgentPing(name)).toBe("pong");
    await agent.subAgentAbort(name);

    // New same-name facets use path-v2 identity rows, so they avoid the
    // same-id root/facet shape while preserving the logical name.
    expect(await agent.subAgentPing(name)).toBe("pong");
  });

  it("should restart a legacy same-id sub-agent without self-deadlocking startup", async () => {
    const name = uniqueName();
    const agent = await getAgentByName(env.TestSubAgentParent, name);

    await agent.seedLegacyCounterSubAgentRegistry(name);
    expect(await agent.subAgentPing(name)).toBe("pong");
    await agent.subAgentAbort(name);

    // Existing deployments have registry rows without identity metadata.
    // Those must keep using the legacy bare-name id and rely on the
    // self-root hydration guard to avoid wedging on wake.
    expect(await agent.subAgentPing(name)).toBe("pong");
  });

  it("should spawn a sub-agent from a WebSocket onMessage turn", async () => {
    const name = uniqueName();
    const ws = await connectWS(`/agents/test-sub-agent-parent/${name}`);
    try {
      const resultPromise = waitForJsonMessage<{
        type: string;
        ok: boolean;
        result?: string;
        error?: string;
      }>(ws, (data) => data.type === "sub-agent-result");

      ws.send("spawn-sub-agent");

      const message = await resultPromise;
      expect(message).toEqual({
        type: "sub-agent-result",
        ok: true,
        result: "pong"
      });
    } finally {
      ws.close();
    }
  });

  // ── Regression: cross-DO I/O on bootstrap broadcast paths ───────────
  // Sub-agents share their parent's process but have their own isolate.
  // On production, iterating the connection registry or sending through
  // a parent-owned WebSocket during facet bootstrap throws "Cannot
  // perform I/O on behalf of a different Durable Object". Startup
  // protocol broadcasts are suppressed, but normal facet broadcasts
  // after bootstrap must still reach the facet's own WebSocket clients.

  describe("broadcast paths on facets", () => {
    it("should initialize a facet without throwing on first onStart", async () => {
      const name = uniqueName();
      const agent = await getAgentByName(env.TestSubAgentParent, name);

      // The wrapped onStart calls `broadcastMcpServers()` before user
      // code runs. If `_isFacet` is not set before that runs (ordering
      // regression), the broadcast path can throw cross-DO I/O on
      // production. Reaching the `initializedOk()` method at all
      // proves init completed cleanly.
      const ok = await agent.subAgentInitOk("init-clean");
      expect(ok).toBe(true);
    });

    it("should not throw when a sub-agent calls this.broadcast(...)", async () => {
      const name = uniqueName();
      const agent = await getAgentByName(env.TestSubAgentParent, name);

      const error = await agent.subAgentTryBroadcast(
        "broadcaster",
        "hello from facet"
      );
      expect(error).toBe("");
    });

    it("routes a fresh-context facet broadcast through the root", async () => {
      const parentName = uniqueName();
      const childName = uniqueName();
      const ws = await connectWS(
        `/agents/test-sub-agent-parent/${parentName}/sub/broadcast-sub-agent/${childName}`
      );
      try {
        await waitForJsonMessage<{ type: MessageType }>(
          ws,
          (data) => data.type === MessageType.CF_AGENT_STATE
        );

        const expected = {
          type: "fresh-context-facet-broadcast",
          value: crypto.randomUUID()
        };
        const received = waitForJsonMessage<typeof expected>(
          ws,
          (data) => data.type === expected.type && data.value === expected.value
        );

        const parent = await getAgentByName(env.TestSubAgentParent, parentName);
        await parent.subAgentRelayBroadcastFromFreshContext(
          childName,
          JSON.stringify(expected)
        );

        await expect(received).resolves.toEqual(expected);
      } finally {
        ws.close();
      }
    });

    it("does not send a sub-agent's broadcast to a socket whose connect the sub-agent has not taken in", async () => {
      const parentName = uniqueName();
      const childName = uniqueName();
      const ws = await connectWS(
        `/agents/test-sub-agent-parent/${parentName}/sub/broadcast-sub-agent/${childName}?early=1`
      );
      const types: string[] = [];
      ws.addEventListener("message", (event) => {
        try {
          types.push(
            String(
              (JSON.parse(event.data as string) as { type?: unknown }).type
            )
          );
        } catch {
          // Not JSON: not a frame this test reads.
        }
      });
      try {
        // A broadcast made once the connect is handled does reach it: by
        // then everything sent before it has arrived.
        const expected = {
          type: "after-connect-broadcast",
          value: crypto.randomUUID()
        };
        const received = waitForJsonMessage<typeof expected>(
          ws,
          (data) => data.type === expected.type && data.value === expected.value
        );
        const parent = await getAgentByName(env.TestSubAgentParent, parentName);
        await parent.subAgentRelayBroadcastFromFreshContext(
          childName,
          JSON.stringify(expected)
        );
        await expect(received).resolves.toEqual(expected);
        expect(types).not.toContain("early-broadcast");
      } finally {
        ws.close();
      }
    });

    it("should persist state when setState is called in a sub-agent", async () => {
      const name = uniqueName();
      const agent = await getAgentByName(env.TestSubAgentParent, name);

      const result = await agent.subAgentTrySetState("stateful", 42, "ping");
      expect(result.error).toBe("");
      expect(result.persistedCount).toBe(42);
      expect(result.persistedMsg).toBe("ping");
    });

    it("should broadcast state updates to WebSocket clients connected directly to a sub-agent", async () => {
      const parentName = uniqueName();
      const childName = uniqueName();
      const ws = await connectWS(
        `/agents/test-sub-agent-parent/${parentName}/sub/broadcast-sub-agent/${childName}`
      );
      try {
        await waitForJsonMessage<{
          type: MessageType;
          state?: { count: number; lastMsg: string };
        }>(
          ws,
          (data) =>
            data.type === MessageType.CF_AGENT_STATE && data.state?.count === 0
        );

        const stateUpdatePromise = waitForJsonMessage<{
          type: MessageType;
          state?: { count: number; lastMsg: string };
        }>(
          ws,
          (data) =>
            data.type === MessageType.CF_AGENT_STATE && data.state?.count === 42
        );

        const parent = await getAgentByName(env.TestSubAgentParent, parentName);
        const result = await parent.subAgentTrySetState(childName, 42, "ping");
        expect(result.error).toBe("");

        const update = await stateUpdatePromise;
        expect(update.state).toEqual({ count: 42, lastMsg: "ping" });
      } finally {
        ws.close();
      }
    });

    // ── issue #1677: a facet must never touch the ROOT DO's sockets ──
    //
    // In production, a facet's `getConnections()`/`getConnection()` falling
    // through to `super.*` resolves to the HOST/ROOT DO's hibernatable
    // WebSockets; reading them from the facet's I/O context throws
    // "Cannot perform I/O on behalf of a different Durable Object (Native)".
    // These tests assert the behavioral invariant (a facet only sees its own
    // virtual connections) which is what prevents that crash. Note the native
    // crash itself only manifests on deployed workerd, not in miniflare, so
    // these guard the invariant rather than reproducing the raw I/O error.

    it("a facet's getConnections() excludes the ROOT's direct connections", async () => {
      const parentName = uniqueName();
      const childName = uniqueName();
      // ROOT holds a live direct WebSocket connection.
      const ws = await connectWS(`/agents/test-sub-agent-parent/${parentName}`);
      try {
        const parent = await getAgentByName(env.TestSubAgentParent, parentName);

        // Sanity: the ROOT itself sees its own direct connection.
        expect(await parent.connectionCount()).toBeGreaterThanOrEqual(1);
        const rootConnId = await parent.firstConnectionId();
        expect(rootConnId).not.toBeNull();

        // The facet must NOT see the root's connection (and must not throw).
        const ids = await parent.subAgentConnectionIds(childName);
        expect(ids).toEqual([]);
        expect(await parent.subAgentConnectionCount(childName)).toBe(0);

        // getConnection(rootConnId) on the facet must not resolve the root's
        // connection either.
        expect(
          await parent.subAgentHasConnection(childName, rootConnId as string)
        ).toBe(false);
      } finally {
        ws.close();
      }
    });

    it("a facet can setState while the ROOT holds a live connection", async () => {
      const parentName = uniqueName();
      const childName = uniqueName();
      const ws = await connectWS(`/agents/test-sub-agent-parent/${parentName}`);
      try {
        const parent = await getAgentByName(env.TestSubAgentParent, parentName);
        const result = await parent.subAgentTrySetState(childName, 7, "io");
        expect(result.error).toBe("");
        expect(result.persistedCount).toBe(7);
        expect(result.persistedMsg).toBe("io");
      } finally {
        ws.close();
      }
    });

    it("a facet can broadcast while the ROOT holds a live connection", async () => {
      const parentName = uniqueName();
      const childName = uniqueName();
      const ws = await connectWS(`/agents/test-sub-agent-parent/${parentName}`);
      try {
        const parent = await getAgentByName(env.TestSubAgentParent, parentName);
        const error = await parent.subAgentTryBroadcast(childName, "hi");
        expect(error).toBe("");
      } finally {
        ws.close();
      }
    });

    it("delivers facet state updates to the sub-agent's own client even when the ROOT also holds a connection", async () => {
      const parentName = uniqueName();
      const childName = uniqueName();
      // ROOT direct connection AND a client connected directly to the facet.
      const rootWs = await connectWS(
        `/agents/test-sub-agent-parent/${parentName}`
      );
      const childWs = await connectWS(
        `/agents/test-sub-agent-parent/${parentName}/sub/broadcast-sub-agent/${childName}`
      );
      try {
        await waitForJsonMessage<{
          type: MessageType;
          state?: { count: number; lastMsg: string };
        }>(
          childWs,
          (data) =>
            data.type === MessageType.CF_AGENT_STATE && data.state?.count === 0
        );

        const stateUpdatePromise = waitForJsonMessage<{
          type: MessageType;
          state?: { count: number; lastMsg: string };
        }>(
          childWs,
          (data) =>
            data.type === MessageType.CF_AGENT_STATE && data.state?.count === 99
        );

        const parent = await getAgentByName(env.TestSubAgentParent, parentName);
        const result = await parent.subAgentTrySetState(childName, 99, "both");
        expect(result.error).toBe("");

        // The facet's own client still receives the broadcast — virtual
        // connections are preserved by the #1677 fix.
        const update = await stateUpdatePromise;
        expect(update.state).toEqual({ count: 99, lastMsg: "both" });
      } finally {
        rootWs.close();
        childWs.close();
      }
    });
  });

  // ── parentPath / selfPath / hasSubAgent / listSubAgents ────────────

  describe("parentPath and registry", () => {
    it("a direct child's parentPath contains just its parent", async () => {
      const parentName = uniqueName();
      const childName = uniqueName();
      const agent = await getAgentByName(env.TestSubAgentParent, parentName);

      const path = await agent.subAgentParentPath(childName);
      expect(path).toEqual([
        { className: "TestSubAgentParent", name: parentName }
      ]);
    });

    it("a direct child's selfPath is parentPath + self", async () => {
      const parentName = uniqueName();
      const childName = uniqueName();
      const agent = await getAgentByName(env.TestSubAgentParent, parentName);

      const path = await agent.subAgentSelfPath(childName);
      expect(path).toEqual([
        { className: "TestSubAgentParent", name: parentName },
        { className: "CounterSubAgent", name: childName }
      ]);
    });

    it("a nested child's parentPath contains the full chain (root-first)", async () => {
      const rootName = uniqueName();
      const outerName = uniqueName();
      const innerName = uniqueName();
      const agent = await getAgentByName(env.TestSubAgentParent, rootName);

      const path = await agent.subAgentNestedParentPath(outerName, innerName);
      expect(path).toEqual([
        { className: "TestSubAgentParent", name: rootName },
        { className: "OuterSubAgent", name: outerName }
      ]);
    });

    it("parentPath survives abort and re-access (persisted in child storage)", async () => {
      const parentName = uniqueName();
      const childName = uniqueName();
      const agent = await getAgentByName(env.TestSubAgentParent, parentName);

      await agent.subAgentParentPath(childName); // warm the child
      await agent.subAgentAbort(childName); // kill the instance

      // Re-fetch. The child's in-memory _parentPath was lost, but
      // `_cf_initAsFacet` persisted `cf_agents_parent_path` to the
      // child's storage and the wrapped `onStart()` rehydrates it on
      // boot. Since `subAgent()` always calls init, it also re-sets
      // _parentPath in-memory on re-access — this test just confirms
      // the result matches across the abort boundary.
      const path = await agent.subAgentParentPath(childName);
      expect(path).toEqual([
        { className: "TestSubAgentParent", name: parentName }
      ]);
    });

    it("hasSubAgent returns true after spawn, false before", async () => {
      const parentName = uniqueName();
      const childName = uniqueName();
      const agent = await getAgentByName(env.TestSubAgentParent, parentName);

      expect(await agent.has("CounterSubAgent", childName)).toBe(false);

      await agent.subAgentPing(childName); // spawns it

      expect(await agent.has("CounterSubAgent", childName)).toBe(true);
    });

    it("hasSubAgent returns false after deleteSubAgent", async () => {
      const parentName = uniqueName();
      const childName = uniqueName();
      const agent = await getAgentByName(env.TestSubAgentParent, parentName);

      await agent.subAgentPing(childName);
      expect(await agent.has("CounterSubAgent", childName)).toBe(true);

      await agent.subAgentDelete(childName);
      expect(await agent.has("CounterSubAgent", childName)).toBe(false);
    });

    // ── Regression: issue #2003 ──────────────────────────────────────
    // A client WebSocket connected directly to a sub-agent survives
    // `deleteSubAgent`. Its next message or close event used to be
    // forwarded through the create-on-access resolver, silently
    // recreating the facet the parent just deleted.

    it("deleteSubAgent stays deleted even if the old socket attempts to send afterward", async () => {
      const parentName = uniqueName();
      const childName = uniqueName();
      const ws = await connectWS(
        `/agents/test-sub-agent-parent/${parentName}/sub/counter-sub-agent/${childName}`
      );
      const parent = await getAgentByName(env.TestSubAgentParent, parentName);
      expect(await parent.has("CounterSubAgent", childName)).toBe(true);

      await parent.subAgentDelete(childName);
      expect(await parent.has("CounterSubAgent", childName)).toBe(false);

      // deleteSubAgent also closes the socket (see the dedicated close
      // test below), so a compliant WebSocket client may throw here
      // rather than deliver the frame — that's fine and expected. What
      // matters is the outcome: no interleaving of the close and a
      // straggling send can bring the deleted sub-agent back.
      try {
        ws.send("straggler");
      } catch {
        // Expected once the socket is closed — the invariant below is
        // what this test actually verifies.
      }

      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(await parent.has("CounterSubAgent", childName)).toBe(false);
    });

    it("deleteSubAgent closes a still-open sub-agent socket with an explicit code/reason", async () => {
      const parentName = uniqueName();
      const childName = uniqueName();
      const ws = await connectWS(
        `/agents/test-sub-agent-parent/${parentName}/sub/counter-sub-agent/${childName}`
      );
      const closePromise = waitForClose(ws);
      const parent = await getAgentByName(env.TestSubAgentParent, parentName);

      await parent.subAgentDelete(childName);

      const { code, reason } = await closePromise;
      expect(code).toBe(1001);
      expect(reason).toBe("Sub-agent deleted");
    });

    it("a sub-agent's self-destruct() closes a still-open socket connected to it", async () => {
      const parentName = uniqueName();
      const childName = uniqueName();
      const ws = await connectWS(
        `/agents/test-sub-agent-parent/${parentName}/sub/counter-sub-agent/${childName}`
      );
      const closePromise = waitForClose(ws);
      const parent = await getAgentByName(env.TestSubAgentParent, parentName);

      await parent.subAgentSelfDestruct(childName);

      const { code, reason } = await closePromise;
      expect(code).toBe(1001);
      expect(reason).toBe("Sub-agent deleted");
    });

    it("deleteSubAgent stays deleted after the client closes a still-open sub-agent socket", async () => {
      const parentName = uniqueName();
      const childName = uniqueName();
      const ws = await connectWS(
        `/agents/test-sub-agent-parent/${parentName}/sub/counter-sub-agent/${childName}`
      );
      const parent = await getAgentByName(env.TestSubAgentParent, parentName);
      expect(await parent.has("CounterSubAgent", childName)).toBe(true);

      await parent.subAgentDelete(childName);
      expect(await parent.has("CounterSubAgent", childName)).toBe(false);

      ws.close();

      for (let attempt = 0; attempt < 20; attempt++) {
        if (await parent.has("CounterSubAgent", childName)) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(await parent.has("CounterSubAgent", childName)).toBe(false);
    });

    it("a nested sub-agent's broadcast in onConnect reaches the socket that connected", async () => {
      // The sub-agent between the root and the nested one hands the connect
      // on: the socket is not one of its own, and it must not hold it back
      // from what the nested sub-agent broadcasts once it has taken it in.
      const parentName = uniqueName();
      const outerName = uniqueName();
      const innerName = uniqueName();
      const ws = await connectWS(
        `/agents/test-sub-agent-parent/${parentName}/sub/outer-sub-agent/${outerName}/sub/broadcast-sub-agent/${innerName}?hello=1`
      );
      try {
        await expect(
          waitForJsonMessage<{ type: string }>(
            ws,
            (data) => data.type === "connect-broadcast"
          )
        ).resolves.toEqual({ type: "connect-broadcast" });
      } finally {
        ws.close();
      }
    });

    it("a nested facet's deleteSubAgent closes a socket routed to the deleted child", async () => {
      const parentName = uniqueName();
      const outerName = uniqueName();
      const innerName = uniqueName();
      const ws = await connectWS(
        `/agents/test-sub-agent-parent/${parentName}/sub/outer-sub-agent/${outerName}/sub/inner-sub-agent/${innerName}`
      );
      const closePromise = waitForClose(ws);
      const parent = await getAgentByName(env.TestSubAgentParent, parentName);
      expect(await parent.nestedHasInner(outerName, innerName)).toBe(true);

      await parent.nestedDeleteInner(outerName, innerName);

      const { code, reason } = await closePromise;
      expect(code).toBe(1001);
      expect(reason).toBe("Sub-agent deleted");
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(await parent.nestedHasInner(outerName, innerName)).toBe(false);
    });

    it("a late frame from a deleted sub-agent's socket does not reach a same-name replacement", async () => {
      const parentName = uniqueName();
      const childName = uniqueName();
      await connectWS(
        `/agents/test-sub-agent-parent/${parentName}/sub/counter-sub-agent/${childName}`
      );
      const parent = await getAgentByName(env.TestSubAgentParent, parentName);
      expect(await parent.has("CounterSubAgent", childName)).toBe(true);

      expect(
        await parent.subAgentForwardStaleFrameToReplacement(childName)
      ).toBe(0);
    });

    it("listSubAgents enumerates every spawned child", async () => {
      const parentName = uniqueName();
      const a = uniqueName();
      const b = uniqueName();
      const c = uniqueName();
      const agent = await getAgentByName(env.TestSubAgentParent, parentName);

      await agent.subAgentPing(a);
      await agent.subAgentPing(b);
      await agent.subAgentPing(c);

      const all = await agent.list();
      const names = all.map((r) => r.name).sort();
      expect(names).toEqual([a, b, c].sort());
      expect(all.every((r) => r.className === "CounterSubAgent")).toBe(true);
      expect(all.every((r) => typeof r.createdAt === "number")).toBe(true);
    });

    it("listSubAgents filters by class when provided", async () => {
      const parentName = uniqueName();
      const counter = uniqueName();
      const callback = uniqueName();
      const agent = await getAgentByName(env.TestSubAgentParent, parentName);

      await agent.subAgentPing(counter); // CounterSubAgent
      await agent.subAgentSameNameDifferentClass(callback); // spawns CounterSubAgent + CallbackSubAgent

      const counters = await agent.list("CounterSubAgent");
      const callbacks = await agent.list("CallbackSubAgent");

      expect(counters.some((r) => r.name === counter)).toBe(true);
      expect(counters.some((r) => r.name === callback)).toBe(true);
      expect(callbacks.some((r) => r.name === callback)).toBe(true);
      expect(callbacks.every((r) => r.className === "CallbackSubAgent")).toBe(
        true
      );
    });

    it("rejects a sub-agent name containing a null character", async () => {
      const parentName = uniqueName();
      const agent = await getAgentByName(env.TestSubAgentParent, parentName);

      const err = await agent.subAgentWithNullChar();
      expect(err).toMatch(/null character/i);
    });

    it("rejects a sub-agent class literally named 'Sub' at spawn time", async () => {
      const parentName = uniqueName();
      const agent = await getAgentByName(env.ReservedClassParent, parentName);
      const err = await agent.trySpawnReserved();
      expect(err).toMatch(/reserved/i);
      expect(err).toMatch(/Sub/);
    });

    it("rejects a sub-agent class named 'SUB' (all-uppercase kebab-cases to 'sub')", async () => {
      const parentName = uniqueName();
      const agent = await getAgentByName(env.ReservedClassParent, parentName);
      const err = await agent.trySpawnReservedUpper();
      // camelCaseToKebabCase("SUB") === "sub" via the all-uppercase
      // branch — the same URL-collision the `Sub` check guards.
      expect(err).toMatch(/reserved/i);
      expect(err).toMatch(/SUB/);
    });

    it("rejects a sub-agent class named 'Sub_' (trailing underscore kebab-cases to 'sub')", async () => {
      const parentName = uniqueName();
      const agent = await getAgentByName(env.ReservedClassParent, parentName);
      const err = await agent.trySpawnReservedTrailing();
      expect(err).toMatch(/reserved/i);
      // The class name appears verbatim in the error; the URL form is
      // the reserved "sub".
      expect(err).toMatch(/Sub_/);
    });

    it("hasSubAgent / listSubAgents accept both class ref and string name", async () => {
      const parentName = uniqueName();
      const childName = uniqueName();
      const agent = await getAgentByName(env.TestSubAgentParent, parentName);

      const result = await agent.introspectByBothForms(childName);
      expect(result.hasByCls).toBe(true);
      expect(result.hasByStr).toBe(true);
      expect(result.listByCls).toBeGreaterThan(0);
      expect(result.listByStr).toBeGreaterThan(0);
      expect(result.listByCls).toBe(result.listByStr);
    });
  });

  describe("deleteSubAgent idempotence", () => {
    it("deleting a never-spawned sub-agent succeeds silently", async () => {
      const parentName = uniqueName();
      const agent = await getAgentByName(env.TestSubAgentParent, parentName);

      const result = await agent.deleteUnknownSubAgent(uniqueName());
      expect(result.error).toBe("");
      expect(result.has).toBe(false);
    });

    it("deleting the same sub-agent twice succeeds silently", async () => {
      const parentName = uniqueName();
      const childName = uniqueName();
      const agent = await getAgentByName(env.TestSubAgentParent, parentName);

      const result = await agent.doubleDeleteSubAgent(childName);
      expect(result.error).toBe("");
    });
  });
});
