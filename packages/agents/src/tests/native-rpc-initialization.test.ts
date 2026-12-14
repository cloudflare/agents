import { env } from "cloudflare:workers";
import {
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject
} from "cloudflare:test";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";

const mcpServer = setupServer();
beforeAll(() => mcpServer.listen({ onUnhandledRequest: "error" }));
afterEach(() => mcpServer.resetHandlers());
afterAll(() => mcpServer.close());

function uniqueName(): string {
  return `native-rpc-${crypto.randomUUID()}`;
}

describe("native Durable Object RPC initialization", () => {
  it("does not start the Agent from derived construction", async () => {
    const namespace = env.TestNativeRpcAgent;
    const stub = namespace.get(namespace.idFromName(uniqueName()));

    const result = await stub.applicationRpc();

    expect(result).toMatchObject({
      ready: true,
      startCount: 1,
      fieldInitializerObservation: "field:constructing",
      constructorObservation: "constructor:constructing"
    });
  });

  it("keeps synchronous connection policy hooks synchronous before startup", async () => {
    const namespace = env.TestNativeRpcAgent;
    const stub = namespace.get(namespace.idFromName(uniqueName()));

    const result = await runInDurableObject(stub, (instance) => {
      const readonly = instance.shouldConnectionBeReadonly(
        undefined as never,
        undefined as never
      );
      const sendsProtocol = instance.shouldSendProtocolMessages(
        undefined as never,
        undefined as never
      );

      return {
        readonly,
        readonlyIsBoolean: typeof readonly === "boolean",
        sendsProtocol,
        sendsProtocolIsBoolean: typeof sendsProtocol === "boolean"
      };
    });

    expect(result).toEqual({
      readonly: false,
      readonlyIsBoolean: true,
      sendsProtocol: true,
      sendsProtocolIsBoolean: true
    });
  });

  it("keeps synchronous methods synchronous and unstarted on a cold instance", async () => {
    const namespace = env.TestNativeRpcAgent;
    const stub = namespace.get(namespace.idFromName(uniqueName()));

    const result = await runInDurableObject(stub, async (instance, ctx) => {
      const subclassValue = instance.syncApplicationRpc();
      const inheritedValue = instance.getMcpServers();
      return {
        subclassIsPromise: subclassValue instanceof Promise,
        inheritedIsPromise: (inheritedValue as unknown) instanceof Promise,
        subclassValue,
        startCount: await ctx.storage.get<number>("test_start_count")
      };
    });

    expect(result).toEqual({
      subclassIsPromise: false,
      inheritedIsPromise: false,
      subclassValue: { ready: false },
      startCount: undefined
    });
  });

  it("initializes exactly once across repeated async RPC calls", async () => {
    const namespace = env.TestNativeRpcAgent;
    const stub = namespace.get(namespace.idFromName(uniqueName()));

    const [first, second] = await Promise.all([
      stub.applicationRpc(),
      stub.applicationRpc()
    ]);
    expect(first).toMatchObject({ ready: true, startCount: 1 });
    expect(second).toMatchObject({ ready: true, startCount: 1 });
    expect(await stub.syncApplicationRpc()).toEqual({ ready: true });
  });

  it("keeps the nearest non-method descriptor authoritative", async () => {
    const namespace = env.TestNativeRpcAgent;
    const stub = namespace.get(namespace.idFromName(uniqueName()));

    expect(await stub.applicationRpc()).toMatchObject({
      shadowedValue: "nearest getter"
    });
  });

  it("initializes before a cold framework-internal RPC executes", async () => {
    const namespace = env.TestNativeRpcAgent;
    const name = uniqueName();
    const stub = namespace.get(namespace.idFromName(name));

    await (
      stub as unknown as {
        _cf_cleanupFacetPrefix(
          ownerPath: ReadonlyArray<{ className: string; name: string }>
        ): Promise<void>;
      }
    )._cf_cleanupFacetPrefix([{ className: "TestNativeRpcAgent", name }]);

    const startCount = await runInDurableObject(stub, (_instance, ctx) =>
      ctx.storage.get<number>("test_start_count")
    );
    expect(startCount).toBe(1);
  });

  it("destroys a condemned cold Agent without running startup", async () => {
    const namespace = env.TestNativeRpcAgent;
    const id = namespace.idFromName(uniqueName());
    const stub = namespace.get(id);

    await runInDurableObject(stub, async (_instance, ctx) => {
      await ctx.storage.put("fail_if_started", true);
      await ctx.storage.put("cf_agents_destroy_pending", true);
      await ctx.storage.setAlarm(Date.now() + 86_400_000);
    });
    await evictDurableObject(stub);

    await runDurableObjectAlarm(stub).catch((error) => {
      if (!String(error).includes("destroyed")) throw error;
    });

    // The alarm reached destroy(): what was stored is gone, the key that
    // would have failed a startup with it. Startup did not run first.
    const left = await runInDurableObject(stub, async (_instance, ctx) => ({
      failIfStarted: await ctx.storage.get("fail_if_started"),
      destroyPending: await ctx.storage.get("cf_agents_destroy_pending")
    }));
    expect(left).toEqual({
      failIfStarted: undefined,
      destroyPending: undefined
    });
  });

  it("hydrates a migrated legacy name before application RPC", async () => {
    const namespace = env.TestNativeRpcAgent;
    // An object created by an older PartyServer release has no native
    // ctx.id.name, only the persisted __ps_name the lifecycle migrates from.
    const stub = namespace.get(namespace.newUniqueId());
    const name = uniqueName();

    // Arrange: persist the legacy name without starting the Agent.
    await runInDurableObject(stub, (_instance, ctx) =>
      ctx.storage.put("__ps_name", name)
    );
    await evictDurableObject(stub);

    // Act: the first call into the cold instance is a native RPC.
    const result = await stub.applicationRpc();

    // Assert: startup resolved the legacy identity and ran before the method.
    expect(result).toMatchObject({ name, ready: true, startCount: 1 });
  });

  it("registers an MCP server from a cold call before the legacy name is loaded", async () => {
    const namespace = env.TestNativeRpcAgent;
    const stub = namespace.get(namespace.newUniqueId());
    await runInDurableObject(stub, (_instance, ctx) =>
      ctx.storage.put("__ps_name", uniqueName())
    );
    await evictDurableObject(stub);

    // No callback host and no id to migrate: the name is never needed, so
    // the call reaches the server. It answers 503, so the call fails there,
    // with the server registered for a retry.
    let mcpRequests = 0;
    mcpServer.use(
      http.all("https://cold-mcp.example.test/mcp", () => {
        mcpRequests++;
        return new HttpResponse(null, { status: 503 });
      })
    );
    const outcome = await runInDurableObject(stub, async (instance) => {
      try {
        await instance.addMcpServer(
          "files",
          "https://cold-mcp.example.test/mcp",
          { retry: { maxAttempts: 1 } }
        );
        return { error: null, servers: instance.mcp.listServers().length };
      } catch (error) {
        return {
          error: error instanceof Error ? error.message : String(error),
          servers: instance.mcp.listServers().length
        };
      }
    });

    expect(outcome.error).toMatch(/Failed to connect to MCP server/);
    expect(mcpRequests).toBeGreaterThan(0);
    expect(outcome.servers).toBe(1);
  });

  it("rejects a truly unnamed application RPC clearly", async () => {
    const namespace = env.TestNativeRpcAgent;
    const stub = namespace.get(namespace.newUniqueId());

    // Agent startup requires a resolvable Durable Object name, and neither a
    // native nor a migrated legacy name exists here. Failing with the
    // lifecycle's addressing guidance is safer than preserving the old bug
    // where RPC ran against uninitialized state.
    // Invoke in-process because the Vitest plugin reports an expected remote
    // stub rejection as an unhandled rejection even when the promise is caught.
    await expect(
      runInDurableObject(stub, (instance) => instance.applicationRpc())
    ).rejects.toThrow(/could not determine its Durable Object name/);
  });
});
