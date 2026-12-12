/**
 * Integration tests for AgentClient.
 * Tests connection lifecycle, identity, state sync, and RPC calls
 * against a real miniflare worker.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { AgentClient, agentFetch } from "../client";
import { getTestWorkerHost, getTestWorkerUrl } from "./test-config";

describe("AgentClient", () => {
  describe("worker connectivity", () => {
    it("should be able to reach the test worker via HTTP", async () => {
      const url = getTestWorkerUrl();
      const response = await fetch(`${url}/agents/test-state-agent/test-http`);
      // 404 or 426 (upgrade required) is expected - just checking connectivity
      expect([404, 426].includes(response.status) || response.ok).toBe(true);
    });
  });

  let client: AgentClient | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    if (client) {
      client.close();
      client = null;
    }
  });

  describe("connection lifecycle", () => {
    it("should connect and receive identity", async () => {
      const { host, protocol } = getTestWorkerHost();
      const onIdentity = vi.fn();

      client = new AgentClient({
        agent: "TestStateAgent",
        name: "client-test-identity",
        host,
        protocol,
        onIdentity
      });

      // Wait for ready (identity received)
      await client.ready;

      expect(client.identified).toBe(true);
      expect(client.name).toBe("client-test-identity");
      expect(client.agent).toBe("test-state-agent");
      expect(onIdentity).toHaveBeenCalledWith(
        "client-test-identity",
        "test-state-agent"
      );
    });

    it("resolves ready with the stored state already applied (#2268)", async () => {
      const { host, protocol } = getTestWorkerHost();
      const events: string[] = [];

      client = new AgentClient({
        agent: "TestStateAgent",
        name: `client-ready-state-${crypto.randomUUID()}`,
        host,
        protocol,
        onStateUpdate: () => events.push("state"),
        onIdentity: () => events.push("identity")
      });

      await client.ready;

      expect(client.state).toEqual({ count: 0, items: [], lastUpdated: null });
      expect(events).toEqual(["state", "identity"]);
    });

    it("resolves ready when onStateUpdate throws on the initial state", async () => {
      const { host, protocol } = getTestWorkerHost();
      const thrown: unknown[] = [];
      const onError = (event: ErrorEvent) => {
        if (event.error?.message !== "state callback failed") return;
        event.preventDefault();
        thrown.push(event.error);
      };
      window.addEventListener("error", onError);
      try {
        client = new AgentClient({
          agent: "TestStateAgent",
          name: `client-ready-throw-${crypto.randomUUID()}`,
          host,
          protocol,
          onStateUpdate: () => {
            throw new Error("state callback failed");
          }
        });

        await client.ready;

        expect(client.identified).toBe(true);
        expect(client.state).toEqual({
          count: 0,
          items: [],
          lastUpdated: null
        });
        expect(thrown).toHaveLength(1);
      } finally {
        window.removeEventListener("error", onError);
      }
    });

    it("should reset ready state on close", async () => {
      const { host, protocol } = getTestWorkerHost();

      client = new AgentClient({
        agent: "TestStateAgent",
        name: "client-test-close",
        host,
        protocol
      });

      await client.ready;
      expect(client.identified).toBe(true);

      // Wait for close event
      const closePromise = new Promise<void>((resolve) => {
        client!.addEventListener("close", () => resolve(), { once: true });
      });

      // Close the connection
      client.close();

      // Wait for the close event to be processed
      await closePromise;

      // identified should be false after close
      expect(client.identified).toBe(false);
    });

    it("should use default name when not specified", async () => {
      const { host, protocol } = getTestWorkerHost();

      client = new AgentClient({
        agent: "TestStateAgent",
        host,
        protocol
      });

      await client.ready;

      expect(client.name).toBe("default");
    });

    it("should convert camelCase agent to kebab-case", async () => {
      const { host, protocol } = getTestWorkerHost();

      client = new AgentClient({
        agent: "TestStateAgent",
        name: "kebab-test",
        host,
        protocol
      });

      await client.ready;

      expect(client.agent).toBe("test-state-agent");
    });
  });

  describe("state synchronization", () => {
    it("should call onStateUpdate when client sends state", async () => {
      const { host, protocol } = getTestWorkerHost();
      const onStateUpdate = vi.fn();

      client = new AgentClient({
        agent: "TestStateAgent",
        name: "client-test-state-send",
        host,
        protocol,
        onStateUpdate
      });

      await client.ready;

      // Send a state update from the client
      const newState = { count: 42, items: ["test"], lastUpdated: Date.now() };
      client.setState(newState);

      // onStateUpdate should be called immediately with source "client"
      expect(onStateUpdate).toHaveBeenCalledWith(newState, "client");
    });

    it("should receive state broadcasts from server", async () => {
      const { host, protocol } = getTestWorkerHost();
      const onStateUpdate = vi.fn();

      client = new AgentClient({
        agent: "TestStateAgent",
        name: "client-test-state-recv",
        host,
        protocol,
        onStateUpdate
      });

      await client.ready;

      // Send a state update - the server will broadcast it back
      const newState = {
        count: 99,
        items: ["broadcast-test"],
        lastUpdated: Date.now()
      };
      client.setState(newState);

      // Wait for the server to broadcast the state back
      await vi.waitFor(
        () => {
          // Look for a "server" source call (the broadcast back from server)
          const serverCall = onStateUpdate.mock.calls.find(
            ([, source]) => source === "server"
          );
          expect(serverCall).toBeDefined();
        },
        { timeout: 5000 }
      );
    });

    it("should have state undefined for an agent with no state", async () => {
      const { host, protocol } = getTestWorkerHost();

      client = new AgentClient({
        agent: "TestStateAgentNoInitial",
        name: "client-test-state-initial",
        host,
        protocol
      });

      await client.ready;

      expect(client.state).toBeUndefined();
    });

    it("should update state property on client setState", async () => {
      const { host, protocol } = getTestWorkerHost();

      client = new AgentClient({
        agent: "TestStateAgent",
        name: "client-test-state-prop",
        host,
        protocol
      });

      await client.ready;

      const newState = { count: 55, items: ["prop-test"], lastUpdated: 500 };
      client.setState(newState);

      expect(client.state).toEqual(newState);
    });

    it("should update state property on server broadcast", async () => {
      const { host, protocol } = getTestWorkerHost();

      client = new AgentClient({
        agent: "TestStateAgent",
        name: "client-test-state-server-prop",
        host,
        protocol
      });

      await client.ready;

      const newState = {
        count: 200,
        items: ["server-prop"],
        lastUpdated: Date.now()
      };
      client.setState(newState);

      // Wait for server broadcast to update state
      await vi.waitFor(
        () => {
          expect(client!.state).toBeDefined();
          const state = client!.state as { count: number; items: string[] };
          expect(state.count).toBe(200);
          expect(state.items).toContain("server-prop");
        },
        { timeout: 5000 }
      );
    });

    it("should allow spreading state for partial updates", async () => {
      const { host, protocol } = getTestWorkerHost();

      client = new AgentClient({
        agent: "TestStateAgent",
        name: "client-test-state-spread",
        host,
        protocol
      });

      await client.ready;

      // Set initial state
      client.setState({
        count: 10,
        items: ["a", "b"],
        lastUpdated: 100
      });

      expect(client.state).toBeDefined();

      // Spread and update — the key use case from the issue
      client.setState({
        ...(client.state as Record<string, unknown>),
        count: 20
      });

      const state = client.state as {
        count: number;
        items: string[];
        lastUpdated: number;
      };
      expect(state.count).toBe(20);
      expect(state.items).toEqual(["a", "b"]);
      expect(state.lastUpdated).toBe(100);
    });

    it("should track multiple sequential state updates", async () => {
      const { host, protocol } = getTestWorkerHost();

      client = new AgentClient({
        agent: "TestStateAgent",
        name: "client-test-state-multi",
        host,
        protocol
      });

      await client.ready;

      client.setState({ count: 1, items: ["first"], lastUpdated: 1 });
      expect((client.state as { count: number }).count).toBe(1);

      client.setState({ count: 2, items: ["second"], lastUpdated: 2 });
      expect((client.state as { count: number }).count).toBe(2);

      client.setState({ count: 3, items: ["third"], lastUpdated: 3 });
      expect((client.state as { count: number }).count).toBe(3);
      expect((client.state as { items: string[] }).items).toEqual(["third"]);
    });

    it("should update state and call onStateUpdate simultaneously", async () => {
      const { host, protocol } = getTestWorkerHost();
      const onStateUpdate = vi.fn();

      client = new AgentClient({
        agent: "TestStateAgent",
        name: "client-test-state-both",
        host,
        protocol,
        onStateUpdate
      });

      await client.ready;

      const newState = { count: 88, items: ["both"], lastUpdated: 88 };
      client.setState(newState);

      // Both the property and the callback should be updated
      expect(client.state).toEqual(newState);
      expect(onStateUpdate).toHaveBeenCalledWith(newState, "client");
    });

    it("should update state from server broadcasts to other clients", async () => {
      const { host, protocol } = getTestWorkerHost();
      const instanceName = `state-cross-client-${Date.now()}`;

      // Client 1 — the sender
      client = new AgentClient({
        agent: "TestStateAgent",
        name: instanceName,
        host,
        protocol
      });

      await client.ready;

      // Client 2 — the receiver
      const client2 = new AgentClient({
        agent: "TestStateAgent",
        name: instanceName,
        host,
        protocol
      });

      await client2.ready;

      try {
        const targetState = {
          count: 777,
          items: ["cross-client"],
          lastUpdated: Date.now()
        };
        client.setState(targetState);

        // Wait for client2 to receive server broadcast and update its state
        await vi.waitFor(
          () => {
            expect(client2.state).toBeDefined();
            const state = client2.state as { count: number };
            expect(state.count).toBe(777);
          },
          { timeout: 5000 }
        );
      } finally {
        client2.close();
      }
    });
  });

  describe("RPC calls", () => {
    it("should call @callable methods and receive response", async () => {
      const { host, protocol } = getTestWorkerHost();

      client = new AgentClient({
        agent: "TestCallableAgent",
        name: "client-test-rpc",
        host,
        protocol
      });

      await client.ready;

      // TestCallableAgent has an 'add' method
      const result = await client.call<number>("add", [2, 3]);

      expect(result).toBe(5);
    });

    it("should handle RPC errors", async () => {
      const { host, protocol } = getTestWorkerHost();

      client = new AgentClient({
        agent: "TestCallableAgent",
        name: "client-test-rpc-error",
        host,
        protocol
      });

      await client.ready;

      // TestCallableAgent has a 'throwError' method that requires a message
      await expect(
        client.call("throwError", ["test error message"])
      ).rejects.toThrow();
    });

    it("should support RPC timeout", async () => {
      const { host, protocol } = getTestWorkerHost();

      client = new AgentClient({
        agent: "TestCallableAgent",
        name: "client-test-rpc-timeout",
        host,
        protocol
      });

      await client.ready;

      // Use asyncMethod with a delay, but with a very short timeout
      await expect(
        client.call("asyncMethod", [5000], { timeout: 10 })
      ).rejects.toThrow(/timed out/);
    });

    it("should handle streaming RPC responses", async () => {
      const { host, protocol } = getTestWorkerHost();
      const chunks: unknown[] = [];
      const onChunk = vi.fn((chunk) => chunks.push(chunk));
      const onDone = vi.fn();

      client = new AgentClient({
        agent: "TestCallableAgent",
        name: "client-test-rpc-stream",
        host,
        protocol
      });

      await client.ready;

      // TestCallableAgent has a 'streamNumbers' method
      const result = await client.call("streamNumbers", [3], {
        stream: { onChunk, onDone }
      });

      // onChunk should have been called for each intermediate chunk
      expect(onChunk.mock.calls.length).toBeGreaterThan(0);
      // onDone should have been called with the final result
      expect(onDone).toHaveBeenCalled();
      expect(result).toBeDefined();
    });

    it("should reject pending calls on connection close", async () => {
      const { host, protocol } = getTestWorkerHost();

      client = new AgentClient({
        agent: "TestCallableAgent",
        name: "client-test-rpc-close",
        host,
        protocol
      });

      await client.ready;

      // Start an async call that will take a while
      const callPromise = client.call("asyncMethod", [5000]);

      // Close the connection immediately - pending calls should reject immediately
      client.close();

      // The call should be rejected immediately (not waiting for WebSocket close handshake)
      await expect(callPromise).rejects.toThrow("Connection closed");
    });
  });

  describe("RPC robustness", () => {
    it("drops an RPC that timed out before connecting", async () => {
      client = new AgentClient({
        ...getTestWorkerHost(),
        agent: "TestCallableAgent",
        name: `queued-timeout-${crypto.randomUUID()}`,
        startClosed: true
      });

      await expect(client.call("bump", [], { timeout: 10 })).rejects.toThrow(
        /timed out/
      );

      const retry = client.call("bump");
      client.reconnect();
      await expect(retry).resolves.toBe(1);
    });

    it("drops an RPC rejected by close() before connecting", async () => {
      client = new AgentClient({
        ...getTestWorkerHost(),
        agent: "TestCallableAgent",
        name: `queued-close-${crypto.randomUUID()}`,
        startClosed: true
      });

      const first = client.call("bump");
      client.close();
      await expect(first).rejects.toThrow("Connection closed");

      client.reconnect();
      await client.ready;
      await expect(client.call("bump")).resolves.toBe(1);
    });

    it("rejects transmitted calls on a transient disconnect", async () => {
      const { host, protocol } = getTestWorkerHost();

      client = new AgentClient({
        agent: "TestCallableAgent",
        name: `rpc-transmitted-reject-${Date.now()}`,
        host,
        protocol
      });

      await client.ready;

      // Transmitted while OPEN — its response is lost when the
      // connection drops, so it must reject, not hang.
      const inFlight = client.call("asyncMethod", [10000]);
      client.reconnect();

      await expect(inFlight).rejects.toThrow("Connection closed");
    });

    it("stops reconnecting and reports connectionError on terminal close", async () => {
      const { host, protocol } = getTestWorkerHost();
      const onConnectionError = vi.fn();

      client = new AgentClient({
        agent: "TestCallableAgent",
        name: `rpc-terminal-close-${Date.now()}`,
        host,
        protocol,
        onConnectionError
      });

      await client.ready;

      await expect(
        client.call("closeConnectionsForTest", [1008, "policy"])
      ).resolves.toBeGreaterThan(0);

      await vi.waitFor(() => {
        expect(onConnectionError).toHaveBeenCalledOnce();
      });

      expect(client.shouldReconnect).toBe(false);
      expect(client.connectionError).toMatchObject({
        name: "AgentConnectionError",
        code: 1008,
        reason: "policy"
      });
      await expect(client.call("add", [1, 2])).rejects.toThrow(
        "Connection closed"
      );
    });

    it("reports a sub-agent rejected by onBeforeSubAgent instead of retrying forever (#2118)", async () => {
      const { host, protocol } = getTestWorkerHost();
      const parent = `rejected-sub-parent-${crypto.randomUUID()}`;
      const gate = new AgentClient({
        agent: "HookingSubAgentParent",
        name: parent,
        host,
        protocol
      });
      try {
        await gate.ready;
        await gate.call("setHookMode", ["deny-404"]);
      } finally {
        gate.close();
      }

      let markErrored = () => {};
      const errored = new Promise<void>((resolve) => {
        markErrored = resolve;
      });
      const onConnectionError = vi.fn(() => markErrored());
      const onOpen = vi.fn();
      client = new AgentClient({
        agent: "HookingSubAgentParent",
        name: parent,
        path: "sub/counter-sub-agent/denied-child",
        host,
        protocol,
        minReconnectionDelay: 10,
        maxReconnectionDelay: 10,
        onConnectionError
      });
      client.addEventListener("open", onOpen);
      // Assert now: the close rejects the call before the error is reported, and
      // a rejection with no handler by then is reported as unhandled.
      const pending = expect(client.call("add", [1, 2])).rejects.toThrow(
        "Connection closed"
      );

      // The client reports once it stops retrying; how long that takes
      // depends on the machine, so wait for the report itself.
      await errored;
      expect(onConnectionError).toHaveBeenCalledOnce();
      expect(client.connectionError).toMatchObject({
        code: 4404,
        reason: "Sub-agent connection rejected (404)"
      });
      expect(client.shouldReconnect).toBe(false);
      await pending;

      const opens = onOpen.mock.calls.length;
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(onOpen).toHaveBeenCalledTimes(opens);
    });

    it("reports a connection error once maxRetries is spent", async () => {
      const { host, protocol } = getTestWorkerHost();
      let markErrored = () => {};
      const errored = new Promise<void>((resolve) => {
        markErrored = resolve;
      });
      const onConnectionError = vi.fn(() => markErrored());

      client = new AgentClient({
        agent: "NoSuchAgentForRetries",
        name: `max-retries-${crypto.randomUUID()}`,
        host,
        protocol,
        maxRetries: 2,
        minReconnectionDelay: 10,
        maxReconnectionDelay: 10,
        onConnectionError
      });
      const pending = expect(client.call("add", [1, 2])).rejects.toThrow(
        "Connection closed"
      );

      // The client reports once it stops retrying; how long that takes
      // depends on the machine, so wait for the report itself.
      await errored;
      expect(onConnectionError).toHaveBeenCalledOnce();
      expect(client.retryCount).toBe(2);
      expect(client.connectionError).toBeInstanceOf(Error);
      await pending;
    });

    it("reports a connection error when shouldReconnectOnClose declines", async () => {
      const { host, protocol } = getTestWorkerHost();
      const onConnectionError = vi.fn();

      client = new AgentClient({
        agent: "TestCallableAgent",
        name: `declined-reconnect-${crypto.randomUUID()}`,
        host,
        protocol,
        shouldReconnectOnClose: (event) => event.code !== 1011,
        onConnectionError
      });
      await client.ready;

      await expect(
        client.call("closeConnectionsForTest", [1011, "going away"])
      ).resolves.toBeGreaterThan(0);

      await vi.waitFor(() => {
        expect(onConnectionError).toHaveBeenCalledOnce();
      });
      expect(client.connectionError).toMatchObject({
        code: 1011,
        reason: "going away"
      });
      expect(client.shouldReconnect).toBe(false);
    });

    it("does not report a connection error for an explicit close", async () => {
      const { host, protocol } = getTestWorkerHost();
      const onConnectionError = vi.fn();
      const onClose = vi.fn();

      client = new AgentClient({
        agent: "TestCallableAgent",
        name: `explicit-close-${crypto.randomUUID()}`,
        host,
        protocol,
        maxRetries: 0,
        shouldReconnectOnClose: () => false,
        onConnectionError
      });
      client.addEventListener("close", onClose);
      await client.ready;

      client.close();

      await vi.waitFor(() => {
        expect(onClose).toHaveBeenCalled();
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(onConnectionError).not.toHaveBeenCalled();
      expect(client.connectionError).toBeNull();
    });

    it("keeps buffered (untransmitted) calls pending across a transient disconnect and flushes them on reconnect", async () => {
      const { host, protocol } = getTestWorkerHost();

      client = new AgentClient({
        agent: "TestCallableAgent",
        name: `rpc-buffered-survive-${Date.now()}`,
        host,
        protocol
      });

      await client.ready;

      // Drop the connection, then issue a call while disconnected — it
      // sits in PartySocket's send buffer (never transmitted).
      client.reconnect();
      const buffered = client.call("add", [1, 2]);

      // A second disconnect fires another close event. Before the fix,
      // any close rejected ALL pending calls — including this one, whose
      // request the server never saw. Now untransmitted calls survive
      // and are flushed once the socket reconnects.
      client.reconnect();

      await expect(buffered).resolves.toBe(3);
    });

    it("applies a default timeout to non-streaming calls", async () => {
      const { host, protocol } = getTestWorkerHost();

      client = new AgentClient({
        agent: "TestCallableAgent",
        name: `rpc-default-timeout-${Date.now()}`,
        host,
        protocol,
        defaultCallTimeout: 300
      });

      await client.ready;

      // `hang` never responds — the default timeout backstop must fire.
      await expect(client.call("hang")).rejects.toThrow(
        /timed out after 300ms/
      );
    });

    it("lets an explicit timeout of 0 disable the default timeout", async () => {
      const { host, protocol } = getTestWorkerHost();

      client = new AgentClient({
        agent: "TestCallableAgent",
        name: `rpc-timeout-zero-${Date.now()}`,
        host,
        protocol,
        defaultCallTimeout: 100
      });

      await client.ready;

      // Takes 400ms server-side — longer than defaultCallTimeout, but
      // timeout: 0 opts this call out of the backstop entirely.
      await expect(
        client.call("asyncMethod", [400], { timeout: 0 })
      ).resolves.toBe("done");
    });

    it("does not apply the default timeout to streaming calls", async () => {
      const { host, protocol } = getTestWorkerHost();
      const chunks: unknown[] = [];

      client = new AgentClient({
        agent: "TestCallableAgent",
        name: `rpc-stream-no-default-${Date.now()}`,
        host,
        protocol,
        defaultCallTimeout: 150
      });

      await client.ready;

      // 3 chunks × 100ms = ~300ms total, well past defaultCallTimeout.
      const result = await client.call("streamWithDelay", [["a", "b"], 100], {
        stream: { onChunk: (chunk) => chunks.push(chunk) }
      });

      expect(result).toBe("complete");
      expect(chunks).toEqual(["a", "b"]);
    });

    it("warns when a response arrives for a call that already timed out", async () => {
      const { host, protocol } = getTestWorkerHost();
      const warnSpy = vi.spyOn(console, "warn");

      client = new AgentClient({
        agent: "TestCallableAgent",
        name: `rpc-dropped-response-${Date.now()}`,
        host,
        protocol
      });

      await client.ready;

      // Times out client-side after 50ms; the server response arrives
      // ~300ms later with no matching pending call.
      await expect(
        client.call("asyncMethod", [300], { timeout: 50 })
      ).rejects.toThrow(/timed out/);

      await vi.waitFor(
        () => {
          const warned = warnSpy.mock.calls.some((call) =>
            String(call[0]).includes("Discarded an RPC response")
          );
          expect(warned).toBe(true);
        },
        { timeout: 5000 }
      );

      warnSpy.mockRestore();
    });
  });

  describe("identity change detection", () => {
    it("should detect identity change on reconnect", async () => {
      const { host, protocol } = getTestWorkerHost();
      const onIdentityChange = vi.fn();

      // This test would require server-side routing that changes identity
      // For now, we just verify the callback is wired up correctly
      client = new AgentClient({
        agent: "TestStateAgent",
        name: "client-test-identity-change",
        host,
        protocol,
        onIdentityChange
      });

      await client.ready;

      // On first connect, onIdentityChange should not be called
      expect(onIdentityChange).not.toHaveBeenCalled();
    });
  });

  describe("agentFetch", () => {
    it("should make HTTP requests to agent endpoints", async () => {
      const { host, protocol } = getTestWorkerHost();

      const response = await agentFetch({
        agent: "TestStateAgent",
        name: "fetch-test",
        host,
        protocol: protocol === "ws" ? "http" : "https",
        path: "state" // No leading slash
      });

      expect(response.ok).toBe(true);
      const data = await response.json();
      expect(data).toHaveProperty("state");
    });

    it("should support different HTTP methods", async () => {
      const { host, protocol } = getTestWorkerHost();

      const response = await agentFetch(
        {
          agent: "TestStateAgent",
          name: "fetch-method-test",
          host,
          protocol: protocol === "ws" ? "http" : "https",
          path: "echo" // No leading slash
        },
        {
          method: "POST",
          body: "test-body"
        }
      );

      expect(response.ok).toBe(true);
      const data = (await response.json()) as { method: string; body: string };
      expect(data.method).toBe("POST");
      expect(data.body).toBe("test-body");
    });

    it("should use basePath when provided", async () => {
      const { host, protocol } = getTestWorkerHost();

      const response = await agentFetch({
        agent: "ignored", // Should be ignored when basePath is set
        host,
        protocol: protocol === "ws" ? "http" : "https",
        // A leading slash is dropped, so the path is /agents/..., not //agents/...
        basePath: "/agents/test-state-agent/basepath-test/state"
      });

      expect(response.ok).toBe(true);
      const data = await response.json();
      expect(data).toHaveProperty("state");
    });

    it("should request the site root when basePath is /", async () => {
      const { host, protocol } = getTestWorkerHost();

      const response = await agentFetch({
        agent: "ignored",
        host,
        protocol: protocol === "ws" ? "http" : "https",
        basePath: "/"
      });

      expect(response.ok).toBe(true);
      expect(await response.json()).toEqual({ pathname: "/" });
    });

    it("should drop a leading slash from prefix", async () => {
      const { host, protocol } = getTestWorkerHost();

      const response = await agentFetch({
        agent: "TestStateAgent",
        name: "prefix-slash-fetch",
        host,
        protocol: protocol === "ws" ? "http" : "https",
        // The path is /agents/..., not //agents/..., which
        // routeAgentRequest does not match
        prefix: "/agents",
        path: "state"
      });

      expect(response.ok).toBe(true);
      const data = await response.json();
      expect(data).toHaveProperty("state");
    });

    it("should drop a trailing slash from prefix", async () => {
      const { host, protocol } = getTestWorkerHost();

      const response = await agentFetch({
        agent: "TestStateAgent",
        name: "prefix-trailing-slash-fetch",
        host,
        protocol: protocol === "ws" ? "http" : "https",
        // The path is /agents/test-state-agent/..., not
        // /agents//test-state-agent/..., which routeAgentRequest does not match
        prefix: "agents/",
        path: "state"
      });

      expect(response.ok).toBe(true);
      const data = await response.json();
      expect(data).toHaveProperty("state");
    });

    it("should append path to the site root when basePath is /", async () => {
      const { host, protocol } = getTestWorkerHost();

      const response = await agentFetch({
        agent: "ignored",
        host,
        protocol: protocol === "ws" ? "http" : "https",
        basePath: "/",
        path: "agents/test-state-agent/basepath-root-path/state"
      });

      expect(response.ok).toBe(true);
      const data = await response.json();
      expect(data).toHaveProperty("state");
    });
  });

  describe("setState server verification", () => {
    it("should persist state to server", async () => {
      const { host, protocol } = getTestWorkerHost();
      const instanceName = `state-persist-${Date.now()}`;

      client = new AgentClient({
        agent: "TestStateAgent",
        name: instanceName,
        host,
        protocol
      });

      await client.ready;

      // Send state update
      const newState = {
        count: 123,
        items: ["persisted"],
        lastUpdated: Date.now()
      };
      client.setState(newState);

      // Wait for server to process
      await new Promise((r) => setTimeout(r, 100));

      // Verify via HTTP that state was persisted
      const response = await agentFetch({
        agent: "TestStateAgent",
        name: instanceName,
        host,
        protocol: protocol === "ws" ? "http" : "https",
        path: "state"
      });

      const data = (await response.json()) as {
        state: { count: number; items: string[] };
      };
      expect(data.state.count).toBe(123);
      expect(data.state.items).toContain("persisted");
    });

    it("should track state updates on server", async () => {
      const { host, protocol } = getTestWorkerHost();
      const instanceName = `state-updates-${Date.now()}`;

      client = new AgentClient({
        agent: "TestStateAgent",
        name: instanceName,
        host,
        protocol
      });

      await client.ready;

      // Send multiple state updates
      client.setState({ count: 1, items: [], lastUpdated: Date.now() });
      client.setState({ count: 2, items: [], lastUpdated: Date.now() });

      // Wait for server to process
      await new Promise((r) => setTimeout(r, 200));

      // Verify server tracked the updates
      const response = await agentFetch({
        agent: "TestStateAgent",
        name: instanceName,
        host,
        protocol: protocol === "ws" ? "http" : "https",
        path: "state-updates"
      });

      const data = (await response.json()) as { updates: unknown[] };
      expect(data.updates.length).toBeGreaterThanOrEqual(2);
    });
  });

  describe("path option", () => {
    it("should connect to specific path within agent", async () => {
      const { host, protocol } = getTestWorkerHost();

      client = new AgentClient({
        agent: "TestStateAgent",
        name: "path-test",
        host,
        protocol,
        path: "custom-path" // No leading slash
      });

      // Should still connect and receive identity
      await client.ready;

      expect(client.identified).toBe(true);
    });
  });

  describe("multiple concurrent connections", () => {
    let client2: AgentClient | null = null;

    afterEach(() => {
      if (client2) {
        client2.close();
        client2 = null;
      }
    });

    it("should handle multiple clients to same agent instance", async () => {
      const { host, protocol } = getTestWorkerHost();
      const instanceName = `multi-client-${Date.now()}`;

      // Create first client
      client = new AgentClient({
        agent: "TestStateAgent",
        name: instanceName,
        host,
        protocol
      });

      await client.ready;

      // Create second client to same instance
      client2 = new AgentClient({
        agent: "TestStateAgent",
        name: instanceName,
        host,
        protocol
      });

      await client2.ready;

      // Both should be connected
      expect(client.identified).toBe(true);
      expect(client2.identified).toBe(true);

      // Verify via HTTP that both connections exist
      const response = await agentFetch({
        agent: "TestStateAgent",
        name: instanceName,
        host,
        protocol: protocol === "ws" ? "http" : "https",
        path: "connections"
      });

      const data = (await response.json()) as { count: number };
      expect(data.count).toBe(2);
    });

    it("should broadcast state updates to other clients", async () => {
      const { host, protocol } = getTestWorkerHost();
      const instanceName = `broadcast-${Date.now()}`;
      const client2Updates: Array<{ count: number }> = [];

      // Create first client (the sender)
      client = new AgentClient({
        agent: "TestStateAgent",
        name: instanceName,
        host,
        protocol
      });

      await client.ready;

      // Create second client (the receiver)
      client2 = new AgentClient({
        agent: "TestStateAgent",
        name: instanceName,
        host,
        protocol,
        onStateUpdate: (state, source) => {
          // Only track server broadcasts (not the sender's own updates)
          if (source === "server") {
            client2Updates.push(state as { count: number });
          }
        }
      });

      await client2.ready;

      // First client sends state - server will broadcast to client2 (not back to client1)
      const targetCount = 888;
      const newState = {
        count: targetCount,
        items: ["broadcast"],
        lastUpdated: Date.now()
      };
      client.setState(newState);

      // Wait for client2 to receive the broadcast
      await vi.waitFor(
        () => {
          const client2HasUpdate = client2Updates.some(
            (u) => u.count === targetCount
          );
          expect(client2HasUpdate).toBe(true);
        },
        { timeout: 5000 }
      );
    });
  });

  describe("reconnection behavior", () => {
    it("should reconnect after connection is closed", async () => {
      const { host, protocol } = getTestWorkerHost();
      const onOpen = vi.fn();
      const onClose = vi.fn();
      const onIdentity = vi.fn();

      client = new AgentClient({
        agent: "TestStateAgent",
        name: "reconnect-test",
        host,
        protocol,
        onIdentity
      });

      client.addEventListener("open", onOpen);
      client.addEventListener("close", onClose);

      await client.ready;
      expect(onIdentity).toHaveBeenCalledTimes(1);

      // Force a reconnect by calling reconnect()
      client.reconnect();

      // Wait for reconnection
      await vi.waitFor(
        () => {
          // Should have received identity again after reconnect
          expect(onIdentity.mock.calls.length).toBeGreaterThanOrEqual(2);
        },
        { timeout: 10000 }
      );

      expect(client.identified).toBe(true);
    });

    it("should re-identify after reconnection", async () => {
      const { host, protocol } = getTestWorkerHost();
      const identities: Array<{ name: string; agent: string }> = [];

      client = new AgentClient({
        agent: "TestStateAgent",
        name: "reidentify-test",
        host,
        protocol,
        onIdentity: (name, agent) => {
          identities.push({ name, agent });
        }
      });

      await client.ready;

      // Force reconnect
      client.reconnect();

      // Wait for re-identification
      await vi.waitFor(
        () => {
          expect(identities.length).toBeGreaterThanOrEqual(2);
        },
        { timeout: 10000 }
      );

      // All identities should be the same (same agent instance)
      expect(identities[0].name).toBe("reidentify-test");
      expect(identities[1].name).toBe("reidentify-test");
    });
  });

  describe("query parameters", () => {
    it("should pass query params in connection", async () => {
      const { host, protocol } = getTestWorkerHost();

      client = new AgentClient({
        agent: "TestStateAgent",
        name: "query-test",
        host,
        protocol,
        query: { token: "test-token", version: "1.0" }
      });

      // Should connect successfully with query params
      await client.ready;
      expect(client.identified).toBe(true);
    });

    it("should support async query function", async () => {
      const { host, protocol } = getTestWorkerHost();
      const queryFn = vi.fn(async () => ({
        token: "async-token"
      }));

      client = new AgentClient({
        agent: "TestStateAgent",
        name: "async-query-test",
        host,
        protocol,
        query: queryFn
      });

      await client.ready;

      expect(queryFn).toHaveBeenCalled();
      expect(client.identified).toBe(true);
    });
  });

  describe("basePath and prefix routing", () => {
    it("should connect via custom basePath", async () => {
      const { host, protocol } = getTestWorkerHost();

      client = new AgentClient({
        agent: "ignored",
        host,
        protocol,
        // A leading slash is dropped, so the path is /agents/..., not //agents/...
        basePath: "/agents/test-state-agent/basepath-ws-test"
      });

      await client.ready;

      // Should connect and identify
      expect(client.identified).toBe(true);
      expect(client.name).toBe("basepath-ws-test");
    });

    it("should drop a leading slash from prefix", async () => {
      const { host, protocol } = getTestWorkerHost();

      client = new AgentClient({
        agent: "TestStateAgent",
        name: "prefix-slash-ws",
        host,
        protocol,
        // The path is /agents/..., not //agents/..., which
        // routeAgentRequest does not match
        prefix: "/agents"
      });

      await client.ready;

      expect(client.identified).toBe(true);
      expect(client.name).toBe("prefix-slash-ws");
    });

    it("should drop a trailing slash from prefix", async () => {
      const { host, protocol } = getTestWorkerHost();

      client = new AgentClient({
        agent: "TestStateAgent",
        name: "prefix-trailing-slash-ws",
        host,
        protocol,
        // The path is /agents/test-state-agent/..., not
        // /agents//test-state-agent/..., which routeAgentRequest does not match
        prefix: "agents/"
      });

      await client.ready;

      expect(client.identified).toBe(true);
      expect(client.name).toBe("prefix-trailing-slash-ws");
    });

    it("should connect to the site root when basePath is /", async () => {
      const { host, protocol } = getTestWorkerHost();

      client = new AgentClient({
        agent: "ignored",
        host,
        protocol,
        basePath: "/"
      });

      await client.ready;

      // The test worker sends a WebSocket at / to the "site-root" instance
      expect(client.identified).toBe(true);
      expect(client.name).toBe("site-root");
    });
  });
});
