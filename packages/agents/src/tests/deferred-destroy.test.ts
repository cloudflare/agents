import { env } from "cloudflare:workers";
import {
  createExecutionContext,
  runDurableObjectAlarm,
  runInDurableObject
} from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { getAgentByName } from "..";
import { TestMcpJurisdiction } from "./worker";
import type { Agent } from "..";

/**
 * #1625: teardown must not ride the initiating request's `waitUntil` (the
 * runtime gives a canceled request's trailing work little to no grace, so a
 * multi-step destroy() got cut short, leaving half-deleted session DOs).
 * `_cf_scheduleDestroy` instead persists a "condemned" marker + an immediate
 * alarm; the alarm invocation runs the real teardown with its own budget, and
 * the marker survives any interruption so the next wake converges.
 */

const DESTROY_PENDING_KEY = "cf_agents_destroy_pending";

/**
 * Assert (with retries) that teardown fully completed for the named agent:
 * the condemned marker is gone (it is removed by the final deleteAll, so
 * "marker gone" === "teardown finished") and no alarm remains armed.
 *
 * `destroy()` ends by aborting the isolate, which poisons any stub created
 * before the abort — so every retry resolves a FRESH stub.
 */
async function expectTeardownCompleted(
  namespace: DurableObjectNamespace<Agent<Cloudflare.Env>>,
  name: string
): Promise<void> {
  await vi.waitFor(
    async () => {
      const stub = await getAgentByName(namespace, name);
      await runInDurableObject(stub, async (_instance, ctx) => {
        expect(await ctx.storage.get(DESTROY_PENDING_KEY)).toBeUndefined();
        expect(await ctx.storage.getAlarm()).toBeNull();
      });
    },
    // Under the test's own 10 s, so a teardown that does not complete fails
    // with what was still there (the marker, or an alarm), not as a bare
    // test timeout.
    { timeout: 8_000 }
  );
}

const scheduleAgentNs = () =>
  env.TestScheduleAgent as unknown as DurableObjectNamespace<
    Agent<Cloudflare.Env>
  >;

