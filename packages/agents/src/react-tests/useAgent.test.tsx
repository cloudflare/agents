/**
 * Integration tests for useAgent React hook.
 * Tests connection, state sync, RPC calls, and hook lifecycle
 * against a real miniflare worker.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { render as _render, cleanup } from "vitest-browser-react";
import { Suspense, useEffect } from "react";
import { useAgent, type UseAgentOptions } from "../react";
import { getTestWorkerHost } from "./test-config";

// Simplified type for test assertions - avoids complex generic inference issues
// oxlint-disable-next-line @typescript-eslint/no-explicit-any -- tests don't need strict agent typing
type TestAgent = ReturnType<typeof useAgent<any>>;

// Wrap render to disable act() environment after mounting — these integration
// tests have async WebSocket updates that legitimately happen outside act().
const render: typeof _render = async (...args) => {
  const result = await _render(...args);
  // @ts-expect-error - globalThis is not typed
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;
  return result;
};

// Clean up after each test
afterEach(() => {
  cleanup();
});

// Helper component that uses useAgent and exposes the result
function TestAgentComponent<State = unknown>({
  options,
  onAgent
}: {
  options: UseAgentOptions<State>;
  onAgent: (agent: ReturnType<typeof useAgent<State>>) => void;
}) {
  const agent = useAgent<State>(options);

  useEffect(() => {
    onAgent(agent);
  }, [agent, agent.identified, onAgent]);

  return (
    <div data-testid="agent-status">
      {agent.identified ? "connected" : "connecting"}
    </div>
  );
}

// Helper component that renders agent.state into the DOM for observability
function StateTrackingComponent<State = unknown>({
  options,
  onAgent
}: {
  options: UseAgentOptions<State>;
  onAgent: (agent: ReturnType<typeof useAgent<State>>) => void;
}) {
  const agent = useAgent<State>(options);

  useEffect(() => {
    onAgent(agent);
  }, [agent, agent.identified, agent.state, onAgent]);

  return (
    <div>
      <div data-testid="agent-status">
        {agent.identified ? "connected" : "connecting"}
      </div>
      <div data-testid="agent-state">
        {agent.state === undefined ? "undefined" : JSON.stringify(agent.state)}
      </div>
    </div>
  );
}

// Wrapper with Suspense for async query tests
function SuspenseWrapper({ children }: { children: React.ReactNode }) {
  return (
    <Suspense fallback={<div data-testid="loading">Loading...</div>}>
      {children}
    </Suspense>
  );
}

describe("useAgent hook", () => {
  describe("connection lifecycle", () => {
    it("should connect and receive identity", async () => {
      const { host, protocol } = getTestWorkerHost();
      let capturedAgent: TestAgent | null = null;

      const onAgent = vi.fn((agent: TestAgent) => {
        capturedAgent = agent;
      });

      const { container } = await render(
        <SuspenseWrapper>
          <TestAgentComponent
            options={{
              agent: "TestStateAgent",
              name: "hook-test-identity",
              host,
              protocol
            }}
            onAgent={onAgent}
          />
        </SuspenseWrapper>
      );

      // Wait for connection
      await vi.waitFor(
        () => {
          const status = container.querySelector(
            '[data-testid="agent-status"]'
          );
          expect(status?.textContent).toBe("connected");
        },
        { timeout: 10000 }
      );

      expect(capturedAgent).not.toBeNull();
      expect(capturedAgent!.identified).toBe(true);
      expect(capturedAgent!.name).toBe("hook-test-identity");
      expect(capturedAgent!.agent).toBe("test-state-agent");
    });

    it("should call onIdentity callback", async () => {
      const { host, protocol } = getTestWorkerHost();
      const onIdentity = vi.fn();

      const { container } = await render(
        <SuspenseWrapper>
          <TestAgentComponent
            options={{
              agent: "TestStateAgent",
              name: "hook-test-on-identity",
              host,
              protocol,
              onIdentity
            }}
            onAgent={() => {}}
          />
        </SuspenseWrapper>
      );

      await vi.waitFor(
        () => {
          const status = container.querySelector(
            '[data-testid="agent-status"]'
          );
          expect(status?.textContent).toBe("connected");
          expect(onIdentity).toHaveBeenCalledWith(
            "hook-test-on-identity",
            "test-state-agent"
          );
        },
        { timeout: 10000 }
      );
    });

    it("should provide ready promise that resolves on identity", async () => {
      const { host, protocol } = getTestWorkerHost();
      let readyResolved = false;
      let capturedAgent: TestAgent | null = null;

      const onAgent = vi.fn((agent: TestAgent) => {
        capturedAgent = agent;
        // Check ready promise
        if (!readyResolved && agent.ready) {
          agent.ready.then(() => {
            readyResolved = true;
          });
        }
      });

      render(
        <SuspenseWrapper>
          <TestAgentComponent
            options={{
              agent: "TestStateAgent",
              name: "hook-test-ready",
              host,
              protocol
            }}
            onAgent={onAgent}
          />
        </SuspenseWrapper>
      );

      await vi.waitFor(
        () => {
          expect(readyResolved).toBe(true);
        },
        { timeout: 10000 }
      );

      expect(capturedAgent!.identified).toBe(true);
    });
  });

  describe("state synchronization", () => {
    it("should call onStateUpdate when client sends state", async () => {
      const { host, protocol } = getTestWorkerHost();
      const onStateUpdate = vi.fn();
      let capturedAgent: TestAgent | null = null;

      const onAgent = vi.fn((agent: TestAgent) => {
        capturedAgent = agent;
      });

      render(
        <SuspenseWrapper>
          <TestAgentComponent
            options={{
              agent: "TestStateAgent",
              name: "hook-test-state-client",
              host,
              protocol,
              onStateUpdate
            }}
            onAgent={onAgent}
          />
        </SuspenseWrapper>
      );

      await vi.waitFor(
        () => {
          expect(capturedAgent?.identified).toBe(true);
        },
        { timeout: 10000 }
      );

      // Send state update from client
      const newState = {
        count: 123,
        items: ["hook-test"],
        lastUpdated: Date.now()
      };
      capturedAgent!.setState(newState);

      expect(onStateUpdate).toHaveBeenCalledWith(newState, "client");
    });

    it("should receive state broadcasts from server", async () => {
      const { host, protocol } = getTestWorkerHost();
      const onStateUpdate = vi.fn();
      let capturedAgent: TestAgent | null = null;

      render(
        <SuspenseWrapper>
          <TestAgentComponent
            options={{
              agent: "TestStateAgent",
              name: "hook-test-state-server",
              host,
              protocol,
              onStateUpdate
            }}
            onAgent={(agent) => {
              capturedAgent = agent;
            }}
          />
        </SuspenseWrapper>
      );

      await vi.waitFor(
        () => {
          expect(capturedAgent?.identified).toBe(true);
        },
        { timeout: 10000 }
      );

      // Send state - server will broadcast it back
      const newState = {
        count: 456,
        items: ["broadcast"],
        lastUpdated: Date.now()
      };
      capturedAgent!.setState(newState);

      // Wait for server broadcast
      await vi.waitFor(
        () => {
          const serverCall = onStateUpdate.mock.calls.find(
            ([, source]) => source === "server"
          );
          expect(serverCall).toBeDefined();
        },
        { timeout: 5000 }
      );
    });

    it("should receive initial state from server on connect", async () => {
      const { host, protocol } = getTestWorkerHost();

      const { container } = await render(
        <SuspenseWrapper>
          <StateTrackingComponent
            options={{
              agent: "TestStateAgent",
              name: "hook-test-state-initial",
              host,
              protocol
            }}
            onAgent={() => {}}
          />
        </SuspenseWrapper>
      );

      // TestStateAgent has initialState, so server sends it on connect
      await vi.waitFor(
        () => {
          const stateEl = container.querySelector(
            '[data-testid="agent-state"]'
          );
          expect(stateEl?.textContent).not.toBe("undefined");
          const rendered = JSON.parse(stateEl!.textContent!);
          expect(rendered.count).toBe(0);
          expect(rendered.items).toEqual([]);
        },
        { timeout: 10000 }
      );
    });

    it("should update state property on client setState", async () => {
      const { host, protocol } = getTestWorkerHost();
      let capturedAgent: TestAgent | null = null;

      const { container } = await render(
        <SuspenseWrapper>
          <StateTrackingComponent
            options={{
              agent: "TestStateAgent",
              name: "hook-test-state-prop-client",
              host,
              protocol
            }}
            onAgent={(agent) => {
              capturedAgent = agent;
            }}
          />
        </SuspenseWrapper>
      );

      // Wait for connection AND initial state from server before calling setState.
      // Without this, the server's initial state broadcast can arrive after our
      // local setState and overwrite it — the server excludes the sender from
      // state broadcasts, so the client never receives the correction.
      await vi.waitFor(
        () => {
          expect(capturedAgent?.identified).toBe(true);
          const stateEl = container.querySelector(
            '[data-testid="agent-state"]'
          );
          expect(stateEl?.textContent).not.toBe("undefined");
        },
        { timeout: 10000 }
      );

      const newState = { count: 42, items: ["test"], lastUpdated: 1000 };
      capturedAgent!.setState(newState);

      // state should be rendered in the DOM after re-render
      await vi.waitFor(
        () => {
          const stateEl = container.querySelector(
            '[data-testid="agent-state"]'
          );
          expect(stateEl?.textContent).not.toBe("undefined");
          const rendered = JSON.parse(stateEl!.textContent!);
          expect(rendered.count).toBe(42);
          expect(rendered.items).toEqual(["test"]);
        },
        { timeout: 5000 }
      );
    });

    it("should update state property on server broadcast", async () => {
      const { host, protocol } = getTestWorkerHost();
      let observerAgent: TestAgent | null = null;
      let senderAgent: TestAgent | null = null;
      const room = `hook-test-state-prop-server-${crypto.randomUUID()}`;

      const { container } = await render(
        <SuspenseWrapper>
          <StateTrackingComponent
            options={{
              agent: "TestStateAgent",
              name: room,
              host,
              protocol
            }}
            onAgent={(agent) => {
              observerAgent = agent;
            }}
          />
          <TestAgentComponent
            options={{
              agent: "TestStateAgent",
              name: room,
              host,
              protocol
            }}
            onAgent={(agent) => {
              senderAgent = agent;
            }}
          />
        </SuspenseWrapper>
      );

      await vi.waitFor(
        () => {
          expect(observerAgent?.identified).toBe(true);
          expect(senderAgent?.identified).toBe(true);
          const stateEl = container.querySelector(
            '[data-testid="agent-state"]'
          );
          expect(stateEl?.textContent).not.toBe("undefined");
        },
        { timeout: 10000 }
      );

      // Trigger a server-side setState. Unlike client setState, this exercises
      // the server broadcast path back to the same connection.
      const newState = {
        count: 999,
        items: ["server-state"],
        lastUpdated: 2000
      };
      senderAgent!.setState(newState);

      // Wait for the server broadcast to update state (second render).
      await vi.waitFor(
        () => {
          const stateEl = container.querySelector(
            '[data-testid="agent-state"]'
          );
          const rendered = JSON.parse(stateEl!.textContent!);
          expect(rendered.count).toBe(999);
        },
        { timeout: 5000 }
      );
    });

    it("should track multiple sequential state updates", async () => {
      const { host, protocol } = getTestWorkerHost();
      let capturedAgent: TestAgent | null = null;

      const { container } = await render(
        <SuspenseWrapper>
          <StateTrackingComponent
            options={{
              agent: "TestStateAgent",
              name: "hook-test-state-sequential",
              host,
              protocol
            }}
            onAgent={(agent) => {
              capturedAgent = agent;
            }}
          />
        </SuspenseWrapper>
      );

      await vi.waitFor(
        () => {
          expect(capturedAgent?.identified).toBe(true);
          const stateEl = container.querySelector(
            '[data-testid="agent-state"]'
          );
          expect(stateEl?.textContent).not.toBe("undefined");
        },
        { timeout: 10000 }
      );

      // First update
      capturedAgent!.setState({ count: 1, items: ["first"], lastUpdated: 1 });

      await vi.waitFor(
        () => {
          const stateEl = container.querySelector(
            '[data-testid="agent-state"]'
          );
          const rendered = JSON.parse(stateEl!.textContent!);
          expect(rendered.count).toBe(1);
        },
        { timeout: 5000 }
      );

      // Second update
      capturedAgent!.setState({ count: 2, items: ["second"], lastUpdated: 2 });

      await vi.waitFor(
        () => {
          const stateEl = container.querySelector(
            '[data-testid="agent-state"]'
          );
          const rendered = JSON.parse(stateEl!.textContent!);
          expect(rendered.count).toBe(2);
          expect(rendered.items).toEqual(["second"]);
        },
        { timeout: 5000 }
      );
    });

    it("should allow spreading agent.state for partial updates", async () => {
      const { host, protocol } = getTestWorkerHost();
      let capturedAgent: TestAgent | null = null;

      const { container } = await render(
        <SuspenseWrapper>
          <StateTrackingComponent
            options={{
              agent: "TestStateAgent",
              name: "hook-test-state-spread",
              host,
              protocol
            }}
            onAgent={(agent) => {
              capturedAgent = agent;
            }}
          />
        </SuspenseWrapper>
      );

      await vi.waitFor(
        () => {
          expect(capturedAgent?.identified).toBe(true);
          const stateEl = container.querySelector(
            '[data-testid="agent-state"]'
          );
          expect(stateEl?.textContent).not.toBe("undefined");
        },
        { timeout: 10000 }
      );

      // Set initial state
      capturedAgent!.setState({
        count: 10,
        items: ["a", "b"],
        lastUpdated: 100
      });

      // Wait for the specific state value to render (not just "not undefined",
      // since the server also sends initial state on connect)
      await vi.waitFor(
        () => {
          const stateEl = container.querySelector(
            '[data-testid="agent-state"]'
          );
          const rendered = JSON.parse(stateEl!.textContent!);
          expect(rendered.count).toBe(10);
          expect(rendered.items).toEqual(["a", "b"]);
        },
        { timeout: 5000 }
      );

      // Spread existing state and update one field — the key use case from the issue
      capturedAgent!.setState({
        ...capturedAgent!.state,
        count: 20
      });

      await vi.waitFor(
        () => {
          const stateEl = container.querySelector(
            '[data-testid="agent-state"]'
          );
          const rendered = JSON.parse(stateEl!.textContent!);
          expect(rendered.count).toBe(20);
          // items should be preserved from the spread
          expect(rendered.items).toEqual(["a", "b"]);
          expect(rendered.lastUpdated).toBe(100);
        },
        { timeout: 5000 }
      );
    });

    it("should update agent.state on next render after setState", async () => {
      const { host, protocol } = getTestWorkerHost();
      let capturedAgent: TestAgent | null = null;

      const { container } = await render(
        <SuspenseWrapper>
          <StateTrackingComponent
            options={{
              agent: "TestStateAgent",
              name: "hook-test-state-render",
              host,
              protocol
            }}
            onAgent={(agent) => {
              capturedAgent = agent;
            }}
          />
        </SuspenseWrapper>
      );

      await vi.waitFor(
        () => {
          expect(capturedAgent?.identified).toBe(true);
          const stateEl = container.querySelector(
            '[data-testid="agent-state"]'
          );
          expect(stateEl?.textContent).not.toBe("undefined");
        },
        { timeout: 10000 }
      );

      const newState = { count: 50, items: ["render"], lastUpdated: 50 };
      capturedAgent!.setState(newState);

      // agent.state updates on re-render (React semantics), not synchronously
      await vi.waitFor(
        () => {
          const stateEl = container.querySelector(
            '[data-testid="agent-state"]'
          );
          const rendered = JSON.parse(stateEl!.textContent!);
          expect(rendered.count).toBe(50);
          expect(rendered.items).toEqual(["render"]);
        },
        { timeout: 5000 }
      );
    });

    it("should call onStateUpdate AND update state property", async () => {
      const { host, protocol } = getTestWorkerHost();
      const onStateUpdate = vi.fn();
      let capturedAgent: TestAgent | null = null;

      const { container } = await render(
        <SuspenseWrapper>
          <StateTrackingComponent
            options={{
              agent: "TestStateAgent",
              name: "hook-test-state-both",
              host,
              protocol,
              onStateUpdate
            }}
            onAgent={(agent) => {
              capturedAgent = agent;
            }}
          />
        </SuspenseWrapper>
      );

      await vi.waitFor(
        () => {
          expect(capturedAgent?.identified).toBe(true);
          const stateEl = container.querySelector(
            '[data-testid="agent-state"]'
          );
          expect(stateEl?.textContent).not.toBe("undefined");
        },
        { timeout: 10000 }
      );

      const newState = { count: 77, items: ["both"], lastUpdated: 7 };
      capturedAgent!.setState(newState);

      // onStateUpdate callback should still be called
      expect(onStateUpdate).toHaveBeenCalledWith(newState, "client");

      // state property should also be updated
      await vi.waitFor(
        () => {
          const stateEl = container.querySelector(
            '[data-testid="agent-state"]'
          );
          const rendered = JSON.parse(stateEl!.textContent!);
          expect(rendered.count).toBe(77);
        },
        { timeout: 5000 }
      );
    });
  });

  describe("RPC calls", () => {
    it("should call methods via call()", async () => {
      const { host, protocol } = getTestWorkerHost();
      let capturedAgent: TestAgent | null = null;

      render(
        <SuspenseWrapper>
          <TestAgentComponent
            options={{
              agent: "TestCallableAgent",
              name: "hook-test-rpc-call",
              host,
              protocol
            }}
            onAgent={(agent) => {
              capturedAgent = agent;
            }}
          />
        </SuspenseWrapper>
      );

      await vi.waitFor(
        () => {
          expect(capturedAgent?.identified).toBe(true);
        },
        { timeout: 10000 }
      );

      // Call method via call()
      const result = await capturedAgent!.call("add", [10, 20]);
      expect(result).toBe(30);
    });

    it("should call methods via stub proxy", async () => {
      const { host, protocol } = getTestWorkerHost();
      let capturedAgent: TestAgent | null = null;

      render(
        <SuspenseWrapper>
          <TestAgentComponent
            options={{
              agent: "TestCallableAgent",
              name: "hook-test-rpc-stub",
              host,
              protocol
            }}
            onAgent={(agent) => {
              capturedAgent = agent;
            }}
          />
        </SuspenseWrapper>
      );

      await vi.waitFor(
        () => {
          expect(capturedAgent?.identified).toBe(true);
        },
        { timeout: 10000 }
      );

      // Call method via stub proxy
      const result = await (
        capturedAgent!.stub as {
          add: (a: number, b: number) => Promise<number>;
        }
      ).add(5, 7);
      expect(result).toBe(12);
    });

    it("should handle RPC errors", async () => {
      const { host, protocol } = getTestWorkerHost();
      let capturedAgent: TestAgent | null = null;

      render(
        <SuspenseWrapper>
          <TestAgentComponent
            options={{
              agent: "TestCallableAgent",
              name: "hook-test-rpc-error",
              host,
              protocol
            }}
            onAgent={(agent) => {
              capturedAgent = agent;
            }}
          />
        </SuspenseWrapper>
      );

      await vi.waitFor(
        () => {
          expect(capturedAgent?.identified).toBe(true);
        },
        { timeout: 10000 }
      );

      // Call method that throws
      await expect(
        capturedAgent!.call("throwError", ["test error"])
      ).rejects.toThrow();
    });

    it("should support streaming RPC", async () => {
      const { host, protocol } = getTestWorkerHost();
      let capturedAgent: TestAgent | null = null;
      const chunks: unknown[] = [];
      const onChunk = vi.fn((chunk) => chunks.push(chunk));
      const onDone = vi.fn();

      render(
        <SuspenseWrapper>
          <TestAgentComponent
            options={{
              agent: "TestCallableAgent",
              name: "hook-test-rpc-stream",
              host,
              protocol
            }}
            onAgent={(agent) => {
              capturedAgent = agent;
            }}
          />
        </SuspenseWrapper>
      );

      await vi.waitFor(
        () => {
          expect(capturedAgent?.identified).toBe(true);
        },
        { timeout: 10000 }
      );

      // Call streaming method
      const result = await capturedAgent!.call("streamNumbers", [5], {
        onChunk,
        onDone
      });

      expect(onChunk.mock.calls.length).toBeGreaterThan(0);
      expect(onDone).toHaveBeenCalled();
      expect(result).toBe(5); // streamNumbers ends with count
    });

    it("should support streaming RPC with CallOptions", async () => {
      const { host, protocol } = getTestWorkerHost();
      let capturedAgent: TestAgent | null = null;
      const chunks: unknown[] = [];
      const onChunk = vi.fn((chunk) => chunks.push(chunk));
      const onDone = vi.fn();

      render(
        <SuspenseWrapper>
          <TestAgentComponent
            options={{
              agent: "TestCallableAgent",
              name: "hook-test-rpc-stream-options",
              host,
              protocol
            }}
            onAgent={(agent) => {
              capturedAgent = agent;
            }}
          />
        </SuspenseWrapper>
      );

      await vi.waitFor(
        () => {
          expect(capturedAgent?.identified).toBe(true);
        },
        { timeout: 10000 }
      );

      const result = await capturedAgent!.call("streamNumbers", [5], {
        stream: { onChunk, onDone }
      });

      expect(onChunk.mock.calls.length).toBeGreaterThan(0);
      expect(onDone).toHaveBeenCalledWith(5);
      expect(result).toBe(5);
    });

    it("should support RPC timeout with CallOptions", async () => {
      const { host, protocol } = getTestWorkerHost();
      let capturedAgent: TestAgent | null = null;

      render(
        <SuspenseWrapper>
          <TestAgentComponent
            options={{
              agent: "TestCallableAgent",
              name: "hook-test-rpc-timeout",
              host,
              protocol
            }}
            onAgent={(agent) => {
              capturedAgent = agent;
            }}
          />
        </SuspenseWrapper>
      );

      await vi.waitFor(
        () => {
          expect(capturedAgent?.identified).toBe(true);
        },
        { timeout: 10000 }
      );

      await expect(
        capturedAgent!.call("asyncMethod", [5000], { timeout: 10 })
      ).rejects.toThrow(/timed out/);
    });
  });

  describe("query parameters", () => {
    it("should pass static query params", async () => {
      const { host, protocol } = getTestWorkerHost();
      let capturedAgent: TestAgent | null = null;

      render(
        <SuspenseWrapper>
          <TestAgentComponent
            options={{
              agent: "TestStateAgent",
              name: "hook-test-query",
              host,
              protocol,
              query: { foo: "bar", baz: "qux" }
            }}
            onAgent={(agent) => {
              capturedAgent = agent;
            }}
          />
        </SuspenseWrapper>
      );

      await vi.waitFor(
        () => {
          expect(capturedAgent?.identified).toBe(true);
        },
        { timeout: 10000 }
      );

      // Connection should succeed with query params
      expect(capturedAgent!.identified).toBe(true);
    });

    it("should support async query function", async () => {
      const { host, protocol } = getTestWorkerHost();
      let capturedAgent: TestAgent | null = null;
      const queryFn = vi.fn(async () => {
        return { token: "test-token" };
      });

      // Must await: the async `query` makes useAgent suspend, so the wrapped
      // render needs to settle (and flip IS_REACT_ACT_ENVIRONMENT off) before we
      // poll — the original skip was just a missing await, not a real act bug.
      await render(
        <SuspenseWrapper>
          <TestAgentComponent
            options={{
              agent: "TestStateAgent",
              name: "hook-test-async-query",
              host,
              protocol,
              query: queryFn
            }}
            onAgent={(agent) => {
              capturedAgent = agent;
            }}
          />
        </SuspenseWrapper>
      );

      await vi.waitFor(
        () => {
          expect(capturedAgent?.identified).toBe(true);
        },
        { timeout: 10000 }
      );

      expect(queryFn).toHaveBeenCalled();
      expect(capturedAgent!.identified).toBe(true);
    });
  });

  describe("basePath and prefix routing", () => {
    it("should connect and receive identity via basePath", async () => {
      const { host, protocol } = getTestWorkerHost();
      const onIdentity = vi.fn();
      let capturedAgent: TestAgent | null = null;

      const instanceName = `basepath-hook-${Date.now()}`;

      const { container } = await render(
        <SuspenseWrapper>
          <TestAgentComponent
            options={{
              agent: "TestStateAgent",
              name: instanceName,
              host,
              protocol,
              basePath: `custom-state/${instanceName}`,
              onIdentity
            }}
            onAgent={(agent) => {
              capturedAgent = agent;
            }}
          />
        </SuspenseWrapper>
      );

      await vi.waitFor(
        () => {
          const status = container.querySelector(
            '[data-testid="agent-status"]'
          );
          expect(status?.textContent).toBe("connected");
        },
        { timeout: 10000 }
      );

      expect(capturedAgent).not.toBeNull();
      expect(capturedAgent!.identified).toBe(true);
      // Server should send back the correct identity
      expect(onIdentity).toHaveBeenCalledWith(instanceName, "test-state-agent");
    });

    it("should connect via server-determined basePath routing", async () => {
      const { host, protocol } = getTestWorkerHost();
      const onIdentity = vi.fn();
      let capturedAgent: TestAgent | null = null;

      const { container } = await render(
        <SuspenseWrapper>
          <TestAgentComponent
            options={{
              agent: "TestStateAgent",
              host,
              protocol,
              basePath: "user",
              onIdentity
            }}
            onAgent={(agent) => {
              capturedAgent = agent;
            }}
          />
        </SuspenseWrapper>
      );

      await vi.waitFor(
        () => {
          const status = container.querySelector(
            '[data-testid="agent-status"]'
          );
          expect(status?.textContent).toBe("connected");
        },
        { timeout: 10000 }
      );

      expect(capturedAgent).not.toBeNull();
      expect(capturedAgent!.identified).toBe(true);
      // Server routes /user to "auth-user" instance
      expect(onIdentity).toHaveBeenCalledWith("auth-user", "test-state-agent");
    });

    it("should drop a leading slash from basePath", async () => {
      const { host, protocol } = getTestWorkerHost();
      const onIdentity = vi.fn();
      const instanceName = `basepath-slash-hook-${Date.now()}`;

      const { container } = await render(
        <SuspenseWrapper>
          <TestAgentComponent
            options={{
              agent: "ignored",
              host,
              protocol,
              // The path is /agents/..., not //agents/..., which
              // routeAgentRequest does not match
              basePath: `/agents/test-state-agent/${instanceName}`,
              onIdentity
            }}
            onAgent={() => {}}
          />
        </SuspenseWrapper>
      );

      await vi.waitFor(
        () => {
          const status = container.querySelector(
            '[data-testid="agent-status"]'
          );
          expect(status?.textContent).toBe("connected");
        },
        { timeout: 10000 }
      );

      expect(onIdentity).toHaveBeenCalledWith(instanceName, "test-state-agent");
    });

    it("should drop a leading slash from prefix", async () => {
      const { host, protocol } = getTestWorkerHost();
      const onIdentity = vi.fn();
      const instanceName = `prefix-slash-hook-${Date.now()}`;

      const { container } = await render(
        <SuspenseWrapper>
          <TestAgentComponent
            options={{
              agent: "TestStateAgent",
              name: instanceName,
              host,
              protocol,
              // The path is /agents/..., not //agents/..., which
              // routeAgentRequest does not match
              prefix: "/agents",
              onIdentity
            }}
            onAgent={() => {}}
          />
        </SuspenseWrapper>
      );

      await vi.waitFor(
        () => {
          const status = container.querySelector(
            '[data-testid="agent-status"]'
          );
          expect(status?.textContent).toBe("connected");
        },
        { timeout: 10000 }
      );

      expect(onIdentity).toHaveBeenCalledWith(instanceName, "test-state-agent");
    });

    it("should drop a trailing slash from prefix", async () => {
      const { host, protocol } = getTestWorkerHost();
      const onIdentity = vi.fn();
      const instanceName = `prefix-trailing-slash-hook-${Date.now()}`;

      const { container } = await render(
        <SuspenseWrapper>
          <TestAgentComponent
            options={{
              agent: "TestStateAgent",
              name: instanceName,
              host,
              protocol,
              // The path is /agents/test-state-agent/..., not
              // /agents//test-state-agent/..., which routeAgentRequest
              // does not match
              prefix: "agents/",
              onIdentity
            }}
            onAgent={() => {}}
          />
        </SuspenseWrapper>
      );

      await vi.waitFor(
        () => {
          const status = container.querySelector(
            '[data-testid="agent-status"]'
          );
          expect(status?.textContent).toBe("connected");
        },
        { timeout: 10000 }
      );

      expect(onIdentity).toHaveBeenCalledWith(instanceName, "test-state-agent");
    });

    it("should connect to the site root when basePath is /", async () => {
      const { host, protocol } = getTestWorkerHost();
      const onIdentity = vi.fn();

      const { container } = await render(
        <SuspenseWrapper>
          <TestAgentComponent
            options={{
              agent: "TestStateAgent",
              host,
              protocol,
              basePath: "/",
              onIdentity
            }}
            onAgent={() => {}}
          />
        </SuspenseWrapper>
      );

      await vi.waitFor(
        () => {
          const status = container.querySelector(
            '[data-testid="agent-status"]'
          );
          expect(status?.textContent).toBe("connected");
        },
        { timeout: 10000 }
      );

      // The test worker sends a WebSocket at / to the "site-root" instance
      expect(onIdentity).toHaveBeenCalledWith("site-root", "test-state-agent");
    });
  });

  describe("stub proxy behavior", () => {
    it("should not trigger RPC for internal methods like toJSON", async () => {
      const { host, protocol } = getTestWorkerHost();
      let capturedAgent: TestAgent | null = null;

      render(
        <SuspenseWrapper>
          <TestAgentComponent
            options={{
              agent: "TestCallableAgent",
              name: "hook-test-stub-internal",
              host,
              protocol
            }}
            onAgent={(agent) => {
              capturedAgent = agent;
            }}
          />
        </SuspenseWrapper>
      );

      await vi.waitFor(
        () => {
          expect(capturedAgent?.identified).toBe(true);
        },
        { timeout: 10000 }
      );

      // These should not throw or make RPC calls
      expect(capturedAgent!.stub.toJSON).toBeUndefined();
      expect(capturedAgent!.stub.then).toBeUndefined();
      expect(capturedAgent!.stub.valueOf).toBeUndefined();

      // JSON.stringify should work without RPC
      const stringified = JSON.stringify({ stub: capturedAgent!.stub });
      expect(stringified).toBe('{"stub":{}}');
    });
  });

  describe("sub-agent routing via `sub:` option", () => {
    it("keeps a disabled placeholder child identity renderable", async () => {
      const { host, protocol } = getTestWorkerHost();
      let capturedAgent: TestAgent | null = null;

      const { container } = await render(
        <TestAgentComponent
          options={{
            agent: "TestSubAgentParent",
            name: "placeholder-parent",
            host,
            protocol,
            sub: [{ agent: "CounterSubAgent", name: "" }],
            enabled: false
          }}
          onAgent={(agent) => {
            capturedAgent = agent;
          }}
        />
      );

      await vi.waitFor(() => expect(capturedAgent).not.toBeNull());
      expect(
        container.querySelector('[data-testid="agent-status"]')?.textContent
      ).toBe("connecting");
      expect(capturedAgent!.getHttpUrl()).toContain("/sub/counter-sub-agent/");
    });

    // Synchronous URL composition check. The sub-agent WebSocket path
    // is computed at render time, independent of the actual
    // connection handshake, so we can observe it via `getHttpUrl()`
    // without waiting for identity. The bug this pins down: before,
    // `path` wasn't destructured out of `options`, so the user's raw
    // `path` value sat in `restOptions` and clobbered the computed
    // combined path (which should be `/sub/{child}/{name}/{user-path}`).
    // The socket then connected to a URL missing every sub-agent
    // segment.
    it("combines sub-chain + user path in the WebSocket URL", async () => {
      const { host, protocol } = getTestWorkerHost();
      let capturedAgent: TestAgent | null = null;

      await render(
        <TestAgentComponent
          options={{
            agent: "TestSubAgentParent",
            name: "sub-url-parent",
            host,
            protocol,
            sub: [{ agent: "CounterSubAgent", name: "sub-url-child" }],
            path: "custom-tail"
          }}
          onAgent={(agent) => {
            capturedAgent = agent;
          }}
        />
      );

      await vi.waitFor(() => expect(capturedAgent).not.toBeNull(), {
        timeout: 10000
      });

      const url = capturedAgent!.getHttpUrl();
      expect(url).toContain("/agents/test-sub-agent-parent/sub-url-parent");
      expect(url).toContain("/sub/counter-sub-agent/sub-url-child");
      expect(url).toContain("/custom-tail");
      // And the full shape is root→leaf with the user path at the tail.
      expect(url).toMatch(
        /\/agents\/test-sub-agent-parent\/sub-url-parent\/sub\/counter-sub-agent\/sub-url-child\/custom-tail(\?|$)/
      );
    });

    it("preserves URL-normalizable characters in a nested user path", async () => {
      const { host, protocol } = getTestWorkerHost();
      let capturedAgent: TestAgent | null = null;

      await render(
        <TestAgentComponent
          options={{
            agent: "TestSubAgentParent",
            name: "sub-url-parent-unicode",
            host,
            protocol,
            sub: [{ agent: "CounterSubAgent", name: "sub-url-child-unicode" }],
            path: "rooms/日本語"
          }}
          onAgent={(agent) => {
            capturedAgent = agent;
          }}
        />
      );

      await vi.waitFor(() => expect(capturedAgent).not.toBeNull(), {
        timeout: 10000
      });

      expect(capturedAgent!.getHttpUrl()).toContain(
        "/sub/counter-sub-agent/sub-url-child-unicode/rooms/日本語"
      );
    });

    it("combines sub-chain alone when no user path is given", async () => {
      const { host, protocol } = getTestWorkerHost();
      let capturedAgent: TestAgent | null = null;

      await render(
        <TestAgentComponent
          options={{
            agent: "TestSubAgentParent",
            name: "sub-url-parent-2",
            host,
            protocol,
            sub: [{ agent: "CounterSubAgent", name: "sub-url-child-2" }]
          }}
          onAgent={(agent) => {
            capturedAgent = agent;
          }}
        />
      );

      await vi.waitFor(() => expect(capturedAgent).not.toBeNull(), {
        timeout: 10000
      });

      const url = capturedAgent!.getHttpUrl();
      expect(url).toMatch(
        /\/agents\/test-sub-agent-parent\/sub-url-parent-2\/sub\/counter-sub-agent\/sub-url-child-2(\?|$)/
      );
    });
  });
});

describe("useAgent ready and the initial state (#2268)", () => {
  type Snapshot = { identified: boolean; state: unknown };

  function ReadyProbe({
    options,
    onRender,
    onReady
  }: {
    options: UseAgentOptions<unknown>;
    onRender: (snapshot: Snapshot) => void;
    onReady: (state: unknown) => void;
  }) {
    const agent = useAgent(options);
    onRender({ identified: agent.identified, state: agent.state });
    useEffect(() => {
      void agent.ready.then(() => onReady(agent.state));
      // oxlint-disable-next-line react-hooks/exhaustive-deps -- once per socket
    }, [agent]);
    return null;
  }

  it("never renders identified without the stored state, and ready resolves with it", async () => {
    const { host, protocol } = getTestWorkerHost();
    const renders: Snapshot[] = [];
    const onReady = vi.fn();

    await render(
      <ReadyProbe
        options={{
          agent: "TestStateAgent",
          name: `ready-state-${crypto.randomUUID()}`,
          host,
          protocol
        }}
        onRender={(snapshot) => renders.push(snapshot)}
        onReady={onReady}
      />
    );

    await vi.waitFor(() => expect(onReady).toHaveBeenCalled(), {
      timeout: 10000
    });
    const initial = { count: 0, items: [], lastUpdated: null };
    expect(onReady).toHaveBeenCalledWith(initial);
    // `ready` can resolve before React has rendered the identified agent:
    // wait for that render, then judge every identified render there was.
    await vi.waitFor(
      () => expect(renders.some((snapshot) => snapshot.identified)).toBe(true),
      { timeout: 10000 }
    );
    const identified = renders.filter((snapshot) => snapshot.identified);
    expect(identified.length).toBeGreaterThan(0);
    for (const snapshot of identified) {
      expect(snapshot.state).toEqual(initial);
    }
  });

  it("resolves ready with a state the initial onStateUpdate set", async () => {
    const { host, protocol } = getTestWorkerHost();
    const onReady = vi.fn();
    const agentRef: { current: { setState(state: unknown): void } | null } = {
      current: null
    };

    function SetStateProbe() {
      const agent = useAgent({
        agent: "TestStateAgent",
        name: `ready-set-state-${crypto.randomUUID()}`,
        host,
        protocol,
        onStateUpdate: (state, source) => {
          if (source !== "server") return;
          agentRef.current?.setState({ ...(state as object), count: 1 });
        }
      });
      agentRef.current = agent;
      useEffect(() => {
        void agent.ready.then(() => onReady(agent.state));
        // oxlint-disable-next-line react-hooks/exhaustive-deps -- once per socket
      }, [agent]);
      return null;
    }

    await render(<SetStateProbe />);

    await vi.waitFor(() => expect(onReady).toHaveBeenCalled(), {
      timeout: 10000
    });
    expect(onReady).toHaveBeenCalledWith({
      count: 1,
      items: [],
      lastUpdated: null
    });
  });

  it("resolves ready when onStateUpdate throws on the initial state", async () => {
    const { host, protocol } = getTestWorkerHost();
    const onReady = vi.fn();
    const thrown: unknown[] = [];
    const onError = (event: ErrorEvent) => {
      if (event.error?.message !== "state callback failed") return;
      event.preventDefault();
      thrown.push(event.error);
    };
    window.addEventListener("error", onError);
    try {
      await render(
        <ReadyProbe
          options={{
            agent: "TestStateAgent",
            name: `ready-throw-${crypto.randomUUID()}`,
            host,
            protocol,
            onStateUpdate: () => {
              throw new Error("state callback failed");
            }
          }}
          onRender={() => {}}
          onReady={onReady}
        />
      );

      await vi.waitFor(
        () =>
          expect(onReady).toHaveBeenCalledWith({
            count: 0,
            items: [],
            lastUpdated: null
          }),
        { timeout: 10000 }
      );
      expect(thrown).toHaveLength(1);
    } finally {
      window.removeEventListener("error", onError);
    }
  });

  it("resolves ready for an agent with no state", async () => {
    const { host, protocol } = getTestWorkerHost();
    const onReady = vi.fn();

    await render(
      <ReadyProbe
        options={{
          agent: "TestStateAgentNoInitial",
          name: `ready-no-state-${crypto.randomUUID()}`,
          host,
          protocol
        }}
        onRender={() => {}}
        onReady={onReady}
      />
    );

    await vi.waitFor(() => expect(onReady).toHaveBeenCalledWith(undefined), {
      timeout: 10000
    });
  });
});