describe("deferred destroy (#1625)", () => {
  it("_cf_scheduleDestroy tears the agent down via its own alarm invocation", async () => {
    const name = crypto.randomUUID();
    const stub = await getAgentByName(env.TestScheduleAgent, name);
    // Seed durable state so there is something to tear down.
    await stub.schedule(86400, "testCallback", undefined);
    expect(await stub.getSchedules()).toHaveLength(1);

    await stub._cf_scheduleDestroy();

    // The immediate alarm auto-fires and completes the teardown.
    await expectTeardownCompleted(scheduleAgentNs(), name);
    const fresh = await getAgentByName(env.TestScheduleAgent, name);
    expect(await fresh.getSchedules()).toHaveLength(0);
  });

  it("a pending destroy pre-empts alarm work and converges from a half-torn state", async () => {
    const name = crypto.randomUUID();
    const stub = await getAgentByName(env.TestScheduleAgent, name);
    // Seed a due schedule that an ordinary alarm cycle would execute.
    await stub.schedule(0, "intervalCallback", undefined);

    // Simulate a destroy that a previous invocation started but couldn't
    // finish (#1625): some internal tables already dropped, the durable
    // marker still present. The alarm is set in the future so it cannot
    // auto-fire before we trigger it deterministically.
    await runInDurableObject(stub, async (instance, ctx) => {
      const agent = instance as unknown as {
        sql: (
          strings: TemplateStringsArray,
          ...values: (string | number | boolean | null)[]
        ) => unknown;
      };
      agent.sql`DROP TABLE IF EXISTS cf_agents_jobs`;
      await ctx.storage.put(DESTROY_PENDING_KEY, true);
      await ctx.storage.setAlarm(Date.now() + 86_400_000);
    });

    // The next wake finishes the teardown instead of resuming normal work
    // (running schedules, re-arming) on the condemned agent. destroy()
    // aborts the isolate as its final step, so the abort may land before
    // the test helper's stub call returns — swallow exactly that error.
    await runDurableObjectAlarm(stub).catch((error) => {
      if (!String(error).includes("destroyed")) throw error;
    });

    await expectTeardownCompleted(scheduleAgentNs(), name);
    const fresh = await getAgentByName(env.TestScheduleAgent, name);
    expect(await fresh.getSchedules()).toHaveLength(0);
  });

  it("a start re-arms the destroy alarm for a marker left behind", async () => {
    const stub = await getAgentByName(
      env.TestScheduleAgent,
      crypto.randomUUID()
    );
    // No schedules, no keepAlive leases: only the marker keeps the wake, so
    // without it the teardown would never land.
    await runInDurableObject(stub, async (instance, ctx) => {
      await ctx.storage.put(DESTROY_PENDING_KEY, true);
      await ctx.storage.setAlarm(Date.now() + 86_400_000);
      const before = Date.now();
      await (
        instance as unknown as {
          _deferredDestroy: { onStart(): Promise<void> };
        }
      )._deferredDestroy.onStart();
      // Pulled in from tomorrow to now: the marker's wake, not a leftover.
      const alarm = await ctx.storage.getAlarm();
      expect(alarm).not.toBeNull();
      expect(alarm! - before).toBeLessThan(5_000);
      // Leave no pending destroy behind for this DO (the test asserts the
      // guard only): clear the marker and alarm.
      await ctx.storage.delete(DESTROY_PENDING_KEY);
      await ctx.storage.deleteAlarm();
    });
  });

  it("a pending destroy owns the alarm while a keepAlive lease is held", async () => {
    const stub = await getAgentByName(
      env.TestScheduleAgent,
      crypto.randomUUID()
    );
    // The destroy wake is exclusive: while it is pending, ordinary jobs (a
    // held keep-alive's heartbeat) do not set the alarm.
    await runInDurableObject(stub, async (instance, ctx) => {
      const agent = instance as unknown as {
        _keepAlive: { acquire(): Promise<() => void> };
        _deferredDestroy: { onStart(): Promise<void> };
      };
      const release = await agent._keepAlive.acquire();
      // The teardown is due after the heartbeat (~30s): only exclusivity
      // keeps the earlier heartbeat from taking the alarm.
      const destroyAt = Date.now() + 120_000;
      await ctx.storage.put(DESTROY_PENDING_KEY, destroyAt);
      await agent._deferredDestroy.onStart();
      expect(await ctx.storage.getAlarm()).toBe(destroyAt);

      // Leave nothing pending behind for this DO.
      release();
      await ctx.storage.delete(DESTROY_PENDING_KEY);
      await ctx.storage.deleteAlarm();
    });
  });

  it("host jobs left by earlier releases complete when they fire", async () => {
    const stub = await getAgentByName(
      env.TestScheduleAgent,
      crypto.randomUUID()
    );
    await runInDurableObject(stub, async (_instance, ctx) => {
      for (const [id, fn] of [
        ["cf:keep-alive", "keepAlive"],
        ["cf:housekeeping", "housekeeping"],
        ["cf:destroy", "destroy"]
      ]) {
        ctx.storage.sql.exec(
          "INSERT INTO cf_agents_jobs (id, capability, fn, time) VALUES (?, 'host', ?, ?)",
          id,
          fn,
          Date.now() - 1_000
        );
      }
      // Far ahead, so only runDurableObjectAlarm below runs it: an alarm due
      // now can fire on its own first, and the call then waits for nothing.
      await ctx.storage.setAlarm(Date.now() + 60_000);
    });
    await runDurableObjectAlarm(stub);
    await runInDurableObject(stub, async (_instance, ctx) => {
      const left = ctx.storage.sql
        .exec("SELECT id FROM cf_agents_jobs WHERE capability = 'host'")
        .toArray();
      expect(left).toEqual([]);
    });
  });

  it("a destroy agents 0.34 deferred before the upgrade still tears the object down", async () => {
    const name = crypto.randomUUID();
    const stub = await getAgentByName(env.TestScheduleAgent, name);
    // As 0.34 leaves it (`_cf_scheduleDestroy`, index.ts:8545 at the tag):
    // the marker with the time, and its exclusive `host` / `destroy` job.
    // That job does nothing here; the marker is what tears down.
    await runInDurableObject(stub, async (_instance, ctx) => {
      const destroyAt = Date.now() - 1_000;
      await ctx.storage.put(DESTROY_PENDING_KEY, destroyAt);
      await ctx.storage.put("app:kept", "something the app stored");
      ctx.storage.sql.exec(
        "INSERT INTO cf_agents_jobs (id, capability, fn, time, exclusive) VALUES ('cf:destroy', 'host', 'destroy', ?, 1)",
        destroyAt
      );
      // Far ahead, so only runDurableObjectAlarm below runs it.
      await ctx.storage.setAlarm(Date.now() + 60_000);
    });
    // The teardown ends by aborting the isolate: the stub is not used again.
    await runDurableObjectAlarm(stub).catch(() => {});
    await expectTeardownCompleted(scheduleAgentNs(), name);
    const fresh = await getAgentByName(env.TestScheduleAgent, name);
    await runInDurableObject(fresh, async (_instance, ctx) => {
      expect(await ctx.storage.get("app:kept")).toBeUndefined();
    });
  });

  it("a direct destroy leaves no marker behind (clean completion)", async () => {
    const name = crypto.randomUUID();
    const stub = await getAgentByName(env.TestScheduleAgent, name);
    await stub.schedule(86400, "testCallback", undefined);

    // destroy() aborts the isolate after completing, so the RPC may reject.
    await (stub.destroy() as Promise<void>).catch(() => {});

    await expectTeardownCompleted(scheduleAgentNs(), name);
  });

  it("MCP streamable-http session DELETE condemns the session DO and teardown completes", async () => {
    const handler = TestMcpJurisdiction.serve("/mcp", {
      binding: "TEST_MCP_JURISDICTION",
      transport: "streamable-http"
    });

    // Initialize a session.
    const initResponse = await handler.fetch(
      new Request("http://example.com/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          method: "initialize",
          params: {
            capabilities: {},
            clientInfo: { name: "test", version: "1.0" },
            protocolVersion: "2025-03-26"
          }
        })
      }),
      env,
      createExecutionContext()
    );
    expect(initResponse.status).toBe(200);
    const sessionId = initResponse.headers.get("mcp-session-id");
    expect(sessionId).toBeTruthy();

    // End the session. The handler awaits the (fast) destroy scheduling —
    // NOT the teardown itself — before responding, so a canceled client
    // request can no longer cut the teardown short.
    const deleteResponse = await handler.fetch(
      new Request("http://example.com/mcp", {
        method: "DELETE",
        headers: { "mcp-session-id": sessionId! }
      }),
      env,
      createExecutionContext()
    );
    expect(deleteResponse.status).toBe(204);

    // The session DO's own alarm invocation completes the teardown.
    await expectTeardownCompleted(
      env.TEST_MCP_JURISDICTION as unknown as DurableObjectNamespace<
        Agent<Cloudflare.Env>
      >,
      `streamable-http:${sessionId}`
    );
  });

  it("MCP streamable-http session DELETE makes the session ID return 404 before teardown runs", async () => {
    const handler = TestMcpJurisdiction.serve("/mcp", {
      binding: "TEST_MCP_JURISDICTION",
      transport: "streamable-http"
    });
    const ctx = createExecutionContext();

    const initResponse = await handler.fetch(
      new Request("http://example.com/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          method: "initialize",
          params: {
            capabilities: {},
            clientInfo: { name: "test", version: "1.0" },
            protocolVersion: "2025-11-25"
          }
        })
      }),
      env,
      ctx
    );
    expect(initResponse.status).toBe(200);
    const sessionId = initResponse.headers.get("mcp-session-id")!;
    const sessionHeaders = {
      "mcp-session-id": sessionId,
      "mcp-protocol-version": "2025-11-25"
    };

    const deleteResponse = await handler.fetch(
      new Request("http://example.com/mcp", {
        method: "DELETE",
        headers: sessionHeaders
      }),
      env,
      ctx
    );
    expect(deleteResponse.status).toBe(204);

    // Streamable HTTP: after termination the server MUST answer requests
    // carrying the session ID with 404, even though teardown is deferred.
    const followUps = [
      new Request("http://example.com/mcp", {
        method: "POST",
        headers: {
          ...sessionHeaders,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: "2", method: "tools/list" })
      }),
      new Request("http://example.com/mcp", {
        method: "GET",
        headers: { ...sessionHeaders, Accept: "text/event-stream" }
      }),
      new Request("http://example.com/mcp", {
        method: "DELETE",
        headers: sessionHeaders
      })
    ];
    for (const request of followUps) {
      const response = await handler.fetch(request, env, ctx);
      expect(response.status, request.method).toBe(404);
    }

    // Those 404s came from the terminated session, not a torn-down one: the
    // deferred-teardown marker is still pending.
    const name = `streamable-http:${sessionId}`;
    const namespace =
      env.TEST_MCP_JURISDICTION as unknown as DurableObjectNamespace<
        Agent<Cloudflare.Env>
      >;
    const stub = await getAgentByName(namespace, name);
    await runInDurableObject(stub, async (_instance, state) => {
      expect(await state.storage.get(DESTROY_PENDING_KEY)).toBeDefined();
    });

    await expectTeardownCompleted(namespace, name);
  });

  it("a request for an unknown MCP session ID does not leave its DO behind", async () => {
    const handler = TestMcpJurisdiction.serve("/mcp", {
      binding: "TEST_MCP_JURISDICTION",
      transport: "streamable-http"
    });
    const namespace =
      env.TEST_MCP_JURISDICTION as unknown as DurableObjectNamespace<
        Agent<Cloudflare.Env>
      >;

    // Each of these creates the Durable Object named after the session ID
    // the client made up. Nothing else will ever address it, so it has to
    // remove itself.
    const requests = [
      new Request("http://example.com/mcp", {
        method: "POST",
        headers: {
          "mcp-session-id": `unknown-${crypto.randomUUID()}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: "2", method: "tools/list" })
      }),
      new Request("http://example.com/mcp", {
        method: "GET",
        headers: {
          "mcp-session-id": `unknown-${crypto.randomUUID()}`,
          Accept: "text/event-stream"
        }
      }),
      new Request("http://example.com/mcp", {
        method: "DELETE",
        headers: { "mcp-session-id": `unknown-${crypto.randomUUID()}` }
      })
    ];
    for (const request of requests) {
      const response = await handler.fetch(
        request,
        env,
        createExecutionContext()
      );
      expect(response.status, request.method).toBe(404);

      // The 404 scheduled the teardown. Without that the object would have
      // no marker either, and would hold its tables forever.
      const name = `streamable-http:${request.headers.get("mcp-session-id")}`;
      const stub = await getAgentByName(namespace, name);
      await runInDurableObject(stub, async (_instance, state) => {
        expect(
          await state.storage.get(DESTROY_PENDING_KEY),
          request.method
        ).toBeDefined();
      });
      await expectTeardownCompleted(namespace, name);

      // The teardown removed what the request stored, not only the marker.
      const after = await getAgentByName(namespace, name);
      await runInDurableObject(after, async (_instance, state) => {
        expect(await state.storage.get("props"), request.method).toBe(
          undefined
        );
      });
    }
  });
});
